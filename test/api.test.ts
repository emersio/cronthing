import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { coloursOf } from '../src/colours.ts'
import { linkFeed, pairRunner, runNow, runnerApi } from '../src/hub.ts'
import type { RunnerApi } from '../src/runner-api.ts'
import { sha256, specHash } from '../src/spec.ts'
import { openStore } from '../src/store.ts'
import type { Store } from '../src/store.ts'
import { setPassword } from '../src/owner.ts'
import { browser, rawRequest, shellJob, signedIn, startHub } from './helpers.ts'
import { registerApp } from './oauth.ts'

const CREATED = new Date('2026-01-01T00:00:00Z')
const OCCURRENCE = '2026-01-05T03:00:00.000Z'

async function api(clock?: () => Date) {
  const hub = await startHub(clock)
  const visit = await signedIn(hub)
  const get = async (path: string) => {
    const response = await visit(path)
    return { status: response.status, type: response.headers.get('content-type'), body: await response.text() }
  }
  const json = async (path: string) => {
    const { status, body } = await get(path)
    assert.equal(status, 200, body)
    return JSON.parse(body)
  }
  const connect = async () => {
    const { id, token } = pairRunner(hub.store, 'box', ['home'])
    const runner = runnerApi(hub.store, id, { dataDir: hub.dataDir, clock: () => new Date() })
    await runner.hello({ adapters: [{ id: 'shell', version: 'posix' }] })
    return { id, token, runner }
  }
  const add = (job = shellJob('job')) => {
    hub.store.putJob(job, 'cli', CREATED)
    return job
  }
  return { ...hub, get, json, connect, add }
}

async function claim(runner: RunnerApi) {
  const { job, occurrence, attempt } = (await runner.claim(0, new AbortController().signal))!
  return { jobId: job.id, occurrence, attempt }
}

const occurrence = (minute: number) => new Date(CREATED.getTime() + minute * 60_000).toISOString()

function addBusy(store: Store): void {
  const job = store.putJob({ ...shellJob('seen'), mode: 'observe', platform: 'cron', run: undefined }, 'cli', CREATED)
  store.transaction(() => {
    for (let minute = 0; minute < 120; minute++) {
      if (minute % 2) store.createLease('seen', occurrence(minute), 'manual', job.hash)
      else store.reportRun(job, occurrence(minute), 'ok', `run ${minute}`, 'app-1', CREATED)
    }
  })
}

test('the plan endpoint returns every job and the events with their state', async () => {
  const { store, json, add } = await api()
  const job = add()
  add(shellJob('idle', {}, { name: 'Idle', enabled: false }))
  store.createLease('job', OCCURRENCE, 'schedule', specHash(job))
  store.createLease('job', '2026-01-06T03:30:00.000Z', 'manual', specHash(job))
  store.createLease('job', '2026-01-07T00:00:00.000Z', 'manual', specHash(job))
  store.skipLease(store.getLease('job', OCCURRENCE)!, 'r', new Date())
  const event = (occurrence: string, state: string | null) => ({ jobId: 'job', name: 'job', platform: 'shell', occurrence, state })
  assert.deepEqual(await json('/api/plan?from=2026-01-05T00:00:00Z&to=2026-01-07T01:00:00%2B01:00&tz=Europe/Berlin'), {
    jobs: [
      { id: 'idle', name: 'Idle', platform: 'shell', mode: 'trigger', enabled: false, removed: false },
      { id: 'job', name: 'job', platform: 'shell', mode: 'trigger', enabled: true, removed: false },
    ],
    events: [
      { ...event(OCCURRENCE, 'skipped'), note: 'r', tookMs: null },
      event('2026-01-06T03:00:00.000Z', null),
      event('2026-01-06T03:30:00.000Z', 'pending'),
    ],
    colours: coloursOf({ picked: {}, given: {} }, ['shell']),
  })
})

