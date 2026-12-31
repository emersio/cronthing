import assert from 'node:assert/strict'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { runnerApi } from '../src/hub.ts'
import { createMcpServer } from '../src/mcp.ts'
import { tick } from '../src/scheduler.ts'
import { parseSpec } from '../src/spec.ts'
import { openStore } from '../src/store.ts'
import { shellJob, tempDir } from './helpers.ts'

const T = Date.parse('2026-01-01T00:00:00Z')
const iso = (ms: number) => new Date(T + ms).toISOString()
const HOUR = 3_600_000
const APP = 'app-1'
const DAY = 24 * HOUR

const inbox = (run: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) => ({
  id: 'inbox',
  name: 'Inbox',
  schedule: '0 * * * *',
  mode: 'trigger',
  run: { adapter: 'claude-code', prompt: 'Summarize the inbox', ...run },
  ...overrides,
})
const seen = (overrides: Record<string, unknown> = {}) => ({
  id: 'seen',
  name: 'Seen',
  schedule: '0 3 * * *',
  mode: 'observe',
  platform: 'openclaw',
  ...overrides,
})

const caller = (client: Client) => async (name: string, args: Record<string, unknown>) => {
  const { content, isError } = await client.callTool({ name, arguments: args })
  const [item] = content
  assert.ok(item?.type === 'text')
  return { text: item.text, refused: isError === true }
}

async function connected() {
  const dataDir = tempDir()
  const store = openStore(join(dataDir, 'cronthing.db'))
  const time = { ms: 0 }
  const clock = () => new Date(T + time.ms)
  const client = new Client({ name: 'test', version: '1' })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await Promise.all([createMcpServer(store, clock, APP).connect(serverSide), client.connect(clientSide)])
  after(() => client.close())
  return { dataDir, store, time, clock, client, call: caller(client) }
}

test('a trigger job registered by an agent is fired by the scheduler and claimed read-only', async () => {
  const { dataDir, store, time, clock, call } = await connected()
  tick(store, clock())
  const cwd = '/srv/project'
  assert.deepEqual(await call('register_job', inbox({ timeout: '5m', cwd })), {
    text: 'registered inbox; it fires on schedule while cronthing serve is up',
    refused: false,
  })
  const job = store.getJob('inbox')!
  assert.deepEqual([job.source, job.spec], ['mcp', parseSpec(inbox({ timeout: '5m', cwd }))])

  time.ms = HOUR - 15_000
  tick(store, clock())
  assert.deepEqual(store.listLeases(['pending']), [])
  time.ms = HOUR
  tick(store, clock())
  const [lease] = store.listLeases(['pending'])
  assert.deepEqual([lease!.jobId, lease!.occurrence, lease!.origin], ['inbox', iso(HOUR), 'schedule'])
  store.addRunner('r1', 'r1')
  const api = runnerApi(store, 'r1', { dataDir, clock })
  await api.hello({ labels: [], adapters: [{ id: 'claude-code', version: '1' }] })
  const claim = (await api.claim(0, new AbortController().signal))!
  assert.deepEqual([claim.occurrence, claim.job.run!.access], [iso(HOUR), 'read-only'])
})

test('an agent may change its own job and register an observe job', async () => {
  const { store, call } = await connected()
  await call('register_job', inbox())
  assert.match((await call('register_job', inbox({ adapter: 'codex', access: 'read-only' }))).text, /^updated inbox;/)
  assert.equal(store.getJob('inbox')!.spec.platform, 'codex')
  assert.deepEqual(await call('register_job', seen()), {
    text: 'registered seen; report each run with report_run',
    refused: false,
  })
})

test('each limit on a registered job is refused by name and points to the user', async () => {
  const { store, call } = await connected()
  const cases: [Record<string, unknown>, RegExp][] = [
    [inbox({ adapter: 'shell' }), /run\.adapter: .*not shell/],
    [inbox({ adapter: 'shell', access: 'full' }), /run\.adapter: .*not shell/],
    [inbox({ adapter: 'shell', access: 'read-only' }), /run\.adapter: .*not shell/],
    [inbox({ access: 'workspace' }), /run\.access: .*not workspace/],
    [inbox({ access: 'full' }), /run\.access: .*not full/],
    [inbox({ secrets: ['TOKEN'] }), /run\.secrets: /],
  ]
  for (const [args, rule] of cases) {
    const { text, refused } = await call('register_job', args)
    assert.equal(refused, true)
    assert.match(text, rule)
    assert.match(text, /the user can do it with cronthing add <file\.yaml>$/)
  }
  assert.deepEqual(store.listJobs(), [])
})

