import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { hubClient } from '../src/hub-client.ts'
import { parse as parseYaml } from 'yaml'
import { applyMirrorReport, originalWarning, runnerApi } from '../src/hub.ts'
import { claudeDesktop } from '../src/imports/claude-desktop.ts'
import { hermes } from '../src/imports/hermes.ts'
import { buildReport, loadSources, newKey, readSource, saveSources, takeoverFile } from '../src/imports/index.ts'
import { localPath } from '../src/imports/reader.ts'
import type { Cache, Source } from '../src/imports/index.ts'
import { mirrorId } from '../src/imports/report.ts'
import type { MirrorReport } from '../src/imports/report.ts'
import { createMcpServer } from '../src/mcp.ts'
import { planEvents } from '../src/plan.ts'
import { startRunner } from '../src/runner.ts'
import { parseSpec } from '../src/spec.ts'
import { openStore } from '../src/store.ts'
import { cli, shellJob, startHub, tempDir, until } from './helpers.ts'

const NOW = new Date('2026-12-26T12:00:00.000Z')
const ADDED = '2026-12-20T00:00:00.000Z'
const KEY = newKey()
const OTHER_KEY = newKey()

const hermesJob = (overrides: Record<string, unknown> = {}) => ({
  id: 'h1',
  name: 'Weekday',
  prompt: 'the hidden prompt',
  enabled: true,
  state: 'scheduled',
  paused_at: null,
  schedule: { kind: 'cron', expr: '0 9 * * 1-5', display: 'weekdays at 9am' },
  next_run_at: '2026-12-28T09:00:00+00:00',
  repeat: { times: null, completed: 0 },
  ...overrides,
})

function hermesHome(jobs: unknown[], config?: string, dir = tempDir()) {
  mkdirSync(join(dir, 'cron'), { recursive: true })
  writeFileSync(join(dir, 'cron', 'jobs.json'), JSON.stringify({ jobs, updated_at: NOW.toISOString() }))
  if (config !== undefined) writeFileSync(join(dir, 'config.yaml'), config)
  return dir
}

const execution = (overrides: Record<string, unknown> = {}) => ({
  id: `e${Math.random()}`,
  job_id: 'h1',
  status: 'completed',
  claimed_at: '2026-12-24T09:00:00.100000+00:00',
  started_at: '2026-12-24T09:02:00.000000+00:00',
  finished_at: '2026-12-24T09:03:00.000000+00:00',
  error: null,
  scheduled_instant: '2026-12-24T09:00:00+00:00',
  ...overrides,
})

function hermesRuns(folder: string, rows: Record<string, unknown>[]) {
  const db = new DatabaseSync(join(folder, 'cron', 'executions.db'))
  db.exec('PRAGMA journal_mode = WAL')
  db.exec(`CREATE TABLE executions (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, source TEXT NOT NULL,
    process_id TEXT NOT NULL, pid INTEGER NOT NULL, status TEXT NOT NULL, claimed_at TEXT NOT NULL, started_at TEXT,
    finished_at TEXT, error TEXT, scheduled_instant TEXT)`)
  const insert = db.prepare(`INSERT INTO executions VALUES (?, ?, 'builtin', 'p', 1, ?, ?, ?, ?, ?, ?)`)
  for (const row of rows) {
    const { id, job_id, status, claimed_at, started_at, finished_at, error, scheduled_instant } = execution(row)
    insert.run(id, job_id, status, claimed_at, started_at, finished_at, error, scheduled_instant)
  }
  db.close()
}

function claudeData(tasks: unknown[], dir = tempDir()) {
  const folder = join(dir, 'claude_profile', 'claude-code-sessions', 'account', 'organization')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'scheduled-tasks.json'), JSON.stringify({ scheduledTasks: tasks, recordedSkips: {} }))
  return dir
}

const read = async (reader: typeof hermes, folder: string) => reader.read(folder, await reader.files(folder))

function hub() {
  const store = openStore(join(tempDir(), 'cronthing.db'))
  store.addRunner('local', 'local')
  store.addRunner('laptop', 'laptop')
  return store
}

const report = (jobs: MirrorReport['sources'][number]['read'], key = KEY): MirrorReport => ({
  timezone: 'Europe/Berlin',
  sources: [{ key, platform: 'hermes', read: jobs }],
})