test('a picked colour is saved for every browser until the owner goes back to the original', async () => {
  const hub = await api()
  hub.add()
  const [one, other] = [await signedIn(hub), await signedIn(hub)]
  const pick = async (colour: string | null) => (await (await one('/api/colours', { app: 'shell', colour })).json()).colours
  const seen = async () => (await (await other('/api/plan?from=2026-01-05T00:00:00Z&to=2026-01-06T00:00:00Z&tz=UTC')).json()).colours
  const { shell: original } = await seen()
  const picked = await pick('#00ff00')
  assert.deepEqual([picked.shell.hex, picked.shell.picked], ['#00ff00', true])
  assert.deepEqual(await seen(), picked)
  await setPassword(hub.auth, 'admin', 'correct horse 1')
  assert.equal(hub.store.getColours().picked.shell, '#00ff00')
  const again = await signedIn(hub)
  assert.deepEqual(await (await again('/api/colours', { app: 'shell', colour: null })).json(), { colours: { shell: original } })
  await again('/api/colours', { app: 'shell', colour: original.hex })
  assert.deepEqual(hub.store.getColours().picked, {})
})

test('a colour is refused from strangers, other pages and in any other form', async () => {
  const hub = await api()
  hub.add()
  const visit = await signedIn(hub)
  const good = { app: 'shell', colour: '#00ff00' }
  assert.deepEqual(await (await browser(hub.url)('/api/colours', good)).json(), { error: 'sign in first' })
  assert.equal((await browser(hub.url)('/api/colours', good)).status, 401)
  const bad = [{ ...good, colour: 'red' }, { ...good, colour: '#fff' }, { ...good, colour: '#00FF00' }, { app: 'shell' }, { colour: '#00ff00' }, { ...good, app: 'codex' }, null, 'text']
  for (const body of bad) assert.equal((await visit('/api/colours', body)).status, 400, JSON.stringify(body))
  assert.equal((await visit('/api/colours', { ...good, more: 'x'.repeat(17_000) })).status, 413)
  assert.equal((await hub.get('/api/colours')).status, 404)
  const link = hub.store.createOwnerSetup('link', new Date())
  const signIn = await fetch(`${hub.url}/api/auth/owner/link`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: hub.url }, body: JSON.stringify({ token: link }),
  })
  const cookie = signIn.headers.getSetCookie().map((text) => text.split(';')[0]).join('; ')
  const post = async (headers: Record<string, string>, body = JSON.stringify(good)) =>
    (await rawRequest(hub.port, '/api/colours', { method: 'POST', headers: { host: `localhost:${hub.port}`, cookie, ...headers }, body })).status
  for (const site of ['same-site', 'cross-site', 'none']) assert.equal(await post({ 'sec-fetch-site': site }), 403, site)
  assert.equal(await post({ host: 'cron.example.com' }), 403)
  assert.equal(await post({}, 'not json'), 400)
  assert.deepEqual(hub.store.getColours().picked, {})
  assert.equal(await post({ 'sec-fetch-site': 'same-origin' }), 200)
})

test('an app nobody knows keeps the colour it first got', async () => {
  const { dataDir, store, json } = await api()
  const observe = (platform: string) =>
    store.putJob({ ...shellJob(platform), mode: 'observe', platform, run: undefined }, 'cli', CREATED)
  const colours = async () => (await json('/api/plan?from=2026-01-05T00:00:00Z&to=2026-01-06T00:00:00Z&tz=UTC')).colours
  observe('n8n')
  const first = await colours()
  assert.deepEqual(Object.keys(first), ['n8n'])
  observe('aider')
  const second = await colours()
  assert.deepEqual(second.n8n, first.n8n)
  assert.notEqual(second.aider.hex, first.n8n.hex)
  const reopened = openStore(join(dataDir, 'cronthing.db'))
  assert.deepEqual(coloursOf(reopened.getColours(), ['aider', 'n8n']), second)
})