test('a zone name that only resembles one in use is refused', async () => {
  const { store, call } = await connected()
  assert.equal((await call('register_job', inbox({}, { timezone: 'America/New_York' }))).refused, false)
  const { text, refused } = await call('register_job', inbox({}, { id: 'other', timezone: 'America/New_Yor\u212A' }))
  assert.deepEqual([refused, text], [true, 'timezone: unknown time zone'])
  assert.deepEqual(store.listJobs().map((job) => job.id), ['inbox'])
})

test('an agent cannot overwrite a job the user added, by id or by name', async () => {
  const { store, call } = await connected()
  const { id: _, ...unnamed } = inbox({}, { name: 'Mine' })
  for (const spec of [parseSpec(inbox()), parseSpec(unnamed), parseSpec(seen())]) store.putJob(spec, 'cli', new Date(T))
  const jobs = store.listJobs()
  for (const args of [inbox({ prompt: 'other' }), unnamed, seen({ enabled: false }), inbox({}, { id: 'seen' })]) {
    const { text, refused } = await call('register_job', args)
    assert.equal(refused, true)
    assert.match(text, /was added by the user, an agent may not change it; the user can do it with cronthing add <file\.yaml>$/)
  }
  assert.deepEqual(store.listJobs(), jobs)
})

test('an invalid spec is refused with the problem', async () => {
  const { store, call } = await connected()
  const cases: [Record<string, unknown>, RegExp][] = [
    [{}, /name: .*schedule: .*mode: /],
    [inbox({}, { schedule: 'often' }), /schedule: /],
    [inbox({ timeout: 5 }), /run\.timeout: /],
    [inbox({ acces: 'full' }), /acces/],
  ]
  for (const [args, problem] of cases) {
    const { text, refused } = await call('register_job', args)
    assert.equal(refused, true)
    assert.match(text, problem)
  }
  assert.deepEqual(store.listJobs(), [])
})

test('run_now queues any trigger job and refuses observe and unknown ones', async () => {
  const { store, call } = await connected()
  store.putJob(shellJob('mine'), 'cli', new Date(T))
  await call('register_job', seen())
  assert.deepEqual(await call('run_now', { id: 'mine' }), {
    text: `queued mine at ${iso(0)}; it runs while cronthing serve is up`,
    refused: false,
  })
  assert.equal(store.getLease('mine', iso(0))!.origin, 'manual')
  assert.match((await call('run_now', { id: 'seen' })).text, /seen is an observe job/)
  assert.deepEqual(await call('run_now', { id: 'none' }), { text: 'no job none', refused: true })
})

test('report_run records the latest scheduled occurrence and replaces an earlier report', async () => {
  const { store, time, call } = await connected()
  await call('register_job', seen())
  time.ms = HOUR
  assert.equal((await call('report_run', { id: 'seen', status: 'ok' })).text, `recorded seen at ${iso(HOUR)} as ok`)
  time.ms = DAY + 5 * HOUR
  const latest = iso(DAY + 3 * HOUR)
  assert.deepEqual(await call('report_run', { id: 'seen', status: 'failed', summary: 'no network' }), {
    text: `recorded seen at ${latest} as failed`,
    refused: false,
  })
  const run = store.getRun('seen', latest)!
  assert.deepEqual([run.status, run.summary, run.endedAt, run.runnerId], ['failed', 'no network', iso(time.ms), null])
  await call('report_run', { id: 'seen', status: 'ok' })
  assert.deepEqual([store.getRun('seen', latest)!.status, store.getRun('seen', latest)!.summary], ['ok', null])

  assert.equal((await call('report_run', { id: 'seen', status: 'ok', occurrence: '2026-01-01T04:00:00+01:00' })).refused, false)
  assert.equal(store.getRun('seen', iso(3 * HOUR))!.status, 'ok')
})