const original = (overrides: Record<string, unknown> = {}) => ({
  originalId: 'h1',
  name: 'Weekday',
  enabled: true,
  schedule: { cron: '0 9 * * 1-5' },
  ...overrides,
})

test('hermes: cron in the configured zone, a job zone wins, intervals and limited runs give the next run', async () => {
  const folder = hermesHome(
    [
      hermesJob(),
      hermesJob({ id: 'h2', timezone: 'America/New_York' }),
      hermesJob({ id: 'h3', schedule: { kind: 'interval', minutes: 45 }, next_run_at: '2026-12-26T15:45:55.489860+00:00' }),
      hermesJob({ id: 'h4', repeat: { times: 3, completed: 0 } }),
      hermesJob({ id: 'h5', schedule: { kind: 'cron', expr: '0 0 9 * * *' } }),
    ],
    'model: x\ntimezone: Asia/Tokyo\n',
  )
  const { jobs, leftOut } = await read(hermes, folder)
  assert.deepEqual(leftOut, [])
  assert.deepEqual(
    jobs.map(({ originalId, schedule }) => [originalId, schedule]),
    [
      ['h1', { cron: '0 9 * * 1-5', timezone: 'Asia/Tokyo' }],
      ['h2', { cron: '0 9 * * 1-5', timezone: 'America/New_York' }],
      ['h3', { next: '2026-12-26T15:45:55.489Z' }],
      ['h4', { next: '2026-12-28T09:00:00.000Z' }],
      ['h5', { next: '2026-12-28T09:00:00.000Z' }],
    ],
  )
  assert.doesNotMatch(JSON.stringify(jobs), /hidden prompt/)
})

test('hermes: without a configured zone the cron has none, and paused or finished jobs are off', async () => {
  const folder = hermesHome([
    hermesJob(),
    hermesJob({ id: 'h2', enabled: false, state: 'paused', paused_at: NOW.toISOString() }),
    hermesJob({ id: 'h3', state: 'completed', enabled: false, next_run_at: null }),
    hermesJob({ id: 'h4', name: 'bell\u0007  name ' }),
  ])
  const { jobs } = await read(hermes, folder)
  assert.deepEqual(jobs[0]!.schedule, { cron: '0 9 * * 1-5' })
  assert.deepEqual(jobs.map(({ enabled }) => enabled), [true, false, false, true])
  assert.equal(jobs[3]!.name, 'bell   name')
})

test('hermes: a missing file or an unknown shape is a problem, not an empty list', async () => {
  await assert.rejects(read(hermes, tempDir()), /ENOENT/)
  const folder = hermesHome([{ ...hermesJob(), schedule: undefined }])
  await assert.rejects(read(hermes, folder), /jobs\.json is not in the expected format: jobs\.0\.schedule/)
})

test('hermes: how runs ended, at their scheduled time when they started within 15 minutes of it', async () => {
  const folder = hermesHome([hermesJob(), hermesJob({ id: 'h2' })])
  hermesRuns(folder, [
    {},
    { status: 'failed', error: 'provider credential missing', scheduled_instant: null, started_at: '2026-12-24T13:30:00+00:00', claimed_at: '2026-12-24T13:30:00+00:00', finished_at: '2026-12-24T13:31:00+00:00' },
    { status: 'missed', error: 'missed ×36 (collapsed into one catch-up run)', scheduled_instant: '2026-12-22T09:00:00+00:00', started_at: null, claimed_at: '2026-12-23T18:00:00+00:00', finished_at: '2026-12-23T18:00:00+00:00' },
    { status: 'failed', error: 'late', scheduled_instant: '2026-12-22T09:00:00+00:00', claimed_at: '2026-12-23T18:00:01+00:00', started_at: '2026-12-23T18:00:02+00:00', finished_at: '2026-12-23T18:01:00+00:00' },
    { status: 'unknown', scheduled_instant: '2026-12-25T09:00:00+00:00', claimed_at: '2026-12-25T09:00:01+00:00', started_at: '2026-12-25T09:00:02+00:00', finished_at: '2026-12-25T09:30:00+00:00' },
    { status: 'running', scheduled_instant: '2026-12-26T09:00:00+00:00', claimed_at: '2026-12-26T09:00:01+00:00', finished_at: null },
    { job_id: 'h2', status: 'cancelled', error: 'stopped by hand' },
  ])
  const { jobs } = await read(hermes, folder)
  assert.deepEqual(jobs[0]!.runs, [
    { occurrence: '2026-12-25T09:00:00.000Z', status: 'failed', reason: 'unknown', startedAt: '2026-12-25T09:00:02.000Z', endedAt: '2026-12-25T09:30:00.000Z' },
    { occurrence: '2026-12-24T13:30:00.000Z', status: 'failed', reason: 'provider credential missing', startedAt: '2026-12-24T13:30:00.000Z', endedAt: '2026-12-24T13:31:00.000Z' },
    { occurrence: '2026-12-24T09:00:00.000Z', status: 'ok', reason: null, startedAt: '2026-12-24T09:02:00.000Z', endedAt: '2026-12-24T09:03:00.000Z' },
    { occurrence: '2026-12-23T18:00:02.000Z', status: 'failed', reason: 'late', startedAt: '2026-12-23T18:00:02.000Z', endedAt: '2026-12-23T18:01:00.000Z' },
    { occurrence: '2026-12-22T09:00:00.000Z', status: 'skipped', reason: 'missed ×36 (collapsed into one catch-up run)', startedAt: null, endedAt: '2026-12-23T18:00:00.000Z' },
  ])
  assert.deepEqual(jobs[1]!.runs!.map(({ status, reason }) => [status, reason]), [['failed', 'cancelled: stopped by hand']])
  assert.deepEqual(readdirSync(join(folder, 'cron')).sort(), ['executions.db', 'jobs.json'])
})