test('after a schedule edit the days before it show the real runs and none of the new times', async () => {
  const { store, json } = await api()
  const job = store.putJob(shellJob('job'), 'cli', CREATED)
  for (const day of ['02', '03']) {
    const occurrence = `2026-01-${day}T03:00:00.000Z`
    store.createLease('job', occurrence, 'schedule', job.hash)
    store.closeAttempt(
      store.openAttempt(store.getLease('job', occurrence)!, 'r1', job, new Date(occurrence), new Date(occurrence)),
      { outcome: 'ok' },
      new Date(occurrence),
    )
  }
  store.putJob(shellJob('job', {}, { schedule: '0 9 * * *' }), 'cli', new Date('2026-01-04T08:00:00Z'))
  const { events } = await json('/api/plan?from=2026-01-01T00:00:00Z&to=2026-01-06T00:00:00Z&tz=UTC')
  assert.deepEqual(
    events.map(({ occurrence, state }: { occurrence: string; state: string | null }) => [occurrence, state]),
    [
      ['2026-01-02T03:00:00.000Z', 'ok'],
      ['2026-01-03T03:00:00.000Z', 'ok'],
      ['2026-01-04T09:00:00.000Z', null],
      ['2026-01-05T09:00:00.000Z', null],
    ],
  )
})

test('a bad window or zone is 400 and names the parameter', async () => {
  const { get } = await api()
  const cases: [string, RegExp][] = [
    ['', /from: .*to: .*tz: /],
    ['from=2026-01-05T00:00:00Z&to=2026-01-07T00:00:00Z', /tz: /],
    ['from=yesterday&to=2026-01-07T00:00:00Z&tz=UTC', /from: /],
    ['from=2026-02-30T00:00:00Z&to=2026-03-07T00:00:00Z&tz=UTC', /from: /],
    ['from=2026-01-05T00:00:00Z&to=2026-01-07T00:00:00Z&tz=Mars/Olympus', /tz: unknown time zone/],
    ['from=2026-01-05T00:00:00Z&to=2026-01-05T00:00:00Z&tz=UTC', /to: must be after from/],
    ['from=2026-01-01T00:00:00Z&to=2026-03-04T00:00:01Z&tz=UTC', /to: must be at most 62 days after from/],
  ]
  for (const [query, message] of cases) {
    const { status, body } = await get(`/api/plan?${query}`)
    assert.equal(status, 400, query)
    assert.match(JSON.parse(body).error, message)
  }
  assert.equal((await get('/api/plan?from=2026-01-01T00:00:00Z&to=2026-03-04T00:00:00Z&tz=UTC')).status, 200)
  assert.equal((await get('/calendar.ics?tz=Mars/Olympus')).status, 400)
})

test('a job shows its spec, its attempts with runner names and why a pending run is unclaimed', async () => {
  const { store, json, get, connect, add } = await api()
  const job = add(shellJob('job', { maxAttempts: 2, labels: ['home'] }))
  const ran = runNow(store, 'job', new Date('2026-01-05T04:00:00Z'))
  const { id, runner } = await connect()
  const first = await claim(runner)
  await runner.complete(first, { status: 'failed', reason: 'exit 1', adapterVersion: '1' })
  const second = await claim(runner)
  await runner.complete(second, { status: 'ok', summary: 'hi', exitCode: 0, model: 'm', adapterVersion: '1', agentVersion: '2' })
  const waiting = runNow(store, 'job', new Date('2026-01-05T05:00:00Z'))
  store.revokeRunner(id, new Date())

  const detail = await json('/api/jobs/job')
  const { attempts } = store.getLease('job', ran)!
  const run = store.getRun('job', ran)!
  assert.deepEqual(detail, {
    id: 'job',
    name: 'job',
    source: 'cli',
    createdAt: CREATED.toISOString(),
    updatedAt: CREATED.toISOString(),
    hash: specHash(job),
    spec: job,
    mirror: null,
    warning: null,
    runs: [
      {
        occurrence: waiting,
        state: 'pending',
        origin: 'manual',
        unclaimedReason: 'no runner is connected',
        attempts: [],
        summary: null,
        reason: null,
        imported: false,
        reportedBy: null,
        specHash: specHash(job),
        adapterVersion: null,
        agentVersion: null,
        model: null,
        exitCode: null,
        startedAt: null,
        endedAt: null,
      },
      {
        occurrence: ran,
        state: 'ok',
        origin: 'manual',
        unclaimedReason: null,
        attempts: attempts.map((attempt) => ({ ...attempt, runnerName: 'box' })),
        summary: 'hi',
        reason: null,
        imported: false,
        reportedBy: null,
        specHash: specHash(job),
        adapterVersion: '1',
        agentVersion: '2',
        model: 'm',
        exitCode: 0,
        startedAt: run.startedAt,
        endedAt: run.endedAt,
      },
    ],
  })
  assert.deepEqual(detail.runs[1].attempts.map((attempt) => attempt.outcome), ['failed', 'ok'])
  assert.equal((await get('/api/jobs/none')).status, 404)
  assert.equal((await get('/api/jobs/')).status, 404)
})

