import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { startScheduler, tick } from '../src/scheduler.ts'
import { parseSpec, specHash } from '../src/spec.ts'
import { openStore } from '../src/store.ts'
import type { LeaseState, Store } from '../src/store.ts'
import { until } from './helpers.ts'

const dir = mkdtempSync(join(tmpdir(), 'cronthing-scheduler-'))
after(() => rmSync(dir, { recursive: true, force: true }))

const T = Date.parse('2026-01-01T00:00:00Z')
const at = (seconds: number) => new Date(T + seconds * 1000)
const MINUTE = 60
const HOUR = 3600

function job(overrides: Record<string, unknown> = {}, run: Record<string, unknown> = {}) {
  return parseSpec({
    id: 'job',
    name: 'Job',
    schedule: '*/15 * * * *',
    mode: 'trigger',
    run: { adapter: 'shell', prompt: 'true', ...run },
    ...overrides,
  })
}

function storeWith(spec = job(), path = ':memory:') {
  const store = openStore(path)
  store.putJob(spec, 'cli', at(0))
  return store
}

const ALL: LeaseState[] = ['pending', 'leased', 'running', 'done', 'expired']
const leases = (store: Store) => store.listLeases(ALL)
const pending = (store: Store) => store.listLeases(['pending'])
const iso = (seconds: number) => at(seconds).toISOString()

test('24 hours of 15 second ticks create one lease per occurrence', () => {
  const store = storeWith()
  for (let seconds = 0; seconds <= 24 * HOUR; seconds += 15) tick(store, at(seconds))
  const all = leases(store)
  assert.equal(all.length, 96)
  assert.equal(all[0]!.occurrence, iso(15 * MINUTE))
  assert.equal(all[95]!.occurrence, iso(24 * HOUR))
  assert.ok(all.every((lease) => lease.origin === 'schedule'))
  assert.deepEqual(all[95], {
    jobId: 'job',
    occurrence: iso(24 * HOUR),
    runnerId: null,
    attempt: 1,
    leasedAt: null,
    expiresAt: null,
    state: 'pending',
    origin: 'schedule',
    specHash: specHash(job()),
    attempts: [],
  })
  store.close()
})

for (const [catchup, expected] of [['skip', 0], ['once', 1], ['all', 12]] as const) {
  test(`catchup ${catchup} queues ${expected} runs after a 3 hour gap and records the other times as skipped`, () => {
    const store = storeWith(job({ catchup }))
    tick(store, at(0))
    tick(store, at(3 * HOUR))
    const queued = pending(store)
    assert.equal(queued.length, expected)
    assert.ok(queued.every((lease) => lease.origin === 'catchup'))
    if (expected) assert.equal(queued.at(-1)!.occurrence, iso(3 * HOUR))
    const missed = store.listRecentRuns('job', 100).reverse()
    assert.deepEqual(
      missed.map((run) => run.occurrence),
      [15, 30, 45, 60, 75, 90, 105, 120, 135, 150, 165, 180].slice(0, 12 - expected).map((minute) => iso(minute * MINUTE)),
    )
    for (const run of missed) {
      assert.deepEqual([run.status, run.reason], ['skipped', 'missed while the hub was not running'])
    }
    store.close()
  })
}

test('times from before a schedule took effect are not recorded as missed', () => {
  const store = storeWith()
  tick(store, at(0))
  store.putJob(job({ schedule: '0,30 * * * *' }), 'cli', at(HOUR + 10 * MINUTE))
  tick(store, at(2 * HOUR))
  assert.deepEqual(store.listRecentRuns('job', 100).map((run) => run.occurrence), [iso(2 * HOUR), iso(90 * MINUTE)])
  store.close()
})

test('a missed time that already has a run keeps it and does not stop the tick', () => {
  const store = openStore(':memory:')
  const observe = { id: 'job', name: 'Job', schedule: '*/15 * * * *', mode: 'observe', platform: 'cron' }
  store.reportRun(store.putJob(parseSpec(observe), 'cli', at(0)), iso(30 * MINUTE), 'ok', null, 'app-1', at(0))
  store.putJob(job(), 'cli', at(0))
  tick(store, at(HOUR))
  assert.deepEqual(
    store.listRecentRuns('job', 100).map((run) => run.status),
    ['skipped', 'skipped', 'ok', 'skipped'],
  )
  store.close()
})

