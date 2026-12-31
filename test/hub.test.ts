import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { isConnected, pairRunner, runNow, runnerApi, unclaimedReason } from '../src/hub.ts'
import { ConflictError } from '../src/runner-api.ts'
import { tick } from '../src/scheduler.ts'
import { parseSpec, specHash } from '../src/spec.ts'
import { openStore } from '../src/store.ts'
import { shellJob, tempDir } from './helpers.ts'

const T = Date.parse('2026-01-01T00:00:00Z')
const iso = (ms: number) => new Date(T + ms).toISOString()
const never = new AbortController().signal

async function hub({ labels = ['local'], adapters = [{ id: 'shell', version: 'posix' }] } = {}) {
  const dataDir = tempDir()
  const store = openStore(join(dataDir, 'cronthing.db'))
  const time = { ms: 0 }
  const connect = async (id: string, on = store) => {
    on.addRunner(id, id)
    const api = runnerApi(on, id, { dataDir, clock: () => new Date(T + time.ms), pollMs: 10 })
    await api.hello({ labels, adapters })
    return api
  }
  const add = (job = shellJob('job'), occurrence = iso(0), origin: 'schedule' | 'manual' = 'schedule') => {
    store.putJob(job, 'cli', new Date(T))
    store.createLease(job.id, occurrence, origin, specHash(job))
    return { jobId: job.id, occurrence, attempt: 1 }
  }
  return { dataDir, store, time, connect, add, api: await connect('r1') }
}

test('hello records what the runner carries and returns its settings', async () => {
  const { store, time, api } = await hub()
  time.ms = 5_000
  assert.deepEqual(await api.hello({ labels: ['a', 'b'], adapters: [{ id: 'codex', version: '1' }] }), {
    runnerId: 'r1',
    heartbeatMs: 20_000,
    claimWaitMs: 25_000,
  })
  assert.deepEqual(store.getRunner('r1'), {
    id: 'r1',
    name: 'r1',
    labels: ['a', 'b'],
    adapters: [{ id: 'codex', version: '1' }],
    lastSeen: iso(5_000),
    revokedAt: null,
  })
  store.close()
})

test('hello without labels keeps the ones set at pairing', async () => {
  const { store, dataDir } = await hub()
  const { id } = pairRunner(store, 'box', ['home', 'gpu'])
  const api = runnerApi(store, id, { dataDir, clock: () => new Date(T) })
  await api.hello({ adapters: [] })
  assert.deepEqual(store.getRunner(id)!.labels, ['home', 'gpu'])
  await api.hello({ labels: [], adapters: [] })
  assert.deepEqual(store.getRunner(id)!.labels, [])
  store.close()
})

test('pairing stores only a hash, allows equal names, and revoking works once', async () => {
  const { store, dataDir } = await hub()
  const first = pairRunner(store, 'box', ['home'])
  const second = pairRunner(store, 'box', [])
  assert.notEqual(first.id, second.id)
  assert.equal(store.findRunner(first.token)!.id, first.id)
  assert.equal(store.findRunner(second.token)!.id, second.id)
  assert.equal(store.findRunner('other'), undefined)
  for (const file of ['cronthing.db', 'cronthing.db-wal']) {
    assert.equal(readFileSync(join(dataDir, file)).includes(first.token), false)
  }
  assert.equal(store.revokeRunner(first.id, new Date(T)), true)
  assert.equal(store.revokeRunner(first.id, new Date(T + 1)), false)
  assert.equal(store.revokeRunner('missing', new Date(T)), false)
  assert.equal(store.findRunner(first.token), undefined)
  assert.equal(store.getRunner(first.id)!.revokedAt, iso(0))
  assert.deepEqual(store.listRunners().map(({ name }) => name), ['box', 'box', 'r1'])
  store.close()
})

test('a runner is connected while it was seen in the last minute', async () => {
  const { store } = await hub()
  assert.equal(isConnected(store.getRunner('r1')!, new Date(T + 60_000)), true)
  assert.equal(isConnected(store.getRunner('r1')!, new Date(T + 60_001)), false)
  const { id } = pairRunner(store, 'box', [])
  assert.equal(isConnected(store.getRunner(id)!, new Date(T)), false)
  store.close()
})

test('the heartbeat interval is a third of the lease TTL in whole milliseconds', async () => {
  const { store, dataDir } = await hub()
  for (const [leaseTtlMs, heartbeatMs] of [[900, 300], [1_000, 333]]) {
    const api = runnerApi(store, 'r1', { dataDir, clock: () => new Date(T), leaseTtlMs })
    assert.equal((await api.hello({ adapters: [] })).heartbeatMs, heartbeatMs)
  }
  store.close()
})

