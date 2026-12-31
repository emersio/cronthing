import { createHash } from 'node:crypto'
import { z } from 'zod'
import { parseCron } from './cron.ts'
import { localWall } from './tz.ts'

const UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000 }
const MAX_TIMEOUT_MS = 6 * UNIT_MS.h
const MAX_ID = 100
const HASH = 8

const adapter = z.enum(['claude-code', 'codex', 'shell'])
const access = z.enum(['read-only', 'workspace', 'full'])

const timeout = z
  .string()
  .regex(/^[1-9]\d*[smh]$/, 'must be a duration such as 90s, 15m or 2h')
  .transform((text) => Number(text.slice(0, -1)) * UNIT_MS[text.slice(-1) as keyof typeof UNIT_MS])
  .refine((ms) => ms <= MAX_TIMEOUT_MS, 'must be at most 6h')

const secret = z
  .string()
  .regex(/^[A-Z_][A-Z0-9_]*$/, 'may contain only capital letters, digits and _, and may not start with a digit')
  .refine((name) => !name.startsWith('CRONTHING_'), 'may not start with CRONTHING_')

export const shortText = z.string().min(1).max(200).regex(/^[^\x00-\x1f\x7f-\x9f]*$/, 'may not contain control characters')

export const timeZone = z.string().refine((timezone) => {
  try {
    localWall(timezone, 0)
    return true
  } catch {
    return false
  }
}, 'unknown time zone')

export const specSchema = z.strictObject({
  id: z.string().max(MAX_ID).regex(/^[a-z0-9][a-z0-9-]*$/).optional(),
  name: shortText,
  schedule: z.string().superRefine((schedule, context) => {
    try {
      parseCron(schedule)
    } catch (error) {
      context.addIssue((error as Error).message)
    }
  }),
  timezone: timeZone.default('UTC'),
  mode: z.enum(['trigger', 'observe']),
  platform: shortText.optional(),
  enabled: z.boolean().default(true),
  catchup: z.enum(['skip', 'once', 'all']).default('skip'),
  run: z
    .strictObject({
      adapter,
      prompt: z.string().min(1),
      cwd: z.string().regex(/^(\/|~(\/|$))/, 'must be an absolute path or start with ~/').optional(),
      labels: z.array(z.string().min(1)).default([]),
      timeout: timeout.prefault('15m'),
      maxAttempts: z.int().min(1).max(10).default(1),
      secrets: z.array(secret).default([]),
      access: access.optional(),
    })
    .optional(),
})

export type AdapterId = z.infer<typeof adapter>

export interface RunBlock {
  adapter: AdapterId
  prompt: string
  cwd?: string
  labels: string[]
  timeoutMs: number
  maxAttempts: number
  secrets: string[]
  access: z.infer<typeof access>
}

export interface JobSpec {
  id: string
  name: string
  schedule: string | null
  timezone: string
  mode: 'trigger' | 'observe'
  platform: string
  enabled: boolean
  catchup: 'skip' | 'once' | 'all'
  run?: RunBlock
}

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

function deriveId(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-/, '').slice(0, MAX_ID - HASH - 1).replace(/-$/, '')
  const hash = sha256(name).slice(0, HASH)
  return slug ? `${slug}-${hash}` : hash
}

function runBlock({ timeout, access, ...run }: NonNullable<z.infer<typeof specSchema>['run']>): RunBlock {
  if (run.adapter === 'shell' && access !== undefined && access !== 'full') {
    throw new Error(`run.access: a shell command cannot be restricted to ${access}`)
  }
  return { ...run, timeoutMs: timeout, access: access ?? (run.adapter === 'shell' ? 'full' : 'read-only') }
}

export function describeProblems({ issues }: z.ZodError, root: string): string {
  return issues.map(({ path, message }) => `${path.join('.') || root}: ${message}`).join('; ')
}

export function parseSpec(input: unknown): JobSpec {
  const result = specSchema.safeParse(input)
  if (!result.success) throw new Error(describeProblems(result.error, 'spec'))
  const { id, platform, run, ...rest } = result.data
  const base = { ...rest, id: id ?? deriveId(rest.name) }
  if (rest.mode === 'observe') {
    if (run) throw new Error('run: not allowed for an observe job')
    if (platform === undefined) throw new Error('platform: required for an observe job')
    return { ...base, platform }
  }
  if (!run) throw new Error('run: required for a trigger job')
  if (platform !== undefined) throw new Error('platform: may not be given for a trigger job, it is the run adapter')
  return { ...base, platform: run.adapter, run: runBlock(run) }
}

export function specHash(spec: JobSpec): string {
  return sha256(
    JSON.stringify(spec, (_, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
        : value,
    ),
  )
}
