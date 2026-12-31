import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import packageJson from '../package.json' with { type: 'json' }
import { runNow } from '../src/hub.ts'
import { specHash } from '../src/spec.ts'
import { logPath, openStore } from '../src/store.ts'
import { alive, browser, CLI, cli, serve, shellJob, start, tempDir, until } from './helpers.ts'

function jobFile(yaml: string): string {
  const path = join(tempDir(), 'job.yaml')
  writeFileSync(path, yaml)
  return path
}

const HELLO = `
id: hello
name: Hello
schedule: 0 3 * * *
mode: trigger
run:
  adapter: shell
  prompt: echo hello from $CRONTHING_JOB_ID
`

test('a job added by file runs under serve and shows its log', async () => {
  const dataDir = join(tempDir(), 'data')
  const at = ['--data-dir', dataDir]
  const file = jobFile(HELLO)
  assert.deepEqual(await cli('add', file, ...at), { code: 0, stdout: 'added hello\n', stderr: '' })
  assert.deepEqual(await cli('add', file, ...at), { code: 0, stdout: 'updated hello\n', stderr: '' })
  assert.equal(statSync(dataDir).mode & 0o777, 0o700)
  assert.equal((await cli('list', ...at)).stdout, 'hello\tenabled\t0 3 * * *\tUTC\tshell\tHello\n')

  const server = await serve(dataDir)
  assert.deepEqual(await (await fetch(`${server.url}/api/health`)).json(), { status: 'ok' })

  const queued = await cli('run', 'hello', ...at)
  const occurrence = /\d{4}-\S+Z/.exec(queued.stdout)![0]
  assert.equal(queued.stdout, `queued hello at ${occurrence}; it runs when cronthing serve is up\n`)
  const store = openStore(join(dataDir, 'cronthing.db'))
  const run = await until(() => store.getRun('hello', occurrence))
  assert.deepEqual([run.status, run.runnerId, run.exitCode], ['ok', 'local', 0])
  assert.equal(run.specHash, specHash(store.getJob('hello')!.spec))
  store.close()

  const logs = await cli('logs', 'hello', ...at)
  assert.match(logs.stdout, /^--- attempt 1 on local at \S+ ---\nhello from hello\n$/)
  assert.deepEqual(await cli('logs', 'hello', '--occurrence', occurrence, ...at), logs)

  server.child.kill('SIGTERM')
  assert.equal(await server.exit, 0)
  assert.equal(server.output.stderr, '')
})

async function serveLongJob() {
  const dataDir = tempDir()
  const path = join(dataDir, 'cronthing.db')
  const store = openStore(path)
  const job = shellJob('long', { prompt: 'sleep 30 & echo $!; wait' })
  store.putJob(job, 'cli', new Date())
  const occurrence = '2026-01-01T00:00:00.000Z'
  store.createLease('long', occurrence, 'manual', specHash(job))
  const server = await serve(dataDir, '--concurrency', '1')
  const log = await until(async () => /^\d+$/m.exec((await cli('logs', 'long', '--data-dir', dataDir)).stdout)?.[0])
  const child = Number(log)
  assert.equal(await alive(child), true)
  const assertStopped = async () => {
    assert.equal(await server.exit, 0)
    const run = store.getRun('long', occurrence)!
    assert.deepEqual([run.status, run.reason], ['failed', 'runner stopped'])
    assert.equal(await alive(child), false)
    store.close()
  }
  return { path, server, child, assertStopped }
}

for (const signal of ['SIGINT', 'SIGHUP'] as const) {
  test(`serve reports a running job as failed before it stops on ${signal}`, async () => {
    const { server, assertStopped } = await serveLongJob()
    server.child.kill(signal)
    await assertStopped()
  })
}

test('a second SIGHUP does not cut the shutdown short', async () => {
  const { path, server, child, assertStopped } = await serveLongJob()
  const other = new DatabaseSync(path)
  other.exec('BEGIN IMMEDIATE')
  server.child.kill('SIGHUP')
  await until(async () => !(await alive(child)))
  server.child.kill('SIGHUP')
  other.exec('ROLLBACK')
  other.close()
  await assertStopped()
})

test('a job with the longest name runs and does not hold up another job', async () => {
  const dataDir = tempDir()
  const at = ['--data-dir', dataDir]
  const named = (length: number) => jobFile(HELLO.replace('id: hello\n', '').replace('Hello', 'x'.repeat(length)))
  const refused = await cli('add', named(322), ...at)
  assert.deepEqual([refused.code, refused.stdout], [1, ''])
  assert.match(refused.stderr, /^cronthing: name: /)
  const ids = []
  for (const file of [named(200), jobFile(HELLO)]) {
    const { stdout } = await cli('add', file, ...at)
    ids.push(/^added (\S+)\n$/.exec(stdout)![1]!)
  }
  await serve(dataDir)
  const store = openStore(join(dataDir, 'cronthing.db'))
  for (const id of ids) {
    const occurrence = runNow(store, id, new Date())
    assert.equal((await until(() => store.getRun(id, occurrence))).status, 'ok')
  }
  store.close()
})