test('claim opens an attempt, writes its log header and returns the job', async () => {
  const { store, dataDir, time, api, add } = await hub()
  const job = shellJob('job')
  add(job)
  time.ms = 1_000
  assert.deepEqual(await api.claim(0, never), { job, occurrence: iso(0), attempt: 1, expiresAt: iso(61_000) })
  assert.deepEqual(store.getLease('job', iso(0)), {
    jobId: 'job',
    occurrence: iso(0),
    runnerId: 'r1',
    attempt: 1,
    leasedAt: iso(1_000),
    expiresAt: iso(61_000),
    state: 'leased',
    origin: 'schedule',
    specHash: specHash(job),
    attempts: [{ attempt: 1, runnerId: 'r1', startedAt: iso(1_000), adapter: 'shell', source: 'cli', endedAt: null, outcome: null, reason: null }],
  })
  assert.equal(
    readFileSync(join(dataDir, 'logs/job/2026-01-01T00-00-00.000Z.log'), 'utf8'),
    `--- attempt 1 on r1 at ${iso(1_000)} ---\n`,
  )
  assert.equal(store.getRunner('r1')!.lastSeen, iso(1_000))
  store.close()
})

test('claim takes the oldest occurrence and one active lease per job', async () => {
  const { store, api, add } = await hub()
  add(shellJob('a'), iso(2_000))
  add(shellJob('a'), iso(3_000))
  add(shellJob('b'), iso(1_000))
  const claimed = [await api.claim(0, never), await api.claim(0, never), await api.claim(0, never)]
  assert.deepEqual(claimed.map((claim) => claim && [claim.job.id, claim.occurrence]), [
    ['b', iso(1_000)],
    ['a', iso(2_000)],
    null,
  ])
  await api.heartbeat({ jobId: 'a', occurrence: iso(2_000), attempt: 1 })
  assert.equal(await api.claim(0, never), null)
  await api.complete({ jobId: 'a', occurrence: iso(2_000), attempt: 1 }, { status: 'ok', adapterVersion: '1' })
  assert.equal((await api.claim(0, never))!.occurrence, iso(3_000))
  store.close()
})

test('claim needs every label and the detected adapter', async () => {
  const { store, api, add } = await hub({ labels: ['home', 'gpu'] })
  add(shellJob('labels', { labels: ['home', 'mac'] }))
  add(shellJob('adapter', { adapter: 'codex', labels: ['home'] }))
  assert.equal(await api.claim(0, never), null)
  add(shellJob('match', { labels: ['gpu', 'home'] }), iso(1_000))
  assert.equal((await api.claim(0, never))!.job.id, 'match')
  store.close()
})

test('a disabled job is claimed only when it was run by hand', async () => {
  const { store, api, add } = await hub()
  const job = shellJob('job', {}, { enabled: false })
  add(job, iso(0))
  add(job, iso(1_000), 'manual')
  assert.equal((await api.claim(0, never))!.occurrence, iso(1_000))
  store.close()
})

test('a pending lease says what keeps every connected runner from taking it', async () => {
  const { store, time, api, connect, add } = await hub({ labels: ['home'] })
  const reason = (id: string, occurrence = iso(0)) =>
    unclaimedReason(store, store.getLease(id, occurrence)!, new Date(T + time.ms))
  add(shellJob('fits', { labels: ['home'] }))
  add(shellJob('codex', { adapter: 'codex' }))
  add(shellJob('both', { adapter: 'claude-code', labels: ['home', 'gpu', 'mac'] }))
  assert.equal(reason('fits'), undefined)
  assert.equal(reason('codex'), 'no connected runner can take it: r1 lacks the codex adapter')
  assert.equal(
    reason('both'),
    'no connected runner can take it: r1 lacks the claude-code adapter, the label gpu, the label mac',
  )

  const r2 = await connect('r2')
  await r2.hello({ labels: ['gpu', 'mac'], adapters: [{ id: 'claude-code', version: '1' }] })
  assert.equal(
    reason('both'),
    'no connected runner can take it: r1 lacks the claude-code adapter, the label gpu, the label mac; r2 lacks the label home',
  )
  await r2.hello({ labels: ['home', 'gpu', 'mac'], adapters: [{ id: 'claude-code', version: '1' }] })
  assert.equal(reason('both'), undefined)
  store.revokeRunner('r2', new Date(T))
  assert.match(reason('both')!, /r1 lacks [^;]+$/)

  add(shellJob('fits', { labels: ['home'] }), iso(1_000))
  assert.equal((await api.claim(0, never))!.job.id, 'fits')
  assert.equal(reason('fits', iso(1_000)), 'another run of this job is active')
  time.ms = 60_001
  assert.equal(reason('codex'), 'no runner is connected')
  store.close()
})

