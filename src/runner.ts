import { lstat, mkdir, readdir, readFile, rmdir, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseEnv } from 'node:util'
import packageJson from '../package.json' with { type: 'json' }
import { detectAdapters } from './adapters/index.ts'
import type { Adapter, RunResult } from './adapters/types.ts'
import { buildReport, loadSources, messageOf } from './imports/index.ts'
import type { Cache } from './imports/index.ts'
import { ConflictError, HEARTBEATS_PER_LEASE, LOG_LIMIT_BYTES, occurrenceName } from './runner-api.ts'
import type { Claim, RunnerApi } from './runner-api.ts'

const RUN_DIRECTORY_AGE_MS = 7 * 86_400_000
const SWEEP_INTERVAL_MS = 3_600_000
const LOG_CHUNK = 65_536
const IMPORT_INTERVAL_MS = 300_000

const pause = (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal }).catch(() => {})

function rejectOnAbort(signal: AbortSignal): Promise<never> {
  const aborted = new Promise<never>((_, reject) => {
    if (signal.aborted) reject(signal.reason)
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  aborted.catch(() => {})
  return aborted
}

async function remove(path: string, isDirectory: boolean, signal: AbortSignal): Promise<void> {
  if (!isDirectory) return unlink(path)
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (signal.aborted) return
    await remove(join(path, entry.name), entry.isDirectory(), signal)
  }
  if (!signal.aborted) await rmdir(path)
}

async function removeIfOld(path: string, signal: AbortSignal): Promise<void> {
  const found = await lstat(path)
  if (Date.now() - found.mtimeMs > RUN_DIRECTORY_AGE_MS) await remove(path, found.isDirectory(), signal)
}

async function sweep(runs: string, signal: AbortSignal): Promise<void> {
  const report = (error: unknown) => {
    console.error(`could not clean up old run directories: ${messageOf(error)}`)
    return []
  }
  for (const job of await readdir(runs).catch(report)) {
    for (const name of await readdir(join(runs, job)).catch(report)) {
      if (signal.aborted) return
      await removeIfOld(join(runs, job, name), signal).catch(report)
    }
  }
}

async function requireDirectory(path: string): Promise<void> {
  const found = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!found?.isDirectory()) throw new Error(`the directory ${path} does not exist on this runner`)
}