test('a report carries the app that made it', async () => {
  const { store, call } = await connected()
  await call('register_job', seen())
  await call('report_run', { id: 'seen', status: 'ok', occurrence: iso(3 * HOUR) })
  assert.equal(store.getRun('seen', iso(3 * HOUR))!.reportedBy, APP)
})

async function besideAnotherJob() {
  const hub = await connected()
  const { store, time, clock, dataDir } = hub
  store.putJob(shellJob('other', {}, { schedule: '0 * * * *' }), 'cli', clock())
  store.addRunner('r1', 'r1')
  const api = runnerApi(store, 'r1', { dataDir, clock })
  await api.hello({ labels: [], adapters: [{ id: 'claude-code', version: '1' }] })
  const reachHour = (hour: number) => {
    for (const early of [15_000, 0]) {
      time.ms = hour * HOUR - early
      tick(store, clock())
    }
    assert.ok(store.getLease('other', iso(hour * HOUR)), `other fired at hour ${hour}`)
  }
  const claim = async () => {
    const { job, occurrence, attempt } = (await api.claim(0, new AbortController().signal))!
    return { jobId: job.id, occurrence, attempt }
  }
  return { ...hub, api, reachHour, claim }
}

const observed = seen({ id: 'inbox', schedule: '0 * * * *' })
const ownRun = `inbox at ${iso(HOUR)} is cronthing's own run, a report cannot replace it`

for (const ending of ['completes', 'expires']) {
  test(`a report cannot take the place of a leased run that later ${ending}`, async () => {
    const { store, call, api, reachHour, claim } = await besideAnotherJob()
    await call('register_job', inbox())
    reachHour(1)
    const lease = await claim()
    await call('register_job', observed)
    assert.deepEqual(await call('report_run', { id: 'inbox', status: 'ok' }), { text: ownRun, refused: true })
    if (ending === 'completes') await api.complete(lease, { status: 'failed', exitCode: 3, adapterVersion: '1' })
    reachHour(2)
    reachHour(3)
    assert.equal(store.getRun('inbox', iso(HOUR))!.status, 'failed')
  })
}

test('a report cannot take the place of a pending run that is later skipped', async () => {
  const { store, call, reachHour } = await besideAnotherJob()
  await call('register_job', inbox())
  reachHour(1)
  await call('register_job', observed)
  assert.deepEqual(await call('report_run', { id: 'inbox', status: 'ok' }), { text: ownRun, refused: true })
  await call('register_job', inbox())
  reachHour(2)
  reachHour(3)
  assert.equal(store.getRun('inbox', iso(HOUR))!.status, 'skipped')
})

test('an occurrence reported ahead of time is not run again', async () => {
  const { store, call, reachHour } = await besideAnotherJob()
  await call('register_job', observed)
  assert.equal((await call('report_run', { id: 'inbox', status: 'ok', occurrence: iso(HOUR) })).refused, false)
  await call('register_job', inbox())
  reachHour(1)
  assert.equal(store.getLease('inbox', iso(HOUR)), undefined)
  reachHour(2)
  assert.equal(store.getLease('inbox', iso(2 * HOUR))!.state, 'pending')
  assert.equal(store.getRun('inbox', iso(HOUR))!.status, 'ok')
})

test('a report cannot erase the finished run of a job the user switched to observe', async () => {
  const { store, clock, call, api, reachHour, claim } = await besideAnotherJob()
  store.putJob(parseSpec(inbox()), 'cli', clock())
  reachHour(1)
  await api.complete(await claim(), { status: 'failed', exitCode: 3, adapterVersion: '1' })
  const run = store.getRun('inbox', iso(HOUR))!
  assert.deepEqual([run.status, run.exitCode, run.runnerId], ['failed', 3, 'r1'])
  store.putJob(parseSpec(observed), 'cli', clock())
  assert.deepEqual(await call('report_run', { id: 'inbox', status: 'ok' }), { text: ownRun, refused: true })
  assert.deepEqual(store.getRun('inbox', iso(HOUR)), run)
})