test('a pending lease of a disabled job says so unless it was run by hand', async () => {
  const { store, add } = await hub()
  const job = shellJob('job', {}, { enabled: false })
  add(job, iso(0))
  add(job, iso(1_000), 'manual')
  const reason = (occurrence: string) => unclaimedReason(store, store.getLease('job', occurrence)!, new Date(T))
  assert.equal(reason(iso(0)), 'the job is disabled')
  assert.equal(reason(iso(1_000)), undefined)
  store.close()
})

test('the lease and run keep the hash of the spec that was handed out', async () => {
  const { store, api, add } = await hub()
  const ref = add()
  const edited = shellJob('job', { prompt: 'echo edited' })
  store.putJob(edited, 'cli', new Date(T))
  assert.deepEqual((await api.claim(0, never))!.job, edited)
  store.putJob(shellJob('job', { prompt: 'echo later' }), 'cli', new Date(T))
  await api.complete(ref, { status: 'ok', adapterVersion: '1' })
  assert.equal(store.getRun('job', iso(0))!.specHash, specHash(edited))
  store.close()
})

test('a run records the adapter that ran, not one edited in while the lease was held', async () => {
  const { store, api, add } = await hub()
  const job = shellJob('job')
  const ref = add(job)
  await api.claim(0, never)
  store.putJob(shellJob('job', { adapter: 'codex' }), 'cli', new Date(T))
  await api.complete(ref, { status: 'ok', adapterVersion: '1' })
  const run = store.getRun('job', iso(0))!
  assert.deepEqual([run.adapter, run.specHash], ['shell', specHash(job)])
  store.close()
})

test('a waiting claim picks up a new lease, and ends empty on timeout or abort', async () => {
  const { store, api, add } = await hub()
  assert.equal(await api.claim(30, never), null)
  const waiting = api.claim(25_000, never)
  add()
  assert.equal((await waiting)!.job.id, 'job')
  const controller = new AbortController()
  const aborted = api.claim(25_000, controller.signal)
  controller.abort()
  assert.equal(await aborted, null)
  add(shellJob('other'))
  assert.equal(await api.claim(0, AbortSignal.abort()), null)
  assert.equal(store.getLease('other', iso(0))!.state, 'pending')
  store.close()
})

test('a claim that waits while its runner is revoked is handed nothing', async () => {
  const { store, api, add } = await hub()
  const waiting = api.claim(100, never)
  store.revokeRunner('r1', new Date(T))
  add()
  assert.equal(await waiting, null)
  const lease = store.getLease('job', iso(0))!
  assert.deepEqual([lease.state, lease.attempts], ['pending', []])
  store.close()
})

test('runners on separate connections never share a lease', async () => {
  const { store, dataDir, connect, add } = await hub()
  const other = openStore(join(dataDir, 'cronthing.db'))
  const apis = [await connect('r2'), await connect('r3', other)]
  for (let i = 0; i < 10; i++) add(shellJob(`job-${i}`))
  const claims = await Promise.all(Array.from({ length: 12 }, (_, i) => apis[i % 2]!.claim(0, never)))
  const ids = claims.flatMap((claim) => (claim ? [claim.job.id] : []))
  assert.equal(ids.length, 10)
  assert.equal(new Set(ids).size, 10)
  other.close()
  store.close()
})

test('heartbeat marks the lease running and extends it', async () => {
  const { store, time, api, add } = await hub()
  const ref = add()
  await api.claim(0, never)
  time.ms = 60_000
  assert.deepEqual(await api.heartbeat(ref), { expiresAt: iso(120_000) })
  const lease = store.getLease('job', iso(0))!
  assert.deepEqual([lease.state, lease.expiresAt], ['running', iso(120_000)])
  assert.equal(store.getRunner('r1')!.lastSeen, iso(60_000))
  store.close()
})

test('heartbeat, log and complete conflict unless this runner holds this attempt', async () => {
  const { store, time, api, connect, add } = await hub()
  const other = await connect('r2')
  const ref = add(shellJob('job', { maxAttempts: 2 }))
  const conflicts = async (by: typeof api, on: typeof ref) => {
    await assert.rejects(by.heartbeat(on), ConflictError)
    await assert.rejects(by.log(on, 'late'), ConflictError)
    await assert.rejects(by.complete(on, { status: 'ok', adapterVersion: '1' }), ConflictError)
  }
  await conflicts(api, ref)
  await api.claim(0, never)
  await conflicts(other, ref)
  await conflicts(api, { ...ref, attempt: 2 })
  await conflicts(api, { ...ref, jobId: 'missing' })
  time.ms = 60_001
  await conflicts(api, ref)
  tick(store, new Date(T + time.ms))
  await conflicts(api, ref)
  assert.equal((await api.claim(0, never))!.attempt, 2)
  await conflicts(api, ref)
  await api.complete({ ...ref, attempt: 2 }, { status: 'ok', adapterVersion: '1' })
  await conflicts(api, { ...ref, attempt: 2 })
  assert.equal(store.getRun('job', iso(0))!.attempt, 2)
  store.close()
})

