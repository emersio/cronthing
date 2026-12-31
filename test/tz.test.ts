import assert from 'node:assert/strict'
import { test } from 'node:test'
import { localWall, wallResolver } from '../src/tz.ts'

const zone = 'America/New_York'
const iso = (instants: number[]) => instants.map((t) => new Date(t).toISOString())

test('localWall gives the wall clock as UTC milliseconds', () => {
  assert.equal(localWall(zone, Date.parse('2026-01-15T12:30:00Z')), Date.parse('2026-01-15T07:30:00Z'))
  assert.equal(localWall(zone, Date.parse('2026-07-15T00:00:00Z')), Date.parse('2026-07-14T20:00:00Z'))
})

test('an ordinary day resolves each wall time to one instant', () => {
  const resolve = wallResolver(zone, Date.parse('2026-06-10T00:00:00Z'))
  const wall = Date.parse('2026-06-10T09:00:00Z')
  assert.deepEqual(iso(resolve(wall, true)), ['2026-06-10T13:00:00.000Z'])
  assert.deepEqual(iso(resolve(wall, false)), ['2026-06-10T13:00:00.000Z'])
})

test('a missing wall time has no real instant and shifts forward by the gap', () => {
  const resolve = wallResolver(zone, Date.parse('2026-03-08T00:00:00Z'))
  const wall = Date.parse('2026-03-08T02:30:00Z')
  assert.deepEqual(resolve(wall, true), [])
  assert.deepEqual(iso(resolve(wall, false)), ['2026-03-08T07:30:00.000Z'])
})

test('a repeated wall time has two instants and a first pass', () => {
  const resolve = wallResolver(zone, Date.parse('2026-11-01T00:00:00Z'))
  const wall = Date.parse('2026-11-01T01:30:00Z')
  assert.deepEqual(iso(resolve(wall, true)), ['2026-11-01T05:30:00.000Z', '2026-11-01T06:30:00.000Z'])
  assert.deepEqual(iso(resolve(wall, false)), ['2026-11-01T05:30:00.000Z'])
})

test('an unknown time zone throws', () => {
  assert.throws(() => localWall('Mars/Olympus', 0), RangeError)
})

test('a zone has one formatter, however its name is spelled', (t) => {
  const made = t.mock.method(Intl, 'DateTimeFormat')
  const walls = ['Pacific/Auckland', 'pacific/auckland', 'PACIFIC/AUCKLAND', 'pAcIfIc/aUcKlAnD'].map((zone) => localWall(zone, 0))
  assert.equal(new Set(walls).size, 1)
  assert.equal(made.mock.callCount(), 1)
})

test('a zone name with a Kelvin sign for its k is unknown, also once the real name has been used', () => {
  localWall('America/New_York', 0)
  assert.throws(() => localWall('America/New_Yor\u212A', 0), RangeError)
})
