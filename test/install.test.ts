import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { tempDir } from './helpers.ts'

const NAME = `cronthing-${process.platform === 'darwin' ? 'darwin' : 'linux'}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`
const binary = (version: string) => `#!/bin/sh\n[ "$1" = version ] && echo ${version}\n`
const sums = (listed: string, name = NAME) => `${createHash('sha256').update(listed).digest('hex')}  ${name}\n`
const build = (content: string) => ({ [NAME]: content, SHA256SUMS: sums(content) })
const installed = (home: string) => join(home, '.local/bin/cronthing')
const versionOf = (home: string) => execFileSync(installed(home), ['version'], { encoding: 'utf8' })

async function release(files: Record<string, string>, held?: string) {
  const requests: string[] = []
  let reached = () => {}
  const holding = new Promise<void>((resolve) => (reached = resolve))
  const server = createServer((request, response) => {
    const name = request.url!.replace('/latest/download/', '')
    requests.push(name)
    if (name === held) {
      response.flushHeaders()
      reached()
    } else if (files[name] === undefined) response.writeHead(404).end()
    else response.end(files[name])
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  after(() => {
    server.close()
    server.closeAllConnections()
  })
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, holding }
}

function start(home: string, releases: string, { path = process.env.PATH!, cut = false, detached = false } = {}) {
  const script = readFileSync(join(import.meta.dirname, '../scripts/install.sh'), 'utf8')
  const child = spawn('sh', ['-s'], { detached, env: { PATH: path, HOME: home, CRONTHING_RELEASES: releases } })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (chunk) => (output += chunk))
  child.stdin.end(cut ? script.trimEnd().split('\n').slice(0, -1).join('\n') + '\n' : script)
  const ended = once(child, 'close').then(([code]) => ({ code: code as number | null, output }))
  return { child, ended }
}

const install = (...args: Parameters<typeof start>) => start(...args).ended

async function withVersion1() {
  const home = tempDir()
  assert.equal((await install(home, (await release(build(binary('1.0.0')))).url)).code, 0)
  return home
}

test('a first install puts Cronthing in ~/.local/bin', async () => {
  const home = tempDir()
  const { code, output } = await install(home, (await release(build(binary('1.0.0')))).url)
  assert.equal(code, 0, output)
  assert.equal(versionOf(home), '1.0.0\n')
  assert.deepEqual(readdirSync(join(home, '.local/bin')), ['cronthing'])
  assert.match(output, /installed Cronthing 1\.0\.0/)
  assert.doesNotMatch(output, /restart/)
})

test('an update replaces the file and asks for a restart', async () => {
  const home = await withVersion1()
  const { code, output } = await install(home, (await release(build(binary('2.0.0')))).url)
  assert.equal(code, 0, output)
  assert.equal(versionOf(home), '2.0.0\n')
  assert.match(output, /restart cronthing serve/)
})

test('the newest version is not downloaded again', async () => {
  const home = tempDir()
  const { url, requests } = await release(build(binary('1.0.0')))
  await install(home, url)
  const { code, output } = await install(home, url)
  assert.equal(code, 0, output)
  assert.match(output, /Cronthing 1\.0\.0 is already the newest version/)
  assert.deepEqual(requests, ['SHA256SUMS', NAME, 'SHA256SUMS'])
})

test('a damaged download changes nothing', async () => {
  const home = await withVersion1()
  const { url } = await release({ [NAME]: binary('2.0.0'), SHA256SUMS: sums('another file') })
  const { code, output } = await install(home, url)
  assert.equal(code, 1, output)
  assert.match(output, /the download is damaged/)
  assert.equal(versionOf(home), '1.0.0\n')
  assert.deepEqual(readdirSync(join(home, '.local/bin')), ['cronthing'])
})

test('a build that does not run here changes nothing', async () => {
  const home = await withVersion1()
  const { code, output } = await install(home, (await release(build('#!/bin/sh\nexit 126\n'))).url)
  assert.equal(code, 1, output)
  assert.match(output, /does not run on this system/)
  assert.equal(versionOf(home), '1.0.0\n')
})

