import assert from 'node:assert/strict'
import { test } from 'node:test'
import { occurrences, parseCron } from '../src/cron.ts'

function run(schedule: string, after: string, until: string, timezone = 'UTC'): string[] {
  return occurrences(schedule, timezone, new Date(after), new Date(until)).map((d) =>
    d.toISOString().replace(':00.000Z', 'Z'),
  )
}

test('the start is exclusive and the end inclusive', () => {
  assert.deepEqual(run('*/15 * * * *', '2026-01-01T00:00:00Z', '2026-01-01T00:45:00Z'), [
    '2026-01-01T00:15Z',
    '2026-01-01T00:30Z',
    '2026-01-01T00:45Z',
  ])
})

test('a window shorter than a minute holds at most one occurrence', () => {
  assert.deepEqual(run('* * * * *', '2026-01-01T00:00:50Z', '2026-01-01T00:01:05Z'), ['2026-01-01T00:01Z'])
  assert.deepEqual(run('* * * * *', '2026-01-01T00:01:05Z', '2026-01-01T00:01:20Z'), [])
})

test('lists, ranges and steps', () => {
  assert.deepEqual(run('5,50 1-5/2 1 1 *', '2025-12-31T00:00:00Z', '2026-01-02T00:00:00Z'), [
    '2026-01-01T01:05Z',
    '2026-01-01T01:50Z',
    '2026-01-01T03:05Z',
    '2026-01-01T03:50Z',
    '2026-01-01T05:05Z',
    '2026-01-01T05:50Z',
  ])
})

test('month and weekday names in any case', () => {
  assert.deepEqual(run('0 0 * FEB mon-Wed', '2026-01-01T00:00:00Z', '2026-02-05T00:00:00Z'), [
    '2026-02-02T00:00Z',
    '2026-02-03T00:00Z',
    '2026-02-04T00:00Z',
  ])
})

test('Sunday is 0 or 7', () => {
  const expected = ['2026-01-04T00:00Z', '2026-01-11T00:00Z']
  for (const dow of ['0', '7', 'sun']) {
    assert.deepEqual(run(`0 0 * * ${dow}`, '2026-01-01T00:00:00Z', '2026-01-12T00:00:00Z'), expected)
  }
})

test('restricted day-of-month and day-of-week combine with OR', () => {
  assert.deepEqual(run('0 0 13 * fri', '2026-01-01T00:00:00Z', '2026-01-17T00:00:00Z'), [
    '2026-01-02T00:00Z',
    '2026-01-09T00:00Z',
    '2026-01-13T00:00Z',
    '2026-01-16T00:00Z',
  ])
})

test('a day field starting with * combines with AND', () => {
  assert.deepEqual(run('0 0 */2 * mon', '2026-01-01T00:00:00Z', '2026-01-31T00:00:00Z'), [
    '2026-01-05T00:00Z',
    '2026-01-19T00:00Z',
  ])
})

test('local times are converted from the zone', () => {
  assert.deepEqual(run('0 9 * * *', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', 'Asia/Tokyo'), [
    '2026-01-02T00:00Z',
  ])
})

const zone = 'America/New_York'

test('spring, fixed hour: a missing time fires shifted forward by the gap', () => {
  assert.deepEqual(run('30 2 * * *', '2026-03-07T12:00:00Z', '2026-03-09T12:00:00Z', zone), [
    '2026-03-08T07:30Z',
    '2026-03-09T06:30Z',
  ])
})

test('spring, fixed hour: a shifted time landing on a scheduled one fires once', () => {
  assert.deepEqual(run('30 2,3 * * *', '2026-03-08T00:00:00Z', '2026-03-08T12:00:00Z', zone), ['2026-03-08T07:30Z'])
})

test('spring, star hour: nothing fires in the missing hour', () => {
  assert.deepEqual(run('30 * * * *', '2026-03-08T05:00:00Z', '2026-03-08T08:00:00Z', zone), [
    '2026-03-08T05:30Z',
    '2026-03-08T06:30Z',
    '2026-03-08T07:30Z',
  ])
  assert.deepEqual(run('30 */2 * * *', '2026-03-08T05:00:00Z', '2026-03-08T09:00:00Z', zone), [
    '2026-03-08T05:30Z',
    '2026-03-08T08:30Z',
  ])
})

test('autumn, fixed hour: a repeated time fires once, on the first pass', () => {
  assert.deepEqual(run('30 1 * * *', '2026-10-31T12:00:00Z', '2026-11-02T12:00:00Z', zone), [
    '2026-11-01T05:30Z',
    '2026-11-02T06:30Z',
  ])
  assert.deepEqual(run('30 1 * * *', '2026-11-01T06:00:00Z', '2026-11-01T07:00:00Z', zone), [])
})

test('autumn, star hour: both passes of the repeated hour fire in order', () => {
  assert.deepEqual(run('0,30 * * * *', '2026-11-01T04:45:00Z', '2026-11-01T07:00:00Z', zone), [
    '2026-11-01T05:00Z',
    '2026-11-01T05:30Z',
    '2026-11-01T06:00Z',
    '2026-11-01T06:30Z',
    '2026-11-01T07:00Z',
  ])
})

test('a month of every-minute occurrences', () => {
  const found = occurrences('* * * * *', zone, new Date('2026-03-01T00:00:00Z'), new Date('2026-04-01T00:00:00Z'))
  assert.equal(found.length, 31 * 24 * 60)
})

test('invalid expressions name the field', () => {
  const bad: [string, RegExp][] = [
    ['60 * * * *', /minute/],
    ['* 24 * * *', /hour/],
    ['* * 0 * *', /day-of-month/],
    ['* * * foo *', /month/],
    ['* * * * 8', /day-of-week/],
    ['5-1 * * * *', /minute/],
    ['*/0 * * * *', /minute/],
    ['5/10 * * * *', /minute/],
    ['1,,2 * * * *', /minute/],
    ['* mon * * *', /hour/],
    ['* * * *', /five fields/],
    ['* * * * * *', /five fields/],
  ]
  for (const [schedule, message] of bad) assert.throws(() => parseCron(schedule), message, schedule)
})
