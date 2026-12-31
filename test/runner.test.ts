import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import packageJson from '../package.json' with { type: 'json' }
import { shell } from '../src/adapters/shell.ts'
import type { Adapter, RunContext, RunResult } from '../src/adapters/types.ts'
import { runnerApi } from '../src/hub.ts'
import { ConflictError } from '../src/runner-api.ts'
import type { Completion, RunnerApi } from '../src/runner-api.ts'
import { startRunner } from '../src/runner.ts'
import { tick } from '../src/scheduler.ts'
import { specHash } from '../src/spec.ts'
import type { JobSpec } from '../src/spec.ts'
import { openStore } from '../src/store.ts'
import { alive, shellJob, tempDir, until } from './helpers.ts'

const OCCURRENCE = '2026-01-01T00:00:00.000Z'
const LATER = '2026-01-02T00:00:00.000Z'
const LOG = 'logs/job/2026-01-01T00-00-00.000Z.log'

const fake = (run: Adapter['run']): Adapter => ({ id: 'shell', detect: async () => ({ version: '7' }), run })

const untilAborted = (ctx: RunContext) =>
  new Promise<RunResult>((resolve) => ctx.signal.addEventListener('abort', () => resolve({ status: 'failed' })))

const held = (ctx: RunContext, keep: (release: () => void) => void) =>
  Promise.race([untilAborted(ctx), new Promise<void>(keep)])

async function start(
  t: TestContext,
  jobs: [JobSpec, ...string[]][],
  {
    adapter = shell,
    concurrency,
    dataDir = tempDir(),
    leaseTtlMs = 60_000,
    clock = () => new Date(),
    sweepMs,
    wrap = (api) => api,
  }: {
    adapter?: Adapter
    concurrency?: number
    dataDir?: string
    leaseTtlMs?: number
    clock?: () => Date
    sweepMs?: number
    wrap?: (api: RunnerApi) => RunnerApi
  } = {},
) {
  const store = openStore(join(dataDir, 'cronthing.db'))
  store.addRunner('local', 'local')
  for (const [job, ...occurrences] of jobs) {
    store.putJob(job, 'cli', new Date())
    for (const occurrence of occurrences) store.createLease(job.id, occurrence, 'schedule', specHash(job))
  }
  const api = runnerApi(store, 'local', { dataDir, clock, leaseTtlMs, pollMs: 10 })
  const runner = await startRunner({
    api: wrap(api),
    adapters: [adapter],
    labels: ['local'],
    concurrency,
    dataDir,
    retryMs: 20,
    sweepMs,
  })
  const finished = (id = 'job', occurrence = OCCURRENCE) => until(() => store.getRun(id, occurrence))
  t.after(async () => {
    await runner.stop()
    store.close()
  })
  return { store, dataDir, runner, finished }
}

test('a shell job runs to ok in its own directory with versions and log', async (t) => {
  const { store, dataDir, finished } = await start(t, [[shellJob('job', { prompt: 'pwd; echo err >&2' }), OCCURRENCE]])
  const run = await finished()
  const cwd = join(realpathSync(dataDir), 'runs/job/2026-01-01T00-00-00.000Z-1')
  assert.deepEqual(
    [run.status, run.reason, run.summary, run.exitCode, run.runnerId, run.adapterVersion, run.agentVersion],
    ['ok', null, `${cwd}\n`, 0, 'local', packageJson.version, 'posix'],
  )
  assert.equal(run.specHash, store.getJob('job')!.hash)
  const log = readFileSync(join(dataDir, run.logPath!), 'utf8')
  assert.match(log, /^--- attempt 1 on local at .+ ---\n/)
  assert.ok(log.includes(`${cwd}\n`) && log.includes('err\n'))
  assert.equal(statSync(join(dataDir, 'runs')).mode & 0o777, 0o700)
})