test('catchup all keeps the latest 100 occurrences', () => {
  const store = storeWith(job({ schedule: '* * * * *', catchup: 'all' }))
  tick(store, at(0))
  tick(store, at(200 * MINUTE))
  const all = pending(store)
  assert.equal(all.length, 100)
  assert.equal(all[0]!.occurrence, iso(101 * MINUTE))
  assert.equal(all[99]!.occurrence, iso(200 * MINUTE))
  store.close()
})

test('a gap of 60 seconds is on schedule and a longer one is catch-up', () => {
  for (const [gap, count] of [[60, 1], [61, 0]] as const) {
    const store = storeWith()
    tick(store, at(15 * MINUTE - 30))
    tick(store, at(15 * MINUTE - 30 + gap))
    assert.equal(pending(store).length, count)
    store.close()
  }
})

test('without a stored last tick the window starts when the job was created', () => {
  const store = storeWith(job({ catchup: 'once' }))
  tick(store, at(HOUR))
  assert.deepEqual(pending(store).map((lease) => [lease.occurrence, lease.origin]), [[iso(HOUR), 'catchup']])
  store.close()
})

test('a job created after the last tick has no occurrences from before it existed', () => {
  const store = openStore(':memory:')
  tick(store, at(0))
  store.putJob(job({ catchup: 'all' }), 'cli', at(HOUR))
  tick(store, at(2 * HOUR))
  assert.deepEqual(leases(store).map((lease) => lease.occurrence), [75, 90, 105, 120].map((m) => iso(m * MINUTE)))
  store.close()
})

test('a tick that throws partway leaves no leases and an unchanged last tick', (t) => {
  const store = storeWith(job({ id: 'a' }))
  store.putJob(job({ id: 'b' }), 'cli', at(0))
  tick(store, at(15 * MINUTE - 15))
  const createLease = store.createLease
  t.mock.method(store, 'createLease', (...args: Parameters<Store['createLease']>) => {
    if (args[0] === 'b') throw new Error('disk full')
    return createLease(...args)
  })
  assert.throws(() => tick(store, at(15 * MINUTE)), /disk full/)
  assert.deepEqual(leases(store), [])
  assert.deepEqual(store.getLastTick(), at(15 * MINUTE - 15))
  t.mock.restoreAll()
  tick(store, at(15 * MINUTE))
  assert.equal(leases(store).length, 2)
  store.close()
})

test('a stored job that cannot be scheduled is reported and does not stop the others', (t) => {
  const path = join(dir, 'unschedulable.db')
  const store = storeWith(job(), path)
  store.putJob(job({ id: 'bad' }), 'cli', at(0))
  tick(store, at(15 * MINUTE - 15))
  const db = new DatabaseSync(path)
  db.exec("UPDATE jobs SET spec = json_set(spec, '$.timezone', 'Mars/Olympus') WHERE id = 'bad'")
  db.close()
  const logged = t.mock.method(console, 'error', () => {})
  startScheduler(store, { clock: () => at(15 * MINUTE) })()
  assert.deepEqual(leases(store).map(({ jobId, occurrence }) => [jobId, occurrence]), [['job', iso(15 * MINUTE)]])
  assert.deepEqual(store.getLastTick(), at(15 * MINUTE))
  assert.equal(logged.mock.callCount(), 1)
  const [message, error] = logged.mock.calls[0]!.arguments as unknown[]
  assert.equal(message, 'job bad cannot be scheduled:')
  assert.match(String(error), /Mars\/Olympus/)
  store.close()
})

test('disabled and observe jobs get no leases', () => {
  const store = storeWith(job({ enabled: false }))
  store.putJob(
    parseSpec({ id: 'seen', name: 'Seen', schedule: '*/15 * * * *', mode: 'observe', platform: 'cron' }),
    'cli',
    at(0),
  )
  tick(store, at(15 * MINUTE))
  assert.deepEqual(leases(store), [])
  store.close()
})

test('disabling a job discards its waiting runs for good, except those queued by hand', () => {
  const store = storeWith(job({ catchup: 'once' }))
  tick(store, at(15 * MINUTE))
  tick(store, at(30 * MINUTE - 15))
  tick(store, at(30 * MINUTE))
  store.createLease('job', iso(31 * MINUTE), 'manual', specHash(job()))
  store.putJob(job({ enabled: false }), 'cli', at(32 * MINUTE))
  tick(store, at(32 * MINUTE))
  store.putJob(job(), 'cli', at(33 * MINUTE))
  tick(store, at(33 * MINUTE))
  assert.deepEqual(leases(store).map(({ origin, state }) => [origin, state]), [
    ['catchup', 'done'],
    ['schedule', 'done'],
    ['manual', 'pending'],
  ])
  for (const minute of [15, 30]) {
    const run = store.getRun('job', iso(minute * MINUTE))!
    assert.deepEqual([run.status, run.reason, run.endedAt], ['skipped', 'the job was disabled', iso(32 * MINUTE)])
  }
  store.close()
})