test('hermes: without runs yet there is no executions file, and a damaged one is a problem', async () => {
  const folder = hermesHome([hermesJob()])
  assert.deepEqual((await read(hermes, folder)).jobs[0]!.runs, [])
  writeFileSync(join(folder, 'cron', 'executions.db'), 'not a database')
  await assert.rejects(read(hermes, folder), /executions\.db cannot be read/)
})

test('a report carries the runs since the source was added and of the last 7 days, newest first', async () => {
  const folder = hermesHome([hermesJob()])
  hermesRuns(folder, [
    { scheduled_instant: '2026-12-19T09:00:00+00:00', started_at: '2026-12-19T09:00:01+00:00' },
    { scheduled_instant: '2026-12-21T09:00:00+00:00', started_at: '2026-12-21T09:00:01+00:00' },
    { scheduled_instant: '2026-12-22T09:00:00+00:00', started_at: '2026-12-22T09:00:01+00:00' },
  ])
  const source: Source = { platform: 'hermes', from: folder, key: KEY, added: ADDED }
  const occurrences = async (now: Date) => {
    const [{ read }] = (await buildReport([source], new Map(), now)).sources
    return 'jobs' in read ? read.jobs[0]!.runs!.map(({ occurrence }) => occurrence) : read.problem
  }
  assert.deepEqual(await occurrences(NOW), ['2026-12-22T09:00:00.000Z', '2026-12-21T09:00:00.000Z'])
  assert.deepEqual(await occurrences(new Date('2026-12-28T12:00:00Z')), ['2026-12-22T09:00:00.000Z'])
})

test('claude-desktop: reads tasks one folder down, cron as is, one-time as its next run, manual ones left out', async () => {
  const folder = claudeData([
    { id: 'weekday', cronExpression: '0 9 * * 1-5', enabled: true, filePath: 'x', cwd: 'y', displayName: 'Weekday' },
    { id: 'once', fireAt: Date.parse('2027-01-04T15:00:00Z'), enabled: true },
    { id: 'done', fireAt: Date.parse('2026-12-01T15:00:00Z'), enabled: false },
    { id: 'manual', enabled: true },
    { id: 'odd', cronExpression: '0 9 L * *', enabled: true },
  ])
  const { jobs, leftOut } = await read(claudeDesktop, folder)
  assert.deepEqual(jobs, [
    { originalId: 'account/organization/weekday', name: 'Weekday', enabled: true, schedule: { cron: '0 9 * * 1-5' } },
    { originalId: 'account/organization/once', name: 'once', enabled: true, schedule: { next: '2027-01-04T15:00:00.000Z' } },
    { originalId: 'account/organization/done', name: 'done', enabled: false, schedule: { next: null } },
  ])
  assert.deepEqual(leftOut.map(({ name, why }) => [name, why]), [
    ['manual', 'it has no schedule and is started only by hand'],
    ['odd', 'cronthing cannot read its schedule 0 9 L * *'],
  ])
})