test('a job lists its latest 100 occurrences, reported ones included', async () => {
  const { store, json } = await api()
  addBusy(store)
  const { runs } = await json('/api/jobs/seen')
  assert.deepEqual(
    runs.map((run: { occurrence: string }) => run.occurrence),
    Array.from({ length: 100 }, (_, i) => occurrence(119 - i)),
  )
  assert.deepEqual([runs[0].state, runs[0].origin], ['pending', 'manual'])
  assert.deepEqual([runs[1].state, runs[1].origin, runs[1].attempts], ['ok', null, []])
})

test('a job shows which app reported a run, by name while the app is known, and which runs were read from the platform', async () => {
  const hub = await api()
  const { store, json } = hub
  const job = store.putJob({ ...shellJob('seen'), mode: 'observe', platform: 'hermes', run: undefined }, 'import', CREATED)
  store.importRun(job, { occurrence: occurrence(3), status: 'failed', reason: 'no network', startedAt: occurrence(3), endedAt: occurrence(3) })
  store.reportRun(job, occurrence(2), 'ok', null, await registerApp(hub, 'Tab\tbed reporter'), CREATED)
  store.reportRun(job, occurrence(1), 'ok', null, 'forgotten', CREATED)
  const { runs } = await json('/api/jobs/seen')
  assert.deepEqual(
    runs.map(({ imported, reportedBy }: { imported: boolean; reportedBy: string | null }) => [imported, reportedBy]),
    [[true, null], [false, 'Tab bed reporter'], [false, 'forgotten']],
  )
})

test('an older occurrence is added to the latest 100 when asked for', async () => {
  const { store, json, get } = await api()
  addBusy(store)
  const listed = async (query: string) => (await json(`/api/jobs/seen?occurrence=${query}`)).runs
  const latest = (await json('/api/jobs/seen')).runs
  const [run, lease] = [await listed(occurrence(4)), await listed(occurrence(5))]
  assert.deepEqual([run.slice(0, 100), lease.slice(0, 100)], [latest, latest])
  assert.deepEqual([run.length, run[100].occurrence, run[100].summary], [101, occurrence(4), 'run 4'])
  assert.deepEqual([lease.length, lease[100].occurrence, lease[100].state], [101, occurrence(5), 'pending'])
  assert.deepEqual(await listed('2026-01-01T01:04:00%2B01:00'), run)
  assert.deepEqual(await listed(occurrence(119)), latest)
  assert.deepEqual(await listed('2025-01-01T00:00:00Z'), latest)
  const invalid = await get('/api/jobs/seen?occurrence=yesterday')
  assert.deepEqual([invalid.status, JSON.parse(invalid.body).error], [400, 'occurrence: Invalid ISO datetime'])
})