test('turning a job into an observe job discards its waiting runs', () => {
  const store = storeWith()
  tick(store, at(15 * MINUTE - 15))
  tick(store, at(15 * MINUTE))
  store.putJob(
    parseSpec({ id: 'job', name: 'Job', schedule: '*/15 * * * *', mode: 'observe', platform: 'cron' }),
    'cli',
    at(16 * MINUTE),
  )
  tick(store, at(16 * MINUTE))
  const run = store.getRun('job', iso(15 * MINUTE))!
  assert.deepEqual([run.status, run.reason], ['skipped', 'the job became an observe job'])
  store.close()
})

test('running the same tick again, also from a second scheduler, creates nothing new', () => {
  const path = join(dir, 'twice.db')
  const first = storeWith(job({ catchup: 'all' }), path)
  const second = openStore(path)
  tick(first, at(HOUR))
  const before = leases(first)
  tick(first, at(HOUR))
  tick(second, at(HOUR))
  assert.deepEqual(leases(second), before)
  assert.equal(before.length, 4)
  first.close()
  second.close()
})

test('an unclaimed schedule lease is skipped when the next occurrence becomes due', () => {
  const store = storeWith()
  tick(store, at(15 * MINUTE - 15))
  tick(store, at(15 * MINUTE))
  tick(store, at(30 * MINUTE - 15))
  tick(store, at(30 * MINUTE))
  assert.deepEqual(leases(store).map((lease) => lease.state), ['done', 'pending'])
  assert.deepEqual(store.getRun('job', iso(15 * MINUTE)), {
    jobId: 'job',
    occurrence: iso(15 * MINUTE),
    status: 'skipped',
    summary: null,
    reason: 'still waiting when the next occurrence became due',
    specHash: specHash(job()),
    runnerId: null,
    adapter: null,
    adapterVersion: null,
    agentVersion: null,
    model: null,
    attempt: null,
    startedAt: null,
    endedAt: iso(30 * MINUTE),
    exitCode: null,
    logPath: null,
    reportedBy: null,
    imported: false,
  })
  store.close()
})

test('an occurrence dropped by catchup skip still ends the wait of an earlier lease', () => {
  const store = storeWith()
  tick(store, at(15 * MINUTE - 15))
  tick(store, at(15 * MINUTE))
  tick(store, at(HOUR))
  assert.deepEqual(pending(store), [])
  assert.equal(store.getRun('job', iso(15 * MINUTE))?.reason, 'still waiting when the next occurrence became due')
  store.close()
})

test('catch-up leases are not skipped by later occurrences', () => {
  const store = storeWith(job({ catchup: 'once' }))
  tick(store, at(15 * MINUTE))
  tick(store, at(30 * MINUTE - 15))
  tick(store, at(30 * MINUTE))
  assert.deepEqual(leases(store).map((lease) => lease.state), ['pending', 'pending'])
  store.close()
})

function claimed(store: Store) {
  tick(store, at(15 * MINUTE - 15))
  tick(store, at(15 * MINUTE))
  return store.openAttempt(leases(store)[0]!, 'runner-1', store.getJob('job')!, at(15 * MINUTE), at(16 * MINUTE))
}

test('a claimed lease is neither skipped nor expired before its expiry', () => {
  const store = storeWith(job({ schedule: '* * * * *' }))
  tick(store, at(0))
  tick(store, at(MINUTE))
  const lease = store.openAttempt(leases(store)[0]!, 'runner-1', store.getJob('job')!, at(MINUTE), at(2 * MINUTE))
  tick(store, at(2 * MINUTE))
  assert.deepEqual(leases(store)[0], lease)
  store.close()
})

