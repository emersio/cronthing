import assert from 'node:assert/strict'
import { test } from 'node:test'
import { noteOf, planEvents } from '../src/plan.ts'
import type { DayEvent, PlanInput, TimedEvent } from '../src/plan.ts'
import { parseSpec, specHash } from '../src/spec.ts'
import type { Job } from '../src/store.ts'

const UNSAID = { summary: null, reason: null, startedAt: null, endedAt: null }

const at = (text: string) => `2026-01-${text}:00.000Z`

function job(id: string, schedule: string, overrides: Record<string, unknown> = {}, createdAt = at('01T00:00')): Job {
  const spec = parseSpec({ id, name: `The ${id}`, schedule, mode: 'observe', platform: 'cron', ...overrides })
  const { name, mode } = spec
  return { id, name, spec, hash: specHash(spec), mode, source: 'cli', createdAt, updatedAt: createdAt, scheduledSince: createdAt }
}

const plan = (input: Partial<PlanInput>) =>
  planEvents({
    jobs: [],
    leases: [],
    runs: [],
    from: new Date(at('05T00:00')),
    to: new Date(at('07T00:00')),
    timezone: 'UTC',
    now: new Date(at('01T00:00')),
    ...input,
  })

test('scheduled occurrences carry the job and no state, sorted by time then job', () => {
  const event = (jobId: string, occurrence: string) => ({
    jobId,
    name: `The ${jobId}`,
    platform: 'cron',
    occurrence: at(occurrence),
    state: null,
  })
  assert.deepEqual(plan({ jobs: [job('a', '0 9 * * *'), job('b', '0 0,9 * * *')] }), [
    event('b', '05T00:00'),
    event('a', '05T09:00'),
    event('b', '05T09:00'),
    event('b', '06T00:00'),
    event('a', '06T09:00'),
    event('b', '06T09:00'),
  ])
})

test('the state comes from the run, otherwise from the lease', () => {
  const states = ['pending', 'leased', 'running', 'done', 'done', 'expired'] as const
  const statuses = { 3: 'ok', 4: 'skipped', 5: 'failed' } as const
  const events = plan({
    jobs: [job('a', '0 0-6 5 * *')],
    leases: states.map((state, hour) => ({ jobId: 'a', occurrence: at(`05T0${hour}:00`), state })),
    runs: Object.entries(statuses).map(([hour, status]) => ({ jobId: 'a', occurrence: at(`05T0${hour}:00`), status, ...UNSAID })),
  })
  assert.deepEqual(
    events.map((event) => 'state' in event && event.state),
    ['pending', 'running', 'running', 'ok', 'skipped', 'failed', null],
  )
})

test('manual leases and reported runs appear between the scheduled occurrences', () => {
  const events = plan({
    jobs: [job('a', '0 9 * * *')],
    leases: [{ jobId: 'a', occurrence: '2026-01-05T10:11:12.345Z', state: 'pending' }],
    runs: [{ jobId: 'a', occurrence: '2026-01-05T08:00:00.000Z', status: 'ok', ...UNSAID }],
  })
  assert.deepEqual(
    events.map((event) => 'state' in event && [event.occurrence, event.state]),
    [
      ['2026-01-05T08:00:00.000Z', 'ok'],
      [at('05T09:00'), null],
      ['2026-01-05T10:11:12.345Z', 'pending'],
      [at('06T09:00'), null],
    ],
  )
})

test('nothing is scheduled up to the start of the schedule, and other changes do not matter', () => {
  const events = plan({
    jobs: [{ ...job('a', '0 9 * * *'), scheduledSince: at('05T09:00'), updatedAt: at('06T12:00') }],
  })
  assert.deepEqual(events.map((event) => 'state' in event && event.occurrence), [at('06T09:00')])
})

test('a disabled job shows only its leases and runs', () => {
  const events = plan({
    jobs: [job('a', '0 9 * * *', { enabled: false })],
    runs: [{ jobId: 'a', occurrence: at('05T09:00'), status: 'ok', ...UNSAID }],
  })
  assert.deepEqual(events.map((event) => 'state' in event && event.occurrence), [at('05T09:00')])
})

test('the window includes its start and excludes its end', () => {
  const jobs = [job('a', '0 * * * *')]
  const events = plan({ jobs, from: new Date(at('05T03:00')), to: new Date(at('05T05:00')) })
  assert.deepEqual(events.map((event) => 'state' in event && event.occurrence), [at('05T03:00'), at('05T04:00')])
})

