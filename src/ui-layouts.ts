export const layouts = String.raw`
const CHIP = { wide: 27, phone: 34 }
const LOWEST_DAY = 768
const BELOW_DAY = 16
const AXIS_HOURS = [0, 3, 6, 9, 12, 15, 18, 21]

const number = (count) => count.toLocaleString('en')

const nameless = (counts) =>
  Object.keys(PHASE_NAMES).filter((phase) => counts[phase] > 0).map((phase) => number(counts[phase]) + ' ' + PHASE_NAMES[phase])

const countNames = (counts) => [
  ...STATES.filter((state) => counts[state]).map((state) => number(counts[state]) + ' ' + state),
  ...nameless(counts),
]

const countRow = (counts) =>
  el('span', { class: 'counts' },
    STATES.filter((state) => counts[state]).map((state) => el('span', { class: 'count' }, mark(state), number(counts[state]))),
    nameless(counts).map((name) => el('span', null, name)),
  )

function entryLink(event, now, ...content) {
  const busy = event.date !== undefined
  const phase = busy ? 'busy' : phaseOf(event, now)
  const day = dates.long.format(busy ? dayStart(event.date) : new Date(event.occurrence))
  const what = busy ? countNames(phaseCounts(event)).join(', ') : PHASE_NAMES[phase] ?? phase
  const label = [event.name, event.platform, day + (busy ? '' : ' ' + clockTime(event.occurrence)), what].join(', ')
  const at = event.occurrence
  const node = el('a', {
    class: 'event ' + phase,
    href: writeRoute({ ...route, job: event.jobId, day: event.date, at, state: undefined }),
    'data-key': keyOf(event.jobId, at ?? event.date),
    'data-app': event.platform,
    'data-minute': busy ? undefined : minuteOf(at),
    'aria-label': label,
    'aria-current': event.jobId === route.job && (busy ? event.date === route.day : at === route.at) && 'true',
    title: label,
  }, ...content)
  return coloured(node, event.platform)
}

const markOf = (event, now) => {
  const phase = phaseOf(event, now)
  return MARKS[phase] && mark(phase)
}

const nameOf = (event) => el('span', { class: 'name' }, event.name)

const busyLink = (event, now) => entryLink(event, now, nameOf(event), countRow(phaseCounts(event)))

const sameDay = (event, date) => (event.date ?? dateOf(event.occurrence)) === date

const drawnFrom = (week) => ({
  ...week,
  now: undefined,
  hour: new Date(week.now).getHours(),
  phases: week.events.map((event) => (event.date ? null : phaseOf(event, week.now))),
  phone: phone.matches,
  route,
  colours: known.plan.colours,
})

const dayGroup = (name, date, ...content) =>
  el('div', { class: name, role: 'group', 'aria-label': dates.long.format(dayStart(date)) }, ...content)

const dayHead = (date, isToday) =>
  el('h2', { class: 'day-head', 'aria-current': isToday && 'date' }, el('b', null, String(dayStart(date).getDate())), ' ', dates.weekday.format(dayStart(date)))

const shownDays = ({ days, shownDay }) => (phone.matches ? [days[shownDay]] : days)

function renderGrid(node, week) {
  const { days, events, now, today } = week
  const shown = shownDays(week)
  const { scrollTop } = node
  show(node, { layout, ...drawnFrom(week) }, () => {
    const strips = shown.map((date) => events.filter((event) => event.date === date).map((event) => busyLink(event, now)))
    const chip = (event) => entryLink(event, now, markOf(event, now), el('time', null, clockTime(event.occurrence)), nameOf(event))
    return [
      el('div', { class: 'week-top' },
        el('span'),
        shown.map((date) => dayHead(date, date === days[today])),
        strips.some((strip) => strip.length > 0) && [el('span'), ...strips.map((strip, index) => dayGroup('all-day', shown[index], ...strip))],
      ),
      el('div', { class: 'hours' },
        el('div', { class: 'axis' }, AXIS_HOURS.map((hour) => el('span', { 'data-hour': hour }, pad(hour) + ':00')), el('span', { class: 'now-time' })),
        shown.map((date) =>
          dayGroup('column', date,
            ...events.filter((event) => !event.date && sameDay(event, date)).map(chip),
            date === days[today] && el('i', { class: 'now' }),
          ),
        ),
      ),
    ]
  })
  placeGrid(node, now, shown.includes(days[today]))
  node.scrollTop = scrollTop
}

function placeGrid(node, now, hasToday) {
  const top = node.querySelector('.week-top')
  const hours = node.querySelector('.hours')
  const chip = phone.matches ? CHIP.phone : CHIP.wide
  const columns = [...hours.querySelectorAll('.column')].map((column) => [...column.querySelectorAll('.event')])
  const height = Math.max(LOWEST_DAY, node.clientHeight - top.offsetHeight - BELOW_DAY, ...columns.map((entries) => entries.length * chip))
  const at = (minute) => minute / DAY_MINUTES * height + 'px'
  hours.style.height = height + 'px'
  for (const entries of columns) {
    const tops = stackDay(entries.map((entry) => Number(entry.dataset.minute)), height, chip)
    entries.forEach((entry, index) => {
      entry.style.top = tops[index] + 'px'
    })
  }
  const minute = minuteOf(now)
  const line = hours.querySelector('.now')
  if (line) line.style.top = at(minute)
  const time = hours.querySelector('.now-time')
  time.hidden = !hasToday
  time.textContent = clockTime(now)
  time.style.top = at(minute)
  for (const label of hours.querySelectorAll('[data-hour]')) {
    label.style.top = at(label.dataset.hour * 60)
    label.hidden = hasToday && Math.abs(label.dataset.hour * 60 - minute) < 45
  }
}

function gridToNow(node) {
  const room = node.clientHeight - node.querySelector('.week-top').offsetHeight
  node.scrollTop = minuteOf(Date.now()) / DAY_MINUTES * node.querySelector('.hours').offsetHeight - room / 3
}

function renderTimetable(node, week) {
  const { days, events, now, today } = week
  const shown = shownDays(week)
  const hasToday = shown.includes(days[today])
  const stops = dark.matches ? SKY.dark : SKY.light
  show(node, { layout, dark: dark.matches, ...drawnFrom(week) }, () => {
    const seen = events.filter((event) => shown.some((date) => sameDay(event, date)))
    const cell = (date, entries) => dayGroup('cell' + (date === days[today] ? ' today' : ''), date, ...entries)
    const line = (event) => entryLink(event, now, el('time', null, pad(new Date(event.occurrence).getMinutes())), nameOf(event), markOf(event, now))
    const current = hasToday ? new Date(now).getHours() : null
    return [
      el('div', { class: 'week-top' }, el('span'), shown.map((date) => dayHead(date, date === days[today]))),
      el('div', { class: 'rows' },
        seen.some((event) => event.date) && [
          el('div', { class: 'hour all' }, 'All day'),
          ...shown.map((date) => cell(date, seen.filter((event) => event.date === date).map((event) => busyLink(event, now)))),
        ],
        hourRows(seen, hasToday ? now : null).flatMap((hour) => {
          const label = el('div', { class: 'hour' + (hour === current ? ' current' : '') }, pad(hour))
          if (hour !== current) {
            const colour = skyAt(stops, hour * 60)
            label.style.background = 'rgb(' + colour.join(' ') + ')'
            label.style.color = inkOn(colour)
          }
          return [
            label,
            ...shown.map((date) =>
              cell(date, seen.filter((event) => !event.date && sameDay(event, date) && new Date(event.occurrence).getHours() === hour).map(line)),
            ),
          ]
        }),
      ),
    ]
  })
  const current = node.querySelector('.hour.current')
  if (current) current.textContent = clockTime(now)
}

function renderLedger(node, week) {
  const { events, now } = week
  show(node, { layout, ...drawnFrom(week) }, () => {
    const { completed, upcoming } = ledgerOf(events, now)
    const single = (event) => {
      const phase = phaseOf(event, now)
      return entryLink(event, now,
        el('time', null, clockTime(event.occurrence)),
        nameOf(event),
        el('span', { class: 'note' }, markOf(event, now), event.note ?? (phase === 'due' ? event.platform : PHASE_NAMES[phase] ?? phase)),
        el('span', { class: 'took' }, event.tookMs === null || event.tookMs === undefined ? '' : duration(event.tookMs)),
      )
    }
    const folded = (times) => {
      const [first] = times
      const link = (event) => entryLink(event, now, clockTime(event.occurrence), markOf(event, now))
      const row = el('div', { class: 'folded', 'data-app': first.platform }, el('span', null, times.length + ' times'), nameOf(first), el('span', { class: 'times' }, times.map(link)))
      return coloured(row, first.platform)
    }
    const daily = (event, counts) =>
      entryLink(event, now,
        el('span', null, number(Object.values(counts).reduce((sum, count) => sum + count)) + ' times'),
        nameOf(event),
        countRow(counts),
      )
    const row = ({ event, times, busy, counts }) => (event ? single(event) : times ? folded(times) : daily(busy, counts))
    const half = (title, days, nothing) =>
      el('section', null,
        el('h2', null, title),
        days.length === 0 && el('p', { class: 'muted' }, nothing),
        days.flatMap(({ date, rows }) => [
          el('h3', null, (date === dateOf(now) ? 'Today, ' : '') + dates.long.format(dayStart(date))),
          ...rows.map(row),
        ]),
      )
    return [half('Completed', completed, 'Nothing has run this week.'), half('Upcoming', upcoming, 'Nothing left this week.')]
  })
}

function renderFailed(node, events) {
  const { count, newest } = failures(events)
  show(node, { count, newest, route }, () => newest && el('a', {
    href: writeRoute({ ...route, job: newest.jobId, day: newest.date, at: newest.occurrence, state: newest.date && 'failed' }),
    'data-key': 'failed',
  }, number(count) + ' failed'))
}

const LAYOUTS = {
  grid: { name: 'Grid', draw: renderGrid, toNow: gridToNow },
  timetable: {
    name: 'Timetable',
    draw: renderTimetable,
    toNow: (node) => node.querySelector('.hour.current')?.scrollIntoView({ block: 'center' }),
  },
  ledger: {
    name: 'Ledger',
    draw: renderLedger,
    toNow: (node) => {
      node.scrollTop = 0
    },
  },
}
`
