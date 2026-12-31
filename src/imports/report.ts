import { z } from 'zod'
import { parseCron } from '../cron.ts'
import { sha256, shortText, timeZone } from '../spec.ts'

export const PLATFORMS = ['claude-desktop', 'hermes'] as const
export type Platform = (typeof PLATFORMS)[number]

const MAX_ORIGINAL_ID = 200
const MAX_PROBLEM = 2_000
const MIRROR_HASH = 8
export const MAX_RUNS = 1_000

const cron = z.string().superRefine((schedule, context) => {
  try {
    parseCron(schedule)
  } catch (error) {
    context.addIssue((error as Error).message)
  }
})

const time = z.iso.datetime({ offset: true })

const ended = z.strictObject({
  occurrence: time,
  status: z.enum(['ok', 'failed', 'skipped']),
  reason: z.string().min(1).max(MAX_PROBLEM).nullable(),
  startedAt: time.nullable(),
  endedAt: time.nullable(),
})

const original = z.strictObject({
  originalId: z.string().min(1).max(MAX_ORIGINAL_ID),
  name: shortText,
  enabled: z.boolean(),
  schedule: z.union([
    z.strictObject({ cron, timezone: timeZone.optional() }),
    z.strictObject({ next: time.nullable() }),
  ]),
  runs: z
    .array(ended)
    .max(MAX_RUNS)
    .refine(
      (runs) => new Set(runs.map(({ occurrence }) => Date.parse(occurrence))).size === runs.length,
      'each occurrence may appear once',
    )
    .optional(),
})

const source = z.strictObject({
  key: z.string().regex(/^[\w-]{43}$/),
  platform: z.enum(PLATFORMS),
  read: z.union([
    z.strictObject({
      jobs: z.array(original).refine(
        (jobs) => new Set(jobs.map(({ originalId }) => originalId)).size === jobs.length,
        'each original id may appear once',
      ),
    }),
    z.strictObject({ problem: z.string().min(1).max(MAX_PROBLEM) }),
  ]),
})

export const mirrorReport = z.strictObject({
  timezone: timeZone,
  sources: z
    .array(source)
    .refine((sources) => new Set(sources.map(({ key }) => key)).size === sources.length, 'each key may appear once'),
})

export type Original = z.infer<typeof original>
export type EndedRun = z.infer<typeof ended>
export type MirrorReport = z.input<typeof mirrorReport>

export function mirrorId(platform: Platform, key: string, originalId: string): string {
  return `${platform}-${sha256(`${key}\n${originalId}`).slice(0, MIRROR_HASH)}`
}

export function problemText(message: string): string {
  return message.length <= MAX_PROBLEM ? message : `${message.slice(0, MAX_PROBLEM - 1)}…`
}
