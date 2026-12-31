export const panel = String.raw`
const RUNS_AT_FIRST = 7
let allRuns = false

function openDrawer() {
  if (wide.matches) drawer.show()
  else drawer.showModal()
}

const closeDrawer = () => {
  location.hash = writeRoute({ ...route, job: undefined })
}

function renderDrawer() {
  if (!route.job) {
    if (!drawer.open) return
    const inside = drawer.contains(document.activeElement)
    drawer.close()
    if (inside) (keyed($('main'), opener) ?? $('main')).focus()
    opened = opener = null
    return
  }
  const detail = known.detail?.job === route.job ? known.detail : null
  const ready = detail?.spec ? detail : null
  const summary = known.plan?.jobs.find((job) => job.id === route.job)
  const key = [route.job, route.day, route.at].join('|')
  const isNew = opened !== key || !drawer.open
  const sameJob = drawer.open && opened.split('|')[0] === route.job
  if (isNew && !sameJob) allRuns = false

  $('job-name').textContent = ready?.name ?? summary?.name ?? route.job
  show($('job-facts'), [ready?.spec, ready?.mirror, known.plan?.colours], () => ready && [
    platformLabel(ready.spec.platform),
    el('span', null, ready.spec.mode === 'observe' ? 'its own platform runs it' : 'run by cronthing'),
    !ready.spec.enabled && el('span', null, stoppedBy(ready)),
    el('span', null, zoneNote()),
  ])
  tintHeader()
  $('job-warning').textContent = ready?.warning ? 'Warning: ' + ready.warning + '.' : detail?.refused ? 'The hub cannot show this job: ' + detail.refused + '.' : ''
  $('drawer-notice').hidden = wide.matches
  renderNotice($('drawer-notice'), detail !== null, detail?.day !== route.day
    ? 'These runs are not loaded.'
    : detail?.at !== route.at && !selectedRun() && 'This run is not loaded.')
  renderOccurrence(ready)
  renderDefinition(ready)
  $('history').hidden = detail?.refused !== undefined
  renderRuns(ready && ready.day === route.day ? ready.runs : null)

  if (!isNew) return
  opened = key
  opener ??= keyOf(route.job, route.day ?? route.at)
  $('run-details').open = false
  $('schedule-details').open = $('job-details').open = !route.at
  if (!drawer.open) openDrawer()
  $('drawer-body').scrollTop = 0
  $(sameJob && route.at ? 'when' : 'job-name').focus()
}

const stoppedBy = ({ source, mirror }) => (source === 'import' && mirror?.state === 'removed' ? 'removed from its platform' : 'disabled')

function tintHeader() {
  const { style } = $('drawer-header')
  const at = Date.parse(route.at)
  const colour = Number.isNaN(at) ? null : skyAt(dark.matches ? SKY.dark : SKY.light, minuteOf(at))
  style.background = colour ? 'rgb(' + colour.join(' ') + ')' : ''
  style.color = colour ? inkOn(colour) : ''
}

function renderOccurrence(detail) {
  const run = detail && route.at ? selectedRun() : null
  $('occurrence').hidden = !route.at || !detail
  $('log-part').hidden = !run || run.attempts.length === 0
  $('run-details').hidden = !run
  renderAttempts(run)
  if ($('occurrence').hidden) return
  const waiting = !run && detail.at !== route.at
  const phase = phaseOf({ occurrence: route.at, state: null }, Date.now())
  const took = run?.startedAt && run.endedAt ? ', took ' + duration(Date.parse(run.endedAt) - Date.parse(run.startedAt)) : ''
  $('when').textContent = (Number.isNaN(Date.parse(route.at)) ? route.at : moment(route.at)) + took
  show($('outcome'), [run, waiting, phase], () => {
    if (waiting) return []
    if (!run) return [result(phase, 0), el('p', null, phase === 'due' ? 'It has not run yet.' : 'Nothing was recorded for this time.')]
    const note = run.state === 'pending' ? run.unclaimedReason ?? 'a runner can claim it at any moment' : run.reason
    return [
      result(run.state, run.attempts.length),
      note && el('p', { class: 'text said' }, note),
      run.summary && el('p', { class: 'text' }, run.summary),
    ]
  })
  if (!run) return
  renderRunDetails(run, detail)
  if (run.attempts.length > 0) renderLog()
}

const result = (state, attempts) => el('p', { class: 'result ' + state }, MARKS[state] && mark(state), headline(state, attempts))

function renderAttempts(run) {
  const attempts = run?.attempts ?? []
  const cutShort = attempts.length === 1 && attempts[0].endedAt && !FINISHED.includes(run.state)
  $('attempts-part').hidden = attempts.length < 2 && !cutShort
  show($('attempts'), run && [attempts, run.reason], () => attempts.map((attempt) => attemptRow(attempt, run.reason)))
}

function attemptRow({ attempt, runnerName, adapter, startedAt, endedAt, outcome, reason }, runReason) {
  return el('li', null,
    el('span', null, attempt + ' on ' + runnerName),
    outcome === 'expired' ? el('span', null, 'expired') : stateLabel(outcome ?? 'running'),
    el('span', null, exactTime(startedAt)),
    el('span', null, endedAt ? duration(Date.parse(endedAt) - Date.parse(startedAt)) : ''),
    el('p', { class: 'text muted' }, [adapter, reason !== runReason && reason].filter(Boolean).join(', ')),
  )
}

function renderRunDetails(run, { hash, spec }) {
  const only = run.attempts.length === 1 ? run.attempts[0] : null
  const origin = originOf(run, spec.platform)
  $('run-hint').textContent = [only && 'on ' + only.runnerName, origin].filter(Boolean).join(', ')
  show($('run-facts'), [run, hash], () => facts([
    ['Origin', origin],
    ['Runner', only?.runnerName],
    ['Adapter', only?.adapter],
    ['Started', run.startedAt && exactMoment(run.startedAt)],
    ['Ended', run.endedAt && exactMoment(run.endedAt)],
    ['Exit code', run.exitCode === null ? null : String(run.exitCode)],
    ['Model', run.model],
    ['Agent version', run.agentVersion],
    ['Adapter version', run.adapterVersion],
    ['Spec hash', el('span', null, el('code', null, run.specHash.slice(0, 12)), run.specHash !== hash && ', the job has changed since')],
  ]))
}

function renderLog() {
  const key = keyOf(route.job, route.at)
  const log = known.log?.key === key ? known.log : null
  const pre = $('log')
  $('raw-log').href = '/api/log?' + new URLSearchParams({ job: route.job, occurrence: route.at })
  const missing = known.problem ? 'The log is not loaded.' : ''
  const text = log ? (log.text ?? 'No log was kept for this run.') : missing
  if (pre.shown === text) return
  const atEnd = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 8
  if (pre.shown && text.startsWith(pre.shown)) pre.append(text.slice(pre.shown.length))
  else pre.textContent = text
  pre.shown = text
  if (atEnd) pre.scrollTop = pre.scrollHeight
}

function renderDefinition(detail) {
  $('schedule-details').hidden = !detail
  $('job-details').hidden = !detail?.spec.run
  if (!detail) return
  const { spec, source, updatedAt, mirror } = detail
  const { run } = spec
  const code = (text) => el('code', null, text)
  $('schedule-hint').textContent = spec.enabled ? (spec.schedule ?? 'set by its platform') + ', ' + spec.timezone : stoppedBy(detail)
  show($('schedule-facts'), [spec, source, updatedAt, mirror], () => facts([
    ['Cron', spec.schedule === null ? 'none, its platform gives only the next run' : code(spec.schedule)],
    ['Next run', spec.schedule === null ? (mirror?.nextRun ? exactMoment(mirror.nextRun) : 'none') : undefined],
    ['Time zone', spec.timezone],
    ['Enabled', spec.enabled ? 'yes' : 'no'],
    ['Catch-up', run && spec.catchup],
    ['Added through', source],
    ['Last changed', exactMoment(updatedAt)],
  ]))
  if (!run) return
  $('job-hint').textContent = run.prompt.trim().split('\n')[0]
  show($('job-definition'), run, () => [
    facts([
      ['Adapter', run.adapter],
      ['Access', run.access],
      ['Directory', run.cwd ? code(run.cwd) : 'a new one for each run'],
      ['Labels', run.labels.join(', ') || 'none'],
      ['Timeout', duration(run.timeoutMs)],
      ['Max attempts', String(run.maxAttempts)],
      ['Secrets', run.secrets.join(', ') || 'none'],
    ]),
    el('h4', null, 'Prompt'),
    el('pre', { class: 'text', tabindex: 0, role: 'region', 'aria-label': 'Prompt' }, run.prompt),
  ])
}

function renderRuns(runs) {
  const { day, state } = route
  const counts = Object.fromEntries(STATES.map((name) => [name, runs?.filter((run) => run.state === name).length ?? 0]))
  const kinds = STATES.filter((name) => counts[name] || name === state)
  const filter = (name, count) =>
    el('a', { href: writeRoute({ ...route, state: name }), 'data-key': 'only|' + (name ?? 'all'), 'aria-current': name === state && 'true' },
      name && mark(name), number(count) + ' ' + (name ?? 'all'))
  show($('runs-head'), { route, counts, total: runs?.length }, () => [
    el('h3', null, day ? 'Runs on ' + dates.long.format(dayStart(day)) : 'Recent runs'),
    runs && (kinds.length > 1 || state) && el('div', { class: 'filters', role: 'group', 'aria-label': 'Show runs by state' },
      filter(undefined, runs.length), kinds.map((name) => filter(name, counts[name]))),
  ])
  const matching = runs?.filter((run) => !state || run.state === state)
  show($('runs'), { matching, route, allRuns, missing: !runs && known.problem !== '' }, () => {
    if (!matching) return known.problem && el('p', null, 'The runs are not loaded.')
    if (matching.length === 0) return el('p', null, state || day ? 'None.' : 'None yet.')
    const shown = allRuns ? matching : matching.slice(0, RUNS_AT_FIRST)
    return [
      el('ol', { class: 'runs' }, shown.map(runRow)),
      shown.length < matching.length && el('button', { type: 'button', class: 'all-runs' }, 'Show all ' + number(matching.length)),
    ]
  })
}

function runRow(run) {
  return el('li', null,
    el('a', {
      href: writeRoute({ ...route, at: run.occurrence }),
      'data-key': 'run|' + run.occurrence,
      'aria-current': run.occurrence === route.at && 'true',
    },
      el('span', null, route.day ? clockTime(run.occurrence) : moment(run.occurrence)),
      stateLabel(run.state),
      el('span', null, run.startedAt && run.endedAt ? duration(Date.parse(run.endedAt) - Date.parse(run.startedAt)) : ''),
    ),
  )
}

function showAllRuns() {
  allRuns = true
  render()
  $('runs').querySelectorAll('a')[RUNS_AT_FIRST]?.focus()
}
`