test('claude-desktop: no task file, or one of another shape, is a problem', async () => {
  await assert.rejects(claudeDesktop.files(tempDir()), /no claude-code-sessions\/\*\/\*\/scheduled-tasks\.json/)
  const folder = claudeData([{ id: 'weekday', cronExpression: '0 9 * * 1-5' }])
  await assert.rejects(read(claudeDesktop, folder), /not in the expected format: scheduledTasks\.0\.enabled/)
})

test('an unchanged file is not read again, a changed one is', async () => {
  const folder = hermesHome([hermesJob()])
  const source: Source = { platform: 'hermes', from: folder, key: KEY, added: ADDED }
  const cache: Cache = new Map()
  const first = await readSource(source, cache)
  assert.equal(await readSource(source, cache), first)
  hermesHome([hermesJob({ name: 'Renamed' })], undefined, folder)
  utimesSync(join(folder, 'cron', 'jobs.json'), NOW, new Date(NOW.getTime() + 60_000))
  assert.equal((await readSource(source, cache)).jobs[0]!.name, 'Renamed')
})

test('hermes: a run that ends while Hermes keeps its database open is read', async () => {
  const folder = hermesHome([hermesJob()])
  hermesRuns(folder, [{ status: 'running', finished_at: null }])
  const source: Source = { platform: 'hermes', from: folder, key: KEY, added: ADDED }
  const cache: Cache = new Map()
  const runs = async () => (await readSource(source, cache)).jobs[0]!.runs!.map(({ status }) => status)
  const db = new DatabaseSync(join(folder, 'cron', 'executions.db'))
  try {
    assert.deepEqual(await runs(), [])
    db.exec("UPDATE executions SET status = 'completed', finished_at = '2026-12-24T09:03:00+00:00'")
    assert.deepEqual(await runs(), ['ok'])
  } finally {
    db.close()
  }
})

test('a report creates mirrors that follow renames, pauses and deletions and keep their history', () => {
  const store = hub()
  const id = mirrorId('hermes', KEY, 'h1')
  applyMirrorReport(store, 'local', report({ jobs: [original()] }), NOW)
  const job = store.getJob(id)!
  assert.equal(job.source, 'import')
  assert.deepEqual(job.spec, {
    id,
    name: 'Weekday',
    schedule: '0 9 * * 1-5',
    timezone: 'Europe/Berlin',
    mode: 'observe',
    platform: 'hermes',
    enabled: true,
    catchup: 'skip',
  })
  store.reportRun(job, '2026-12-25T08:00:00.000Z', 'ok', null, 'app-1', NOW)

  applyMirrorReport(store, 'local', report({ jobs: [original({ name: 'Renamed', enabled: false })] }), NOW)
  assert.equal(store.getJob(id)!.name, 'Renamed')
  assert.deepEqual(store.getJob(id)!.mirror, { platform: 'hermes', state: 'off', nextRun: null })

  applyMirrorReport(store, 'local', report({ jobs: [] }), NOW)
  assert.deepEqual(store.getJob(id)!.mirror, { platform: 'hermes', state: 'removed', nextRun: null })
  assert.equal(store.getJob(id)!.spec.enabled, false)
  assert.equal(store.getRun(id, '2026-12-25T08:00:00.000Z')?.status, 'ok')

  applyMirrorReport(store, 'local', report({ jobs: [original()] }), NOW)
  assert.deepEqual(store.getJob(id)!.mirror, { platform: 'hermes', state: 'on', nextRun: null })
  assert.equal(store.getJob(id)!.spec.enabled, true)
})

