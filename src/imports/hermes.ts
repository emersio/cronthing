import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parse as parseYaml } from 'yaml'
import { z } from 'zod'
import { parseCron } from '../cron.ts'
import { timeZone } from '../spec.ts'
import { displayName, localPath, readShape } from './reader.ts'
import type { Reader } from './reader.ts'
import { problemText } from './report.ts'
import type { EndedRun, Original } from './report.ts'

const job = z.looseObject({
  id: z.string().min(1),
  name: z.string(),
  enabled: z.boolean().optional(),
  state: z.string().nullable().optional(),
  paused_at: z.string().nullable().optional(),
  schedule: z.looseObject({ kind: z.string(), expr: z.string().optional() }),
  next_run_at: z.string().nullable(),
  repeat: z.looseObject({ times: z.number().nullable().optional() }).nullable().optional(),
  timezone: z.string().nullable().optional(),
})

const fullJob = z.looseObject({
  id: z.string(),
  schedule: z.looseObject({ kind: z.string(), display: z.string().optional() }),
  schedule_display: z.string().optional(),
  prompt: z.string().nullable().optional(),
  workdir: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  skills: z.array(z.string()).nullable().optional(),
  script: z.string().nullable().optional(),
  deliver: z.string().nullable().optional(),
})

const jobsFile = z.looseObject({ jobs: z.array(job) })
const fullJobsFile = z.looseObject({ jobs: z.array(fullJob) })

type HermesJob = z.infer<typeof job>

const execution = z.strictObject({
  job_id: z.string(),
  status: z.enum(['completed', 'failed', 'unknown', 'cancelled', 'missed']),
  claimed_at: z.string(),
  started_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  error: z.string().nullable(),
  scheduled_instant: z.string().nullable(),
})

const ON_TIME_MS = 15 * 60_000

const STATUS = { completed: 'ok', failed: 'failed', unknown: 'failed', cancelled: 'failed', missed: 'skipped' } as const

function isoTime(path: string, value: string): string {
  const time = Date.parse(value)
  if (Number.isNaN(time)) throw new Error(`${path} is not in the expected format: the time ${value}`)
  return new Date(time).toISOString()
}

function endedRun(path: string, row: z.infer<typeof execution>): EndedRun {
  const start = isoTime(path, row.started_at ?? row.claimed_at)
  const instant = row.scheduled_instant === null ? null : isoTime(path, row.scheduled_instant)
  const late = instant === null ? Infinity : Date.parse(start) - Date.parse(instant)
  const occurrence = row.status === 'missed' ? (instant ?? start) : late >= 0 && late <= ON_TIME_MS ? instant! : start
  const word = row.status === 'unknown' || row.status === 'cancelled' ? row.status : null
  const reason = [word, row.error].filter(Boolean).join(': ')
  return {
    occurrence,
    status: STATUS[row.status],
    reason: reason ? problemText(reason) : null,
    startedAt: row.started_at === null ? null : start,
    endedAt: row.finished_at === null ? null : isoTime(path, row.finished_at),
  }
}

function endedRuns(path: string): Map<string, EndedRun[]> {
  const runs = new Map<string, EndedRun[]>()
  if (!existsSync(path)) return runs
  const copy = mkdtempSync(join(tmpdir(), 'cronthing-hermes-'))
  let rows: unknown[]
  try {
    const db = join(copy, 'executions.db')
    copyFileSync(path, db)
    if (existsSync(`${path}-wal`)) copyFileSync(`${path}-wal`, `${db}-wal`)
    const database = new DatabaseSync(db)
    try {
      rows = database
        .prepare(
          `SELECT job_id, status, claimed_at, started_at, finished_at, error, scheduled_instant FROM executions
           WHERE status IN ('completed', 'failed', 'unknown', 'cancelled', 'missed') ORDER BY claimed_at DESC`,
        )
        .all()
    } finally {
      database.close()
    }
  } catch (error) {
    throw new Error(`${path} cannot be read: ${(error as Error).message}`)
  } finally {
    rmSync(copy, { recursive: true, force: true })
  }
  for (const row of rows) {
    const parsed = execution.safeParse({ ...(row as object) })
    if (!parsed.success) throw new Error(`${path} is not in the expected format: ${JSON.stringify(row)}`)
    const run = endedRun(path, parsed.data)
    const list = runs.get(parsed.data.job_id) ?? []
    if (!list.some(({ occurrence }) => occurrence === run.occurrence)) list.push(run)
    runs.set(parsed.data.job_id, list)
  }
  return runs
}

const zoneOf = (name: unknown) => (typeof name === 'string' && timeZone.safeParse(name.trim()).success ? name.trim() : undefined)

async function configuredZone(folder: string): Promise<string | undefined> {
  try {
    const config = parseYaml(await readFile(join(folder, 'config.yaml'), 'utf8')) as { timezone?: unknown } | null
    return zoneOf(config?.timezone)
  } catch {
    return undefined
  }
}

const isOn = ({ enabled, state, paused_at }: HermesJob) =>
  (enabled ?? true) && !paused_at && !['paused', 'completed', 'error'].includes(state ?? '')

function cronOf({ schedule, repeat }: HermesJob): string | undefined {
  if (schedule.kind !== 'cron' || !schedule.expr || (repeat?.times ?? null) !== null) return
  try {
    parseCron(schedule.expr)
    return schedule.expr
  } catch {
    return
  }
}

function nextRun(path: string, { id, next_run_at }: HermesJob): string | null {
  if (next_run_at === null) return null
  const time = Date.parse(next_run_at)
  if (Number.isNaN(time)) throw new Error(`${path} is not in the expected format: job ${id} has next_run_at ${next_run_at}`)
  return new Date(time).toISOString()
}

export const hermes: Reader = {
  defaultFolder: () => join(homedir(), '.hermes'),
  files: async (folder) => [
    join(folder, 'cron', 'jobs.json'),
    join(folder, 'config.yaml'),
    join(folder, 'cron', 'executions.db'),
    join(folder, 'cron', 'executions.db-wal'),
  ],
  async read(folder, [path, , executions]) {
    const { jobs } = await readShape(path!, jobsFile, JSON.parse)
    const zone = await configuredZone(folder)
    const runs = endedRuns(executions!)
    return {
      jobs: jobs.map((job): Original => {
        const cron = cronOf(job)
        const timezone = zoneOf(job.timezone) ?? zone
        return {
          originalId: job.id,
          name: displayName(job.name, job.id),
          enabled: isOn(job),
          schedule: cron ? { cron, ...(timezone ? { timezone } : {}) } : { next: nextRun(path!, job) },
          runs: runs.get(job.id) ?? [],
        }
      }),
      leftOut: [],
    }
  },
  async full(_folder, [path], originalId) {
    const job = (await readShape(path!, fullJobsFile, JSON.parse)).jobs.find(({ id }) => id === originalId)
    if (!job) return
    const leftBehind = [
      job.model && `the model ${job.model}`,
      job.skills?.length && `the skills ${job.skills.join(', ')}`,
      job.script && 'its script',
      job.deliver && job.deliver !== 'local' && `delivery to ${job.deliver}`,
    ].filter((item): item is string => typeof item === 'string')
    return {
      prompt: job.prompt ?? '',
      ...(job.workdir ? { cwd: localPath(job.workdir) } : {}),
      schedule: job.schedule_display ?? job.schedule.display ?? job.schedule.kind,
      leftBehind,
    }
  },
}
