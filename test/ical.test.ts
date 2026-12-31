import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { calendarFeed } from '../src/ical.ts'
import { openStore } from '../src/store.ts'
import { shellJob, tempDir } from './helpers.ts'

const NOW = new Date('2026-01-20T15:00:00Z')

function feed(jobs: ReturnType<typeof shellJob>[], timezone = 'UTC', now = NOW, createdAt = new Date(0)) {
  const store = openStore(join(tempDir(), 'cronthing.db'))
  for (const job of jobs) store.putJob(job, 'cli', createdAt)
  const text = calendarFeed(store.listJobs(), timezone, now)
  store.close()
  return text
}

const field = (text: string, name: string) => [...text.matchAll(new RegExp(`^${name}[:;](.*)\r$`, 'gm'))].map((m) => m[1])

test('a timed event is a quarter of an hour with a stable UID', () => {
  assert.equal(
    feed([shellJob('once', {}, { schedule: '30 9 25 1 *' })]),
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//cronthing//cronthing//EN',
      'REFRESH-INTERVAL;VALUE=DURATION:PT1H',
      'X-PUBLISHED-TTL:PT1H',
      'BEGIN:VEVENT',
      'UID:once-20260125T093000Z@cronthing',
      'DTSTAMP:20260125T093000Z',
      'DTSTART:20260125T093000Z',
      'DTEND:20260125T094500Z',
      'SUMMARY:once',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n'),
  )
})

test('a busy day is one all-day event', () => {
  const text = feed([shellJob('busy', {}, { schedule: '0 * 31 1 *' })])
  assert.ok(
    text.includes(
      [
        'UID:busy-20260131@cronthing',
        'DTSTAMP:20260131T000000Z',
        'DTSTART;VALUE=DATE:20260131',
        'DTEND;VALUE=DATE:20260201',
        'SUMMARY:busy (24 times)',
      ].join('\r\n'),
    ),
  )
  assert.equal(field(text, 'UID').length, 1)
})

test('the feed covers whole local days from 7 back to 30 ahead, so it is the same all day', () => {
  const jobs = [shellJob('daily', {}, { schedule: '0 12 * * *' })]
  const starts = field(feed(jobs), 'DTSTART')
  assert.deepEqual([starts.length, starts[0], starts.at(-1)], [38, '20260113T120000Z', '20260219T120000Z'])
  assert.equal(feed(jobs, 'UTC', new Date('2026-01-20T00:00:00Z')), feed(jobs, 'UTC', new Date('2026-01-20T23:59:59Z')))
  assert.equal(field(feed(jobs, 'Asia/Tokyo'), 'DTSTART')[0], '20260114T120000Z')
})

test('names are escaped and lines fold at 75 octets without splitting a character', () => {
  const name = `a,b;c\\d\r\nEND:VEVENT ${'é€😀'.repeat(20)}`
  const text = feed([{ ...shellJob('x', {}, { schedule: '30 9 25 1 *' }), name }])
  for (const line of text.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75, line)
  assert.equal(text.includes('�'), false)
  assert.equal(
    field(text.replaceAll('\r\n ', ''), 'SUMMARY')[0],
    `a\\,b\\;c\\\\d\\nEND:VEVENT ${'é€😀'.repeat(20)}`,
  )
  assert.doesNotMatch(text.replaceAll('\r\n', ''), /[\r\n]/)
})