test('logs ends quietly when its reader stops reading', () => {
  const dataDir = tempDir()
  const store = openStore(join(dataDir, 'cronthing.db'))
  const now = new Date()
  const job = store.putJob(shellJob('job'), 'cli', now)
  const occurrence = now.toISOString()
  store.createLease('job', occurrence, 'manual', job.hash)
  store.openAttempt(store.getLease('job', occurrence)!, 'local', job, now, now)
  store.close()
  const log = join(dataDir, logPath('job', occurrence))
  mkdirSync(dirname(log), { recursive: true })
  writeFileSync(log, 'line\n'.repeat(200_000))
  const command = '"$0" "$@" | head -n 1'
  const { stdout, stderr } = spawnSync('sh', ['-c', command, process.execPath, CLI, 'logs', 'job', '--data-dir', dataDir])
  assert.deepEqual([String(stdout), String(stderr)], ['line\n', ''])
})

test('a job whose agent is not installed stays pending and logs name the adapter', async () => {
  const dataDir = tempDir()
  const at = ['--data-dir', dataDir]
  const server = start(['serve', '--port', '0', ...at], { PATH: tempDir() })
  await until(() => server.output.stdout.includes('serving on'))
  const store = openStore(join(dataDir, 'cronthing.db'))
  store.putJob(shellJob('job', { prompt: 'x' }), 'cli', new Date())
  const ran = runNow(store, 'job', new Date())
  await until(() => store.getRun('job', ran))

  store.putJob(shellJob('job', { adapter: 'codex' }), 'cli', new Date())
  const occurrence = runNow(store, 'job', new Date())
  const pending = `--- ${occurrence} is pending: no connected runner can take it: local lacks the codex adapter ---\n`
  assert.deepEqual(await cli('logs', 'job', '--occurrence', occurrence, ...at), { code: 0, stdout: pending, stderr: '' })
  const { stdout } = await cli('logs', 'job', ...at)
  assert.match(stdout, /^--- attempt 1 on local /)
  assert.ok(stdout.endsWith(`\n\n${pending}`))
  assert.equal(store.getLease('job', occurrence)!.state, 'pending')
  store.close()
  server.child.kill('SIGTERM')
  assert.equal(await server.exit, 0)
})

test('serve answers on both loopback addresses, names localhost and leaves one database file', async () => {
  const dataDir = tempDir()
  const server = await serve(dataDir, '--no-runner')
  assert.match(server.url, /^http:\/\/localhost:\d+$/)
  const { port } = new URL(server.url)
  for (const host of ['127.0.0.1', '[::1]']) {
    assert.equal((await fetch(`http://${host}:${port}/api/health`)).status, 200, host)
  }
  server.child.kill('SIGTERM')
  assert.equal(await server.exit, 0)
  assert.equal(server.output.stderr, '')
  assert.deepEqual(readdirSync(dataDir).filter((name) => name.startsWith('cronthing.db')), ['cronthing.db'])
})

test('owner setup prints a link to the hub that was served last', async () => {
  const dataDir = tempDir()
  const at = ['--data-dir', dataDir]
  const early = await cli('owner', 'setup', 'password', ...at)
  assert.deepEqual(early, { code: 1, stdout: '', stderr: 'cronthing: start cronthing serve first, the link points to it\n' })
  const server = await serve(dataDir, '--no-runner')
  for (const kind of ['password', 'passkey']) {
    const { code, stdout, stderr } = await cli('owner', 'setup', kind, ...at)
    assert.deepEqual([code, stderr], [0, ''])
    const [message, link] = stdout.split('\n')
    assert.equal(message, `open this link on this computer within 10 minutes to set the owner's ${kind}, it is not shown again:`)
    assert.match(link!, /^http:\/\/localhost:\d+\/owner\/setup\?token=[\w-]{43}$/)
    assert.equal(new URL(link!).origin, server.url)
    const page = await fetch(link!)
    assert.equal(page.status, 200)
    assert.ok((await page.text()).includes(`<title>${kind === 'password' ? 'Set' : 'Create'} the owner's ${kind}</title>`))
  }
})

