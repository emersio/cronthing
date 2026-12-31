import { planEvents } from './plan.ts'
import type { DayEvent, TimedEvent } from './plan.ts'
import type { Job } from './store.ts'
import { DAY, dayStart, localDay } from './tz.ts'

const DAYS_BACK = 7
const DAYS_AHEAD = 30
const EVENT_MS = 15 * 60_000
const LINE_OCTETS = 75
const REFRESH = 'PT1H'

const compact = (iso: string) => iso.replace(/[-:]|\.\d{3}/g, '')
const escape = (text: string) => text.replace(/[\\,;]/g, '\\$&').replace(/\r\n|\r|\n/g, '\\n')

function fold(line: string): string {
  let folded = ''
  let octets = 0
  for (const character of line) {
    const size = Buffer.byteLength(character)
    if (octets + size > LINE_OCTETS) {
      folded += '\r\n '
      octets = 1
    }
    folded += character
    octets += size
  }
  return folded
}

function eventLines(event: TimedEvent | DayEvent): string[] {
  const day = 'date' in event
  const start = compact(day ? event.date : event.occurrence)
  const later = (iso: string, ms: number) => compact(new Date(Date.parse(iso) + ms).toISOString())
  const times = day
    ? [
        `DTSTAMP:${start}T000000Z`,
        `DTSTART;VALUE=DATE:${start}`,
        `DTEND;VALUE=DATE:${later(event.date, DAY).slice(0, 8)}`,
      ]
    : [`DTSTAMP:${start}`, `DTSTART:${start}`, `DTEND:${later(event.occurrence, EVENT_MS)}`]
  const summary = day ? `${event.name} (${event.counts.none} times)` : event.name
  return ['BEGIN:VEVENT', `UID:${event.jobId}-${start}@cronthing`, ...times, `SUMMARY:${escape(summary)}`, 'END:VEVENT']
}

export function calendarFeed(jobs: Job[], timezone: string, now: Date): string {
  const today = localDay(timezone, now.getTime())
  const from = dayStart(timezone, today - DAYS_BACK * DAY)
  const to = dayStart(timezone, today + (DAYS_AHEAD + 1) * DAY)
  const events = planEvents({ jobs, leases: [], runs: [], from, to, timezone, now })
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//cronthing//cronthing//EN',
    `REFRESH-INTERVAL;VALUE=DURATION:${REFRESH}`,
    `X-PUBLISHED-TTL:${REFRESH}`,
    ...events.flatMap(eventLines),
    'END:VCALENDAR',
  ]
    .map((line) => `${fold(line)}\r\n`)
    .join('')
}