async function readSecrets(path: string, names: string[]): Promise<Record<string, string>> {
  if (names.length === 0) return {}
  let values: NodeJS.Dict<string> = {}
  try {
    if ((await stat(path)).mode & 0o077) throw new Error('secrets.env must be private to its owner, run chmod 600 on it')
    values = parseEnv(await readFile(path, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const missing = names.filter((name) => values[name] === undefined)
  if (missing.length > 0) throw new Error(`secrets.env does not set ${missing.join(', ')}`)
  return Object.fromEntries(names.map((name) => [name, values[name]!]))
}

export async function startRunner({
  api,
  adapters,
  labels,
  dataDir,
  concurrency = 2,
  retryMs = 5_000,
  sweepMs = SWEEP_INTERVAL_MS,
  importMs = IMPORT_INTERVAL_MS,
}: {
  api: RunnerApi
  adapters: Adapter[]
  labels?: string[]
  dataDir: string
  concurrency?: number
  retryMs?: number
  sweepMs?: number
  importMs?: number
}): Promise<{ stop(): Promise<void> }> {
  const { heartbeatMs, claimWaitMs } = await api.hello({ labels, adapters: await detectAdapters(adapters) })
  const stopping = new AbortController()
  const active = new Map<string, { held: AbortController; settled: Promise<void> }>()
  const runs = join(dataDir, 'runs')
  let nextSweep = 0
  const sweepWhenDue = async () => {
    if (performance.now() < nextSweep) return
    nextSweep = Infinity
    await sweep(runs, stopping.signal)
    nextSweep = performance.now() + sweepMs
  }
  const lose = (held: AbortController) => held.abort(new Error('lease lost'))

  async function execute(
    { job, occurrence, attempt }: Claim,
    held: AbortController,
    previous: Promise<void> | undefined,
  ): Promise<void> {
    const lease = { jobId: job.id, occurrence, attempt }
    const run = job.run!
    const timedOut = new AbortController()
    const signal = AbortSignal.any([stopping.signal, held.signal, timedOut.signal])
    const interrupted = rejectOnAbort(signal)
    const lost = rejectOnAbort(held.signal)
    const ended = new AbortController()
    const beating = AbortSignal.any([ended.signal, held.signal])

    let expiry: NodeJS.Timeout | undefined
    const expireFrom = (start: number) => {
      clearTimeout(expiry)
      expiry = setTimeout(lose, start + heartbeatMs * HEARTBEATS_PER_LEASE - performance.now(), held)
    }

    const keepAlive = async () => {
      while (!beating.aborted) {
        const sentAt = performance.now()
        try {
          await api.heartbeat(lease)
          if (!beating.aborted) expireFrom(sentAt)
        } catch (error) {
          if (error instanceof ConflictError && !beating.aborted) lose(held)
        }
        await pause(Math.max(0, heartbeatMs - (performance.now() - sentAt)), beating)
      }
    }

    let unsent = ''
    let logged = 0
    let logFailure: unknown
    let queued = false
    let sending = Promise.resolve()
    const send = () => {
      if (queued) return sending
      queued = true
      sending = sending.then(async () => {
        queued = false
        try {
          while (unsent && !held.signal.aborted) {
            const splitsPair = unsent.codePointAt(LOG_CHUNK - 1)! > 0xffff
            const chunk = unsent.slice(0, splitsPair ? LOG_CHUNK + 1 : LOG_CHUNK)
            await api.log(lease, chunk)
            unsent = unsent.slice(chunk.length)
          }
        } catch (error) {
          if (error instanceof ConflictError) lose(held)
          logFailure = error
        }
      })
      return sending
    }

    let agentVersion: string | undefined
    const work = async (): Promise<RunResult> => {
      const adapter = adapters.find(({ id }) => id === run.adapter)!
      const detected = await Promise.race([adapter.detect(), interrupted])
      if (!detected) throw new Error(`${adapter.id} is not installed on this runner`)
      agentVersion = detected.version
      const secrets = await readSecrets(join(dataDir, 'secrets.env'), run.secrets)
      await mkdir(runs, { recursive: true, mode: 0o700 })
      void sweepWhenDue()
      const cwd =
        run.cwd?.replace(/^~(?=\/|$)/, () => homedir()) ??
        join(runs, job.id, `${occurrenceName(occurrence)}-${attempt}`)
      if (run.cwd === undefined) await mkdir(cwd, { recursive: true })
      else await requireDirectory(cwd)
      signal.throwIfAborted()
      return adapter.run(job, {
        occurrence,
        attempt,
        cwd,
        env: {
          ...secrets,
          CRONTHING_JOB_ID: job.id,
          CRONTHING_OCCURRENCE: occurrence,
          CRONTHING_ATTEMPT: String(attempt),
        },
        signal,
        log(chunk) {
          if (logged >= LOG_LIMIT_BYTES) return
          logged += chunk.length
          unsent += chunk
          void send()
        },
      })
    }

    expireFrom(performance.now())
    void keepAlive()
    await previous
    const timeout = setTimeout(
      () => timedOut.abort(new Error(`timed out after ${run.timeoutMs / 1000} s`)),
      run.timeoutMs,
    )
    let result: RunResult & { reason?: string }
    try {
      result = await work()
    } catch (error) {
      result = { status: 'failed', reason: messageOf(error) }
    }
    if (signal.aborted) result = { ...result, status: 'failed', reason: messageOf(signal.reason) }
    clearTimeout(timeout)
    ended.abort()

    const label = `${job.id} at ${occurrence}`
    while (!held.signal.aborted) {
      try {
        await Promise.race([send(), lost])
        const completion = { ...result, adapterVersion: packageJson.version, agentVersion }
        await Promise.race([api.complete(lease, completion), lost])
        if (unsent) console.error(`${unsent.length} characters of output from ${label} were lost: ${messageOf(logFailure)}`)
        break
      } catch (error) {
        if (error instanceof ConflictError) break
        await pause(retryMs, held.signal)
        if (held.signal.aborted) console.error(`the result of ${label} was not confirmed: ${messageOf(error)}`)
      }
    }
    clearTimeout(expiry)
  }

  function begin(claim: Claim): void {
    const { id } = claim.job
    const previous = active.get(id)
    if (previous) lose(previous.held)
    const held = new AbortController()
    const settled = execute(claim, held, previous?.settled).finally(() => {
      if (active.get(id)?.held === held) active.delete(id)
    })
    active.set(id, { held, settled })
  }

  const settledRuns = () => [...active.values()].map(({ settled }) => settled)

  async function reportImports(): Promise<void> {
    const cache: Cache = new Map()
    while (!stopping.signal.aborted) {
      try {
        await api.mirror(await buildReport(await loadSources(dataDir), cache, new Date()))
      } catch (error) {
        console.error(`could not report imported jobs: ${messageOf(error)}`)
      }
      await pause(importMs, stopping.signal)
    }
  }

  async function claimRuns(): Promise<void> {
    while (!stopping.signal.aborted) {
      if (active.size >= concurrency) {
        await Promise.race(settledRuns())
        continue
      }
      try {
        const claim = await api.claim(claimWaitMs, stopping.signal)
        if (claim) begin(claim)
      } catch (error) {
        if (stopping.signal.aborted) return
        console.error(`claim failed: ${messageOf(error)}`)
        await pause(retryMs, stopping.signal)
      }
    }
  }

  const claiming = claimRuns()
  const importing = reportImports()
  return {
    async stop() {
      stopping.abort(new Error('runner stopped'))
      await Promise.all([claiming, importing])
      await Promise.all(settledRuns())
    },
  }
}
