import { randomBytes } from 'node:crypto'
import { readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { stringify as stringifyYaml } from 'yaml'
import { z } from 'zod'
import { claudeDesktop } from './claude-desktop.ts'
import { hermes } from './hermes.ts'
import type { Reader, Reading } from './reader.ts'
import { MAX_RUNS, mirrorId, PLATFORMS, problemText } from './report.ts'
import type { EndedRun, MirrorReport, Platform } from './report.ts'

export const readers: Record<Platform, Reader> = { 'claude-desktop': claudeDesktop, hermes }

const sourcesFile = z.strictObject({
  sources: z.array(
    z.strictObject({ platform: z.enum(PLATFORMS), from: z.string().min(1), key: z.string(), added: z.iso.datetime() }),
  ),
})

export type Source = z.infer<typeof sourcesFile>['sources'][number]

const IMPORTS = 'imports.json'

export const newKey = () => randomBytes(32).toString('base64url')

export async function loadSources(dataDir: string): Promise<Source[]> {
  const path = join(dataDir, IMPORTS)
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const result = sourcesFile.safeParse(JSON.parse(text))
  if (!result.success) throw new Error(`${path} is not in the expected format`)
  return result.data.sources
}

export async function saveSources(dataDir: string, sources: Source[]): Promise<void> {
  const path = join(dataDir, IMPORTS)
  await writeFile(`${path}.new`, `${JSON.stringify({ sources }, null, 2)}\n`, { mode: 0o600 })
  await rename(`${path}.new`, path)
}

export type Cache = Map<string, { signature: string; reading: Reading }>

export async function readSource({ platform, from, key }: Source, cache?: Cache): Promise<Reading> {
  const reader = readers[platform]
  const files = await reader.files(from)
  const stats = await Promise.all(files.map((file) => stat(file).then(({ mtimeMs, size }) => [mtimeMs, size], () => null)))
  const signature = JSON.stringify([from, files, stats])
  const cached = cache?.get(key)
  if (cached?.signature === signature) return cached.reading
  const reading = await reader.read(from, files)
  cache?.set(key, { signature, reading })
  return reading
}

export async function takeoverFile(sources: Source[], jobId: string): Promise<string> {
  for (const source of sources) {
    const { platform, from, key } = source
    if (!jobId.startsWith(`${platform}-`)) continue
    const reader = readers[platform]
    const files = await reader.files(from)
    const original = (await reader.read(from, files)).jobs.find(
      ({ originalId }) => mirrorId(platform, key, originalId) === jobId,
    )
    if (!original) continue
    const full = (await reader.full(from, files, original.originalId))!
    const cron = 'cron' in original.schedule ? original.schedule : undefined
    const notes = [
      `Taken over from ${platform}, where it is ${original.name} (${original.originalId}).`,
      full.leftBehind.length > 0 ? `Not carried over: ${full.leftBehind.join(', ')}.` : undefined,
      `After cronthing add, switch the original off in ${platform}, or both run.`,
      cron ? undefined : `Its schedule there is ${full.schedule}, which has no cron equivalent: fill in schedule.`,
      full.adapter ? undefined : `Cronthing cannot run ${platform}: set run.adapter to claude-code, codex or shell.`,
      'run.access is read-only. A job that changes files needs workspace.',
      'labels: [local] keeps it on the runner next to the app, where its folder is.',
    ]
    const job = {
      id: jobId,
      name: original.name,
      schedule: cron?.cron ?? '',
      timezone: cron?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
      mode: 'trigger',
      enabled: original.enabled,
      run: {
        adapter: full.adapter ?? '',
        prompt: full.prompt,
        ...(full.cwd ? { cwd: full.cwd } : {}),
        labels: ['local'],
        access: 'read-only',
      },
    }
    const header = notes.filter((note) => note !== undefined).map((note) => `# ${note}\n`).join('')
    return header + stringifyYaml(job)
  }
  throw new Error(`no imported job ${jobId} on this computer, see cronthing import list`)
}

export const messageOf =(error: unknown) => (error instanceof Error ? error.message : String(error))

const RUN_WINDOW_MS = 7 * 24 * 60 * 60_000

function recentRuns(runs: EndedRun[], added: string, now: Date): EndedRun[] {
  const since = Math.max(Date.parse(added), now.getTime() - RUN_WINDOW_MS)
  return runs
    .filter(({ occurrence, startedAt }) => Date.parse(startedAt ?? occurrence) >= since)
    .sort((a, b) => Date.parse(b.occurrence) - Date.parse(a.occurrence))
    .slice(0, MAX_RUNS)
}

export async function buildReport(sources: Source[], cache: Cache, now: Date): Promise<MirrorReport> {
  return {
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    sources: await Promise.all(
      sources.map(async (source) => {
        const { key, platform, added } = source
        try {
          const jobs = (await readSource(source, cache)).jobs.map(({ runs, ...job }) =>
            runs ? { ...job, runs: recentRuns(runs, added, now) } : job,
          )
          return { key, platform, read: { jobs } }
        } catch (error) {
          return { key, platform, read: { problem: problemText(messageOf(error)) } }
        }
      }),
    ),
  }
}
