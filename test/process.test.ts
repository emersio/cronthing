import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runProcess } from '../src/adapters/process.ts'
import { alive, until } from './helpers.ts'

function context(cwd = tmpdir()) {
  const logged: string[] = []
  return { logged, cwd, env: {}, signal: new AbortController().signal, log: (chunk: string) => void logged.push(chunk) }
}

test('stdin reaches the child and stdout and stderr are logged', async () => {
  const ctx = context()
  const result = await runProcess(['sh', '-c', 'cat; echo oops >&2'], ctx, { stdin: 'hello\n' })
  assert.deepEqual(result, { exitCode: 0, stdout: 'hello\n' })
  assert.deepEqual(ctx.logged.sort(), ['hello\n', 'oops\n'])
})

test('a caller that takes stdout keeps it out of the log', async () => {
  const ctx = context()
  const chunks: string[] = []
  await runProcess(['sh', '-c', 'echo raw; echo oops >&2'], ctx, { onStdout: (chunk) => void chunks.push(chunk) })
  assert.equal(chunks.join(''), 'raw\n')
  assert.deepEqual(ctx.logged, ['oops\n'])
})

test('a character split across chunks is decoded whole', async () => {
  const ctx = context()
  const result = await runProcess(['sh', '-c', "printf '\\342'; sleep 0.1; printf '\\202\\254'"], ctx)
  assert.equal(result.stdout, '€')
  assert.equal(ctx.logged.join(''), '€')
})

test('a child that exits without reading stdin does not raise EPIPE', async () => {
  const result = await runProcess(['sh', '-c', 'exit 0'], context(), { stdin: 'x'.repeat(10_000_000) })
  assert.equal(result.exitCode, 0)
})

test('a missing binary or cwd has no exit code and is logged', async () => {
  for (const [command, cwd] of [
    ['cronthing-no-such-binary', tmpdir()],
    ['sh', join(tmpdir(), 'cronthing-no-such-directory')],
  ]) {
    const ctx = context(cwd)
    assert.deepEqual(await runProcess([command], ctx), { exitCode: null, stdout: '' })
    assert.match(ctx.logged.join(''), /ENOENT/)
  }
})

test('only the first 2,000 characters of stdout are retained and all of it is logged', async () => {
  const ctx = context()
  const result = await runProcess(['sh', '-c', "printf 'a%.0s' $(seq 1999); sleep 0.1; printf bc; sleep 0.1; echo tail"], ctx)
  assert.equal(result.stdout, `${'a'.repeat(1999)}b`)
  assert.equal(ctx.logged.join(''), `${'a'.repeat(1999)}bctail\n`)
})

for (const [owned, denies] of [
  ['the whole process group', (pid: number) => pid < 0],
  ['the first process', (pid: number) => pid > 0],
] as const) {
  test(`abort ends the run and says so when another user owns ${owned}`, async (t) => {
    const controller = new AbortController()
    const ctx = { ...context(), signal: controller.signal }
    const running = runProcess(['sh', '-c', 'echo $$; exec sleep 30'], ctx)
    const pid = Number(await until(() => ctx.logged[0]))
    const kill = process.kill.bind(process)
    try {
      t.mock.method(process, 'kill', (target: number, signal?: string) => {
        if (denies(target)) throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
        return kill(target, signal)
      })
      controller.abort()
      assert.deepEqual(await running, { exitCode: null, stdout: `${pid}\n` })
      assert.equal(ctx.logged.at(-1), 'the run could not be stopped: kill EPERM\n')
    } finally {
      try {
        kill(pid, 'SIGKILL')
      } catch {}
    }
  })
}

test('abort ends the run while a process outside the group holds the output open', async () => {
  const controller = new AbortController()
  let running!: ReturnType<typeof runProcess>
  const pid = await new Promise<number>((resolve) => {
    const ctx = { ...context(), signal: controller.signal, log: (chunk: string) => resolve(Number(chunk)) }
    const script = `
      const { spawn } = require('node:child_process')
      console.log(spawn('sleep', ['4'], { detached: true, stdio: 'inherit' }).pid)
    `
    running = runProcess([process.execPath, '-e', script], ctx)
  })
  try {
    controller.abort()
    assert.equal((await running).exitCode, null)
    assert.equal(await alive(pid), true)
  } finally {
    process.kill(pid, 'SIGKILL')
  }
})
