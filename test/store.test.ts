import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'
import { parseSpec, specHash } from '../src/spec.ts'
import { openStore } from '../src/store.ts'

const dir = mkdtempSync(join(tmpdir(), 'cronthing-store-'))
after(() => rmSync(dir, { recursive: true, force: true }))

const spec = parseSpec({ id: 'backup', name: 'Backup', schedule: '0 3 * * *', mode: 'observe', platform: 'cron' })
const t1 = new Date('2026-01-01T00:00:00Z')
const t2 = new Date('2026-01-02T00:00:00Z')

test('app colors saved under the old key are kept', () => {
  const path = join(dir, 'colors.db')
  openStore(path).close()
  const db = new DatabaseSync(path)
  const saved = { picked: { shell: '#00ff00' }, given: { aider: '#1763ae' } }
  db.prepare("INSERT INTO meta (key, value) VALUES ('app_colours', ?)").run(JSON.stringify(saved))
  db.close()
  const store = openStore(path)
  assert.deepEqual(store.getColors(), saved)
  store.close()
})

test('a reopened database keeps its jobs', () => {
  const path = join(dir, 'reopen.db')
  const first = openStore(path)
  const put = first.putJob(spec, 'cli', t1)
  first.close()
  const second = openStore(path)
  assert.deepEqual(second.getJob('backup'), put)
  assert.deepEqual(put, {
    id: 'backup',
    name: 'Backup',
    spec,
    hash: specHash(spec),
    mode: 'observe',
    source: 'cli',
    createdAt: t1.toISOString(),
    updatedAt: t1.toISOString(),
    scheduledSince: t1.toISOString(),
  })
  second.close()
})

test('putting a job again updates it and keeps the creation time', () => {
  const store = openStore(join(dir, 'update.db'))
  store.putJob(spec, 'mcp', t1)
  const changed = { ...spec, name: 'Nightly backup' }
  const put = store.putJob(changed, 'cli', t2)
  assert.equal(put.name, 'Nightly backup')
  assert.equal(put.source, 'cli')
  assert.equal(put.hash, specHash(changed))
  assert.equal(put.createdAt, t1.toISOString())
  assert.equal(put.updatedAt, t2.toISOString())
  assert.deepEqual(store.listJobs(), [put])
  store.close()
})

test('putting an unchanged job keeps the time of its last change', () => {
  const store = openStore(join(dir, 'unchanged.db'))
  const first = store.putJob(spec, 'mcp', t1)
  assert.deepEqual(store.putJob(spec, 'cli', t2), { ...first, source: 'cli' })
  store.close()
})

test('only a change to when a job runs moves the start of its schedule', () => {
  const store = openStore(':memory:')
  const trigger = { id: 'job', name: 'Job', schedule: '0 3 * * *', mode: 'trigger', run: { adapter: 'shell', prompt: 'true' } }
  const since = (changes: Record<string, unknown>) => {
    store.putJob(parseSpec(trigger), 'cli', t1)
    return store.putJob(parseSpec({ ...trigger, ...changes }), 'cli', t2).scheduledSince === t2.toISOString()
  }
  for (const changes of [{ name: 'Renamed' }, { catchup: 'all' }, { run: { adapter: 'shell', prompt: 'false' } }]) {
    assert.equal(since(changes), false, JSON.stringify(changes))
  }
  for (const changes of [
    { schedule: '0 4 * * *' },
    { timezone: 'Europe/Berlin' },
    { enabled: false },
    { mode: 'observe', platform: 'cron', run: undefined },
  ]) {
    assert.equal(since(changes), true, JSON.stringify(changes))
  }
  store.close()
})

test('an occurrence that has a run gets no lease', () => {
  const store = openStore(join(dir, 'reported.db'))
  const job = store.putJob(spec, 'cli', t1)
  store.reportRun(job, t1.toISOString(), 'ok', null, 'app-1', t1)
  assert.equal(store.createLease('backup', t1.toISOString(), 'schedule', job.hash), false)
  assert.equal(store.createLease('backup', t2.toISOString(), 'schedule', job.hash), true)
  assert.deepEqual(store.listLeases(['pending']).map(({ occurrence }) => occurrence), [t2.toISOString()])
  store.close()
})