test('reported runs are recorded once, never over an earlier result, and not for a job taken over', () => {
  const store = hub()
  const id = mirrorId('hermes', KEY, 'h1')
  applyMirrorReport(
    store,
    'local',
    report({ jobs: [original({ runs: [ended('2026-12-25T09:00:00+01:00', 'ok'), ended('2026-12-24T08:00:00Z', 'skipped', 'missed')] })] }),
    NOW,
  )
  const recorded = () => store.listRecentRuns(id, 10).map(({ occurrence, status, reason }) => [occurrence, status, reason])
  assert.deepEqual(recorded(), [
    ['2026-12-25T08:00:00.000Z', 'ok', null],
    ['2026-12-24T08:00:00.000Z', 'skipped', 'missed'],
  ])
  applyMirrorReport(store, 'local', report({ jobs: [original({ runs: [ended('2026-12-25T08:00:00Z', 'failed', 'later')] })] }), NOW)
  assert.deepEqual(recorded()[0], ['2026-12-25T08:00:00.000Z', 'ok', null])

  store.putJob({ ...shellJob(id), name: 'Mine' }, 'cli', NOW)
  applyMirrorReport(store, 'local', report({ jobs: [original({ runs: [ended('2026-12-26T08:00:00Z', 'ok')] })] }), NOW)
  assert.equal(store.getRun(id, '2026-12-26T08:00:00.000Z'), undefined)
})

test('a problem leaves the mirrors as they were and is shown with the source', () => {
  const store = hub()
  const id = mirrorId('hermes', KEY, 'h1')
  applyMirrorReport(store, 'local', report({ jobs: [original()] }), NOW)
  const before = store.getJob(id)
  applyMirrorReport(store, 'local', report({ problem: 'jobs.json is gone' }), new Date(NOW.getTime() + 1))
  assert.deepEqual(store.getJob(id), before)
  assert.deepEqual(store.listSources().map(({ problem, jobs, reportedAt }) => [problem, jobs, reportedAt]), [
    ['jobs.json is gone', 1, '2026-12-26T12:00:00.001Z'],
  ])
})

test('a next-run-only mirror shows that run on the calendar while it is on', () => {
  const store = hub()
  const id = mirrorId('hermes', KEY, 'h1')
  applyMirrorReport(store, 'local', report({ jobs: [original({ schedule: { next: '2026-12-26T15:45:00+00:00' } })] }), NOW)
  assert.equal(store.getJob(id)!.spec.schedule, null)
  const events = () =>
    planEvents({
      jobs: store.listJobs(),
      leases: [],
      runs: [],
      from: new Date('2026-12-26T00:00:00Z'),
      to: new Date('2026-12-27T00:00:00Z'),
      timezone: 'UTC',
      now: NOW,
    })
  assert.deepEqual(events(), [
    { jobId: id, name: 'Weekday', platform: 'hermes', occurrence: '2026-12-26T15:45:00.000Z', state: null },
  ])
  applyMirrorReport(store, 'local', report({ jobs: [original({ enabled: false, schedule: { next: null } })] }), NOW)
  assert.deepEqual(events(), [])
})

test('a source the runner no longer reports is removed, another runner keeps its own, a user job is not touched', () => {
  const store = hub()
  const userJob = shellJob(mirrorId('hermes', KEY, 'h2'))
  store.putJob(userJob, 'cli', NOW)
  applyMirrorReport(store, 'local', report({ jobs: [original(), original({ originalId: 'h2', name: 'Taken' })] }), NOW)
  applyMirrorReport(store, 'laptop', report({ jobs: [original()] }, OTHER_KEY), NOW)
  assert.equal(store.getJob(userJob.id)!.source, 'cli')
  assert.equal(store.getJob(userJob.id)!.name, userJob.name)

  applyMirrorReport(store, 'local', { timezone: 'UTC', sources: [] }, NOW)
  assert.equal(store.getJob(mirrorId('hermes', KEY, 'h1'))!.mirror?.state, 'removed')
  assert.equal(store.getJob(mirrorId('hermes', OTHER_KEY, 'h1'))!.mirror?.state, 'on')
  assert.deepEqual(store.listSources().map(({ runnerId }) => runnerId), ['laptop'])
})

test('a report is checked as strictly as a job file', () => {
  const store = hub()
  const refused = (input: unknown) => assert.throws(() => applyMirrorReport(store, 'local', input, NOW), { name: 'ZodError' })
  refused(report({ jobs: [original({ schedule: { cron: '0 0 9 * * *' } })] }))
  refused(report({ jobs: [original({ prompt: 'run me' })] }))
  refused(report({ jobs: [original(), original()] }))
  refused(report({ jobs: [original({ name: 'line\nbreak' })] }))
  const run = { occurrence: '2026-12-25T08:00:00Z', status: 'ok', reason: null, startedAt: null, endedAt: null }
  refused(report({ jobs: [original({ runs: [run, { ...run, occurrence: '2026-12-25T09:00:00+01:00' }] })] }))
  refused(report({ jobs: [original({ runs: [{ ...run, status: 'running' }] })] }))
  refused({ ...report({ jobs: [] }), timezone: 'Mars/Base' })
  refused(report({ jobs: [] }, 'short'))
  assert.deepEqual(store.listJobs(), [])
})

