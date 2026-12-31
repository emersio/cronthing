import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { detectAdapters } from '../src/adapters/index.ts'
import { shell } from '../src/adapters/shell.ts'
import type { RunContext } from '../src/adapters/types.ts'
import { parseSpec } from '../src/spec.ts'
import { alive } from './helpers.ts'

const job = (prompt: string) =>
  parseSpec({ name: 'Shell', schedule: '* * * * *', mode: 'trigger', run: { adapter: 'shell', prompt } })

function context(extra: Partial<RunContext> = {}): RunContext {
  return {
    occurrence: '2026-01-01T00:00:00.000Z',
    attempt: 1,
    cwd: tmpdir(),
    env: {},
    signal: new AbortController().signal,
    log: () => {},
    ...extra,
  }
}

async function abortAfterPid(prompt: string) {
  const controller = new AbortController()
  let running!: ReturnType<typeof shell.run>
  const pid = await new Promise<number>((resolve) => {
    running = shell.run(job(prompt), context({ signal: controller.signal, log: (chunk) => resolve(Number(chunk)) }))
  })
  await sleep(50)
  assert.equal(await alive(pid), true)
  controller.abort()
  const result = await running
  for (let i = 0; i < 50 && (await alive(pid)); i++) await sleep(10)
  assert.equal(await alive(pid), false)
  return result
}

test('a command that succeeds is ok', async () => {
  assert.deepEqual(await shell.run(job('echo ok'), context()), { status: 'ok', summary: 'ok\n', exitCode: 0 })
})

test('a command that fails carries its exit code', async () => {
  assert.deepEqual(await shell.run(job('exit 3'), context()), { status: 'failed', summary: '', exitCode: 3 })
})

test('the summary is the first 2,000 characters of stdout', async () => {
  const result = await shell.run(job("echo err >&2; printf 'a%.0s' $(seq 2000); echo tail"), context())
  assert.equal(result.summary, 'a'.repeat(2000))
})

test('the command runs in the run directory', async () => {
  assert.equal((await shell.run(job('pwd'), context({ cwd: '/' }))).summary, '/\n')
})

test('the child sees ctx.env but no CRONTHING variable of the runner', async () => {
  process.env.CRONTHING_RUNNER_TOKEN = 'runner-token'
  try {
    const result = await shell.run(
      job('echo "[$CRONTHING_RUNNER_TOKEN][$CRONTHING_JOB_ID][$TOKEN][${PATH:+path}]"'),
      context({ env: { CRONTHING_JOB_ID: 'shell', TOKEN: 'secret' } }),
    )
    assert.equal(result.summary, '[][shell][secret][path]\n')
  } finally {
    delete process.env.CRONTHING_RUNNER_TOKEN
  }
})

test('abort kills the shell together with its background child', async () => {
  const result = await abortAfterPid('sleep 30 & echo $!; wait')
  assert.equal(result.status, 'failed')
  assert.equal(result.exitCode, undefined)
})

test('abort kills a child that holds stdout open after the shell has exited', async () => {
  assert.equal((await abortAfterPid('sleep 30 & echo $!')).status, 'failed')
})

test('a run that is already aborted starts nothing', async () => {
  const logged: string[] = []
  const result = await shell.run(job('echo ran'), context({ signal: AbortSignal.abort(), log: (c) => void logged.push(c) }))
  assert.equal(result.status, 'failed')
  assert.deepEqual(logged, [])
})

test('a run directory that does not exist fails the run', async () => {
  const result = await shell.run(job('echo ok'), context({ cwd: '/cronthing-no-such-directory' }))
  assert.deepEqual(result, { status: 'failed', summary: '', exitCode: undefined })
})

test('detection lists the installed adapters with their versions', async () => {
  const absent = { ...shell, id: 'codex', detect: async () => null }
  assert.deepEqual(await detectAdapters([absent, shell]), [{ id: 'shell', version: 'posix' }])
})
