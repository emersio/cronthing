import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { after, test } from 'node:test'
import { Script } from 'node:vm'
import { calendar } from '../src/ui-script.ts'
import { parse } from 'yaml'
import { parseSpec } from '../src/spec.ts'
import { SKY } from '../src/ui-sky.ts'
import type { Stop } from '../src/ui-sky.ts'
import { style } from '../src/ui-style.ts'
import { theme } from '../src/ui-theme.ts'
import { contrast, signedIn, startHub } from './helpers.ts'

interface Route {
  view: string
  week?: string
  job?: string
  day?: string
  at?: string
  state?: string
}
interface LedgerDay {
  date: string
  rows: { event?: { occurrence: string }; times?: { occurrence: string }[]; busy?: object; counts?: object }[]
}
interface Calendar {
  dateOf(time: number | string): string
  dayStart(date: string, days?: number): Date
  addDays(date: string, days: number): string
  mondayOf(date: string): string
  minuteOf(time: number | string): number
  phaseOf(event: { occurrence: string; state: string | null }, now: number): string
  unlessToday(date: string, now: number): string | null
  headline(state: string, attempts: number): string
  originOf(run: { origin: string | null; imported: boolean; reportedBy: string | null }, platform: string): string
  helloJob(zone: string): string
  skyAt(stops: Stop[], minute: number): [number, number, number]
  inkOn(color: [number, number, number]): string
  hourRows(events: object[], now: number | null): number[]
  failures(events: object[]): { count: number; newest: { jobId: string } | null }
  ledgerOf(events: object[], now: number): { completed: LedgerDay[]; upcoming: LedgerDay[] }
  keyApps(events: object[], lit: string | null, all: boolean): { shown: string[]; more: number }
  stackDay(minutes: number[], height: number, chip: number): number[]
  readRoute(hash: string): Route
  writeRoute(route: Route): string
  duration(ms: number): string
}

const { dateOf, dayStart, addDays, mondayOf, minuteOf, phaseOf, unlessToday, headline, originOf, helloJob, skyAt, inkOn, hourRows, failures, ledgerOf, keyApps, stackDay, readRoute, writeRoute, duration }: Calendar =
  new Function(`${calendar}
return { dateOf, dayStart, addDays, mondayOf, minuteOf, phaseOf, unlessToday, headline, originOf, helloJob, skyAt, inkOn, hourRows, failures, ledgerOf, keyApps, stackDay, readRoute, writeRoute, duration }`)()

const zone = process.env.TZ
after(() => {
  if (zone === undefined) delete process.env.TZ
  else process.env.TZ = zone
})