test('a missing build changes nothing', async () => {
  const home = await withVersion1()
  const { code, output } = await install(home, (await release({ SHA256SUMS: sums('x', 'cronthing-plan9-x64') })).url)
  assert.equal(code, 1, output)
  assert.match(output, /the newest release has no cronthing-/)
  assert.equal(versionOf(home), '1.0.0\n')
})

test('a failed download changes nothing', async () => {
  const home = await withVersion1()
  const releases: Record<string, string>[] = [{}, { SHA256SUMS: sums(binary('2.0.0')) }]
  for (const files of releases) {
    const { code, output } = await install(home, (await release(files)).url)
    assert.notEqual(code, 0, output)
    assert.equal(versionOf(home), '1.0.0\n')
    assert.deepEqual(readdirSync(join(home, '.local/bin')), ['cronthing'])
  }
})

test('a hangup during the download leaves no folder behind', async () => {
  const home = tempDir()
  const { url, holding } = await release(build(binary('1.0.0')), NAME)
  const { child, ended } = start(home, url, { detached: true })
  await holding
  process.kill(-child.pid!, 'SIGHUP')
  assert.equal((await ended).code, 129)
  assert.deepEqual(readdirSync(join(home, '.local/bin')), [])
})

test('a link left by npm is replaced, not its target', async () => {
  const home = tempDir()
  const target = join(tempDir(), 'cli.ts')
  writeFileSync(target, 'the repository file\n')
  mkdirSync(join(home, '.local/bin'), { recursive: true })
  symlinkSync(target, installed(home))
  const { code, output } = await install(home, (await release(build(binary('1.0.0')))).url)
  assert.equal(code, 0, output)
  assert.equal(readFileSync(target, 'utf8'), 'the repository file\n')
  assert.equal(lstatSync(installed(home)).isFile(), true)
  assert.equal(versionOf(home), '1.0.0\n')
})

test('another system is refused', async () => {
  const { url, requests } = await release(build(binary('1.0.0')))
  const refused = async (system: string, machine: string) => {
    const home = tempDir()
    const bin = tempDir()
    writeFileSync(join(bin, 'uname'), `#!/bin/sh\ncase $1 in -s) echo ${system} ;; -m) echo ${machine} ;; esac\n`)
    chmodSync(join(bin, 'uname'), 0o755)
    const { code, output } = await install(home, url, { path: `${bin}:${process.env.PATH}` })
    assert.equal(code, 1, output)
    assert.equal(existsSync(join(home, '.local')), false)
    return output
  }
  assert.match(await refused('MINGW64_NT-10.0-26100', 'x86_64'), /Cronthing runs on Linux, macOS and WSL/)
  assert.match(await refused('Linux', 'riscv64'), /there is no build for riscv64/)
  assert.deepEqual(requests, [])
})

test('an installer cut off midway does nothing', async () => {
  const home = tempDir()
  const { url, requests } = await release(build(binary('1.0.0')))
  const { code, output } = await install(home, url, { cut: true })
  assert.deepEqual([code, output], [0, ''])
  assert.equal(existsSync(join(home, '.local')), false)
  assert.deepEqual(requests, [])
})

test('a folder that is not on PATH is named', async () => {
  const { url } = await release(build(binary('1.0.0')))
  const away = tempDir()
  assert.match((await install(away, url)).output, new RegExp(`put ${away}/\\.local/bin first on your PATH`))
  const first = tempDir()
  const { code, output } = await install(first, url, { path: `${first}/.local/bin:${process.env.PATH}` })
  assert.equal(code, 0, output)
  assert.doesNotMatch(output, /first on your PATH/)
})

test('an older Cronthing first on PATH is named', async () => {
  const home = tempDir()
  const older = tempDir()
  writeFileSync(join(older, 'cronthing'), binary('0.1.0'))
  chmodSync(join(older, 'cronthing'), 0o755)
  const { url } = await release(build(binary('1.0.0')))
  const { code, output } = await install(home, url, { path: `${older}:${home}/.local/bin:${process.env.PATH}` })
  assert.equal(code, 0, output)
  assert.match(output, new RegExp(`put ${home}/\\.local/bin first on your PATH`))
})
