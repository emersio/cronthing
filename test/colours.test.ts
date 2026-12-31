import assert from 'node:assert/strict'
import { test } from 'node:test'
import { coloursOf, freeColour, hueChroma, meetApps, shade, USUAL } from '../src/colours.ts'
import { contrast } from './helpers.ts'

function rgbOf(colour: string): [number, number, number] {
  if (colour.startsWith('#')) return [1, 3, 5].map((at) => parseInt(colour.slice(at, at + 2), 16)) as [number, number, number]
  const [, lightness, chroma, hue] = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/.exec(colour)!.map(Number) as [number, number, number, number]
  const a = chroma * Math.cos((hue * Math.PI) / 180)
  const b = chroma * Math.sin((hue * Math.PI) / 180)
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3
  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ]
  assert.ok(linear.every((part) => part > -0.001 && part < 1.001), `${colour} cannot be shown`)
  return linear.map((part) => 255 * (part <= 0.0031308 ? 12.92 * part : 1.055 * part ** (1 / 2.4) - 0.055)) as [number, number, number]
}

function hueDistance(one: string, other: string): number {
  const apart = Math.abs(hueChroma(one)[0] - hueChroma(other)[0])
  return Math.min(apart, 360 - apart)
}

test('every colour is readable on the entries, and new apps start far apart', () => {
  for (const hex of ['#000000', '#ffffff', '#ffff00', '#ff0000', '#0000ff', '#7d8494', ...Object.values(USUAL)]) {
    for (const back of ['#0d1840', '#0a1330', '#1b2a63', '#101b48']) assert.ok(contrast(rgbOf(shade(hex, 0.72)), rgbOf(back)) >= 4.5, hex)
    for (const back of ['#ffffff', '#edf3fc', '#f1f1f4', '#e1e5f7']) assert.ok(contrast(rgbOf(shade(hex, 0.49)), rgbOf(back)) >= 4.5, hex)
  }
  const taken = Object.values(USUAL)
  for (const least of [36, 33, 26]) {
    const next = freeColour(taken)
    assert.ok(Math.min(...taken.map((hex) => hueDistance(hex, next))) >= least - 1)
    taken.push(next)
  }
})

test('a new app gets a colour and keeps it', () => {
  const none = { picked: {}, given: {} }
  assert.equal(meetApps(none, ['codex', 'shell']), undefined)
  const first = meetApps(none, ['n8n', 'codex', 'constructor'])!
  assert.deepEqual(Object.keys(first.given), ['constructor', 'n8n'])
  const second = meetApps(first, ['n8n', 'aider'])!
  assert.equal(second.given.n8n, first.given.n8n)
  assert.equal(meetApps(second, ['n8n', 'aider']), undefined)
  const { codex } = coloursOf({ picked: { codex: '#00ff00' }, given: {} }, ['codex'])
  assert.deepEqual([codex!.hex, codex!.picked], ['#00ff00', true])
})

test('an app named like a part of every object gets a colour of its own', () => {
  const apps = ['constructor', '__proto__', 'toString']
  const met = meetApps({ picked: {}, given: {} }, apps)!
  const colours = JSON.parse(JSON.stringify(coloursOf(met, apps)))
  for (const app of apps) assert.match(Object.getOwnPropertyDescriptor(colours, app)!.value.hex, /^#[0-9a-f]{6}$/, app)
  assert.equal(new Set(Object.values(met.given)).size, 3)
})