test('a failure goes back to pending until the last attempt records it', async () => {
  const { store, dataDir, api, add } = await hub()
  const ref = add(shellJob('job', { maxAttempts: 2 }))
  await api.claim(0, never)
  await api.log(ref, 'no newline')
  await api.complete(ref, { status: 'failed', reason: 'first', adapterVersion: '1' })
  assert.deepEqual([store.getLease('job', iso(0))!.state, store.getRun('job', iso(0))], ['pending', undefined])
  await api.claim(0, never)
  await api.complete(
    { ...ref, attempt: 2 },
    { status: 'failed', reason: 'second', summary: 's', exitCode: 3, model: 'm', adapterVersion: '1', agentVersion: '2' },
  )
  const lease = store.getLease('job', iso(0))!
  assert.equal(lease.state, 'done')
  assert.deepEqual(lease.attempts.map((attempt) => attempt.reason), ['first', 'second'])
  assert.deepEqual(store.getRun('job', iso(0)), {
    jobId: 'job',
    occurrence: iso(0),
    status: 'failed',
    summary: 's',
    reason: 'second',
    specHash: lease.specHash,
    runnerId: 'r1',
    adapter: 'shell',
    adapterVersion: '1',
    agentVersion: '2',
    model: 'm',
    attempt: 2,
    startedAt: iso(0),
    endedAt: iso(0),
    exitCode: 3,
    logPath: 'logs/job/2026-01-01T00-00-00.000Z.log',
    reportedBy: null,
    imported: false,
  })
  assert.equal(
    readFileSync(join(dataDir, 'logs/job/2026-01-01T00-00-00.000Z.log'), 'utf8'),
    `--- attempt 1 on r1 at ${iso(0)} ---\nno newline\n--- attempt 2 on r1 at ${iso(0)} ---\n`,
  )
  store.close()
})

test('a run log stops at 1 MB with a truncation line', async () => {
  const { store, dataDir, api, add } = await hub()
  const ref = add(shellJob('job', { maxAttempts: 2 }))
  const path = join(dataDir, 'logs/job/2026-01-01T00-00-00.000Z.log')
  await api.claim(0, never)
  for (let i = 0; i < 6; i++) await api.log(ref, '€'.repeat(66_667))
  const size = statSync(path).size
  assert.ok(size <= 1_000_000 && size > 999_990, String(size))
  const text = readFileSync(path, 'utf8')
  assert.ok(text.endsWith('€\n[log truncated at 1 MB]\n'))
  assert.ok(!text.includes('\ufffd'))
  await api.complete(ref, { status: 'failed', adapterVersion: '1' })
  await api.claim(0, never)
  await api.log({ ...ref, attempt: 2 }, 'x')
  assert.equal(readFileSync(path, 'utf8'), text)
  store.close()
})

test('runNow returns the manual run that still waits and queues another once it was claimed', async () => {
  const { store, api, add } = await hub()
  add(shellJob('job'), iso(0), 'schedule')
  store.putJob(shellJob('other'), 'cli', new Date(T))
  assert.equal(runNow(store, 'other', new Date(T + 1)), iso(1))
  assert.equal(runNow(store, 'job', new Date(T + 5)), iso(5))
  for (let ms = 6; ms < 20; ms++) assert.equal(runNow(store, 'job', new Date(T + ms)), iso(5))
  assert.deepEqual(store.listLeases(['pending']).map(({ occurrence }) => occurrence), [iso(0), iso(1), iso(5)])
  for (const jobId of ['job', 'other']) {
    const { job, occurrence, attempt } = (await api.claim(0, never))!
    assert.equal(job.id, jobId)
    await api.complete({ jobId, occurrence, attempt }, { status: 'ok', adapterVersion: '1' })
  }
  assert.equal((await api.claim(0, never))!.occurrence, iso(5))
  assert.equal(runNow(store, 'job', new Date(T + 30)), iso(30))
  store.close()
})

test('runNow queues a manual lease and rejects unknown and observe jobs', async () => {
  const { store } = await hub()
  store.putJob(shellJob('job'), 'cli', new Date(T))
  store.putJob(
    parseSpec({ id: 'seen', name: 'Seen', schedule: '0 3 * * *', mode: 'observe', platform: 'cron' }),
    'cli',
    new Date(T),
  )
  assert.equal(runNow(store, 'job', new Date(T + 5)), iso(5))
  const lease = store.getLease('job', iso(5))!
  assert.deepEqual([lease.state, lease.origin, lease.specHash], ['pending', 'manual', specHash(shellJob('job'))])
  assert.throws(() => runNow(store, 'nope', new Date(T)), /no job nope/)
  assert.throws(() => runNow(store, 'seen', new Date(T)), /seen is an observe job/)
  store.close()
})
