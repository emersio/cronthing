import { randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { Colors } from './colors.ts'
import { occurrenceName } from './runner-api.ts'
import { sha256, specHash } from './spec.ts'
import type { JobSpec } from './spec.ts'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  spec TEXT NOT NULL,
  hash TEXT NOT NULL,
  mode TEXT NOT NULL,
  source TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  scheduled_since TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS runners (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  labels TEXT NOT NULL,
  adapters TEXT NOT NULL,
  token_hash TEXT,
  last_seen TEXT,
  revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS leases (
  job_id TEXT NOT NULL,
  occurrence TEXT NOT NULL,
  runner_id TEXT,
  attempt INTEGER NOT NULL,
  leased_at TEXT,
  expires_at TEXT,
  state TEXT NOT NULL,
  origin TEXT NOT NULL,
  spec_hash TEXT NOT NULL,
  attempts TEXT NOT NULL,
  PRIMARY KEY (job_id, occurrence)
);
CREATE INDEX IF NOT EXISTS leases_state ON leases (state);
CREATE TABLE IF NOT EXISTS runs (
  job_id TEXT NOT NULL,
  occurrence TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT,
  reason TEXT,
  spec_hash TEXT NOT NULL,
  runner_id TEXT,
  adapter TEXT,
  adapter_version TEXT,
  agent_version TEXT,
  model TEXT,
  attempt INTEGER,
  started_at TEXT,
  ended_at TEXT,
  exit_code INTEGER,
  log_path TEXT,
  PRIMARY KEY (job_id, occurrence)
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sources (
  key_hash TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  runner_id TEXT NOT NULL,
  reported_at TEXT NOT NULL,
  problem TEXT
);
CREATE TABLE IF NOT EXISTS mirrors (
  job_id TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL,
  platform TEXT NOT NULL,
  state TEXT NOT NULL,
  next_run TEXT
);
CREATE TABLE IF NOT EXISTS agent_use (
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  PRIMARY KEY (client_id, user_id)
);
`

const ADDED_RUN_COLUMNS = ['reported_by TEXT', 'imported INTEGER NOT NULL DEFAULT 0']

export type JobSource = 'cli' | 'mcp' | 'import'

export type MirrorState = 'on' | 'off' | 'removed'

export interface Mirror {
  platform: string
  state: MirrorState
  nextRun: string | null
}

export interface Source {
  keyHash: string
  platform: string
  runnerId: string
  reportedAt: string
  problem: string | null
  jobs: number
}

export interface Job {
  id: string
  name: string
  spec: JobSpec
  hash: string
  mode: JobSpec['mode']
  source: JobSource
  createdAt: string
  updatedAt: string
  scheduledSince: string
  mirror?: Mirror
}

export interface Runner {
  id: string
  name: string
  labels: string[]
  adapters: { id: string; version: string }[]
  lastSeen: string | null
  revokedAt: string | null
}

export type LeaseState = 'pending' | 'leased' | 'running' | 'done' | 'expired'
export type LeaseOrigin = 'schedule' | 'catchup' | 'manual'

export interface Attempt {
  attempt: number
  runnerId: string
  adapter: string
  source?: JobSource
  startedAt: string
  endedAt: string | null
  outcome: 'ok' | 'failed' | 'expired' | null
  reason: string | null
}

export interface Lease {
  jobId: string
  occurrence: string
  runnerId: string | null
  attempt: number
  leasedAt: string | null
  expiresAt: string | null
  state: LeaseState
  origin: LeaseOrigin
  specHash: string
  attempts: Attempt[]
}

export interface Run {
  jobId: string
  occurrence: string
  status: 'ok' | 'failed' | 'skipped'
  summary: string | null
  reason: string | null
  specHash: string
  runnerId: string | null
  adapter: string | null
  adapterVersion: string | null
  agentVersion: string | null
  model: string | null
  attempt: number | null
  startedAt: string | null
  endedAt: string | null
  exitCode: number | null
  logPath: string | null
  reportedBy: string | null
  imported: boolean
}

export interface AgentUse {
  clientId: string
  userId: string
  lastUsedAt: string
}

export type LoginKind = 'password' | 'passkey'
export type LinkKind = LoginKind | 'link'

export type LeaseStatus = Pick<Lease, 'jobId' | 'occurrence' | 'state'>
export type RunStatus = Pick<Run, 'jobId' | 'occurrence' | 'status' | 'summary' | 'reason' | 'startedAt' | 'endedAt'>

export interface AttemptEnd {
  outcome: NonNullable<Attempt['outcome']>
  reason?: string
  summary?: string
  exitCode?: number
  model?: string
  adapterVersion?: string
  agentVersion?: string
}

export interface Store {
  putJob(spec: JobSpec, source: JobSource, now: Date): Job
  getJob(id: string): Job | undefined
  listJobs(): Job[]
  addRunner(id: string, name: string, labels?: string[], token?: string): void
  getRunner(id: string): Runner | undefined
  findRunner(token: string): Runner | undefined
  listRunners(): Runner[]
  revokeRunner(id: string, now: Date): boolean
  updateRunner(id: string, labels: string[], adapters: Runner['adapters'], now: Date): void
  touchRunner(id: string, now: Date): void
  createLease(jobId: string, occurrence: string, origin: LeaseOrigin, specHash: string): boolean
  listLeases(states: LeaseState[]): Lease[]
  getLease(jobId: string, occurrence: string): Lease | undefined
  getLatestAttempted(jobId: string): Lease | undefined
  openAttempt(lease: Lease, runnerId: string, job: Job, now: Date, expiresAt: Date): Lease
  extendLease(lease: Lease, expiresAt: Date): Lease
  closeAttempt(lease: Lease, end: AttemptEnd, now: Date): Lease
  skipLease(lease: Lease, reason: string, now: Date): void
  getRun(jobId: string, occurrence: string): Run | undefined
  reportRun(job: Job, occurrence: string, status: 'ok' | 'failed', summary: string | null, reportedBy: string, now: Date): Run
  importRun(job: Job, run: Pick<Run, 'occurrence' | 'status' | 'reason' | 'startedAt' | 'endedAt'>): void
  listLeaseStates(from: Date, to: Date): LeaseStatus[]
  listRunStatuses(from: Date, to: Date): RunStatus[]
  listRecentLeases(jobId: string, limit: number): Lease[]
  listRecentRuns(jobId: string, limit: number): Run[]
  listLeasesBetween(jobId: string, from: Date, to: Date): Lease[]
  listRunsBetween(jobId: string, from: Date, to: Date): Run[]
  setFeedToken(token: string): boolean
  isFeedToken(token: string): boolean
  revokeFeedToken(): boolean
  authSecret(): string
  setHubUrl(url: string): void
  getColors(): Colors
  setColors(colors: Colors): void
  getHubUrl(): string | undefined
  createOwnerSetup(kind: LinkKind, now: Date): string
  ownerSetup(token: string, now: Date): LinkKind | undefined
  endOwnerSetup(): void
  markAgentUsed(clientId: string, userId: string, now: Date): void
  listAgentUse(): AgentUse[]
  forgetAgentUse(clientId: string, userId: string): void
  getLastTick(): Date | undefined
  setLastTick(now: Date): void
  putSource(keyHash: string, platform: string, runnerId: string, problem: string | null, now: Date): void
  listSources(): Source[]
  deleteSource(keyHash: string): void
  putMirror(jobId: string, keyHash: string, mirror: Mirror): void
  listMirrorIds(keyHash: string): string[]
  transaction<T>(fn: () => T): T
  close(): void
}

const FEED_TOKEN_HASH = 'feed_token_hash'
const AUTH_SECRET = 'auth_secret'
const HUB_URL = 'hub_url'
const OWNER_SETUP = 'owner_setup'
const APP_COLORS = 'app_colors'
const OWNER_SETUP_MS = 10 * 60_000

const randomToken = () => randomBytes(32).toString('base64url')

const UNATTEMPTED = {
  summary: null,
  reason: null,
  runnerId: null,
  adapter: null,
  adapterVersion: null,
  agentVersion: null,
  model: null,
  attempt: null,
  startedAt: null,
  exitCode: null,
  logPath: null,
  reportedBy: null,
  imported: false,
}

export function logPath(jobId: string, occurrence: string): string {
  return `logs/${jobId}/${occurrenceName(occurrence)}.log`
}

function toJob(row: Record<string, unknown>): Job {
  return {
    id: row.id as string,
    name: row.name as string,
    spec: JSON.parse(row.spec as string) as JobSpec,
    hash: row.hash as string,
    mode: row.mode as JobSpec['mode'],
    source: row.source as JobSource,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    scheduledSince: row.scheduled_since as string,
    ...(row.mirror_state ? { mirror: { platform: row.mirror_platform as string, state: row.mirror_state as MirrorState, nextRun: row.next_run as string | null } } : {}),
  }
}

function toRunner(row: Record<string, unknown>): Runner {
  return {
    id: row.id as string,
    name: row.name as string,
    labels: JSON.parse(row.labels as string) as string[],
    adapters: JSON.parse(row.adapters as string) as Runner['adapters'],
    lastSeen: row.last_seen as string | null,
    revokedAt: row.revoked_at as string | null,
  }
}

function toLease(row: Record<string, unknown>): Lease {
  return {
    jobId: row.job_id as string,
    occurrence: row.occurrence as string,
    runnerId: row.runner_id as string | null,
    attempt: row.attempt as number,
    leasedAt: row.leased_at as string | null,
    expiresAt: row.expires_at as string | null,
    state: row.state as LeaseState,
    origin: row.origin as LeaseOrigin,
    specHash: row.spec_hash as string,
    attempts: JSON.parse(row.attempts as string) as Attempt[],
  }
}

function toRun(row: Record<string, unknown>): Run {
  return {
    jobId: row.job_id as string,
    occurrence: row.occurrence as string,
    status: row.status as Run['status'],
    summary: row.summary as string | null,
    reason: row.reason as string | null,
    specHash: row.spec_hash as string,
    runnerId: row.runner_id as string | null,
    adapter: row.adapter as string | null,
    adapterVersion: row.adapter_version as string | null,
    agentVersion: row.agent_version as string | null,
    model: row.model as string | null,
    attempt: row.attempt as number | null,
    startedAt: row.started_at as string | null,
    endedAt: row.ended_at as string | null,
    exitCode: row.exit_code as number | null,
    logPath: row.log_path as string | null,
    reportedBy: row.reported_by as string | null,
    imported: row.imported === 1,
  }
}

export function openStore(path: string): Store {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec('PRAGMA journal_mode = WAL')
  db.exec(SCHEMA)
  db.exec('BEGIN IMMEDIATE')
  const columns = db.prepare('PRAGMA table_info(runs)').all().map(({ name }) => name)
  for (const column of ADDED_RUN_COLUMNS) {
    if (!columns.includes(column.split(' ')[0]!)) db.exec(`ALTER TABLE runs ADD COLUMN ${column}`)
  }
  db.exec("UPDATE OR REPLACE meta SET key = 'app_colors' WHERE key = 'app_colours'")
  db.exec('COMMIT')

  const timing = (table: 'jobs' | 'excluded') =>
    `json_extract(${table}.spec, '$.schedule', '$.timezone', '$.enabled', '$.mode')`
  const upsertJob = db.prepare(`
    INSERT INTO jobs (id, name, spec, hash, mode, source, created_at, updated_at, scheduled_since)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET
      name = excluded.name, spec = excluded.spec, hash = excluded.hash,
      mode = excluded.mode, source = excluded.source,
      updated_at = CASE WHEN jobs.hash = excluded.hash THEN jobs.updated_at ELSE excluded.updated_at END,
      scheduled_since = CASE WHEN ${timing('jobs')} = ${timing('excluded')}
        THEN jobs.scheduled_since ELSE excluded.scheduled_since END
  `)
  const withMirror = 'SELECT jobs.*, mirrors.platform AS mirror_platform, mirrors.state AS mirror_state, mirrors.next_run FROM jobs LEFT JOIN mirrors ON mirrors.job_id = jobs.id'
  const selectJob = db.prepare(`${withMirror} WHERE jobs.id = ?`)
  const selectJobs = db.prepare(`${withMirror} ORDER BY jobs.id`)
  const getJob = (id: string) => {
    const row = selectJob.get(id)
    return row && toJob(row)
  }

  const insertRunner = db.prepare(
    "INSERT OR IGNORE INTO runners (id, name, labels, adapters, token_hash) VALUES (?, ?, ?, '[]', ?)",
  )
  const selectRunner = db.prepare('SELECT * FROM runners WHERE id = ?')
  const selectRunnerByToken = db.prepare('SELECT * FROM runners WHERE token_hash = ? AND revoked_at IS NULL')
  const selectRunners = db.prepare('SELECT * FROM runners ORDER BY name, id')
  const updateRevoked = db.prepare('UPDATE runners SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
  const updateRunner = db.prepare('UPDATE runners SET labels = ?, adapters = ?, last_seen = ? WHERE id = ?')
  const updateLastSeen = db.prepare('UPDATE runners SET last_seen = ? WHERE id = ?')

  const insertLease = db.prepare(`
    INSERT OR IGNORE INTO leases (job_id, occurrence, attempt, state, origin, spec_hash, attempts)
    SELECT ?1, ?2, 1, 'pending', ?3, ?4, '[]'
    WHERE NOT EXISTS (SELECT 1 FROM runs WHERE job_id = ?1 AND occurrence = ?2)
  `)
  const selectLeases = db.prepare(
    'SELECT * FROM leases WHERE state IN (SELECT value FROM json_each(?)) ORDER BY occurrence, job_id',
  )
  const selectLease = db.prepare('SELECT * FROM leases WHERE job_id = ? AND occurrence = ?')
  const selectLatestAttempted = db.prepare(
    "SELECT * FROM leases WHERE job_id = ? AND attempts <> '[]' ORDER BY occurrence DESC LIMIT 1",
  )
  const updateLease = db.prepare(`
    UPDATE leases SET
      runner_id = ?, attempt = ?, leased_at = ?, expires_at = ?, state = ?, spec_hash = ?, attempts = ?
    WHERE job_id = ? AND occurrence = ?
  `)
  const saveLease = (lease: Lease) => {
    updateLease.run(
      lease.runnerId, lease.attempt, lease.leasedAt, lease.expiresAt, lease.state, lease.specHash,
      JSON.stringify(lease.attempts), lease.jobId, lease.occurrence,
    )
    return lease
  }

  const insertRun = db.prepare(`
    INSERT INTO runs (
      job_id, occurrence, status, summary, reason, spec_hash, runner_id, adapter, adapter_version,
      agent_version, model, attempt, started_at, ended_at, exit_code, log_path, reported_by, imported
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const recordRun = (run: Run) => {
    insertRun.run(
      run.jobId, run.occurrence, run.status, run.summary, run.reason, run.specHash, run.runnerId, run.adapter,
      run.adapterVersion, run.agentVersion, run.model, run.attempt, run.startedAt, run.endedAt, run.exitCode,
      run.logPath, run.reportedBy, run.imported ? 1 : 0,
    )
  }
  const selectRun = db.prepare('SELECT * FROM runs WHERE job_id = ? AND occurrence = ?')
  const deleteRun = db.prepare('DELETE FROM runs WHERE job_id = ? AND occurrence = ?')
  const annotateRun = db.prepare('UPDATE runs SET summary = ?, reported_by = ? WHERE job_id = ? AND occurrence = ?')
  const replaceOutcome = db.prepare(`
    UPDATE runs SET status = ?, reason = ?, started_at = ?, ended_at = ?, imported = 1 WHERE job_id = ? AND occurrence = ?
  `)

  const between = (table: 'leases' | 'runs', columns: string) =>
    db.prepare(`
      SELECT job_id AS jobId, occurrence, ${columns} FROM ${table}
      WHERE job_id IN (SELECT id FROM jobs) AND occurrence >= ? AND occurrence < ?
    `)
  const recent = (table: 'leases' | 'runs') =>
    db.prepare(`SELECT * FROM ${table} WHERE job_id = ? ORDER BY occurrence DESC LIMIT ?`)
  const window = (table: 'leases' | 'runs') =>
    db.prepare(`SELECT * FROM ${table} WHERE job_id = ? AND occurrence >= ? AND occurrence < ?`)
  const selectLeaseStates = between('leases', 'state')
  const selectRunStatuses = between('runs', 'status, summary, reason, started_at AS startedAt, ended_at AS endedAt')
  const selectRecentLeases = recent('leases')
  const selectRecentRuns = recent('runs')
  const selectLeaseWindow = window('leases')
  const selectRunWindow = window('runs')

  const selectMeta = db.prepare('SELECT value FROM meta WHERE key = ?')
  const upsertMeta = db.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
  )
  const insertMeta = db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)')
  const deleteMeta = db.prepare('DELETE FROM meta WHERE key = ?')

  const upsertAgentUse = db.prepare(`
    INSERT INTO agent_use (client_id, user_id, last_used_at) VALUES (?, ?, ?)
    ON CONFLICT (client_id, user_id) DO UPDATE SET last_used_at = excluded.last_used_at
  `)
  const selectAgentUse = db.prepare(
    'SELECT client_id AS clientId, user_id AS userId, last_used_at AS lastUsedAt FROM agent_use ORDER BY client_id, user_id',
  )
  const deleteAgentUse = db.prepare('DELETE FROM agent_use WHERE client_id = ? AND user_id = ?')

  const upsertSource = db.prepare(`
    INSERT INTO sources (key_hash, platform, runner_id, reported_at, problem) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (key_hash) DO UPDATE SET
      platform = excluded.platform, runner_id = excluded.runner_id,
      reported_at = excluded.reported_at, problem = excluded.problem
  `)
  const selectSources = db.prepare(`
    SELECT sources.*, (
      SELECT count(*) FROM mirrors WHERE mirrors.key_hash = sources.key_hash AND mirrors.state <> 'removed'
    ) AS jobs
    FROM sources ORDER BY platform, key_hash
  `)
  const deleteSource = db.prepare('DELETE FROM sources WHERE key_hash = ?')
  const upsertMirror = db.prepare(`
    INSERT INTO mirrors (job_id, key_hash, platform, state, next_run) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (job_id) DO UPDATE SET
      key_hash = excluded.key_hash, platform = excluded.platform, state = excluded.state, next_run = excluded.next_run
  `)
  const selectMirrorIds = db.prepare('SELECT job_id FROM mirrors WHERE key_hash = ? ORDER BY job_id')

  return {
    putJob(spec, source, now) {
      const at = now.toISOString()
      upsertJob.run(spec.id, spec.name, JSON.stringify(spec), specHash(spec), spec.mode, source, at, at, at)
      return getJob(spec.id)!
    },
    getJob,
    listJobs: () => selectJobs.all().map(toJob),
    addRunner(id, name, labels = [], token) {
      insertRunner.run(id, name, JSON.stringify(labels), token === undefined ? null : sha256(token))
    },
    getRunner(id) {
      const row = selectRunner.get(id)
      return row && toRunner(row)
    },
    findRunner(token) {
      const row = selectRunnerByToken.get(sha256(token))
      return row && toRunner(row)
    },
    listRunners: () => selectRunners.all().map(toRunner),
    revokeRunner: (id, now) => updateRevoked.run(now.toISOString(), id).changes === 1,
    updateRunner(id, labels, adapters, now) {
      updateRunner.run(JSON.stringify(labels), JSON.stringify(adapters), now.toISOString(), id)
    },
    touchRunner(id, now) {
      updateLastSeen.run(now.toISOString(), id)
    },
    createLease: (jobId, occurrence, origin, hash) => insertLease.run(jobId, occurrence, origin, hash).changes === 1,
    listLeases: (states) => selectLeases.all(JSON.stringify(states)).map(toLease),
    getLease(jobId, occurrence) {
      const row = selectLease.get(jobId, occurrence)
      return row && toLease(row)
    },
    getLatestAttempted(jobId) {
      const row = selectLatestAttempted.get(jobId)
      return row && toLease(row)
    },
    openAttempt(lease, runnerId, job, now, expiresAt) {
      const startedAt = now.toISOString()
      return saveLease({
        ...lease,
        runnerId,
        leasedAt: startedAt,
        expiresAt: expiresAt.toISOString(),
        state: 'leased',
        specHash: job.hash,
        attempts: [
          ...lease.attempts,
          {
            attempt: lease.attempt,
            runnerId,
            adapter: job.spec.run!.adapter,
            source: job.source,
            startedAt,
            endedAt: null,
            outcome: null,
            reason: null,
          },
        ],
      })
    },
    extendLease: (lease, expiresAt) =>
      saveLease({ ...lease, state: 'running', expiresAt: expiresAt.toISOString() }),
    closeAttempt(lease, end, now) {
      const maxAttempts = getJob(lease.jobId)!.spec.run?.maxAttempts ?? 1
      const open = lease.attempts.at(-1)!
      const reason = end.reason ?? null
      const endedAt = now.toISOString()
      const attempts = [...lease.attempts.slice(0, -1), { ...open, endedAt, outcome: end.outcome, reason }]
      if (end.outcome !== 'ok' && lease.attempt < maxAttempts) {
        return saveLease({
          ...lease,
          attempts,
          attempt: lease.attempt + 1,
          state: 'pending',
          runnerId: null,
          leasedAt: null,
          expiresAt: null,
        })
      }
      recordRun({
        jobId: lease.jobId,
        occurrence: lease.occurrence,
        status: end.outcome === 'ok' ? 'ok' : 'failed',
        summary: end.summary ?? null,
        reason,
        specHash: lease.specHash,
        runnerId: open.runnerId,
        adapter: open.adapter,
        adapterVersion: end.adapterVersion ?? null,
        agentVersion: end.agentVersion ?? null,
        model: end.model ?? null,
        attempt: lease.attempt,
        startedAt: open.startedAt,
        endedAt,
        exitCode: end.exitCode ?? null,
        logPath: logPath(lease.jobId, lease.occurrence),
        reportedBy: null,
        imported: false,
      })
      return saveLease({ ...lease, attempts, state: end.outcome === 'expired' ? 'expired' : 'done' })
    },
    skipLease(lease, reason, now) {
      const { jobId, occurrence, specHash } = lease
      const tried = lease.attempts.at(-1)
      saveLease({ ...lease, state: 'done' })
      recordRun({
        ...UNATTEMPTED,
        jobId,
        occurrence,
        specHash,
        ...(tried
          ? {
              status: 'failed',
              reason: `${reason} before attempt ${lease.attempt}`,
              runnerId: tried.runnerId,
              adapter: tried.adapter,
              attempt: tried.attempt,
              startedAt: tried.startedAt,
              endedAt: tried.endedAt,
              logPath: logPath(jobId, occurrence),
            }
          : { status: 'skipped', reason, endedAt: now.toISOString() }),
      })
    },
    getRun(jobId, occurrence) {
      const row = selectRun.get(jobId, occurrence)
      return row && toRun(row)
    },
    reportRun(job, occurrence, status, summary, reportedBy, now) {
      if (selectRun.get(job.id, occurrence)?.imported) annotateRun.run(summary, reportedBy, job.id, occurrence)
      else {
        deleteRun.run(job.id, occurrence)
        recordRun({ ...UNATTEMPTED, jobId: job.id, occurrence, status, summary, reportedBy, specHash: job.hash, endedAt: now.toISOString() })
      }
      return toRun(selectRun.get(job.id, occurrence)!)
    },
    importRun(job, run) {
      const recorded = selectRun.get(job.id, run.occurrence)
      if (recorded?.imported) return
      if (recorded) replaceOutcome.run(run.status, run.reason, run.startedAt, run.endedAt, job.id, run.occurrence)
      else recordRun({ ...UNATTEMPTED, ...run, imported: true, jobId: job.id, specHash: job.hash })
    },
    listLeaseStates: (from, to) =>
      selectLeaseStates.all(from.toISOString(), to.toISOString()) as unknown as LeaseStatus[],
    listRunStatuses: (from, to) =>
      selectRunStatuses.all(from.toISOString(), to.toISOString()) as unknown as RunStatus[],
    listRecentLeases: (jobId, limit) => selectRecentLeases.all(jobId, limit).map(toLease),
    listRecentRuns: (jobId, limit) => selectRecentRuns.all(jobId, limit).map(toRun),
    listLeasesBetween: (jobId, from, to) =>
      selectLeaseWindow.all(jobId, from.toISOString(), to.toISOString()).map(toLease),
    listRunsBetween: (jobId, from, to) => selectRunWindow.all(jobId, from.toISOString(), to.toISOString()).map(toRun),
    setFeedToken(token) {
      const replaced = selectMeta.get(FEED_TOKEN_HASH) !== undefined
      upsertMeta.run(FEED_TOKEN_HASH, sha256(token))
      return replaced
    },
    isFeedToken: (token) => selectMeta.get(FEED_TOKEN_HASH)?.value === sha256(token),
    revokeFeedToken: () => deleteMeta.run(FEED_TOKEN_HASH).changes === 1,
    authSecret() {
      insertMeta.run(AUTH_SECRET, randomToken())
      return selectMeta.get(AUTH_SECRET)!.value as string
    },
    setHubUrl(url) {
      upsertMeta.run(HUB_URL, url)
    },
    getHubUrl: () => selectMeta.get(HUB_URL)?.value as string | undefined,
    getColors() {
      const row = selectMeta.get(APP_COLORS)
      return row ? (JSON.parse(row.value as string) as Colors) : { picked: {}, given: {} }
    },
    setColors(colors) {
      upsertMeta.run(APP_COLORS, JSON.stringify(colors))
    },
    createOwnerSetup(kind, now) {
      const token = randomToken()
      const setup = { hash: sha256(token), kind, expiresAt: now.getTime() + OWNER_SETUP_MS }
      upsertMeta.run(OWNER_SETUP, JSON.stringify(setup))
      return token
    },
    ownerSetup(token, now) {
      const row = selectMeta.get(OWNER_SETUP)
      if (!row) return
      const { hash, kind, expiresAt } = JSON.parse(row.value as string) as { hash: string; kind: LinkKind; expiresAt: number }
      return hash === sha256(token) && now.getTime() < expiresAt ? kind : undefined
    },
    endOwnerSetup() {
      deleteMeta.run(OWNER_SETUP)
    },
    markAgentUsed(clientId, userId, now) {
      upsertAgentUse.run(clientId, userId, now.toISOString())
    },
    listAgentUse: () => selectAgentUse.all().map((row) => ({ ...row }) as unknown as AgentUse),
    forgetAgentUse(clientId, userId) {
      deleteAgentUse.run(clientId, userId)
    },
    getLastTick() {
      const row = selectMeta.get('last_tick')
      return row && new Date(row.value as string)
    },
    setLastTick(now) {
      upsertMeta.run('last_tick', now.toISOString())
    },
    putSource(keyHash, platform, runnerId, problem, now) {
      upsertSource.run(keyHash, platform, runnerId, now.toISOString(), problem)
    },
    listSources: () =>
      selectSources.all().map((row) => ({
        keyHash: row.key_hash as string,
        platform: row.platform as string,
        runnerId: row.runner_id as string,
        reportedAt: row.reported_at as string,
        problem: row.problem as string | null,
        jobs: row.jobs as number,
      })),
    deleteSource(keyHash) {
      deleteSource.run(keyHash)
    },
    putMirror(jobId, keyHash, { platform, state, nextRun }) {
      upsertMirror.run(jobId, keyHash, platform, state, nextRun)
    },
    listMirrorIds: (keyHash) => selectMirrorIds.all(keyHash).map((row) => row.job_id as string),
    transaction(fn) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const result = fn()
        db.exec('COMMIT')
        return result
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK')
        throw error
      }
    },
    close: () => db.close(),
  }
}
