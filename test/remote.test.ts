import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { hubClient } from '../src/hub-client.ts'
import { runNow } from '../src/hub.ts'
import { ConflictError } from '../src/runner-api.ts'
import { logPath, openStore } from '../src/store.ts'
import { alive, cli, serve, shellJob, start, tempDir, until } from './helpers.ts'

async function pair(dataDir: string, name: string, ...args: string[]) {
  const { code, stdout } = await cli('runner', 'pair', name, ...args, '--data-dir', dataDir)
  assert.equal(code, 0)
  const [, id, token] = /^paired \S+ as (\S+), .*\nexport CRONTHING_RUNNER_TOKEN=(\S+)\n$/.exec(stdout)!
  return { id: id!, token: token! }
}

async function connect(url: string, token: string, ...args: string[]) {
  const runner = start(['runner', '--data-dir', join(tempDir(), 'runner'), ...args], {
    CRONTHING_HUB: url,
    CRONTHING_RUNNER_TOKEN: token,
  })
  await until(() => runner.output.stdout.includes('connected to'))
  return runner
}

async function loggedPid(path: string) {
  const pid = Number(
    await until(() => (existsSync(path) ? /^pid (\d+)$/m.exec(readFileSync(path, 'utf8'))?.[1] : undefined)),
  )
  after(async () => {
    if (await alive(pid)) process.kill(-pid, 'SIGKILL')
  })
  return pid
}

test('a killed runner loses its lease, another completes the retry and the late result is refused', async () => {
  const dataDir = tempDir()
  const store = openStore(join(dataDir, 'cronthing.db'))
  const { url } = await serve(dataDir, '--no-runner', '--lease-ttl', '1', '--tick', '1')
  const first = await pair(dataDir, 'first', '--labels', 'home,gpu')
  const second = await pair(dataDir, 'second')
  const prompt = 'if [ $CRONTHING_ATTEMPT = 1 ]; then echo pid $$; exec sleep 60; fi; echo retried'
  store.putJob(shellJob('job', { prompt, labels: ['home'], maxAttempts: 2 }), 'cli', new Date())
  const occurrence = runNow(store, 'job', new Date())

  const killed = await connect(url, first.token)
  const path = join(dataDir, logPath('job', occurrence))
  const pid = await loggedPid(path)
  const completing = await connect(url, second.token, '--labels', 'home')
  assert.equal(store.getLease('job', occurrence)!.runnerId, first.id)
  killed.child.kill('SIGKILL')
  await killed.exit

  const run = await until(() => store.getRun('job', occurrence))
  assert.deepEqual([run.status, run.attempt, run.runnerId, run.summary], ['ok', 2, second.id, 'retried\n'])
  assert.deepEqual(
    store.getLease('job', occurrence)!.attempts.map(({ runnerId, outcome }) => [runnerId, outcome]),
    [[first.id, 'expired'], [second.id, 'ok']],
  )
  const lease = { jobId: 'job', occurrence, attempt: 1 }
  const completion = { status: 'ok', adapterVersion: '1' } as const
  await assert.rejects(hubClient(url, first.token).complete(lease, completion), ConflictError)
  assert.deepEqual(store.getRun('job', occurrence), run)

  completing.child.kill('SIGTERM')
  assert.equal(await completing.exit, 0)
  assert.equal(completing.output.stderr, '')
  store.close()
})

test('serve and runner execute two runs at a time unless --concurrency says otherwise', async () => {
  const together = async (limit: number, kind: 'serve' | 'runner', ...args: string[]) => {
    const dataDir = tempDir()
    const store = openStore(join(dataDir, 'cronthing.db'))
    const hold = join(dataDir, 'hold')
    mkdirSync(hold)
    const queued = ['a', 'b', 'c', 'd'].map((id) => {
      store.putJob(shellJob(id, { prompt: `while [ -e ${hold} ]; do sleep 0.05; done` }), 'cli', new Date())
      return [id, runNow(store, id, new Date())] as const
    })
    const { url } = await serve(dataDir, ...(kind === 'serve' ? args : ['--no-runner']))
    if (kind === 'runner') await connect(url, (await pair(dataDir, 'box')).token, ...args)
    const active = () => store.listLeases(['leased', 'running']).length
    await until(() => active() >= limit)
    await sleep(300)
    assert.equal(active(), limit, [kind, ...args].join(' '))
    rmdirSync(hold)
    for (const [id, occurrence] of queued) await until(() => store.getRun(id, occurrence))
    store.close()
  }
  await Promise.all([
    together(2, 'serve'),
    together(3, 'serve', '--concurrency', '3'),
    together(2, 'runner'),
    together(3, 'runner', '--concurrency', '3'),
  ])
})

