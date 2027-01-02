export const calendar = String.raw`
const DAY_MINUTES = 1440
const STATES = ['pending', 'running', 'ok', 'failed', 'skipped']
const RECORD_GRACE_MS = 60000
const OPEN_PHASES = ['pending', 'running', 'due']
const KEY_APPS = 6
const FOLDED_RUNS = 3

const pad = (number) => String(number).padStart(2, '0')

function dateOf(time) {
  const at = new Date(time)
  return at.getFullYear() + '-' + pad(at.getMonth() + 1) + '-' + pad(at.getDate())
}

function dayStart(date, days = 0) {
  const [year, month, day] = date.split('-').map(Number)
  return new Date(year, month - 1, day + days)
}

const addDays = (date, days) => dateOf(dayStart(date, days))

const mondayOf = (date) => addDays(date, -((dayStart(date).getDay() + 6) % 7))

function minuteOf(time) {
  const at = new Date(time)
  return at.getHours() * 60 + at.getMinutes()
}

const phaseOf = ({ occurrence, state }, now) =>
  state ?? (Date.parse(occurrence) <= now - RECORD_GRACE_MS ? 'unrecorded' : 'due')

const unlessToday = (date, now) => (date === dateOf(now) ? null : date)

const HEADLINES = { unrecorded: 'No record', due: 'Scheduled' }

function headline(state, attempts) {
  const word = HEADLINES[state] ?? state[0].toUpperCase() + state.slice(1)
  return ['ok', 'failed', 'skipped'].includes(state) && attempts > 1 ? word + ' after ' + attempts + ' attempts' : word
}

function originOf({ origin, imported, reportedBy }, platform) {
  if (origin) return origin
  if (imported) return 'read from ' + platform + (reportedBy ? ', summary by ' + reportedBy : '')
  return reportedBy ? 'reported by ' + reportedBy : 'reported'
}

const helloJob = (zone) => [
  'id: hello',
  'name: Say hello',
  'schedule: 0 9 * * *',
  'timezone: ' + zone,
  'mode: trigger',
  'run:',
  '  adapter: shell',
  '  prompt: echo "hello from $(uname -s)"',
].join('\n')

function skyAt(stops, minute) {
  const hour = minute / 60
  const next = stops.findIndex(([start]) => start > hour)
  const [from, to] = [stops[next - 1], stops[next]]
  const share = (hour - from[0]) / (to[0] - from[0])
  return [1, 2, 3].map((part) => Math.round(from[part] + (to[part] - from[part]) * share))
}

function inkOn(color) {
  const [red, green, blue] = color.map((part) => (part / 255 <= 0.04045 ? part / 255 / 12.92 : ((part / 255 + 0.055) / 1.055) ** 2.4))
  const light = 0.2126 * red + 0.7152 * green + 0.0722 * blue
  return 1.05 / (light + 0.05) > (light + 0.05) / 0.05 ? '#fff' : '#000'
}

function hourRows(events, now) {
  const hours = events.filter((event) => event.occurrence).map((event) => new Date(event.occurrence).getHours())
  if (now !== null) hours.push(new Date(now).getHours())
  return [...new Set(hours)].sort((a, b) => a - b)
}

const phaseCounts = ({ counts: { none, ...states }, unrecorded }) => ({ ...states, unrecorded, due: none - unrecorded })

function failures(events) {
  const failed = events.filter((event) => (event.date ? event.counts.failed > 0 : event.state === 'failed'))
  const when = (event) => (event.date ? event.date : dateOf(event.occurrence) + event.occurrence)
  return {
    count: failed.reduce((sum, event) => sum + (event.date ? event.counts.failed : 1), 0),
    newest: failed.reduce((newest, event) => (newest && when(newest) >= when(event) ? newest : event), null),
  }
}

function ledgerOf(events, now) {
  const half = (open) => {
    const days = new Map()
    const dayOf = (date) => days.get(date) ?? days.set(date, { singles: [], busy: [] }).get(date)
    for (const event of events) {
      if (event.date) {
        const counts = Object.entries(phaseCounts(event)).filter(([phase, count]) => count > 0 && OPEN_PHASES.includes(phase) === open)
        if (counts.length > 0) dayOf(event.date).busy.push({ busy: event, counts: Object.fromEntries(counts) })
      } else if (OPEN_PHASES.includes(phaseOf(event, now)) === open) {
        dayOf(dateOf(event.occurrence)).singles.push(event)
      }
    }
    const sorted = [...days].sort(([a], [b]) => (a < b ? -1 : 1)).map(([date, { singles, busy }]) => {
      const inOrder = singles.toSorted((a, b) => Date.parse(a.occurrence) - Date.parse(b.occurrence))
      const byJob = Map.groupBy(inOrder, (event) => event.jobId)
      const alone = inOrder.filter((event) => byJob.get(event.jobId).length < FOLDED_RUNS).map((event) => ({ event }))
      const folded = [...byJob.values()].filter((times) => times.length >= FOLDED_RUNS).map((times) => ({ times }))
      return { date, rows: [...(open ? alone : alone.toReversed()), ...folded, ...busy] }
    })
    return open ? sorted : sorted.toReversed()
  }
  return { completed: half(false), upcoming: half(true) }
}

function keyApps(events, lit, all) {
  const runs = new Map()
  for (const { platform, counts } of events) {
    const more = counts ? Object.values(counts).reduce((sum, count) => sum + count) : 1
    runs.set(platform, (runs.get(platform) ?? 0) + more)
  }
  if (lit && !runs.has(lit)) runs.set(lit, 0)
  const apps = [...runs.keys()].sort((a, b) => (b === lit) - (a === lit) || runs.get(b) - runs.get(a) || (a < b ? -1 : 1))
  const shown = all ? apps : apps.slice(0, KEY_APPS)
  return { shown: shown.sort(), more: apps.length - shown.length }
}

function stackDay(minutes, height, chip) {
  const order = minutes.map((_, index) => index).sort((a, b) => minutes[a] - minutes[b] || a - b)
  const tops = []
  let end = 0
  for (const index of order) {
    tops[index] = Math.max(minutes[index] / DAY_MINUTES * height, end)
    end = tops[index] + chip
  }
  let floor = height
  for (const index of order.toReversed()) {
    tops[index] = Math.min(tops[index], floor - chip)
    floor = tops[index]
  }
  return tops
}

function readRoute(hash) {
  const query = new URLSearchParams(hash.slice(1))
  const view = ['jobs', 'runners'].includes(query.get('view')) ? query.get('view') : 'calendar'
  const date = (name) => (/^\d{4}-\d\d-\d\d$/.test(query.get(name)) ? addDays(query.get(name), 0) : undefined)
  const [week, day] = [date('week'), date('day')]
  return {
    view,
    week: week && mondayOf(week),
    job: query.get('job') || undefined,
    day,
    at: query.get('at') || undefined,
    state: STATES.includes(query.get('state')) ? query.get('state') : undefined,
  }
}

function writeRoute({ view, week, job, ...open }) {
  const query = new URLSearchParams()
  if (view !== 'calendar') query.set('view', view)
  if (week) query.set('week', week)
  if (job) {
    query.set('job', job)
    for (const name of ['day', 'at', 'state']) if (open[name]) query.set(name, open[name])
  }
  return '#' + query
}

function duration(ms) {
  if (ms < 1000) return ms / 1000 + ' s'
  const seconds = Math.floor(ms / 1000)
  const parts = [[Math.floor(seconds / 3600), 'h'], [Math.floor(seconds / 60) % 60, 'min'], [seconds % 60, 's']]
  return parts.filter(([count]) => count > 0).slice(0, 2).map(([count, unit]) => count + ' ' + unit).join(' ')
}
`