async function agent(store: ReturnType<typeof hub>) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await createMcpServer(store, () => NOW, 'app-1').connect(serverSide)
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(clientSide)
  after(() => client.close())
  return async (name: string, args: Record<string, unknown>) => {
    const { content, isError } = await client.callTool({ name, arguments: args })
    const [item] = content
    assert.ok(item?.type === 'text')
    return { text: item.text, refused: isError === true }
  }
}

const ended = (occurrence: string, status: string, reason: string | null = null) => ({
  occurrence,
  status,
  reason,
  startedAt: occurrence,
  endedAt: occurrence,
})

test('a report adds its summary to a run read from the platform and leaves the outcome', async () => {
  const store = hub()
  const id = mirrorId('hermes', KEY, 'h1')
  const at = '2026-12-25T08:00:00.000Z'
  applyMirrorReport(store, 'local', report({ jobs: [original({ runs: [ended(at, 'failed', 'no network')] })] }), NOW)
  const call = await agent(store)
  assert.deepEqual(await call('report_run', { id, status: 'ok', summary: 'all fine', occurrence: at }), {
    text: `recorded the summary of ${id} at ${at}; its outcome, failed, was read from hermes`,
    refused: false,
  })
  const { status, reason, startedAt, summary, reportedBy, imported } = store.getRun(id, at)!
  assert.deepEqual([status, reason, startedAt, summary, reportedBy, imported], ['failed', 'no network', at, 'all fine', 'app-1', true])
})

test('a run read from the platform takes the place of an earlier report and keeps its summary', async () => {
  const store = hub()
  const id = mirrorId('hermes', KEY, 'h1')
  const at = '2026-12-25T08:00:00.000Z'
  applyMirrorReport(store, 'local', report({ jobs: [original()] }), NOW)
  const call = await agent(store)
  assert.equal((await call('report_run', { id, status: 'ok', summary: 'all fine', occurrence: at })).refused, false)
  assert.deepEqual([store.getRun(id, at)!.status, store.getRun(id, at)!.imported], ['ok', false])
  applyMirrorReport(store, 'local', report({ jobs: [original({ runs: [ended(at, 'failed', 'no network')] })] }), NOW)
  const { status, reason, startedAt, summary, reportedBy, imported } = store.getRun(id, at)!
  assert.deepEqual([status, reason, startedAt, summary, reportedBy, imported], ['failed', 'no network', at, 'all fine', 'app-1', true])
})

test('agents see mirrors as added by the platform and cannot register them again', async () => {
  const store = hub()
  applyMirrorReport(store, 'local', report({ jobs: [original()] }), NOW)
  const call = await agent(store)
  const id = mirrorId('hermes', KEY, 'h1')
  assert.equal(JSON.parse((await call('list_jobs', {})).text)[0].addedBy, 'platform')
  const observe = { name: 'Weekday', schedule: '0 9 * * 1-5', mode: 'observe', platform: 'hermes' }
  assert.deepEqual(await call('register_job', { ...observe, id }), {
    text: `${id} mirrors a job on hermes; report its runs with report_run`,
    refused: true,
  })
  assert.deepEqual(await call('register_job', { ...observe, id: 'weekday' }), {
    text: `${id} already mirrors Weekday on hermes; report its runs with report_run`,
    refused: true,
  })
  assert.equal((await call('report_run', { id, status: 'ok', occurrence: '2026-12-25T08:00:00Z' })).refused, false)
})