test('a database made before runs named their reporter gains the columns and keeps its runs', () => {
  const path = join(dir, 'earlier.db')
  const earlier = new DatabaseSync(path)
  earlier.exec(`CREATE TABLE runs (job_id TEXT NOT NULL, occurrence TEXT NOT NULL, status TEXT NOT NULL, summary TEXT,
    reason TEXT, spec_hash TEXT NOT NULL, runner_id TEXT, adapter TEXT, adapter_version TEXT, agent_version TEXT, model TEXT,
    attempt INTEGER, started_at TEXT, ended_at TEXT, exit_code INTEGER, log_path TEXT, PRIMARY KEY (job_id, occurrence))`)
  earlier.prepare('INSERT INTO runs (job_id, occurrence, status, spec_hash) VALUES (?, ?, ?, ?)').run('backup', t1.toISOString(), 'ok', 'h')
  earlier.close()

  const store = openStore(path)
  const job = store.putJob(spec, 'cli', t1)
  const kept = store.getRun('backup', t1.toISOString())!
  assert.deepEqual([kept.status, kept.reportedBy, kept.imported], ['ok', null, false])
  store.reportRun(job, t2.toISOString(), 'ok', null, 'app-1', t2)
  assert.equal(store.getRun('backup', t2.toISOString())!.reportedBy, 'app-1')
  store.close()
  openStore(path).close()
})

test('jobs are listed by id and a missing one is undefined', () => {
  const store = openStore(join(dir, 'list.db'))
  store.putJob({ ...spec, id: 'b' }, 'cli', t1)
  store.putJob({ ...spec, id: 'a' }, 'cli', t1)
  assert.deepEqual(store.listJobs().map((job) => job.id), ['a', 'b'])
  assert.equal(store.getJob('c'), undefined)
  store.close()
})

test('transaction commits its result and rolls back on a throw', () => {
  const path = join(dir, 'tx.db')
  const store = openStore(path)
  assert.equal(store.transaction(() => store.putJob(spec, 'cli', t1).id), 'backup')
  assert.throws(
    () =>
      store.transaction(() => {
        store.putJob({ ...spec, id: 'gone' }, 'cli', t1)
        throw new Error('boom')
      }),
    /boom/,
  )
  assert.deepEqual(store.listJobs().map((job) => job.id), ['backup'])
  store.close()
})

test('a transaction that SQLite has already rolled back reports the original error', (t) => {
  const store = openStore(join(dir, 'full.db'))
  const exec = DatabaseSync.prototype.exec
  t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
    if (sql !== 'COMMIT') return exec.call(this, sql)
    exec.call(this, 'ROLLBACK')
    throw new Error('database or disk is full')
  })
  assert.throws(() => store.transaction(() => store.putJob(spec, 'cli', t1)), /^Error: database or disk is full$/)
  t.mock.restoreAll()
  assert.deepEqual(store.listJobs(), [])
  assert.equal(store.transaction(() => store.putJob(spec, 'cli', t1).id), 'backup')
  store.close()
})

test('transaction takes the write lock at the start', () => {
  const path = join(dir, 'lock.db')
  const store = openStore(path)
  const other = new DatabaseSync(path)
  store.transaction(() => {
    assert.throws(() => other.exec('BEGIN IMMEDIATE'), /locked/)
  })
  other.close()
  store.close()
})

test('the schema has every table and the database is in WAL mode', () => {
  const path = join(dir, 'schema.db')
  openStore(path).close()
  const db = new DatabaseSync(path)
  const columns = (table: string) => db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name)
  assert.deepEqual(columns('jobs'), ['id', 'name', 'spec', 'hash', 'mode', 'source', 'created_at', 'updated_at', 'scheduled_since'])
  assert.deepEqual(columns('runners'), ['id', 'name', 'labels', 'adapters', 'token_hash', 'last_seen', 'revoked_at'])
  assert.deepEqual(columns('leases'), [
    'job_id', 'occurrence', 'runner_id', 'attempt', 'leased_at', 'expires_at', 'state', 'origin', 'spec_hash', 'attempts',
  ])
  assert.deepEqual(columns('runs'), [
    'job_id', 'occurrence', 'status', 'summary', 'reason', 'spec_hash', 'runner_id', 'adapter', 'adapter_version',
    'agent_version', 'model', 'attempt', 'started_at', 'ended_at', 'exit_code', 'log_path', 'reported_by', 'imported',
  ])
  assert.deepEqual(columns('meta'), ['key', 'value'])
  assert.equal(db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal')
  db.close()
})