test('a window returns every occurrence in it, whatever their number', async () => {
  const { store, json, get } = await api()
  const job = store.putJob(shellJob('job', {}, { schedule: '* * * * *' }), 'cli', CREATED)
  store.transaction(() => {
    for (let minute = 0; minute < 3 * 1440; minute++) store.createLease('job', occurrence(minute), 'schedule', job.hash)
    store.skipLease(store.getLease('job', occurrence(1441))!, 'late', CREATED)
  })
  const listed = async (query: string) => (await json(`/api/jobs/job?${query}`)).runs
  const day = 'from=2026-01-02T00:00:00Z&to=2026-01-03T00:00:00Z'
  const runs = await listed(day)
  assert.deepEqual(
    runs.map((run: { occurrence: string }) => run.occurrence),
    Array.from({ length: 1440 }, (_, i) => occurrence(2879 - i)),
  )
  assert.deepEqual([runs.at(-2).state, runs.at(-2).reason, runs.at(-1).state], ['skipped', 'late', 'pending'])
  assert.deepEqual(await listed('from=2026-01-02T01:00:00%2B01:00&to=2026-01-03T01:00:00%2B01:00'), runs)
  assert.deepEqual(await listed(`${day}&occurrence=${occurrence(1500)}`), runs)
  assert.deepEqual((await listed(`${day}&occurrence=${occurrence(5)}`)).slice(1440).map((run: { occurrence: string }) => run.occurrence), [occurrence(5)])
  assert.deepEqual(await listed('from=2027-01-02T00:00:00Z&to=2027-01-03T00:00:00Z'), [])
  assert.equal((await listed('from=2026-01-01T23:00:00Z&to=2026-01-03T00:00:00Z')).length, 1500)

  const cases: [string, string][] = [
    ['from=2026-01-02T00:00:00Z', 'from: must be given together with to'],
    ['to=2026-01-02T00:00:00Z', 'from: must be given together with to'],
    ['from=2026-01-02T00:00:00Z&to=2026-01-02T00:00:00Z', 'to: must be after from'],
    ['from=2026-01-01T00:00:00Z&to=2026-01-02T01:00:00.001Z', 'to: must be at most 25 hours after from'],
    ['from=today&to=2026-01-02T00:00:00Z', 'from: Invalid ISO datetime'],
  ]
  for (const [query, error] of cases) {
    const { status, body } = await get(`/api/jobs/job?${query}`)
    assert.deepEqual([status, JSON.parse(body).error], [400, error], query)
  }
})

test('the log is raw text, and 404 when there is none', async () => {
  const { store, dataDir, get, connect, add } = await api()
  add()
  const occurrence = runNow(store, 'job', new Date(OCCURRENCE))
  const log = `/api/log?job=job&occurrence=${occurrence}`
  assert.equal((await get(log)).status, 404)
  const { runner } = await connect()
  const lease = await claim(runner)
  await runner.log(lease, '<b>é</b>\n')
  const { status, type, body } = await get(log)
  assert.deepEqual([status, type], [200, 'text/plain; charset=utf-8'])
  assert.match(body, /^--- attempt 1 on \S+ at \S+ ---\n<b>é<\/b>\n$/)
  for (const query of ['job=none&occurrence=x', `job=job&occurrence=../../cronthing.db`, `job=..&occurrence=${occurrence}`]) {
    assert.equal((await get(`/api/log?${query}`)).status, 404, query)
  }
  assert.equal((await get('/api/log?job=job')).status, 400)
  rmSync(join(dataDir, 'logs'), { recursive: true })
  assert.equal((await get(log)).status, 404)
})

test('runners show what they carry and hold, and no route shows a token or its hash', async () => {
  const { store, json, get, connect, add } = await api()
  add()
  const { id, token, runner } = await connect()
  const occurrence = runNow(store, 'job', new Date(OCCURRENCE))
  await claim(runner)
  const gone = pairRunner(store, 'gone', [])
  store.revokeRunner(gone.id, CREATED)
  assert.deepEqual(await json('/api/runners'), [
    {
      id,
      name: 'box',
      labels: ['home'],
      adapters: [{ id: 'shell', version: 'posix' }],
      lastSeen: store.getRunner(id)!.lastSeen,
      revokedAt: null,
      connected: true,
      activeLeases: [{ jobId: 'job', occurrence, attempt: 1, state: 'leased' }],
      sources: [],
    },
    {
      id: gone.id,
      name: 'gone',
      labels: [],
      adapters: [],
      lastSeen: null,
      revokedAt: CREATED.toISOString(),
      connected: false,
      activeLeases: [],
      sources: [],
    },
  ])
  const secrets = [token, gone.token].flatMap((text) => [text, sha256(text)])
  const plan = '/api/plan?from=2026-01-05T00:00:00Z&to=2026-01-07T00:00:00Z&tz=UTC'
  for (const path of ['/api/runners', '/api/jobs/job', plan, `/api/log?job=job&occurrence=${occurrence}`, '/calendar.ics']) {
    const { status, body } = await get(path)
    assert.equal(status, 200, path)
    for (const secret of secrets) assert.equal(body.includes(secret), false, path)
  }
})

