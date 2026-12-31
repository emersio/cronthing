import { DAY, localDay, wallResolver } from './tz.ts'

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

interface Field {
  values: number[]
  star: boolean
}

interface Cron {
  minute: Field
  hour: Field
  dayOfMonth: Field
  month: Field
  dayOfWeek: Field
}

function parseField(text: string, label: string, min: number, max: number, names: string[] = []): Field {
  const fail = (reason: string): never => {
    throw new Error(`cron ${label} field: ${reason} in "${text}"`)
  }
  const value = (token: string): number => {
    const named = names.indexOf(token.toLowerCase())
    if (named >= 0) return named + min
    const number = /^\d+$/.test(token) ? Number(token) : fail(`invalid value "${token}"`)
    return number >= min && number <= max ? number : fail(`${token} is outside ${min}-${max}`)
  }
  const values = new Set<number>()
  for (const item of text.split(',')) {
    const match = /^(?:\*|([^-/*]+)(?:-([^-/*]+))?)(?:\/([1-9]\d*))?$/.exec(item)
    if (!match) fail(`invalid item "${item}"`)
    const [, from, to, step] = match!
    if (from !== undefined && to === undefined && step !== undefined) fail(`step without a range "${item}"`)
    const first = from === undefined ? min : value(from)
    const last = from === undefined ? max : to === undefined ? first : value(to)
    if (last < first) fail(`reversed range "${item}"`)
    for (let v = first; v <= last; v += Number(step ?? 1)) values.add(v)
  }
  return { values: [...values].sort((a, b) => a - b), star: text.startsWith('*') }
}

export function parseCron(schedule: string): Cron {
  const fields = schedule.trim().split(/\s+/)
  if (fields.length !== 5) {
    throw new Error(`cron expression needs five fields (minute hour day-of-month month day-of-week): "${schedule}"`)
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields
  const weekdays = parseField(dayOfWeek!, 'day-of-week', 0, 7, WEEKDAYS)
  return {
    minute: parseField(minute!, 'minute', 0, 59),
    hour: parseField(hour!, 'hour', 0, 23),
    dayOfMonth: parseField(dayOfMonth!, 'day-of-month', 1, 31),
    month: parseField(month!, 'month', 1, 12, MONTHS),
    dayOfWeek: { values: weekdays.values.map((v) => v % 7), star: weekdays.star },
  }
}

function matchesDay(cron: Cron, day: number): boolean {
  const date = new Date(day)
  if (!cron.month.values.includes(date.getUTCMonth() + 1)) return false
  const dayOfMonth = cron.dayOfMonth.values.includes(date.getUTCDate())
  const dayOfWeek = cron.dayOfWeek.values.includes(date.getUTCDay())
  return cron.dayOfMonth.star || cron.dayOfWeek.star ? dayOfMonth && dayOfWeek : dayOfMonth || dayOfWeek
}

export function occurrences(schedule: string, timezone: string, afterExclusive: Date, untilInclusive: Date): Date[] {
  const cron = parseCron(schedule)
  const after = afterExclusive.getTime()
  const until = untilInclusive.getTime()
  const found = new Set<number>()
  const last = localDay(timezone, until) + DAY
  for (let day = localDay(timezone, after) - DAY; day <= last; day += DAY) {
    if (!matchesDay(cron, day)) continue
    const resolve = wallResolver(timezone, day)
    for (const hour of cron.hour.values) {
      for (const minute of cron.minute.values) {
        for (const instant of resolve(day + hour * 3_600_000 + minute * 60_000, cron.hour.star)) {
          if (instant > after && instant <= until) found.add(instant)
        }
      }
    }
  }
  return [...found].sort((a, b) => a - b).map((instant) => new Date(instant))
}