test('the page is served under a policy that allows only its own script and style', async () => {
  const response = await (await signedIn(await startHub()))('/')
  const html = await response.text()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8')
  const all = (tag: string) => [...html.matchAll(new RegExp(`<${tag}>([^]*?)</${tag}>`, 'g'))].map((found) => found[1]!)
  const scripts = all('script')
  const styles = all('style')
  assert.deepEqual([scripts.length, styles.length], [2, 1])
  const hash = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`
  assert.equal(
    response.headers.get('content-security-policy'),
    `default-src 'none'; script-src ${scripts.map(hash).join(' ')}; style-src ${hash(styles[0]!)}; connect-src 'self'; ` +
      "img-src 'self'; font-src data:; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  )
  const withoutFont = html.replace(/url\(data:font\/woff2;base64,[\w+/=]+\)/, '')
  assert.notEqual(withoutFont, html)
  assert.deepEqual(withoutFont.match(/(?:https?:)?\/\/[\w.-]+/g), ['http://www.w3.org'])
  assert.doesNotMatch(html, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\sstyle=/)
  for (const script of scripts) new Script(script)
})

test('the page has one row for itself, one for the week and one for the apps', async () => {
  const html = await (await (await signedIn(await startHub()))('/')).text()
  const at = (id: string) => html.indexOf(` id="${id}"`)
  const order = ['views', 'theme', 'sign-out', 'bar', 'failed', 'layout', 'key', 'days', 'calendar'].map(at)
  assert.ok(order.every((place, index) => place > (order[index - 1] ?? 0)), String(order))
  assert.equal(at('summary'), -1)
})

test('the picked appearance wins over the system, and without one the system decides', () => {
  const shown = (saved: string | null, matches: boolean) => {
    const root = { dataset: {} as { theme?: string } }
    const meta = { content: '' }
    const document = { documentElement: root, querySelector: () => meta }
    const localStorage = { getItem: () => saved }
    const matchMedia = () => ({ matches, addEventListener() {} })
    new Function('document', 'localStorage', 'matchMedia', 'addEventListener', theme)(document, localStorage, matchMedia, () => {})
    return [root.dataset.theme, meta.content]
  }
  const [light, dark] = [['light', '#edf3fc'], ['dark', '#0a1330']]
  assert.deepEqual([shown(null, false), shown(null, true)], [light, dark])
  assert.deepEqual([shown('system', true), shown('neon', false)], [dark, light])
  assert.deepEqual([shown('light', true), shown('dark', false)], [light, dark])
})

test('the mark stands beside the name in the header', async () => {
  const html = await (await (await signedIn(await startHub()))('/')).text()
  assert.match(html, /<h1><svg class="thing"[^>]* aria-hidden="true">.*<\/svg>cronthing<\/h1>/)
})

test('the page has a way to sign out', async () => {
  const html = await (await (await signedIn(await startHub()))('/')).text()
  assert.match(html, /<button id="sign-out" type="button">Sign out<\/button>/)
})

test('the run panel folds its details, the schedule and the job', async () => {
  const html = await (await (await signedIn(await startHub()))('/')).text()
  assert.deepEqual([...html.matchAll(/<details[^>]*>\s*<summary>(\w+)/g)].map((found) => found[1]), ['Details', 'Schedule', 'Job'])
  assert.equal(html.match(/<details/g)!.length, 3)
})

test('the run panel says where a record came from and which app reported it', () => {
  const said = (origin: string | null, imported: boolean, reportedBy: string | null) => originOf({ origin, imported, reportedBy }, 'hermes')
  assert.deepEqual(
    [said('manual', false, null), said(null, false, null), said(null, false, 'Courier'), said(null, true, null), said(null, true, 'Courier')],
    ['manual', 'reported', 'reported by Courier', 'read from hermes', 'read from hermes, summary by Courier'],
  )
})

test('the run panel says first how a run went', () => {
  const said = (['ok', 'failed', 'skipped', 'pending', 'running', 'unrecorded', 'due'] as const).map((state) => headline(state, 1))
  assert.deepEqual(said, ['Ok', 'Failed', 'Skipped', 'Pending', 'Running', 'No record', 'Scheduled'])
  assert.deepEqual([headline('failed', 2), headline('ok', 3), headline('running', 2)], ['Failed after 2 attempts', 'Ok after 3 attempts', 'Running'])
})

test('the first job a new hub suggests is the one in the README and can be added', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8')
  assert.ok(readme.includes(`\`\`\`yaml\n${helloJob('Europe/Berlin')}\n\`\`\``))
  const { id, schedule, timezone } = parseSpec(parse(helloJob('Europe/Dublin')))
  assert.deepEqual([id, schedule, timezone], ['hello', '0 9 * * *', 'Europe/Dublin'])
})

test('the page can be installed: its manifest names icons the hub serves', async () => {
  const hub = await startHub()
  const { url } = hub
  const html = await (await (await signedIn(hub))('/')).text()
  const link = (rel: string) => new RegExp(`<link rel="${rel}"[^>]* href="([^"]+)">`).exec(html)![1]!
  const response = await fetch(url + link('manifest'))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/manifest+json')
  const { icons, ...manifest } = await response.json()
  assert.deepEqual(manifest, {
    id: '/',
    name: 'cronthing',
    short_name: 'cronthing',
    start_url: '/',
    display: 'standalone',
    theme_color: '#edf3fc',
    background_color: '#edf3fc',
  })
  assert.ok(html.includes(`<meta name="theme-color" content="${manifest.theme_color}">`))
  assert.deepEqual(icons.map(({ sizes }: { sizes: string }) => sizes), ['192x192', '512x512'])
  assert.equal(link('icon'), '/icon-32.png')
  const tab = { src: link('icon'), sizes: '32x32', type: 'image/png', purpose: 'any maskable' }
  for (const { src, sizes, type, purpose } of [tab, ...icons]) {
    const icon = await fetch(url + src)
    const png = Buffer.from(await icon.arrayBuffer())
    assert.deepEqual([icon.status, icon.headers.get('content-type'), type, purpose], [200, 'image/png', 'image/png', 'any maskable'])
    assert.equal(png.toString('latin1', 0, 8), '\x89PNG\r\n\x1a\n')
    assert.equal(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, sizes)
  }
})

test('a past time without a record is not upcoming, after a minute of grace', () => {
  const now = Date.parse('2026-12-29T14:20:00Z')
  const at = (occurrence: string, state: string | null = null) => phaseOf({ occurrence, state }, now)
  assert.equal(at('2026-12-29T14:18:59Z'), 'unrecorded')
  assert.equal(at('2026-12-29T14:19:30Z'), 'due')
  assert.equal(at('2026-12-29T15:00:00Z'), 'due')
  assert.equal(at('2026-12-29T09:00:00Z', 'failed'), 'failed')
})

test('today is not kept as a picked day, so an open page moves on at midnight', () => {
  const evening = dayStart('2026-12-29').getTime() + 23 * 3_600_000
  assert.equal(unlessToday('2026-12-29', evening), null)
  assert.equal(unlessToday('2026-12-28', evening), '2026-12-28')
})