export const app = String.raw`
const REFRESH_MS = 15000
const ANSWER_MS = 10000
const COPIED_MS = 1600
const UNREACHABLE = 'The hub is not answering.'
const PHASE_NAMES = { unrecorded: 'no record', due: 'scheduled' }
const FINISHED = ['ok', 'failed', 'skipped']
const MARKS = {
  pending: [['M6 1.75a4.25 4.25 0 1 0 0 8.5a4.25 4.25 0 1 0 0-8.5']],
  running: [['M6 1.75a4.25 4.25 0 1 0 0 8.5a4.25 4.25 0 1 0 0-8.5'], ['M6 1.75a4.25 4.25 0 0 1 0 8.5z', 'solid']],
  ok: [['M2 6.5l3 3l5-7']],
  failed: [['M2.5 2.5l7 7m0-7l-7 7']],
  skipped: [['M1.75 2.5l3.5 3.5l-3.5 3.5m5-7l3.5 3.5l-3.5 3.5']],
  unrecorded: [['M3.75 4.25a2.25 2.25 0 1 1 3.4 1.95c-.75.45-1.15.8-1.15 1.55'], ['M5.1 9.9a.9.9 0 1 0 1.8 0a.9.9 0 1 0-1.8 0', 'solid']],
}

const CHEVRONS = { back: [['M7.75 2l-4 4l4 4']], on: [['M4.25 2l4 4l-4 4']] }

const phone = matchMedia('(max-width: 760px)')
const isDark = () => document.documentElement.dataset.theme === 'dark'
const wide = matchMedia('(min-width: 1600px)')
const $ = (id) => document.getElementById(id)
const drawer = $('drawer')
const palette = $('palette')

const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone
const dateFormats = () => {
  const format = (options) => new Intl.DateTimeFormat('en-GB', options)
  return {
    zone: zone(),
    weekday: format({ weekday: 'long' }),
    initials: format({ weekday: 'short' }),
    long: format({ weekday: 'long', day: 'numeric', month: 'long' }),
    short: format({ weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }),
    range: format({ day: 'numeric', month: 'short', year: 'numeric' }),
  }
}
let dates = dateFormats()

const zoneNote = () => 'Times in ' + dates.zone
const clockTime = (time) => pad(new Date(time).getHours()) + ':' + pad(new Date(time).getMinutes())
const exactTime = (time) => clockTime(time) + ':' + pad(new Date(time).getSeconds())
const moment = (time) => dates.short.format(new Date(time)) + ', ' + clockTime(time)
const exactMoment = (time) => dates.short.format(new Date(time)) + ', ' + exactTime(time)
const keyOf = (job, at) => (at ? job + '|' + at : job)

let route = readRoute(location.hash)
let turn = 0
let placed = null
let pickedDay = null
let lit = null
let pointed = null
let allApps = false
let picking = null
let picks = 0
let layout = localStorage.getItem('cronthing-layout')
if (!Object.hasOwn(LAYOUTS, layout ?? '')) layout = 'grid'
let opener = null
let opened = null
const known = { plan: null, runners: null, detail: null, log: null, answeredAt: null, problem: '' }

function el(tag, attributes, ...children) {
  const node = document.createElement(tag)
  for (const [name, value] of Object.entries(attributes ?? {})) {
    if (value !== undefined && value !== false) node.setAttribute(name, value)
  }
  node.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false))
  return node
}

function icon(paths) {
  const svg = (tag) => document.createElementNS('http://www.w3.org/2000/svg', tag)
  const node = svg('svg')
  node.setAttribute('class', 'mark')
  node.setAttribute('viewBox', '0 0 12 12')
  node.setAttribute('aria-hidden', 'true')
  for (const [line, style] of paths) {
    const path = svg('path')
    path.setAttribute('d', line)
    if (style) path.setAttribute('class', style)
    node.append(path)
  }
  return node
}

const mark = (state) => icon(MARKS[state])

const stateLabel = (state) => el('span', { class: 'state' }, mark(state), state)

function colored(node, platform) {
  const color = known.plan.colors[platform]
  node.style.setProperty('--on-dark', color?.dark)
  node.style.setProperty('--on-light', color?.light)
  return node
}

const platformLabel = (platform) => el('span', { class: 'platform' }, colored(el('i', { class: 'swatch' }), platform), platform)

const facts = (rows) =>
  el('dl', { class: 'facts' }, rows.filter(([, value]) => value !== null && value !== undefined).flatMap(([name, value]) => [el('dt', null, name), el('dd', null, value)]))

function show(node, data, build) {
  const drawn = JSON.stringify([dates.zone, data])
  if (node.drawn === drawn) return
  node.drawn = drawn
  const active = document.activeElement
  const focused = node.contains(active) ? active.dataset.key : undefined
  node.replaceChildren(...[build()].flat().filter(Boolean))
  if (focused) keyed(node, focused)?.focus({ preventScroll: true })
}

const keyed = (node, key) => [...node.querySelectorAll('[data-key]')].find((candidate) => candidate.dataset.key === key)

const shownWeek = () => route.week ?? mondayOf(dateOf(Date.now()))

const leave = () => location.replace('/login' + location.hash)

async function request(path, query, body) {
  const response = await fetch(query ? path + '?' + new URLSearchParams(query) : path, {
    signal: AbortSignal.timeout(ANSWER_MS),
    ...(body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  })
  if (response.ok) return response
  if (response.status === 401) leave()
  const { error } = await response.json()
  throw Object.assign(new Error(error), { status: response.status })
}

const read = async (path, query) => (await request(path, query)).json()

function orRefusal(error) {
  if (error.status < 500) return { refused: error.message }
  throw error
}

async function load() {
  const mine = ++turn
  if (dates.zone !== zone()) dates = dateFormats()
  let problem = ''
  const before = picks
  try {
    const answer = await ask(route, shownWeek())
    if (mine !== turn) return
    if (before !== picks) answer.plan.colors = known.plan.colors
    Object.assign(known, answer, { answeredAt: Date.now() })
  } catch (error) {
    if (mine !== turn) return
    problem = error.status ? 'The hub reports an error: ' + error.message + '.' : UNREACHABLE
  }
  known.problem = problem
  render()
}

async function ask({ job, day, at }, week) {
  const hours = day && { from: dayStart(day).toISOString(), to: dayStart(day, 1).toISOString() }
  const [plan, runners, detail] = await Promise.all([
    read('/api/plan', { from: dayStart(week).toISOString(), to: dayStart(week, 7).toISOString(), tz: dates.zone }),
    read('/api/runners'),
    job ? read('/api/jobs/' + encodeURIComponent(job), { ...hours, ...(at && { occurrence: at }) }).catch(orRefusal) : null,
  ])
  return {
    plan: { ...plan, week },
    runners,
    detail: detail && { ...detail, job, day, at },
    log: await askLog(keyOf(job, at), job, detail?.runs?.find((run) => run.occurrence === at)),
  }
}

async function askLog(key, job, run) {
  if (!run || run.attempts.length === 0) return null
  if (known.log?.key === key && known.log.finished) return known.log
  const text = await request('/api/log', { job, occurrence: run.occurrence }).then((response) => response.text(), orRefusal)
  return { key, text: typeof text === 'string' ? text : null, finished: FINISHED.includes(run.state) }
}

const selectedRun = () =>
  known.detail?.job === route.job && known.detail?.runs?.find((run) => run.occurrence === route.at)

function render() {
  const { view } = route
  const loaded = known.plan !== null
  const noJobs = loaded && known.plan.jobs.length === 0
  show($('views'), route, () =>
    ['calendar', 'jobs', 'runners'].map((name) =>
      el('a', {
        href: writeRoute({ view: name, week: route.week }),
        'data-key': name,
        'aria-current': name === view && 'page',
      }, name[0].toUpperCase() + name.slice(1)),
    ),
  )
  $('notice').hidden = !loaded
  renderNotice($('notice'), loaded, view === 'calendar' && known.plan?.week !== shownWeek() && 'This week is not loaded.')
  renderStart(loaded, noJobs && view !== 'runners')
  $('week').hidden = view !== 'calendar' || !$('start').hidden
  $('calendar').hidden = view !== 'calendar' || !loaded || noJobs
  $('overview').hidden = view === 'runners' || !loaded || noJobs
  $('jobs-title').hidden = view !== 'jobs'
  $('days').hidden = $('calendar').hidden || !phone.matches || layout === 'ledger'
  $('jobs').hidden = view !== 'jobs' || !loaded || noJobs
  $('runners').hidden = view !== 'runners' || !loaded
  if (view === 'calendar') renderBar()
  if ($('calendar').hidden) placed = null
  else renderCalendar()
  if (!$('jobs').hidden) renderJobs()
  if (!$('runners').hidden) renderRunners()
  renderDrawer()
}

function renderNotice(node, loaded, missing) {
  const showing = loaded
    ? missing || 'Showing what it said at ' + exactTime(known.answeredAt) + '.'
    : 'Trying again every ' + REFRESH_MS / 1000 + ' seconds.'
  const notice = known.problem && known.problem + ' ' + showing
  show(node, notice, () => notice)
}

const command = (text) =>
  el('div', { class: 'command' }, el('pre', null, text), el('button', { type: 'button', 'data-copy': '' }, 'Copy'))

const steps = (list) => el('ol', { class: 'steps' }, list.map(([what, text]) => el('li', null, el('p', null, what), command(text))))

function renderStart(loaded, empty) {
  const problem = loaded ? '' : known.problem
  $('start').hidden = !problem && !empty
  $('start').classList.toggle('day', empty)
  show($('start'), { problem, empty }, () => {
    if (empty) return el('div', { class: 'card' },
      el('h2', null, 'No jobs yet'),
      el('p', null, 'Describe a job in a YAML file, then add it. This one says hello every day at nine.'),
      steps([[['Save this as ', el('code', null, 'hello.yaml'), ':'], helloJob(dates.zone)], ['Add it:', 'cronthing add hello.yaml']]),
    )
    const again = 'Trying again every ' + REFRESH_MS / 1000 + ' seconds.'
    return problem && el('div', { class: 'card' },
      el('h2', null, problem.slice(0, -1)),
      el('p', null, problem === UNREACHABLE ? again + ' If the hub was stopped, start it again on its computer:' : again),
      problem === UNREACHABLE && command('cronthing serve'),
    )
  })
}

async function copy(button) {
  const text = button.previousElementSibling
  try {
    await navigator.clipboard.writeText(text.textContent)
    button.textContent = 'Copied'
  } catch {
    getSelection().selectAllChildren(text)
    button.textContent = 'Selected'
  }
  setTimeout(() => {
    button.textContent = 'Copy'
  }, COPIED_MS)
}

function renderBar() {
  const week = shownWeek()
  show($('bar'), { route, week }, () => {
    const step = (key, content, to, label) =>
      el('a', { href: writeRoute({ ...route, week: to }), 'data-key': key, 'aria-label': label }, content)
    return [
      step('Previous', icon(CHEVRONS.back), addDays(week, -7), 'Previous week'),
      step('Today', 'Today'),
      step('Next', icon(CHEVRONS.on), addDays(week, 7), 'Next week'),
      el('h2', { title: zoneNote() }, dates.range.formatRange(dayStart(week), dayStart(week, 6))),
    ]
  })
}

function renderDays(days, today, shownDay) {
  show($('days'), { days, today, shownDay }, () =>
    days.map((date, index) =>
      el('button', {
        type: 'button',
        'data-key': date,
        'aria-pressed': String(index === shownDay),
        'aria-label': dates.long.format(dayStart(date)),
        'aria-current': index === today && 'date',
      }, dates.initials.format(dayStart(date)), el('b', null, String(dayStart(date).getDate()))),
    ),
  )
}

function renderKey(events, every) {
  const { shown, more } = keyApps(events, every ? null : lit, every || allApps)
  const foldable = !every && allApps && shown.length > KEY_APPS
  show($('key'), { shown, more, foldable, every, lit, colors: known.plan.colors }, () => [
    ...shown.map((app) =>
      el('span', { class: 'app' },
        el('button', { type: 'button', class: 'square', 'data-color': app, 'data-key': 'color|' + app, 'aria-haspopup': 'dialog', 'aria-label': 'Change the color of ' + app, title: 'Change color' },
          colored(el('i', { class: 'swatch' }), app)),
        every ? el('span', null, app) : el('button', { type: 'button', 'data-lit': app, 'data-key': 'lit|' + app, 'aria-pressed': String(app === lit), title: 'Highlight ' + app }, app),
      ),
    ),
    (more > 0 || foldable) && el('button', { type: 'button', class: 'more', 'data-key': 'more' }, more > 0 ? number(more) + ' more' : 'Show fewer'),
  ])
}

function dimOthers(app) {
  for (const node of $('calendar').querySelectorAll('[data-app]')) node.classList.toggle('dim', app !== null && node.dataset.app !== app)
}

function renderCalendar() {
  const node = $('calendar')
  const week = shownWeek()
  const days = Array.from({ length: 7 }, (_, index) => addDays(week, index))
  const now = Date.now()
  const today = days.indexOf(dateOf(now))
  const loaded = known.plan.week === week
  const events = loaded ? known.plan.events : []
  const opening = placed === null
  if (opening && route.job) pickedDay = unlessToday(route.day ?? (route.at && dateOf(route.at)), now)
  const shownDay = days.includes(pickedDay) ? days.indexOf(pickedDay) : Math.max(today, 0)
  renderDays(days, today, shownDay)
  renderFailed($('failed'), events)
  renderKey(events, false)
  node.className = 'calendar ' + layout
  LAYOUTS[layout].draw(node, { days, events, now, today, shownDay })
  dimOthers(pointed ?? lit)
  node.style.scrollPaddingTop = (node.querySelector('.week-top')?.offsetHeight ?? 0) + 4 + 'px'
  const place = [layout, week, phone.matches && shownDay, dates.zone].join('|')
  if (placed === place || !loaded) return
  placed = place
  const selected = opening && keyed(node, keyOf(route.job, route.at ?? route.day))
  if (selected) selected.scrollIntoView({ block: 'center' })
  else if (today !== -1) LAYOUTS[layout].toNow(node)
  else node.scrollTop = 0
}

function renderJobs() {
  const { jobs } = known.plan
  renderKey(jobs, true)
  show($('jobs'), { jobs, route, colors: known.plan.colors }, () =>
    el('table', null,
      el('thead', null, el('tr', null, ['Job', 'Id', 'Platform', 'Mode', 'State'].map((name, index) =>
        el('th', { scope: 'col', class: index % 2 === 1 && 'optional' }, name)))),
      el('tbody', null, jobs.map((job) =>
        el('tr', null,
          el('td', null, el('a', {
            href: writeRoute({ ...route, job: job.id, day: undefined, at: undefined, state: undefined }),
            'data-key': job.id,
            'aria-current': job.id === route.job && 'true',
          }, job.name)),
          el('td', { class: 'optional muted' }, el('code', null, job.id)),
          el('td', null, platformLabel(job.platform)),
          el('td', { class: 'optional' }, job.mode),
          el('td', { class: !job.enabled && 'muted' }, job.removed ? 'removed' : job.enabled ? 'enabled' : 'disabled'),
        ),
      )),
    ),
  )
}

function renderRunners() {
  const { runners } = known
  const names = Object.fromEntries(known.plan.jobs.map((job) => [job.id, job.name]))
  show($('runners'), { runners, names, route }, () => [
    runners.some((runner) => !runner.revokedAt) ? el('h2', null, 'Runners') : el('div', { class: 'pairing' },
      el('h2', null, runners.length === 0 ? 'No runners yet' : 'No active runners'),
      el('p', null, 'Jobs wait until a runner connects. Pair one, then start it with the token.'),
      steps([
        ["On the hub's computer, create a token for the new runner:", 'cronthing runner pair laptop'],
        [['On the other computer, install Cronthing, paste the ', el('code', null, 'export'), " line this printed, then start the runner with the hub's HTTPS address:"], 'cronthing runner --hub <url>'],
      ]),
    ),
    ...runners.map((runner) => runnerCard(runner, names)),
    runners.length > 0 && el('p', { class: 'zone muted' }, zoneNote()),
  ])
}

function runnerCard(runner, names) {
  const state = runner.revokedAt ? 'revoked' : runner.connected ? 'connected' : 'disconnected'
  const field = (name, value) => el('div', null, el('dt', null, name), el('dd', null, value))
  return el('section', { class: 'runner' + (runner.revokedAt ? ' revoked' : '') },
    el('h3', null, runner.name, el('span', null, state), el('span', { class: 'muted' }, el('code', null, runner.id))),
    el('dl', null,
      field('Labels', runner.labels.join(', ') || 'none'),
      field('Adapters', runner.adapters.map(({ id, version }) => id + ' ' + version).join(', ') || 'none'),
      field(runner.revokedAt ? 'Revoked' : 'Last seen', runner.revokedAt || runner.lastSeen ? exactMoment(runner.revokedAt ?? runner.lastSeen) : 'never'),
      field('Imported apps', runner.sources.length === 0 ? 'none' : runner.sources.map((source) =>
        el('div', null, source.platform + ', ' + (source.problem ? 'problem: ' + source.problem : number(source.jobs) + (source.jobs === 1 ? ' job' : ' jobs')) +
          ', reported ' + exactMoment(source.reportedAt)))),
      field('Active leases', runner.activeLeases.length === 0 ? 'none' : runner.activeLeases.map((lease) =>
        el('div', null, el('a', {
          href: writeRoute({ ...route, job: lease.jobId, day: undefined, at: lease.occurrence, state: undefined }),
          'data-key': runner.id + '|' + keyOf(lease.jobId, lease.occurrence),
        }, names[lease.jobId] ?? lease.jobId), ' ' + moment(lease.occurrence) + ', attempt ' + lease.attempt + ', ' + lease.state))),
    ),
  )
}

function showColor() {
  const { hex, picked } = known.plan.colors[picking]
  for (const choice of $('ready').querySelectorAll('input')) choice.checked = choice.value === hex
  $('any-color').value = hex
  $('original').hidden = !picked
  colored($('samples'), picking)
}

function openPalette(square) {
  picking = square.dataset.color
  $('palette-title').textContent = 'Color for ' + picking
  $('palette-notice').textContent = ''
  showColor()
  palette.showPopover()
  const place = square.getBoundingClientRect()
  palette.style.left = Math.max(12, Math.min(place.left, document.documentElement.clientWidth - palette.offsetWidth - 12)) + 'px'
  palette.style.top = Math.max(12, Math.min(place.bottom + 8, innerHeight - palette.offsetHeight - 12)) + 'px'
  ;($('ready').querySelector(':checked') ?? $('any-color')).focus()
}

async function pickColor(color) {
  const mine = ++picks
  let problem = ''
  try {
    const { colors } = await (await request('/api/colors', null, { app: picking, color })).json()
    if (mine !== picks) return
    known.plan.colors = colors
  } catch (error) {
    if (mine !== picks) return
    problem = 'The color was not saved: ' + (error.status ? error.message : 'the hub is not answering') + '.'
  }
  picks++
  $('palette-notice').textContent = problem
  showColor()
  render()
}

addEventListener('hashchange', () => {
  route = readRoute(location.hash)
  render()
  load()
})
$('main').addEventListener('click', ({ target }) => {
  if (!target.closest('#key, #bar, #days')) opener = target.closest('[data-key]')?.dataset.key ?? opener
}, true)
$('bar').addEventListener('click', ({ target }) => {
  if (!target.closest('[data-key=Today]')) return
  pickedDay = null
  placed = ''
  render()
})
$('layout').append(...Object.entries(LAYOUTS).map(([key, { name }]) =>
  el('label', null, el('input', { type: 'radio', name: 'layout', value: key, checked: key === layout && '' }), el('span', null, name))))
$('layout').addEventListener('change', ({ target }) => {
  layout = target.value
  localStorage.setItem('cronthing-layout', layout)
  render()
})
$('theme').append(...['light', 'dark', 'system'].map((key) =>
  el('label', null, el('input', { type: 'radio', name: 'theme', value: key, checked: key === pickedTheme() && '' }), el('span', null, key[0].toUpperCase() + key.slice(1)))))
$('theme').addEventListener('change', ({ target }) => {
  localStorage.setItem('cronthing-theme', target.value)
  applyTheme()
  render()
})
$('ready').append(...Object.entries(READY).map(([name, { hex, dark, light }]) => {
  const swatch = el('i', { class: 'swatch' })
  swatch.style.setProperty('--on-dark', dark)
  swatch.style.setProperty('--on-light', light)
  return el('label', { title: name }, el('input', { type: 'radio', name: 'color', value: hex, 'aria-label': name }), swatch)
}))
$('key').addEventListener('click', ({ target }) => {
  const button = target.closest('button')
  if (!button) return
  if (button.dataset.color) return openPalette(button)
  if (button.dataset.lit) lit = lit === button.dataset.lit ? null : button.dataset.lit
  else allApps = !allApps
  render()
})
$('key').addEventListener('pointerover', ({ target, pointerType }) => {
  if (pointerType !== 'mouse') return
  pointed = target.closest('[data-lit]')?.dataset.lit ?? null
  dimOthers(pointed ?? lit)
})
$('key').addEventListener('pointerleave', () => {
  pointed = null
  dimOthers(lit)
})
palette.addEventListener('change', ({ target }) => pickColor(target.value))
palette.addEventListener('keydown', ({ key, target }) => {
  if (key === 'Enter' && target.name === 'color') palette.hidePopover()
})
palette.addEventListener('toggle', ({ newState }) => {
  if (newState !== 'closed' || !(document.activeElement === document.body || palette.contains(document.activeElement))) return
  keyed($('key'), 'color|' + picking)?.focus()
})
$('original').addEventListener('click', async () => {
  await pickColor(null)
  ;($('ready').querySelector(':checked') ?? $('any-color')).focus()
})
$('main').addEventListener('click', ({ target }) => {
  const button = target.closest('[data-copy]')
  if (button) copy(button)
})
$('days').addEventListener('click', ({ target }) => {
  const button = target.closest('button')
  if (!button) return
  pickedDay = unlessToday(button.dataset.key, Date.now())
  render()
})
$('close').addEventListener('click', closeDrawer)
$('runs').addEventListener('click', ({ target }) => {
  if (target.closest('.all-runs')) showAllRuns()
})
$('sign-out').addEventListener('click', async () => {
  const headers = { 'content-type': 'application/json' }
  const answer = await fetch('/api/auth/sign-out', { method: 'POST', headers, body: '{}' }).catch(() => null)
  if (answer?.ok) return leave()
  known.problem = 'Signing out did not work.'
  render()
})
drawer.addEventListener('cancel', (event) => {
  event.preventDefault()
  closeDrawer()
})
addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || palette.matches(':popover-open')) return
  if (drawer.open) {
    event.preventDefault()
    closeDrawer()
  } else if (lit) {
    lit = null
    render()
  }
})
phone.addEventListener('change', render)
systemDark.addEventListener('change', render)
addEventListener('storage', () => {
  $('theme').querySelector('[value=' + pickedTheme() + ']').checked = true
  render()
})
addEventListener('resize', render)
wide.addEventListener('change', () => {
  if (!drawer.open) return
  drawer.close()
  openDrawer()
  render()
})
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) load()
})
setInterval(() => {
  if (!document.hidden) load()
}, REFRESH_MS)

render()
load()
`