test('twelve occurrences on a day stay timed, a thirteenth makes one all-day entry with counts', () => {
  const jobs = [job('early', '0 0 * * *'), job('many', '0 0-11 * * *')]
  const events = plan({
    jobs,
    leases: [
      { jobId: 'many', occurrence: at('06T00:00'), state: 'done' },
      { jobId: 'many', occurrence: at('06T01:00'), state: 'done' },
      { jobId: 'many', occurrence: at('06T02:00'), state: 'running' },
      { jobId: 'many', occurrence: at('06T02:30'), state: 'pending' },
    ],
    runs: [
      { jobId: 'many', occurrence: at('06T00:00'), status: 'ok', ...UNSAID },
      { jobId: 'many', occurrence: at('06T01:00'), status: 'failed', ...UNSAID },
    ],
  })
  assert.equal(events.filter((event) => 'occurrence' in event && event.occurrence < at('06T00:00')).length, 13)
  assert.deepEqual(events.slice(13), [
    {
      jobId: 'many',
      name: 'The many',
      platform: 'cron',
      date: '2026-01-06',
      counts: { pending: 1, running: 1, ok: 1, failed: 1, skipped: 0, none: 9 },
      unrecorded: 0,
    },
    { jobId: 'early', name: 'The early', platform: 'cron', occurrence: at('06T00:00'), state: null },
  ])
})

test('daily counts say how many times passed without a record, after a minute of grace', () => {
  const passed = (now: string) => {
    const [event] = plan({
      jobs: [job('many', '0 0-19 5 * *')],
      runs: [{ jobId: 'many', occurrence: at('05T00:00'), status: 'ok', ...UNSAID }],
      now: new Date(now),
    }) as DayEvent[]
    return [event!.unrecorded, event!.counts.none]
  }
  assert.deepEqual(passed('2026-01-04T23:00:00Z'), [0, 19])
  assert.deepEqual(passed('2026-01-05T09:00:59Z'), [8, 19])
  assert.deepEqual(passed('2026-01-05T09:01:00Z'), [9, 19])
  assert.deepEqual(passed('2026-01-06T00:00:00Z'), [19, 19])
})

test('days are counted in the requested zone, also across a clock change', () => {
  const window = { from: new Date('2026-03-07T05:00:00Z'), to: new Date('2026-03-10T04:00:00Z') }
  const jobs = [job('a', '0 * * * *')]
  const days = (timezone: string) =>
    plan({ jobs, ...window, timezone }).map((event) => 'counts' in event && [event.date, event.counts.none])
  assert.deepEqual(days('America/New_York'), [
    ['2026-03-07', 24],
    ['2026-03-08', 23],
    ['2026-03-09', 24],
  ])
})

test('an ended run brings its result line and how long it took', () => {
  const run = { jobId: 'a', occurrence: at('05T09:00'), status: 'ok' as const, ...UNSAID, summary: 'fine', endedAt: at('05T09:03') }
  const first = (over: object) => plan({ jobs: [job('a', '0 9 * * *')], runs: [{ ...run, ...over }] })[0] as TimedEvent
  const { note, tookMs } = first({ startedAt: at('05T09:00') })
  assert.deepEqual([note, tookMs], ['fine', 180_000])
  assert.equal(first({}).tookMs, null)
  assert.equal('note' in plan({ jobs: [job('a', '0 9 * * *')] })[0]!, false)
})

test('a result line is one short plain line', () => {
  const note = (status: 'ok' | 'failed' | 'skipped', summary: string | null, reason: string | null) =>
    noteOf({ jobId: 'a', occurrence: at('05T09:00'), status, ...UNSAID, summary, reason })
  assert.equal(note('ok', '\n  \n  <b>done</b>  \nmore', 'r'), '<b>done</b>')
  assert.equal(note('failed', 's', 'exit code 1'), 'exit code 1')
  assert.equal(note('failed', 's', null), 's')
  assert.equal(note('ok', null, null), null)
  assert.equal(note('ok', ' \n ', null), null)
  assert.equal(note('ok', 'x'.repeat(160), null), 'x'.repeat(160))
  assert.equal(note('ok', 'x'.repeat(2_000), null), `${'x'.repeat(159)}…`)
})

test('a result line holds no terminal codes and never half a character', () => {
  const note = (summary: string) => noteOf({ jobId: 'a', occurrence: at('05T09:00'), status: 'ok', ...UNSAID, summary })
  assert.equal(note('\x1b[1;32mdone\x1b[0m in\t3 s\x07'), 'done in 3 s')
  assert.equal(note('\x1b]8;;https://example.com\x1b\\report\x1b]8;;\x1b\\'), 'report')
  assert.equal(note('\x1b[0m\n\x1b[2K\x00\nnext'), 'next')
  assert.equal(note('👍'.repeat(160)), '👍'.repeat(160))
  assert.equal(note('👍'.repeat(161)), `${'👍'.repeat(159)}…`)
  assert.equal(note(`${'x'.repeat(158)}👍👍👍`), `${'x'.repeat(158)}👍…`)
})