test('an expired lease is offered again and fails once attempts run out', () => {
  const store = storeWith(job({}, { maxAttempts: 2 }))
  claimed(store)
  tick(store, at(16 * MINUTE + 1))
  const lost = {
    attempt: 1,
    runnerId: 'runner-1',
    adapter: 'shell',
    source: 'cli',
    startedAt: iso(15 * MINUTE),
    endedAt: iso(16 * MINUTE + 1),
    outcome: 'expired',
    reason: 'runner lost',
  }
  let lease = leases(store)[0]!
  assert.deepEqual(
    [lease.state, lease.attempt, lease.runnerId, lease.leasedAt, lease.expiresAt],
    ['pending', 2, null, null, null],
  )
  assert.deepEqual(lease.attempts, [lost])
  assert.equal(store.getRun('job', lease.occurrence), undefined)

  tick(store, at(30 * MINUTE))
  assert.equal(leases(store)[0]!.state, 'pending')

  store.openAttempt(leases(store)[0]!, 'runner-2', store.getJob('job')!, at(30 * MINUTE), at(31 * MINUTE))
  tick(store, at(32 * MINUTE))
  lease = leases(store)[0]!
  assert.equal(lease.state, 'expired')
  assert.equal(lease.attempt, 2)
  assert.equal(lease.attempts.length, 2)
  const run = store.getRun('job', lease.occurrence)!
  assert.deepEqual(
    [run.status, run.reason, run.runnerId, run.attempt, run.adapter, run.startedAt, run.endedAt],
    ['failed', 'runner lost', 'runner-2', 2, 'shell', iso(30 * MINUTE), iso(32 * MINUTE)],
  )
  store.close()
})

test('a retry discarded by disabling its job leaves the earlier attempt as a failed run', () => {
  const retried = { maxAttempts: 3 }
  for (const [lost, outcome] of [[false, 'failed'], [true, 'expired']] as const) {
    const store = storeWith(job({}, retried))
    const lease = claimed(store)
    store.putJob(job({ enabled: false }, retried), 'cli', at(15 * MINUTE + 1))
    tick(store, at(15 * MINUTE + 10))
    assert.deepEqual(leases(store), [lease])
    if (!lost) store.closeAttempt(lease, { outcome: 'failed', reason: 'exit 1' }, at(16 * MINUTE + 1))
    tick(store, at(16 * MINUTE + 1))
    assert.deepEqual(store.getLatestAttempted('job')!.attempts.map((attempt) => attempt.outcome), [outcome])
    assert.equal(leases(store)[0]!.state, 'done')
    assert.deepEqual(store.getRun('job', iso(15 * MINUTE)), {
      jobId: 'job',
      occurrence: iso(15 * MINUTE),
      status: 'failed',
      summary: null,
      reason: 'the job was disabled before attempt 2',
      specHash: lease.specHash,
      runnerId: 'runner-1',
      adapter: 'shell',
      adapterVersion: null,
      agentVersion: null,
      model: null,
      attempt: 1,
      startedAt: iso(15 * MINUTE),
      endedAt: iso(16 * MINUTE + 1),
      exitCode: null,
      logPath: 'logs/job/2026-01-01T00-15-00.000Z.log',
      reportedBy: null,
      imported: false,
    })
    store.close()
  }
})

test('a running lease expires too, using maxAttempts from the current spec', () => {
  const path = join(dir, 'running.db')
  const store = storeWith(job({}, { maxAttempts: 2 }), path)
  claimed(store)
  const db = new DatabaseSync(path)
  db.exec("UPDATE leases SET state = 'running'")
  db.close()
  store.putJob(job({}, { maxAttempts: 1 }), 'cli', at(15 * MINUTE))
  tick(store, at(17 * MINUTE))
  assert.equal(leases(store)[0]!.state, 'expired')
  assert.equal(store.getRun('job', iso(15 * MINUTE))?.specHash, specHash(job({}, { maxAttempts: 2 })))
  store.close()
})

test('startScheduler ticks at once, then on the interval until stopped', async (t) => {
  const store = storeWith()
  let ticks = 0
  const stop = startScheduler(store, { clock: () => at(++ticks * 15 * MINUTE), intervalMs: 10 })
  t.after(stop)
  assert.equal(ticks, 1)
  await sleep(60)
  stop()
  const stopped = ticks
  assert.ok(stopped > 1)
  await sleep(30)
  assert.equal(ticks, stopped)
  store.close()
})

test('the first tick throws to the caller and a later failure is logged and retried', async (t) => {
  const store = storeWith()
  assert.throws(
    () =>
      t.after(
        startScheduler(store, {
          clock: () => {
            throw new Error('no clock')
          },
        }),
      ),
    /no clock/,
  )
  const logged = t.mock.method(console, 'error', () => {})
  let ticks = 0
  const stop = startScheduler(store, {
    clock: () => {
      if (++ticks === 2) throw new Error('database is locked')
      return at(0)
    },
    intervalMs: 10,
  })
  t.after(stop)
  await until(() => ticks > 2)
  stop()
  assert.equal(logged.mock.callCount(), 1)
  assert.match(String(logged.mock.calls[0]!.arguments.join(' ')), /database is locked/)
  store.close()
})