test('report_run looks back 31 days at most', async () => {
  const { store, time, call } = await connected()
  await call('register_job', seen({ schedule: '0 0 2 1 *' }))
  time.ms = 32 * DAY - 1
  await call('report_run', { id: 'seen', status: 'ok' })
  assert.ok(store.getRun('seen', iso(DAY)))
  time.ms = 32 * DAY
  await call('report_run', { id: 'seen', status: 'ok' })
  assert.ok(store.getRun('seen', iso(32 * DAY)))
})

test('report_run refuses trigger and unknown jobs and malformed input', async () => {
  const { store, call } = await connected()
  await call('register_job', inbox())
  await call('register_job', seen())
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ id: 'inbox', status: 'ok' }, /^inbox is a trigger job, its runner reports it$/],
    [{ id: 'none', status: 'ok' }, /^no job none$/],
    [{ id: 'seen', status: 'skipped' }, /status/],
    [{ id: 'seen', status: 'ok', occurence: iso(0) }, /occurence/],
    [{ id: 'seen', status: 'ok', occurrence: 'today' }, /occurrence/],
    [{ id: 'seen', status: 'ok', summary: 'x'.repeat(2_001) }, /summary/],
  ]
  for (const [args, problem] of cases) {
    const { text, refused } = await call('report_run', args)
    assert.equal(refused, true, text)
    assert.match(text, problem)
  }
  assert.deepEqual(store.listRunStatuses(new Date(0), new Date(T + DAY)), [])
})

const reader = (call: ReturnType<typeof caller>) => async (name: string, args: Record<string, unknown> = {}) => {
  const { text, refused } = await call(name, args)
  assert.equal(refused, false, text)
  return { text, value: JSON.parse(text) }
}

test('list_jobs shows every job with its next time and last run, but no prompt', async () => {
  const { store, clock, time, call } = await connected()
  const mine = { cwd: '/srv/private', prompt: 'echo hidden' }
  store.putJob(shellJob('mine', mine, { name: 'Mine', timezone: 'Europe/Berlin' }), 'cli', clock())
  store.putJob(shellJob('off', mine, { enabled: false }), 'cli', clock())
  await call('register_job', seen())
  time.ms = 4 * HOUR
  await call('report_run', { id: 'seen', status: 'failed' })

  const { text, value } = await reader(call)('list_jobs')
  const common = { mode: 'trigger', platform: 'shell', schedule: '0 3 * * *', addedBy: 'user', lastRun: null }
  assert.deepEqual(value, [
    { ...common, id: 'mine', name: 'Mine', enabled: true, timezone: 'Europe/Berlin', next: iso(DAY + 2 * HOUR) },
    { ...common, id: 'off', name: 'off', enabled: false, timezone: 'UTC', next: null },
    {
      id: 'seen',
      name: 'Seen',
      mode: 'observe',
      platform: 'openclaw',
      enabled: true,
      schedule: '0 3 * * *',
      timezone: 'UTC',
      addedBy: 'agent',
      next: iso(DAY + 3 * HOUR),
      lastRun: { occurrence: iso(3 * HOUR), state: 'failed' },
    },
  ])
  assert.doesNotMatch(text, /hidden|private/)
})

test('list_jobs finds a next time up to a year ahead', async () => {
  const { store, clock, call } = await connected()
  const schedules = { daily: '0 0 * * *', yearly: '0 0 31 12 *', never: '0 0 30 2 *' }
  for (const [id, schedule] of Object.entries(schedules)) store.putJob(shellJob(id, {}, { schedule }), 'cli', clock())
  const { value } = await reader(call)('list_jobs')
  assert.deepEqual(
    value.map(({ id, next }: { id: string; next: string | null }) => [id, next]),
    [['daily', iso(DAY)], ['never', null], ['yearly', iso(364 * DAY)]],
  )
})