test('no more than two runs are active by default, and one per job', async (t) => {
  const active: string[] = []
  const seen: string[][] = []
  const releases: (() => void)[] = []
  const adapter = fake(async (job, ctx) => {
    active.push(job.id)
    seen.push([...active])
    await held(ctx, (release) => releases.push(release))
    active.splice(active.indexOf(job.id), 1)
    return { status: 'ok' }
  })
  const { finished } = await start(
    t,
    [
      [shellJob('a'), OCCURRENCE, LATER],
      [shellJob('b'), OCCURRENCE],
      [shellJob('c'), OCCURRENCE],
    ],
    { adapter },
  )
  await until(() => releases.length === 2)
  await sleep(50)
  assert.deepEqual(active.toSorted(), ['a', 'b'])
  for (let released = 0; released < 4; released++) (await until(() => releases.shift()))()
  await finished('a', LATER)
  await finished('c')
  assert.equal(seen.length, 4)
  assert.ok(seen.every((ids) => ids.length <= 2 && new Set(ids).size === ids.length))
})

test('two occurrences of one job never overlap although a slot is free', async (t) => {
  let release = () => {}
  let started = 0
  const adapter = fake(async (_, ctx) => {
    started++
    await held(ctx, (resolve) => (release = resolve))
    return { status: 'ok' }
  })
  const { finished } = await start(t, [[shellJob('job'), OCCURRENCE, LATER]], { adapter })
  await until(() => started === 1)
  await sleep(50)
  assert.equal(started, 1)
  release()
  await until(() => started === 2)
  release()
  await finished('job', LATER)
})

test('a run gets its secrets and the CRONTHING variables', async (t) => {
  const dataDir = tempDir()
  writeFileSync(join(dataDir, 'secrets.env'), 'TOKEN="a b"\nOTHER=x\n', { mode: 0o600 })
  let env: Record<string, string> = {}
  const adapter = fake(async (_, ctx) => {
    env = ctx.env
    return { status: 'ok' }
  })
  const { finished } = await start(t, [[shellJob('job', { secrets: ['TOKEN'] }), OCCURRENCE]], { adapter, dataDir })
  await finished()
  assert.deepEqual(env, {
    TOKEN: 'a b',
    CRONTHING_JOB_ID: 'job',
    CRONTHING_OCCURRENCE: OCCURRENCE,
    CRONTHING_ATTEMPT: '1',
  })
})

for (const [name, file, mode, reason] of [
  ['a missing secret', 'OTHER=x\n', 0o600, /^secrets\.env does not set TOKEN$/],
  ['a missing secrets file', undefined, 0o600, /^secrets\.env does not set TOKEN$/],
  ['a readable secrets file', 'TOKEN=x\n', 0o640, /^secrets\.env must be private to its owner/],
] as const) {
  test(`${name} fails the run before it starts`, async (t) => {
    const dataDir = tempDir()
    if (file) {
      writeFileSync(join(dataDir, 'secrets.env'), file)
      chmodSync(join(dataDir, 'secrets.env'), mode)
    }
    let started = false
    const adapter = fake(async () => {
      started = true
      return { status: 'ok' }
    })
    const { finished } = await start(t, [[shellJob('job', { secrets: ['TOKEN'] }), OCCURRENCE]], { adapter, dataDir })
    const run = await finished()
    assert.equal(run.status, 'failed')
    assert.match(run.reason!, reason)
    assert.equal(started, false)
  })
}

test('run.cwd replaces the run directory and expands the home directory', async (t) => {
  const home = process.env.HOME
  process.env.HOME = tempDir()
  t.after(() => (process.env.HOME = home))
  mkdirSync(join(homedir(), 'agents'))
  let cwd = ''
  const adapter = fake(async (_, ctx) => {
    cwd = ctx.cwd
    return { status: 'ok' }
  })
  const { dataDir, finished } = await start(t, [[shellJob('job', { cwd: '~/agents' }), OCCURRENCE]], { adapter })
  await finished()
  assert.equal(cwd, join(homedir(), 'agents'))
  assert.equal(existsSync(join(dataDir, 'runs/job')), false)
})