test('runners are listed with their state, and a revoked one cannot connect', async () => {
  const dataDir = tempDir()
  const at = ['--data-dir', dataDir]
  const { url } = await serve(dataDir, '--no-runner')
  const box = await pair(dataDir, 'box', '--labels', 'home, gpu')
  const idle = await pair(dataDir, 'idle')
  const runner = await connect(url, box.token)
  const rows = async () => (await cli('runners', ...at)).stdout.trimEnd().split('\n').map((line) => line.split('\t'))
  const [first, second] = await rows()
  assert.match(first![4]!, /^\d{4}-\S+Z$/)
  assert.match(first![3]!, /^shell posix\b/)
  assert.deepEqual(first!.toSpliced(3, 2), [box.id, 'box', 'home,gpu', 'connected'])
  assert.deepEqual(second, [idle.id, 'idle', '-', '-', 'never', 'disconnected'])

  assert.deepEqual(await cli('runner', 'revoke', idle.id, ...at), { code: 0, stdout: `revoked ${idle.id}\n`, stderr: '' })
  const refused = start(['runner', '--hub', url, ...at], { CRONTHING_RUNNER_TOKEN: idle.token })
  assert.equal(await refused.exit, 1)
  assert.match(refused.output.stderr, /^cronthing: [^\n]*refused the runner token[^\n]*\n$/)
  assert.equal((await rows())[1]![5], 'revoked')
  runner.child.kill('SIGTERM')
  assert.equal(await runner.exit, 0)
})

test('revoking a runner in the middle of a run kills the run and ends the runner', async () => {
  const dataDir = tempDir()
  const store = openStore(join(dataDir, 'cronthing.db'))
  const { url } = await serve(dataDir, '--no-runner', '--lease-ttl', '1', '--tick', '1')
  const box = await pair(dataDir, 'box')
  store.putJob(shellJob('job', { prompt: 'echo pid $$; exec sleep 60' }), 'cli', new Date())
  const path = join(dataDir, logPath('job', runNow(store, 'job', new Date())))
  const runner = await connect(url, box.token)
  const pid = await loggedPid(path)
  store.revokeRunner(box.id, new Date())
  assert.equal(await runner.exit, 1)
  assert.match(runner.output.stderr, /\ncronthing: the hub at \S+ refused the runner token\n$/)
  assert.equal(await alive(pid), false)
  store.close()
})

test('runner errors are one line and name both ways to give a missing value', async () => {
  const at = ['--data-dir', tempDir()]
  const local = ['runner', '--hub', 'http://127.0.0.1:1']
  const cases: [string[], RegExp][] = [
    [['runner'], /--hub .*CRONTHING_HUB/],
    [local, /CRONTHING_RUNNER_TOKEN .*--token/],
    [['runner', '--hub', 'http://hub.example', '--token', 'x'], /https/],
    [[...local, '--token', 'x', '--concurrency', '0'], /--concurrency/],
    [['runner', 'nope'], /usage: cronthing runner .*CRONTHING_RUNNER_TOKEN/],
    [['runner', 'pair'], /usage: cronthing runner pair <name>/],
    [['runner', 'revoke'], /usage: cronthing runner revoke <id>/],
    [['runner', 'revoke', 'none'], /no active runner none/],
    [['runner', 'revoke', 'local'], /serve --no-runner/],
  ]
  const results = await Promise.all(cases.map(([args]) => cli(...args, ...at)))
  for (const [i, [args, expected]] of cases.entries()) {
    const { code, stdout, stderr } = results[i]!
    assert.deepEqual([code, stdout], [1, ''], args.join(' '))
    assert.match(stderr, expected)
    assert.match(stderr, /^cronthing: [^\n]+\n$/)
  }
})

test('a runner whose hub is down says so and stops on a signal', async () => {
  const runner = start(['runner', '--hub', 'http://127.0.0.1:1', '--data-dir', tempDir()], { CRONTHING_RUNNER_TOKEN: 'x' })
  await until(() => runner.output.stderr)
  assert.match(runner.output.stderr, /^cannot reach the hub at http:\/\/127\.0\.0\.1:1\/: .*, retrying\n$/)
  runner.child.kill('SIGTERM')
  await runner.exit
})