test('closing an attempt returns a failed lease to pending, then records the final run', () => {
  const store = openStore(join(dir, 'attempts.db'))
  const trigger = parseSpec({
    id: 'echo',
    name: 'Echo',
    schedule: '0 3 * * *',
    mode: 'trigger',
    run: { adapter: 'shell', prompt: 'echo', maxAttempts: 2 },
  })
  const job = store.putJob(trigger, 'cli', t1)
  const occurrence = t2.toISOString()
  assert.equal(store.createLease('echo', occurrence, 'manual', specHash(trigger)), true)
  assert.equal(store.createLease('echo', occurrence, 'schedule', specHash(trigger)), false)

  const first = store.openAttempt(store.listLeases(['pending'])[0]!, 'r1', { ...job, hash: 'edited' }, t2, t2)
  assert.deepEqual([first.state, first.runnerId, first.leasedAt, first.expiresAt], ['leased', 'r1', occurrence, occurrence])
  assert.equal(store.getLease('echo', occurrence)!.specHash, 'edited')
  const retry = store.closeAttempt(first, { outcome: 'failed', reason: 'exit 1' }, t2)
  assert.deepEqual([retry.state, retry.attempt, retry.runnerId], ['pending', 2, null])
  assert.equal(store.getRun('echo', occurrence), undefined)

  const second = store.openAttempt(retry, 'r2', job, t2, t2)
  const done = store.closeAttempt(
    second,
    {
      outcome: 'ok',
      summary: 'hi',
      exitCode: 0,
      model: 'm',
      adapterVersion: '0.2.0',
      agentVersion: '5',
    },
    t2,
  )
  assert.equal(done.state, 'done')
  assert.deepEqual(done.attempts.map((attempt) => [attempt.runnerId, attempt.source, attempt.outcome, attempt.reason]), [
    ['r1', 'cli', 'failed', 'exit 1'],
    ['r2', 'cli', 'ok', null],
  ])
  assert.deepEqual(store.listLeases(['done']), [done])
  assert.deepEqual(store.getRun('echo', occurrence), {
    jobId: 'echo',
    occurrence,
    status: 'ok',
    summary: 'hi',
    reason: null,
    specHash: specHash(trigger),
    runnerId: 'r2',
    adapter: 'shell',
    adapterVersion: '0.2.0',
    agentVersion: '5',
    model: 'm',
    attempt: 2,
    startedAt: occurrence,
    endedAt: occurrence,
    exitCode: 0,
    logPath: 'logs/echo/2026-01-02T00-00-00.000Z.log',
    reportedBy: null,
    imported: false,
  })
  store.close()
})

test('the auth secret is made once and kept', () => {
  const path = join(dir, 'secret.db')
  const first = openStore(path)
  const secret = first.authSecret()
  assert.match(secret, /^[\w-]{43}$/)
  first.close()
  const second = openStore(path)
  assert.equal(second.authSecret(), secret)
  second.close()
})

test('the hub address is the one recorded last', () => {
  const store = openStore(join(dir, 'address.db'))
  assert.equal(store.getHubUrl(), undefined)
  store.setHubUrl('http://localhost:1')
  store.setHubUrl('http://localhost:2')
  assert.equal(store.getHubUrl(), 'http://localhost:2')
  store.close()
})

test('a setup token lasts 10 minutes, is replaced by a new one and is not stored', () => {
  const path = join(dir, 'setup.db')
  const store = openStore(path)
  const after = (ms: number) => new Date(t1.getTime() + ms)
  const first = store.createOwnerSetup('password', t1)
  assert.match(first, /^[\w-]{43}$/)
  assert.equal(store.ownerSetup(first, after(599_999)), 'password')
  assert.equal(store.ownerSetup(first, after(600_000)), undefined)
  const second = store.createOwnerSetup('passkey', t1)
  assert.equal(store.ownerSetup(first, t1), undefined)
  assert.equal(store.ownerSetup(second, t1), 'passkey')
  const reader = new DatabaseSync(path)
  assert.equal(JSON.stringify(reader.prepare('SELECT * FROM meta').all()).includes(second), false)
  reader.close()
  store.endOwnerSetup()
  assert.equal(store.ownerSetup(second, t1), undefined)
  store.close()
})

test('the last use of each app is kept until it is forgotten', () => {
  const store = openStore(join(dir, 'agent-use.db'))
  store.markAgentUsed('app', 'owner', t1)
  store.markAgentUsed('other', 'owner', t1)
  store.markAgentUsed('app', 'owner', t2)
  assert.deepEqual(store.listAgentUse(), [
    { clientId: 'app', userId: 'owner', lastUsedAt: t2.toISOString() },
    { clientId: 'other', userId: 'owner', lastUsedAt: t1.toISOString() },
  ])
  store.forgetAgentUse('app', 'owner')
  assert.deepEqual(store.listAgentUse().map(({ clientId }) => clientId), ['other'])
  store.close()
})
