import { stripVTControlCharacters } from 'node:util'
import { occurrences } from './cron.ts'
import type { Job, Lease, LeaseStatus, Run, RunStatus } from './store.ts'
import { DAY, dayStart, localDay } from './tz.ts'

const MAX_TIMED_PER_DAY = 12
const NEXT_WITHIN_DAYS = [1, 366]
const NOTE_LENGTH = 160
const RECORD_GRACE_MS = 60_000

export type OccurrenceState = 'pending' | 'running' | Run['status']

interface JobEvent {
  jobId: string
  name: string
  platform: string
}

export interface TimedEvent extends JobEvent {
  occurrence: string
  state: OccurrenceState | null
  note?: string | null
  tookMs?: number | null
}

export interface DayEvent extends JobEvent {
  date: string
  counts: Record<OccurrenceState | 'none', number>
  unrecorded: number
}

export interface JobRun {
  occurrence: string
  state: OccurrenceState
  lease?: Lease
  run?: Run
}

export interface PlanInput {
  jobs: Job[]
  leases: LeaseStatus[]
  runs: RunStatus[]
  from: Date
  to: Date
  timezone: string
  now: Date
}

export function noteOf({ status, summary, reason }: RunStatus): string | null {
  const plain = (part: string) => part.replace(/\s+/g, ' ').replace(/\p{Cc}/gu, '').trim()
  const line = (text: string | null) => text && stripVTControlCharacters(text).split('\n').map(plain).find(Boolean)
  const note = status === 'ok' ? line(summary) : (line(reason) ?? line(summary))
  if (!note) return null
  const characters = [...note]
  return characters.length > NOTE_LENGTH ? `${characters.slice(0, NOTE_LENGTH - 1).join('')}…` : note
}

function ended(run: RunStatus): Pick<TimedEvent, 'note' | 'tookMs'> {
  const { startedAt, endedAt } = run
  return { note: noteOf(run), tookMs: startedAt && endedAt ? Date.parse(endedAt) - Date.parse(startedAt) : null }
}

export function leaseState({ state }: Pick<LeaseStatus, 'state'>): OccurrenceState {
  return state === 'pending' ? 'pending' : 'running'
}

function scheduled({ spec, scheduledSince, mirror }: Job, from: Date, to: Date): string[] {
  if (!spec.enabled) return []
  if (spec.schedule === null) {
    const next = mirror?.nextRun
    return next && next >= from.toISOString() && next < to.toISOString() ? [next] : []
  }
  const after = new Date(Math.max(from.getTime() - 1, Date.parse(scheduledSince)))
  try {
    return occurrences(spec.schedule, spec.timezone, after, new Date(to.getTime() - 1)).map((date) => date.toISOString())
  } catch {
    return []
  }
}

export function nextOccurrence(job: Job, now: Date): string | null {
  const from = new Date(now.getTime() + 1)
  for (const days of NEXT_WITHIN_DAYS) {
    const [next] = scheduled(job, from, new Date(now.getTime() + days * DAY))
    if (next) return next
  }
  return null
}

export function newestRuns(leases: Lease[], runs: Run[]): JobRun[] {
  const found = new Map<string, JobRun>()
  for (const lease of leases) found.set(lease.occurrence, { occurrence: lease.occurrence, state: leaseState(lease), lease })
  for (const run of runs) {
    const { occurrence, status } = run
    found.set(occurrence, { ...found.get(occurrence), occurrence, state: status, run })
  }
  return [...found.values()].sort((a, b) => (a.occurrence < b.occurrence ? 1 : -1))
}

function localDays(timezone: string, from: Date, to: Date): { date: string; end: string }[] {
  const days = []
  for (let day = localDay(timezone, from.getTime()); dayStart(timezone, day) < to; day += DAY) {
    days.push({ date: new Date(day).toISOString().slice(0, 10), end: dayStart(timezone, day + DAY).toISOString() })
  }
  return days
}

export function planEvents({ jobs, leases, runs, from, to, timezone, now }: PlanInput): (TimedEvent | DayEvent)[] {
  const states = new Map(
    jobs.map((job) => [
      job.id,
      new Map<string, OccurrenceState | null>(scheduled(job, from, to).map((occurrence) => [occurrence, null])),
    ]),
  )
  for (const lease of leases) states.get(lease.jobId)?.set(lease.occurrence, leaseState(lease))
  const ends = new Map(jobs.map((job) => [job.id, new Map<string, RunStatus>()]))
  for (const run of runs) {
    states.get(run.jobId)?.set(run.occurrence, run.status)
    ends.get(run.jobId)?.set(run.occurrence, run)
  }

  const recordedBy = new Date(now.getTime() - RECORD_GRACE_MS).toISOString()
  const days = localDays(timezone, from, to).map((day) => ({ ...day, busy: [] as DayEvent[], timed: [] as TimedEvent[] }))
  for (const { id: jobId, name, spec } of jobs) {
    const job = { jobId, name, platform: spec.platform }
    const entries = [...states.get(jobId)!].sort(([a], [b]) => (a < b ? -1 : 1))
    let first = 0
    for (const { date, end, busy, timed } of days) {
      let next = first
      while (next < entries.length && entries[next]![0] < end) next++
      const today = entries.slice(first, next)
      first = next
      if (today.length > MAX_TIMED_PER_DAY) {
        const counts = { pending: 0, running: 0, ok: 0, failed: 0, skipped: 0, none: 0 }
        for (const [, state] of today) counts[state ?? 'none']++
        const unrecorded = today.filter(([occurrence, state]) => state === null && occurrence <= recordedBy).length
        busy.push({ ...job, date, counts, unrecorded })
      } else {
        for (const [occurrence, state] of today) {
          const run = ends.get(jobId)!.get(occurrence)
          timed.push({ ...job, occurrence, state, ...(run && ended(run)) })
        }
      }
    }
  }
  const byTimeThenJob = (a: TimedEvent, b: TimedEvent) =>
    a.occurrence === b.occurrence ? (a.jobId < b.jobId ? -1 : 1) : a.occurrence < b.occurrence ? -1 : 1
  return days.flatMap(({ busy, timed }) => [...busy, ...timed.sort(byTimeThenJob)])
}
