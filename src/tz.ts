export const DAY = 86_400_000
const formatters = new Map<string, Intl.DateTimeFormat>()

function formatter(timezone: string): Intl.DateTimeFormat {
  const key = timezone.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
  let format = formatters.get(key)
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
    formatters.set(key, format)
  }
  return format
}

export function localWall(timezone: string, instant: number): number {
  const parts: Partial<Record<Intl.DateTimeFormatPartTypes, number>> = {}
  for (const part of formatter(timezone).formatToParts(instant)) parts[part.type] = Number(part.value)
  return Date.UTC(parts.year!, parts.month! - 1, parts.day, parts.hour, parts.minute, parts.second)
}

export function localDay(timezone: string, instant: number): number {
  return Math.floor(localWall(timezone, instant) / DAY) * DAY
}

export function wallResolver(timezone: string, day: number): (wall: number, everyPass: boolean) => number[] {
  const offsetAt = (instant: number) => localWall(timezone, instant) - instant
  const before = offsetAt(day - DAY)
  const after = offsetAt(day + 2 * DAY)
  if (before === after) return (wall) => [wall - before]
  return (wall, everyPass) => {
    const real = [wall - before, wall - after]
      .filter((instant) => localWall(timezone, instant) === wall)
      .sort((a, b) => a - b)
    if (everyPass) return real
    return [real[0] ?? wall - before]
  }
}

export function dayStart(timezone: string, day: number): Date {
  return new Date(wallResolver(timezone, day)(day, false)[0]!)
}