test('the hub learns mirrors from its own runner, then from a remote one after a move, with the same ids and history', async () => {
  const { store, dataDir, url } = await startHub(() => NOW)
  const folder = hermesHome([hermesJob()])
  const local = join(dataDir, 'local')
  mkdirSync(local)
  await saveSources(local, [{ platform: 'hermes', from: folder, key: KEY, added: ADDED }])
  store.addRunner('local', 'local')
  const id = mirrorId('hermes', KEY, 'h1')

  const builtIn = await startRunner({ api: runnerApi(store, 'local', { dataDir, clock: () => NOW }), adapters: [], dataDir: local, importMs: 20 })
  const job = await until(() => store.getJob(id))
  store.reportRun(job, '2026-12-25T09:00:00.000Z', 'ok', null, 'app-1', NOW)
  await builtIn.stop()

  const moved = join(dataDir, 'moved')
  mkdirSync(moved)
  await saveSources(moved, await loadSources(local))
  store.addRunner('laptop', 'laptop', ['local'], 'laptop-token')
  hermesHome([hermesJob({ name: 'Renamed' })], undefined, folder)
  utimesSync(join(folder, 'cron', 'jobs.json'), NOW, new Date(NOW.getTime() + 60_000))
  const remote = await startRunner({ api: hubClient(url, 'laptop-token'), adapters: [], dataDir: moved, importMs: 20 })
  await until(() => store.getJob(id)?.name === 'Renamed')
  await remote.stop()
  assert.equal(store.getRun(id, '2026-12-25T09:00:00.000Z')?.status, 'ok')
  assert.deepEqual(store.listSources().map(({ runnerId, problem }) => [runnerId, problem]), [['laptop', null]])
})

test('import add, list and remove keep the sources of this computer', async () => {
  const dataDir = tempDir()
  const folder = hermesHome([hermesJob(), hermesJob({ id: 'h2', schedule: { kind: 'interval', minutes: 45 } })])
  const added = await cli('import', 'add', 'hermes', '--from', folder, '--data-dir', dataDir)
  assert.equal(added.code, 0, added.stderr)
  const [source] = await loadSources(dataDir)
  const id = mirrorId('hermes', source!.key, 'h1')
  assert.match(added.stdout, new RegExp(`^importing hermes; .*\\nhermes from ${folder}\\n\\t${id}\\ton\\t0 9 \\* \\* 1-5\\tWeekday\\n\\thermes-\\w{8}\\ton\\tnext 2026-12-28T09:00:00.000Z\\tWeekday\\n$`))
  assert.equal((await cli('import', 'list', '--data-dir', dataDir)).stdout, added.stdout.slice(added.stdout.indexOf('\n') + 1))
  assert.match((await cli('import', 'add', 'hermes', '--from', folder, '--data-dir', dataDir)).stderr, /already imported/)
  assert.match((await cli('import', 'add', 'claude-desktop', '--data-dir', dataDir)).stderr, /pass --from/)
  assert.match((await cli('import', 'add', 'codex-desktop', '--data-dir', dataDir)).stderr, /unknown platform codex-desktop/)
  assert.equal((await cli('import', 'remove', 'hermes', '--data-dir', dataDir)).code, 0)
  assert.deepEqual(await loadSources(dataDir), [])
  assert.match((await cli('import', 'list', '--data-dir', dataDir)).stdout, /^no platforms are imported/)
})

test('a Windows path becomes its WSL path, a POSIX path stays', () => {
  assert.equal(localPath('C:\\work\\notes'), '/mnt/c/work/notes')
  assert.equal(localPath('D:/data'), '/mnt/d/data')
  assert.equal(localPath('/srv/work'), '/srv/work')
})

function claudeTask(folder: string, task: Record<string, unknown>) {
  const skill = join(tempDir(), 'SKILL.md')
  writeFileSync(skill, '---\nname: weekday\ndescription: d\n---\n\nSay ok.\nThen stop.\n')
  return claudeData([{ id: 'weekday', enabled: true, filePath: skill, permissionMode: 'auto', ...task }], folder)
}