test('owner link signs a browser in for the hours serve was given', async () => {
  const dataDir = tempDir()
  const server = await serve(dataDir, '--no-runner', '--session-hours', '48')
  const { code, stdout, stderr } = await cli('owner', 'link', '--data-dir', dataDir)
  assert.deepEqual([code, stderr], [0, ''])
  const [message, link] = stdout.split('\n')
  assert.equal(message, 'open this link on this computer within 10 minutes to sign that browser in, it works once and is not shown again:')
  assert.equal((await fetch(link!)).status, 200)
  const visit = browser(server.url)
  const response = await visit('/api/auth/owner/link', { token: new URL(link!).searchParams.get('token') })
  assert.match(response.headers.get('set-cookie')!, /Max-Age=172800;/)
  assert.equal((await visit('/')).status, 200)
})

test('a hub on a public address prints a setup link there', async () => {
  const dataDir = tempDir()
  const server = await serve(dataDir, '--no-runner', '--host', '0.0.0.0', '--public-url', 'https://cron.example')
  assert.match(server.url, /^http:\/\/0\.0\.0\.0:\d+$/)
  const { stdout, code } = await cli('owner', 'setup', 'passkey', '--data-dir', dataDir)
  assert.equal(code, 0)
  assert.match(stdout, /^open this link within 10 minutes to set the owner's passkey, it is not shown again:\nhttps:\/\/cron\.example\/owner\/setup\?token=[\w-]{43}\n$/)
})

test('a hub without a loopback or public address serves but offers no sign-in', async () => {
  const dataDir = tempDir()
  const server = await serve(dataDir, '--no-runner', '--host', '0.0.0.0')
  const { port } = new URL(server.url)
  for (const path of ['/login', '/mcp', '/.well-known/oauth-protected-resource/mcp']) {
    assert.equal((await fetch(`http://127.0.0.1:${port}${path}`)).status, 404, path)
  }
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/health`)).status, 200)
  const page = await fetch(`http://127.0.0.1:${port}/`)
  assert.equal(page.status, 403)
  assert.ok((await page.text()).includes('--public-url'))
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/runners`)).status, 403)
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/colours`, { method: 'POST', body: '{}' })).status, 403)
  assert.deepEqual(await cli('owner', 'setup', 'password', '--data-dir', dataDir), {
    code: 1,
    stdout: '',
    stderr: 'cronthing: this hub offers no sign-in, start cronthing serve with --public-url https://… or without --host\n',
  })
})

test('serve --no-runner leaves work pending', async () => {
  const dataDir = tempDir()
  const store = openStore(join(dataDir, 'cronthing.db'))
  const server = await serve(dataDir, '--no-runner')
  assert.equal(store.getRunner('local'), undefined)
  assert.ok(store.getLastTick())
  server.child.kill('SIGTERM')
  assert.equal(await server.exit, 0)
  store.close()
})

