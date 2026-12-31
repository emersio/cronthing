type Triple = [number, number, number]

export interface Colours {
  picked: Record<string, string>
  given: Record<string, string>
}

export interface Shades {
  hex: string
  dark: string
  light: string
}

export interface AppColour extends Shades {
  picked: boolean
}

export const READY = {
  Red: '#d64545',
  Orange: '#d9762b',
  Yellow: '#b79a1a',
  Green: '#3f9a4a',
  Teal: '#1a9a90',
  Blue: '#3b82d0',
  Indigo: '#6b74dc',
  Purple: '#9a62cf',
  Pink: '#cc5a9a',
  Grey: '#7d8494',
}

export const USUAL: Record<string, string> = {
  'claude-code': READY.Purple,
  'claude-desktop': READY.Pink,
  codex: READY.Green,
  shell: READY.Blue,
  hermes: READY.Teal,
}

const ON_DARK = 0.72
const ON_LIGHT = 0.49
const MOST_CHROMA = 0.2
const CHROMA_STEP = 0.004
const GREY_CHROMA = 0.03
const FREE_HUES = Array.from({ length: 48 }, (_, index) => 110 + index * 5)
const RADIANS = Math.PI / 180

function toLinear(lightness: number, chroma: number, hue: number): Triple {
  const a = chroma * Math.cos(hue * RADIANS)
  const b = chroma * Math.sin(hue * RADIANS)
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ]
}

export function hueChroma(hex: string): [hue: number, chroma: number] {
  const [red, green, blue] = [1, 3, 5].map((at) => {
    const part = parseInt(hex.slice(at, at + 2), 16) / 255
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4
  }) as Triple
  const l = Math.cbrt(0.4122214708 * red + 0.5363325363 * green + 0.0514459929 * blue)
  const m = Math.cbrt(0.2119034982 * red + 0.6806995451 * green + 0.1073969566 * blue)
  const s = Math.cbrt(0.0883024619 * red + 0.2817188376 * green + 0.6299787005 * blue)
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
  const b = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
  return [(Math.atan2(b, a) / RADIANS + 360) % 360, Math.hypot(a, b)]
}

function shownChroma(lightness: number, chroma: number, hue: number): number {
  let shown = chroma
  while (shown > 0 && !toLinear(lightness, shown, hue).every((part) => part >= 0 && part <= 1)) shown -= CHROMA_STEP
  return Math.max(0, shown)
}

export function shade(hex: string, lightness: number): string {
  const [hue, chroma] = hueChroma(hex)
  return `oklch(${lightness} ${shownChroma(lightness, Math.min(chroma, MOST_CHROMA), hue).toFixed(3)} ${hue.toFixed(1)})`
}

export const shadesOf = (hex: string): Shades => ({ hex, dark: shade(hex, ON_DARK), light: shade(hex, ON_LIGHT) })

function apart(one: number, other: number): number {
  const distance = Math.abs(one - other)
  return Math.min(distance, 360 - distance)
}

export function freeColour(taken: string[]): string {
  const hues = taken.map(hueChroma).filter(([, chroma]) => chroma > GREY_CHROMA).map(([hue]) => hue)
  const room = (hue: number) => Math.min(...hues.map((other) => apart(hue, other)))
  const hue = FREE_HUES.reduce((best, next) => (room(next) > room(best) ? next : best))
  const parts = toLinear(0.62, shownChroma(0.62, 0.15, hue), hue).map((part) => {
    const shown = part <= 0.0031308 ? 12.92 * part : 1.055 * part ** (1 / 2.4) - 0.055
    return Math.round(255 * shown).toString(16).padStart(2, '0')
  })
  return `#${parts.join('')}`
}

const own = (colours: Record<string, string>, app: string) => (Object.hasOwn(colours, app) ? colours[app] : undefined)

const originalOf = (given: Record<string, string>, app: string) => own(USUAL, app) ?? own(given, app)

export function pickColour({ picked, given }: Colours, app: string, colour: string | null): Colours {
  const kept = new Map(Object.entries(picked))
  if (colour && colour !== originalOf(given, app)) kept.set(app, colour)
  else kept.delete(app)
  return { picked: Object.fromEntries(kept), given }
}

export function meetApps({ picked, given }: Colours, apps: string[]): Colours | undefined {
  const unknown = [...new Set(apps)].filter((app) => !originalOf(given, app)).sort()
  if (unknown.length === 0) return
  const known = new Map(Object.entries(given))
  const others = [...Object.values(USUAL), ...Object.values(picked)]
  for (const app of unknown) known.set(app, freeColour([...others, ...known.values()]))
  return { picked, given: Object.fromEntries(known) }
}

export function coloursOf({ picked, given }: Colours, apps: string[]): Record<string, AppColour> {
  return Object.fromEntries(
    apps.map((app) => {
      const pick = own(picked, app)
      return [app, { ...shadesOf(pick ?? originalOf(given, app)!), picked: pick !== undefined }]
    }),
  )
}