test('import edit prints a Claude task as a job file that cronthing add accepts', async () => {
  const folder = claudeTask(tempDir(), { cronExpression: '0 9 * * 1-5', cwd: '/srv/notes' })
  const source: Source = { platform: 'claude-desktop', from: folder, key: KEY, added: ADDED }
  const id = mirrorId('claude-desktop', KEY, 'account/organization/weekday')
  const text = await takeoverFile([source], id)
  assert.match(text, /^# Taken over from claude-desktop, where it is weekday \(account\/organization\/weekday\)\.\n/)
  assert.match(text, /\n# Not carried over: the permission mode auto, a model or effort chosen in the app, its notifications in the app\.\n/)
  assert.match(text, /\n# After cronthing add, switch the original off in claude-desktop, or both run\.\n/)
  assert.deepEqual(parseSpec(parseYaml(text)), {
    id,
    name: 'weekday',
    schedule: '0 9 * * 1-5',
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    mode: 'trigger',
    enabled: true,
    catchup: 'skip',
    platform: 'claude-code',
    run: {
      adapter: 'claude-code',
      prompt: 'Say ok.\nThen stop.',
      cwd: '/srv/notes',
      labels: ['local'],
      timeoutMs: 900_000,
      maxAttempts: 1,
      secrets: [],
      access: 'read-only',
    },
  })
})

test('import edit leaves schedule and adapter empty when cronthing cannot fill them, so add refuses the file', async () => {
  const folder = hermesHome([
    hermesJob({
      id: 'h2',
      schedule: { kind: 'interval', minutes: 45, display: 'every 45m' },
      schedule_display: 'every 45m',
      model: 'big',
      skills: ['notes'],
      deliver: 'telegram',
    }),
  ])
  const text = await takeoverFile([{ platform: 'hermes', from: folder, key: KEY, added: ADDED }], mirrorId('hermes', KEY, 'h2'))
  assert.match(text, /\n# Not carried over: the model big, the skills notes, delivery to telegram\.\n/)
  assert.match(text, /\n# Its schedule there is every 45m, which has no cron equivalent: fill in schedule\.\n/)
  assert.match(text, /\n# cronthing cannot run hermes: set run\.adapter to claude-code, codex or shell\.\n/)
  assert.match(text, /\nprompt: the hidden prompt\n|\n {2}prompt: the hidden prompt\n/)
  assert.throws(() => parseSpec(parseYaml(text)), /schedule: cron expression needs five fields.*run\.adapter/)
  await assert.rejects(takeoverFile([{ platform: 'hermes', from: folder, key: KEY, added: ADDED }], 'hermes-00000000'), /no imported job/)
})

test('a taken-over job keeps its history, is not overwritten and warns until its original is off', () => {
  const store = hub()
  const id = mirrorId('hermes', KEY, 'h1')
  applyMirrorReport(store, 'local', report({ jobs: [original()] }), NOW)
  store.reportRun(store.getJob(id)!, '2026-12-25T08:00:00.000Z', 'ok', null, 'app-1', NOW)
  const taken = shellJob(id, {}, { name: 'Mine' })
  store.putJob(taken, 'cli', NOW)
  assert.equal(originalWarning(store.getJob(id)!), 'the original is still on in hermes, switch it off there, or both run')

  applyMirrorReport(store, 'local', report({ jobs: [original({ name: 'Theirs' })] }), NOW)
  assert.deepEqual(store.getJob(id)!.spec, taken)
  assert.equal(store.getRun(id, '2026-12-25T08:00:00.000Z')?.status, 'ok')
  assert.ok(originalWarning(store.getJob(id)!))

  applyMirrorReport(store, 'local', report({ jobs: [original({ enabled: false })] }), NOW)
  assert.equal(originalWarning(store.getJob(id)!), undefined)
  applyMirrorReport(store, 'local', report({ jobs: [] }), NOW)
  assert.equal(store.getJob(id)!.mirror?.state, 'removed')
  assert.deepEqual(store.getJob(id)!.spec, taken)
})

test('cronthing add takes a mirror over and warns, list keeps warning', async () => {
  const dataDir = tempDir()
  const store = openStore(join(dataDir, 'cronthing.db'))
  const id = mirrorId('hermes', KEY, 'h1')
  applyMirrorReport(store, 'local', report({ jobs: [original()] }), NOW)
  store.close()
  const file = join(dataDir, 'job.yaml')
  writeFileSync(file, `id: ${id}\nname: Mine\nschedule: 0 9 * * 1-5\nmode: trigger\nrun:\n  adapter: shell\n  prompt: 'true'\n`)
  const added = await cli('add', file, '--data-dir', dataDir)
  assert.equal(added.stdout, `took over ${id}\n`)
  assert.equal(added.stderr, 'warning: the original is still on in hermes, switch it off there, or both run\n')
  const listed = await cli('list', '--data-dir', dataDir)
  assert.equal(listed.stdout, `${id}\tenabled (hermes still runs the original)\t0 9 * * 1-5\tUTC\tshell\tMine\n`)
})