test('feed link prints a link once that serve answers until it is replaced or revoked', async () => {
  const dataDir = tempDir()
  const at = ['--data-dir', dataDir]
  await cli('add', jobFile(HELLO), ...at)
  const server = await serve(dataDir, '--no-runner')
  const link = async (publicUrl: string) => {
    const { output, exit } = start(['feed', 'link', publicUrl, ...at], { TZ: 'America/New_York' })
    assert.deepEqual([await exit, output.stderr], [0, ''])
    const lines = output.stdout.split('\n')
    const url = lines.at(-2)!
    const token = /\/feed\/([\w-]{43})\.ics\?tz=America%2FNew_York$/.exec(url)![1]!
    const status = async () => (await fetch(`${server.url}/feed/${token}.ics?tz=America%2FNew_York`)).status
    return { message: lines.slice(0, -2), url, token, status }
  }
  const warning = 'anyone with this address can see job names, ids and times, it is not shown again:'

  const first = await link('https://cron.example/prefix/')
  assert.deepEqual(first.message, ['linked the calendar feed', warning])
  assert.equal(first.url, `https://cron.example/prefix/feed/${first.token}.ics?tz=America%2FNew_York`)
  assert.equal(await first.status(), 200)

  const second = await link('https://cron.example:8443')
  assert.deepEqual(second.message, ['linked the calendar feed, the old address has stopped working', warning])
  assert.equal(second.url, `https://cron.example:8443/feed/${second.token}.ics?tz=America%2FNew_York`)
  assert.deepEqual([await first.status(), await second.status()], [404, 200])

  const files = readdirSync(dataDir).filter((name) => name.startsWith('cronthing.db'))
  for (const { token } of [first, second]) {
    for (const name of files) assert.equal(readFileSync(join(dataDir, name)).includes(token), false, name)
  }

  const zoneless = start(['feed', 'link', 'https://cron.example', ...at], { TZ: 'Mars/Olympus' })
  assert.deepEqual([await zoneless.exit, zoneless.output.stdout], [1, ''])
  assert.match(zoneless.output.stderr, /^cronthing: this computer's time zone is unknown, set TZ [^\n]+\n$/)
  assert.equal(await second.status(), 200)

  assert.deepEqual(await cli('feed', 'revoke', ...at), { code: 0, stdout: 'revoked the calendar feed link\n', stderr: '' })
  assert.equal(await second.status(), 404)
  assert.deepEqual(await cli('feed', 'revoke', ...at), { code: 1, stdout: '', stderr: 'cronthing: there is no calendar feed link\n' })
  server.child.kill('SIGTERM')
  assert.equal(await server.exit, 0)
  assert.equal(server.output.stdout.split('\n').length, 2)
  assert.equal(server.output.stderr, '')
})

test('version prints only the version', async () => {
  assert.deepEqual(await cli('version'), { code: 0, stdout: `${packageJson.version}\n`, stderr: '' })
})

test('errors are one line on stderr with exit code 1', async () => {
  const dataDir = tempDir()
  const at = ['--data-dir', dataDir]
  const observe = jobFile('id: seen\nname: Seen\nschedule: 0 3 * * *\nmode: observe\nplatform: cron\n')
  await cli('add', observe, ...at)
  await cli('add', jobFile(HELLO), ...at)
  const { port } = new URL((await serve(dataDir, '--no-runner')).url)
  const cases: [string[], RegExp][] = [
    [[], /usage: cronthing/],
    [['nope'], /usage: cronthing/],
    [['mcp'], /usage: cronthing </],
    [['agent'], /usage: cronthing agent revoke <id>/],
    [['agent', 'revoke'], /usage: cronthing agent revoke <id>/],
    [['serve', '--public-url', 'http://cron.example'], /the public URL must be https:\/\//],
    [['serve', '--public-url', 'https://cron.example/prefix'], /the public URL must be https:\/\/.* without a path/],
    [['add'], /usage: cronthing add <file.yaml>/],
    [['add', join(dataDir, 'none.yaml')], /ENOENT/],
    [['add', jobFile('a: b: c\n')], /line 1/],
    [['add', jobFile('name: X\nschedule: bad\nmode: trigger\n')], /schedule/],
    [['run', 'seen'], /seen is an observe job/],
    [['run', 'none'], /no job none/],
    [['logs', 'none'], /no job none/],
    [['logs', 'hello'], /no log for hello/],
    [['logs', 'hello', '--occurrence', '../../x'], /no log for hello/],
    [['feed'], /usage: cronthing feed <link\|revoke>/],
    [['feed', 'nope'], /usage: cronthing feed <link\|revoke>/],
    [['feed', 'link'], /usage: cronthing feed link <public-url>/],
    [['feed', 'link', 'http://cron.example'], /the public URL must be https:\/\//],
    [['feed', 'link', 'http://localhost:4270'], /the public URL must be https:\/\//],
    [['feed', 'link', 'cron.example'], /the public URL must be https:\/\//],
    [['feed', 'link', 'https://me:pw@cron.example'], /the public URL may not contain a username or password/],
    [['feed', 'revoke', 'x'], /usage: cronthing feed revoke/],
    [['feed', 'revoke'], /there is no calendar feed link/],
    [['owner'], /usage: cronthing owner <setup\|link>/],
    [['owner', 'link', 'x'], /usage: cronthing owner link/],
    [['serve', '--session-hours', '0'], /--session-hours must be a whole number from 1 to 720/],
    [['owner', 'setup'], /usage: cronthing owner setup <password\|passkey>/],
    [['owner', 'setup', 'pin'], /usage: cronthing owner setup <password\|passkey>/],
    [['list', '--wrong'], /--wrong/],
    [['serve', '--concurrency', 'x'], /--concurrency/],
    [['serve', '--port', '70000'], /--port/],
    [['serve', '--port', port], /EADDRINUSE/],
    [['serve', '--lease-ttl', '0'], /--lease-ttl must be a whole number from 1 to 120/],
    [['serve', '--tick', '60'], /--tick must be a whole number from 1 to 30/],
    [['version', 'x'], /usage: cronthing version/],
    [['update', 'x'], /usage: cronthing update/],
    [['update'], /git pull and npm ci --omit=dev/],
  ]
  const results = await Promise.all(cases.map(([args]) => cli(...args, ...(args.length ? at : []))))
  for (const [i, [args, expected]] of cases.entries()) {
    const { code, stdout, stderr } = results[i]!
    assert.equal(code, 1, args.join(' '))
    assert.equal(stdout, '')
    assert.match(stderr, expected)
    assert.match(stderr, /^cronthing: [^\n]+\n$/)
  }
  assert.equal(existsSync(join(dataDir, 'runs')), false)
})