test('a working directory that is missing or a file fails the run with a reason', async (t) => {
  const dataDir = tempDir()
  const file = join(dataDir, 'file')
  writeFileSync(file, '')
  for (const cwd of [join(dataDir, 'missing'), file]) {
    const { finished } = await start(t, [[shellJob(cwd === file ? 'file' : 'missing', { cwd }), OCCURRENCE]], { dataDir })
    const run = await finished(cwd === file ? 'file' : 'missing')
    assert.deepEqual([run.status, run.reason], ['failed', `the directory ${cwd} does not exist on this runner`])
  }
})

function agedDirectory(dataDir: string, name: string, days: number): string {
  const dir = join(dataDir, 'runs/other', name)
  mkdirSync(dir, { recursive: true })
  mkdirSync(join(dir, 'nested/empty'), { recursive: true })
  writeFileSync(join(dir, 'nested/file'), '')
  symlinkSync(dataDir, join(dir, 'link'))
  const time = Date.now() / 1000 - days * 86_400
  utimesSync(dir, time, time)
  return dir
}

test('run directories older than 7 days are removed when a run starts', async (t) => {
  const dataDir = tempDir()
  const recent = agedDirectory(dataDir, 'recent', 6.9)
  const old = agedDirectory(dataDir, 'old', 7.1)
  const { finished } = await start(t, [[shellJob('job'), OCCURRENCE]], { dataDir })
  await finished()
  await until(() => !existsSync(old))
  assert.equal(existsSync(join(recent, 'nested/file')), true)
})