test('show_job gives the newest runs of a job the user added, without its spec', async () => {
  const { store, api, clock, call, reachHour, claim } = await besideAnotherJob()
  const prompt = 'Summarize the hidden inbox'
  store.putJob(parseSpec(inbox({ prompt })), 'cli', clock())
  reachHour(1)
  await api.complete(await claim(), { status: 'ok', exitCode: 0, summary: 'three open questions', adapterVersion: '1' })
  reachHour(2)
  const show = reader(call)
  const { text, value } = await show('show_job', { id: 'inbox' })
  assert.deepEqual([value.id, value.addedBy, value.next, 'spec' in value], ['inbox', 'user', iso(3 * HOUR), false])
  assert.deepEqual(value.runs, [
    {
      occurrence: iso(2 * HOUR),
      state: 'pending',
      reason: 'no runner is connected',
      exitCode: null,
      summary: null,
      startedAt: null,
      endedAt: null,
    },
    {
      occurrence: iso(HOUR),
      state: 'ok',
      reason: null,
      exitCode: 0,
      summary: 'three open questions',
      startedAt: iso(HOUR),
      endedAt: iso(HOUR),
    },
  ])
  assert.doesNotMatch(text, /hidden/)
  assert.deepEqual((await show('show_job', { id: 'inbox', limit: 1 })).value.runs, value.runs.slice(0, 1))
})

test("show_job withholds what an agent's job found, also after the user adds a job with its id", async () => {
  const { store, api, clock, call, reachHour, claim } = await besideAnotherJob()
  await call('register_job', inbox())
  reachHour(1)
  await api.complete(await claim(), { status: 'ok', exitCode: 0, summary: 'the hidden answer', adapterVersion: '1' })
  const show = reader(call)
  const first = await show('show_job', { id: 'inbox' })
  assert.deepEqual([first.value.runs[0].state, first.value.runs[0].summary], ['ok', null])
  assert.doesNotMatch(first.text, /hidden/)

  store.putJob(parseSpec(inbox()), 'cli', clock())
  reachHour(2)
  await api.complete(await claim(), { status: 'ok', exitCode: 0, summary: 'three open questions', adapterVersion: '1' })
  const { text, value } = await show('show_job', { id: 'inbox' })
  assert.deepEqual(value.runs.map(({ summary }: { summary: string | null }) => summary), ['three open questions', null])
  assert.doesNotMatch(text, /hidden/)
})

test('show_job says why a run waits and gives the exit code of a shell run, not its output', async () => {
  const { store, dataDir, clock, call } = await connected()
  store.putJob(shellJob('mine'), 'cli', clock())
  await call('run_now', { id: 'mine' })
  const show = reader(call)
  assert.equal((await show('show_job', { id: 'mine' })).value.runs[0].reason, 'no runner is connected')

  store.addRunner('r1', 'r1')
  const api = runnerApi(store, 'r1', { dataDir, clock })
  await api.hello({ labels: [], adapters: [{ id: 'shell', version: '1' }] })
  const { occurrence, attempt } = (await api.claim(0, new AbortController().signal))!
  const lease = { jobId: 'mine', occurrence, attempt }
  await api.complete(lease, { status: 'failed', exitCode: 3, summary: 'TOKEN=abc', adapterVersion: '1' })
  const { text, value } = await show('show_job', { id: 'mine' })
  const [{ state, exitCode, summary }] = value.runs
  assert.deepEqual([state, exitCode, summary], ['failed', 3, null])
  assert.doesNotMatch(text, /TOKEN/)
})

test('show_job gives the full spec of a job an agent added until the user replaces it', async () => {
  const { store, clock, call } = await connected()
  await call('register_job', inbox())
  const show = reader(call)
  const { value } = await show('show_job', { id: 'inbox' })
  assert.deepEqual([value.addedBy, value.spec, value.runs], ['agent', parseSpec(inbox()), []])
  store.putJob(parseSpec(inbox()), 'cli', clock())
  assert.equal('spec' in (await show('show_job', { id: 'inbox' })).value, false)
})

test('show_job refuses an unknown job and a limit out of range', async () => {
  const { call } = await connected()
  await call('register_job', seen())
  assert.deepEqual(await call('show_job', { id: 'none' }), { text: 'no job none', refused: true })
  for (const limit of [0, 101, 1.5]) assert.equal((await call('show_job', { id: 'seen', limit })).refused, true)
})