test('the page and the API are the same with and without a feed link', async () => {
  const { store, get, add } = await api(() => new Date('2026-01-20T15:00:00Z'))
  add()
  const plan = '/api/plan?from=2026-01-05T00:00:00Z&to=2026-01-07T00:00:00Z&tz=UTC'
  const paths = ['/', '/api/health', plan, '/api/runners', '/api/jobs/job', '/calendar.ics']
  const answers = () => Promise.all(paths.map(get))
  const before = await answers()
  assert.deepEqual(before.map(({ status }) => status), paths.map(() => 200))
  linkFeed(store)
  assert.deepEqual(await answers(), before)
})

test('the feed defaults to UTC and leaves out manual runs and run state', async () => {
  const now = new Date('2026-01-20T15:00:00Z')
  const { store, get, add } = await api(() => now)
  add(shellJob('job', {}, { schedule: '0 23 * * *' }))
  const before = await get('/calendar.ics')
  assert.deepEqual([before.status, before.type], [200, 'text/calendar; charset=utf-8'])
  assert.match(before.body, /^DTSTART:20260120T230000Z\r$/m)
  runNow(store, 'job', now)
  assert.equal((await get('/calendar.ics')).body, before.body)
  assert.equal((await get('/calendar.ics?tz=UTC')).body, before.body)
})

test('a job that cannot be scheduled keeps its runs and leaves the calendar of the others alone', async (t) => {
  const logged = t.mock.method(console, 'error', () => {})
  const { dataDir, store, get, json, add } = await api(() => new Date('2026-01-05T12:00:00Z'))
  add()
  add(shellJob('bad'))
  const ran = runNow(store, 'bad', new Date('2026-01-05T04:00:00Z'))
  const db = new DatabaseSync(join(dataDir, 'cronthing.db'))
  db.exec("UPDATE jobs SET spec = json_set(spec, '$.timezone', 'Mars/Olympus') WHERE id = 'bad'")
  db.close()

  const { jobs, events } = await json('/api/plan?from=2026-01-05T00:00:00Z&to=2026-01-07T00:00:00Z&tz=UTC')
  assert.deepEqual(jobs.map(({ id }: { id: string }) => id), ['bad', 'job'])
  assert.deepEqual(
    events.map(({ jobId, occurrence, state }: Record<string, string>) => [jobId, occurrence, state]),
    [['job', OCCURRENCE, null], ['bad', ran, 'pending'], ['job', '2026-01-06T03:00:00.000Z', null]],
  )
  for (const path of ['/calendar.ics', `/feed/${linkFeed(store).token}.ics`]) {
    const { status, body } = await get(path)
    assert.equal(status, 200, path)
    assert.match(body, /^UID:job-20260106T030000Z@cronthing\r$/m)
    assert.doesNotMatch(body, /^UID:bad-/m)
  }
  const detail = await json('/api/jobs/bad')
  assert.deepEqual([detail.spec.timezone, detail.runs[0].occurrence], ['Mars/Olympus', ran])
  assert.equal(logged.mock.callCount(), 0)
})

test('a failure is reported as 500', async (t) => {
  const logged = t.mock.method(console, 'error', () => {})
  const { store, get } = await api()
  store.close()
  assert.deepEqual(await get('/api/runners'), { status: 500, type: 'application/json', body: '{"error":"internal error"}' })
  assert.equal(logged.mock.callCount(), 1)
})