function holdSweeps(t: TestContext) {
  const readdir = fsPromises.readdir
  const sweeps: (() => void)[] = []
  t.mock.method(fsPromises, 'readdir', async (...args: Parameters<typeof readdir>) => {
    if (String(args[0]).endsWith('runs')) await new Promise<void>((release) => sweeps.push(release))
    return readdir(...args)
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  return sweeps
}

test('runs do not wait for a slow clean-up, and it never overlaps itself', async (t) => {
  const sweeps = holdSweeps(t)
  const { store, finished } = await start(t, [[shellJob('job'), OCCURRENCE, LATER]], { sweepMs: 0 })
  await finished()
  await finished('job', LATER)
  assert.equal(sweeps.length, 1)
  sweeps[0]!()
  await sleep(50)
  const third = '2026-01-03T00:00:00.000Z'
  store.createLease('job', third, 'schedule', 'hash')
  await finished('job', third)
  assert.equal(sweeps.length, 2)
  sweeps[1]!()
})

test('old run directories are looked for once an hour', async (t) => {
  const sweeps = holdSweeps(t)
  const { store, finished } = await start(t, [[shellJob('job'), OCCURRENCE]])
  await finished()
  sweeps[0]!()
  await sleep(50)
  store.createLease('job', LATER, 'schedule', 'hash')
  await finished('job', LATER)
  assert.equal(sweeps.length, 1)
})

test('stopping does not wait for the clean-up and ends it', async (t) => {
  const sweeps = holdSweeps(t)
  const dataDir = tempDir()
  const old = agedDirectory(dataDir, 'old', 7.1)
  const { runner, finished } = await start(t, [[shellJob('job'), OCCURRENCE]], { dataDir })
  await finished()
  await runner.stop()
  sweeps[0]!()
  await sleep(50)
  assert.equal(existsSync(old), true)
})

test('a timeout kills the run and says so', async (t) => {
  const job = shellJob('job', { prompt: 'echo $$; exec sleep 30' })
  job.run!.timeoutMs = 500
  const { finished } = await start(t, [[job, OCCURRENCE]])
  const run = await finished()
  assert.deepEqual([run.status, run.reason], ['failed', 'timed out after 0.5 s'])
  assert.match(run.summary!, /^\d+\n$/)
  await until(async () => !(await alive(Number(run.summary))))
})

for (const ending of ['timeout', 'stop'] as const) {
  test(`a ${ending} interrupts an adapter that hangs while it is detected`, async (t) => {
    let detections = 0
    const detect: Adapter['detect'] = () => (detections++ ? new Promise(() => {}) : Promise.resolve({ version: '1' }))
    const job = shellJob('job')
    if (ending === 'timeout') job.run!.timeoutMs = 50
    const { store, runner } = await start(t, [[job, OCCURRENCE]], { adapter: { ...shell, detect } })
    await until(() => detections === 2)
    if (ending === 'stop') await runner.stop()
    const run = await until(() => store.getRun('job', OCCURRENCE), 2_000)
    assert.equal(run.reason, ending === 'stop' ? 'runner stopped' : 'timed out after 0.05 s')
  })
}

test('a stray file among the run directories is reported and fails nothing', async (t) => {
  const logged = t.mock.method(console, 'error', () => {})
  const dataDir = tempDir()
  mkdirSync(join(dataDir, 'runs'))
  writeFileSync(join(dataDir, 'runs/.DS_Store'), '')
  const { finished } = await start(t, [[shellJob('job'), OCCURRENCE]], { dataDir })
  assert.equal((await finished()).status, 'ok')
  await until(() => logged.mock.callCount() > 0)
  assert.equal(logged.mock.callCount(), 1)
  assert.match(String(logged.mock.calls[0]!.arguments[0]), /ENOTDIR/)
})

test('a failing job is retried up to maxAttempts', async (t) => {
  const { store, dataDir, finished } = await start(t, [
    [shellJob('job', { prompt: 'echo try $CRONTHING_ATTEMPT; exit 3', maxAttempts: 3 }), OCCURRENCE],
  ])
  const run = await finished()
  assert.deepEqual([run.status, run.attempt, run.exitCode], ['failed', 3, 3])
  assert.deepEqual(store.getLease('job', OCCURRENCE)!.attempts.map((attempt) => attempt.outcome), ['failed', 'failed', 'failed'])
  assert.deepEqual(readFileSync(join(dataDir, LOG), 'utf8').match(/^try \d$/gm), ['try 1', 'try 2', 'try 3'])
})

test('an adapter that rejects or has gone missing fails the run with a reason', async (t) => {
  const rejecting = await start(t, [[shellJob('job'), OCCURRENCE]], {
    adapter: fake(async () => {
      throw new Error('spawn E2BIG')
    }),
  })
  assert.equal((await rejecting.finished()).reason, 'spawn E2BIG')

  let detections = 0
  const vanished = await start(t, [[shellJob('job'), OCCURRENCE]], {
    adapter: { ...shell, detect: async () => (detections++ ? null : { version: '1' }) },
  })
  const run = await vanished.finished()
  assert.deepEqual([run.status, run.reason, run.agentVersion], ['failed', 'shell is not installed on this runner', null])
})

test('a heartbeat conflict aborts the run and reports nothing', async (t) => {
  let aborted = false
  let completed = 0
  let beats = 0
  const { runner } = await start(t, [[shellJob('job'), OCCURRENCE]], {
    adapter: fake(async (_, ctx) => {
      await untilAborted(ctx)
      aborted = true
      return { status: 'failed' }
    }),
    leaseTtlMs: 90,
    wrap: (api) => ({
      ...api,
      async heartbeat(lease) {
        if (++beats > 2) throw new ConflictError('gone')
        return api.heartbeat(lease)
      },
      async complete() {
        completed++
      },
    }),
  })
  await until(() => aborted)
  await runner.stop()
  assert.equal(completed, 0)
})

test('a run is aborted once no heartbeat has reached the hub for a whole lease', async (t) => {
  let abortedAfter = 0
  await start(t, [[shellJob('job'), OCCURRENCE]], {
    adapter: fake(async (_, ctx) => {
      const started = performance.now()
      await untilAborted(ctx)
      abortedAfter = performance.now() - started
      return { status: 'failed' }
    }),
    leaseTtlMs: 150,
    wrap: (api) => ({
      ...api,
      heartbeat: async () => {
        throw new Error('network down')
      },
    }),
  })
  await until(() => abortedAfter)
  assert.ok(abortedAfter >= 100, String(abortedAfter))
})

test('a heartbeat that never settles loses the lease when it expires', async (t) => {
  let abortedAfter = 0
  let completed = 0
  const { runner } = await start(t, [[shellJob('job'), OCCURRENCE]], {
    adapter: fake(async (_, ctx) => {
      const started = performance.now()
      await untilAborted(ctx)
      abortedAfter = performance.now() - started
      return { status: 'failed' }
    }),
    leaseTtlMs: 150,
    wrap: (api) => ({
      ...api,
      heartbeat: () => new Promise(() => {}),
      async complete() {
        completed++
      },
    }),
  })
  await until(() => abortedAfter, 2_000)
  assert.ok(abortedAfter >= 100, String(abortedAfter))
  await runner.stop()
  assert.equal(completed, 0)
})

test('a job claimed again after a clock jump starts only once its old run has ended', async (t) => {
  let jump = 0
  const clock = () => new Date(Date.now() + jump)
  const events: string[] = []
  const { store, finished } = await start(t, [[shellJob('job', { maxAttempts: 2 }), OCCURRENCE]], {
    adapter: fake(async (_, ctx) => {
      events.push(`start ${ctx.attempt}`)
      if (ctx.attempt === 1) {
        await untilAborted(ctx)
        await sleep(50)
      }
      events.push(`end ${ctx.attempt}`)
      return { status: 'ok' }
    }),
    leaseTtlMs: 3_000,
    clock,
  })
  await until(() => events.length === 1)
  jump = 600_000
  tick(store, clock())
  const run = await finished()
  assert.deepEqual(events, ['start 1', 'end 1', 'start 2', 'end 2'])
  assert.deepEqual([run.status, run.attempt], ['ok', 2])
  assert.deepEqual(store.getLease('job', OCCURRENCE)!.attempts.map((attempt) => attempt.outcome), ['expired', 'ok'])
})

test('a run survives one heartbeat that goes unanswered for a whole interval', async (t) => {
  let beats = 0
  const { finished } = await start(t, [[shellJob('job'), OCCURRENCE]], {
    adapter: fake(async (_, ctx) => {
      await Promise.race([untilAborted(ctx), until(() => beats >= 5)])
      return { status: 'ok' }
    }),
    leaseTtlMs: 900,
    wrap: (api) => ({
      ...api,
      async heartbeat(lease) {
        if (++beats === 2) {
          await sleep(300)
          throw new Error('timed out')
        }
        return api.heartbeat(lease)
      },
    }),
  })
  const run = await finished()
  assert.deepEqual([run.status, run.reason], ['ok', null])
})

test('heartbeats keep a run alive past its first expiry', async (t) => {
  const { store, finished } = await start(t, [[shellJob('job', { prompt: 'sleep 1' }), OCCURRENCE]], { leaseTtlMs: 500 })
  await until(() => store.getLease('job', OCCURRENCE)!.state === 'running')
  assert.equal((await finished()).status, 'ok')
})

test('output and result survive a network failure at the end of a run', async (t) => {
  let failures = 3
  const flaky = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => async (...args: A) => {
    if (failures > 0 && failures--) throw new Error('network down')
    return call(...args)
  }
  const { dataDir, finished } = await start(t, [[shellJob('job', { prompt: 'echo kept' }), OCCURRENCE]], {
    wrap: (api) => ({ ...api, log: flaky(api.log), complete: flaky(api.complete) }),
  })
  assert.equal((await finished()).status, 'ok')
  assert.equal(failures, 0)
  assert.match(readFileSync(join(dataDir, LOG), 'utf8'), /---\nkept\n$/)
})

test('failing log calls do not pile up, and lost output is reported once', async (t) => {
  const logged = t.mock.method(console, 'error', () => {})
  let sends = 0
  const { finished } = await start(t, [[shellJob('job'), OCCURRENCE]], {
    adapter: fake(async (_, ctx) => {
      for (let i = 0; i < 100; i++) ctx.log('line\n')
      return { status: 'ok' }
    }),
    wrap: (api) => ({
      ...api,
      log: async () => {
        sends++
        await sleep(10)
        throw new Error('disk full')
      },
    }),
  })
  assert.equal((await finished()).status, 'ok')
  assert.ok(sends <= 2, String(sends))
  await until(() => logged.mock.callCount() > 0)
  assert.equal(logged.mock.callCount(), 1)
  assert.match(String(logged.mock.calls[0]!.arguments[0]), /500 characters .* job at .*: disk full/)
})

test('a log call that never settles holds the run no longer than its lease', async (t) => {
  t.mock.method(console, 'error', () => {})
  let ended = false
  const { runner } = await start(t, [[shellJob('job'), OCCURRENCE]], {
    adapter: fake(async (_, ctx) => {
      ctx.log('line\n')
      ended = true
      return { status: 'ok' }
    }),
    leaseTtlMs: 150,
    wrap: (api) => ({ ...api, log: () => new Promise(() => {}) }),
  })
  await until(() => ended)
  const stopped = await Promise.race([runner.stop().then(() => true), sleep(1_500, false, { ref: false })])
  assert.equal(stopped, true)
})

test('complete is given up when the lease would have expired', async (t) => {
  t.mock.method(console, 'error', () => {})
  const attempts: number[] = []
  const { runner } = await start(t, [[shellJob('job'), OCCURRENCE]], {
    leaseTtlMs: 200,
    wrap: (api) => ({
      ...api,
      complete: async () => {
        attempts.push(performance.now())
        throw new Error('network down')
      },
    }),
  })
  await until(() => attempts.length > 0)
  await runner.stop()
  assert.ok(attempts.length > 1)
  assert.ok(attempts.at(-1)! - attempts[0]! <= 1_000)
})

test('output beyond the log limit is not sent', async (t) => {
  let sent = 0
  const { dataDir, finished } = await start(t, [[shellJob('job'), OCCURRENCE]], {
    adapter: fake(async (_, ctx) => {
      for (let i = 0; i < 30; i++) ctx.log('😀'.repeat(50_000))
      return { status: 'ok' }
    }),
    wrap: (api) => ({
      ...api,
      log: async (lease, chunk) => {
        assert.ok(chunk.length <= 65_537 && !/\p{Surrogate}/u.test(chunk))
        sent += chunk.length
        return api.log(lease, chunk)
      },
    }),
  })
  assert.equal((await finished()).status, 'ok')
  assert.equal(sent, 1_000_000)
  assert.ok(readFileSync(join(dataDir, LOG), 'utf8').endsWith('[log truncated at 1 MB]\n'))
})

test('stopping aborts the runs and reports them failed', async (t) => {
  const completions: Completion[] = []
  const { store, runner } = await start(t, [[shellJob('job', { prompt: 'echo $$; exec sleep 30' }), OCCURRENCE]], {
    wrap: (api) => ({
      ...api,
      complete: (lease, completion) => {
        completions.push(completion)
        return api.complete(lease, completion)
      },
    }),
  })
  await until(() => store.getLease('job', OCCURRENCE)!.state === 'running')
  await runner.stop()
  const run = store.getRun('job', OCCURRENCE)!
  assert.deepEqual([run.status, run.reason, completions.length], ['failed', 'runner stopped', 1])
})

test('a claim that throws is retried after the wait', async (t) => {
  const logged = t.mock.method(console, 'error', () => {})
  const calls: number[] = []
  const { finished } = await start(t, [[shellJob('job'), OCCURRENCE]], {
    wrap: (api) => ({
      ...api,
      claim: async (...args) => {
        calls.push(performance.now())
        if (calls.length <= 2) throw new Error('database is locked')
        return api.claim(...args)
      },
    }),
  })
  await finished()
  assert.ok(calls[1]! - calls[0]! >= 15 && calls[2]! - calls[1]! >= 15)
  assert.equal(logged.mock.callCount(), 2)
})