test('runs of a day never cover each other or leave the day', () => {
  assert.deepEqual(stackDay([540, 540], 768, 27), [288, 315])
  assert.deepEqual(stackDay([1439, 1430], 768, 27), [741, 714])
  for (const [minutes, height] of [[Array(30).fill(540), 810], [Array(90).fill(1439), 2430], [[0, 5, 700, 700, 1439], 768]] as [number[], number][]) {
    const tops = stackDay(minutes, height, 27)
    tops.forEach((a, i) => {
      assert.ok(a >= 0 && a + 27 <= height)
      tops.slice(i + 1).forEach((b) => assert.ok(Math.abs(a - b) >= 27))
    })
  }
})

test('text on the sky is readable at every minute, in both looks', () => {
  for (const stops of [SKY.dark, SKY.light]) {
    for (let minute = 0; minute < 1440; minute++) {
      const color = skyAt(stops, minute)
      const ink = inkOn(color)
      assert.ok(['#000', '#fff'].includes(ink))
      assert.ok(contrast(color, ink === '#fff' ? [255, 255, 255] : [0, 0, 0]) >= 4.5, `${minute}`)
    }
  }
})

test('the line at the current time stands out from the sky at every minute, in both looks', () => {
  const rgb = (hex: string) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)) as [number, number, number]
  const lines = [...style.matchAll(/--now-line: (#\w{6});/g)].map((found) => rgb(found[1]!))
  const edge = rgb(/\.now \{[^}]*box-shadow: 0 0 0 1px (#\w{6});/.exec(style)![1]!)
  assert.equal(lines.length, 2)
  for (const [index, stops] of [SKY.light, SKY.dark].entries()) {
    for (let minute = 0; minute < 1440; minute++) {
      const sky = skyAt(stops, minute)
      assert.ok(Math.max(contrast(sky, lines[index]!), contrast(sky, edge)) >= 3, `${index} ${minute}`)
    }
  }
})

test('the timetable has a row for each hour in use and for the current one', () => {
  process.env.TZ = 'Europe/Berlin'
  const events = ['2026-10-25T00:30:00Z', '2026-10-25T01:30:00Z', '2026-10-25T20:00:00Z'].map((occurrence) => ({ occurrence }))
  assert.deepEqual(hourRows(events, null), [2, 21])
  assert.deepEqual(hourRows(events, Date.parse('2026-10-25T13:10:00Z')), [2, 14, 21])
  assert.deepEqual(hourRows([{ date: '2026-10-25' }], null), [])
})

const NOW = Date.parse('2026-12-29T14:20:00Z')
const timed = (jobId: string, occurrence: string, state: string | null = null) => ({ jobId, platform: jobId, occurrence: `2026-12-${occurrence}:00.000Z`, state })
const counted = (date: string, counts: Record<string, number>, unrecorded = 0, platform = 'busy') => ({
  jobId: 'busy',
  platform,
  date,
  unrecorded,
  counts: { pending: 0, running: 0, ok: 0, failed: 0, skipped: 0, none: 0, ...counts },
})

test('failures are counted with the daily counts, and the newest one is found', () => {
  process.env.TZ = 'UTC'
  assert.deepEqual(failures([]), { count: 0, newest: null })
  assert.deepEqual(failures([timed('a', '29T09:00', 'ok'), timed('a', '29T10:00'), counted('2026-12-29', { ok: 5 })]), { count: 0, newest: null })
  const early = timed('early', '28T09:00', 'failed')
  const late = timed('late', '29T11:15', 'failed')
  const busy = counted('2026-12-29', { ok: 200, failed: 2 })
  assert.deepEqual(failures([early, late]), { count: 2, newest: late })
  assert.deepEqual(failures([late, early, busy]), { count: 4, newest: late })
  assert.deepEqual(failures([busy, early]), { count: 3, newest: busy })
})

test('the ledger has what ended, newest first, and what has not, soonest first', () => {
  process.env.TZ = 'UTC'
  const events = [
    timed('a', '28T09:00', 'ok'), timed('a', '29T07:00', 'failed'), timed('b', '29T08:00'), timed('c', '29T13:00', 'pending'),
    timed('d', '29T14:15', 'running'), timed('a', '29T18:00'), timed('a', '30T07:00'),
  ]
  const { completed, upcoming } = ledgerOf(events, NOW)
  const times = (days: LedgerDay[]) => days.map(({ date, rows }) => [date, ...rows.map(({ event }) => event!.occurrence.slice(11, 16))])
  assert.deepEqual(times(completed), [['2026-12-29', '08:00', '07:00'], ['2026-12-28', '09:00']])
  assert.deepEqual(times(upcoming), [['2026-12-29', '13:00', '14:15', '18:00'], ['2026-12-30', '07:00']])
})

test('the ledger folds three runs of a job on a day into one row and splits daily counts', () => {
  process.env.TZ = 'UTC'
  const often = ['00', '03', '06'].map((hour) => timed('often', `29T${hour}:00`, 'ok'))
  const busy = counted('2026-12-29', { ok: 5, running: 1, none: 7 }, 3)
  const { completed, upcoming } = ledgerOf([busy, ...often, timed('a', '29T04:00', 'ok'), timed('a', '29T05:00', 'ok')], NOW)
  assert.deepEqual(completed[0]!.rows.map((row) => Object.keys(row)), [['event'], ['event'], ['times'], ['busy', 'counts']])
  assert.deepEqual(completed[0]!.rows[2]!.times, often)
  assert.deepEqual(completed[0]!.rows[3]!.counts, { ok: 5, unrecorded: 3 })
  assert.deepEqual(upcoming.map(({ rows }) => rows.map(({ counts }) => counts)), [[{ running: 1, due: 4 }]])
  assert.deepEqual(ledgerOf([counted('2026-12-28', { none: 9 }, 9)], NOW).upcoming, [])
})

test('the key shows the six apps with the most runs and always the highlighted one', () => {
  const apps = Array.from({ length: 18 }, (_, index) => String.fromCharCode(97 + index))
  const events = apps.flatMap((app, index) => Array.from({ length: index + 1 }, () => timed(app, '29T09:00')))
  assert.deepEqual(keyApps(events, null, false), { shown: ['m', 'n', 'o', 'p', 'q', 'r'], more: 12 })
  assert.deepEqual(keyApps(events, 'a', false), { shown: ['a', 'n', 'o', 'p', 'q', 'r'], more: 12 })
  assert.deepEqual(keyApps(events, null, true), { shown: apps, more: 0 })
  assert.deepEqual(keyApps([timed('b', '29T09:00')], 'gone', false), { shown: ['b', 'gone'], more: 0 })
  const busy = keyApps([...events, counted('2026-12-29', { ok: 99 }, 0, 'z')], null, false)
  assert.deepEqual(busy, { shown: ['n', 'o', 'p', 'q', 'r', 'z'], more: 13 })
})

test('days follow the calendar across a clock change', () => {
  process.env.TZ = 'Europe/Berlin'
  const hours = (date: string) => (dayStart(date, 1).getTime() - dayStart(date).getTime()) / 3_600_000
  assert.deepEqual(['2026-03-28', '2026-03-29', '2026-10-25'].map(hours), [24, 23, 25])
  assert.equal(dayStart('2026-03-30').toISOString(), '2026-03-29T22:00:00.000Z')
  assert.equal(dayStart('2026-03-23', 7).toISOString(), '2026-03-29T22:00:00.000Z')
  assert.deepEqual([addDays('2026-03-28', 1), addDays('2026-10-25', 1), addDays('2026-10-26', -1)], ['2026-03-29', '2026-10-26', '2026-10-25'])
  assert.deepEqual([minuteOf('2026-10-25T00:30:00Z'), minuteOf('2026-10-25T01:30:00Z')], [150, 150])
  assert.equal(dateOf('2026-10-25T22:59:00Z'), '2026-10-25')
  assert.equal(dateOf('2026-10-25T23:00:00Z'), '2026-10-26')
})

test('a week starts on Monday', () => {
  assert.deepEqual(['2026-12-20', '2026-12-21', '2026-12-27', '2027-01-01'].map(mondayOf), [
    '2026-12-14',
    '2026-12-21',
    '2026-12-21',
    '2026-12-28',
  ])
})

test('the address keeps view, week, open job, day, occurrence and state', () => {
  const route = { view: 'jobs', week: '2026-12-21', job: 'a', day: '2026-12-24', at: '2026-12-24T10:00:00.000Z', state: 'failed' }
  assert.deepEqual(readRoute(writeRoute(route)), route)
  const start = { view: 'calendar', week: undefined, job: undefined, day: undefined, at: undefined, state: undefined }
  assert.equal(writeRoute(start), '#')
  assert.equal(writeRoute({ ...route, view: 'calendar', week: undefined, job: undefined }), '#')
  for (const hash of ['', '#', '#view=other&week=soon&job=&day=soon&state=other']) assert.deepEqual(readRoute(hash), start)
  assert.equal(readRoute('#week=2026-12-24').week, '2026-12-21')
})

test('durations use the two largest units', () => {
  assert.deepEqual([0, 400, 12_300, 900_000, 184_000, 21_600_000, 3_905_000].map(duration), [
    '0 s',
    '0.4 s',
    '12 s',
    '15 min',
    '3 min 4 s',
    '6 h',
    '1 h 5 min',
  ])
})
