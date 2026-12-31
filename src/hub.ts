import { randomBytes } from 'node:crypto'
import { appendFileSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { setTimeout as sleep } from 'node:timers/promises'
import { ConflictError, HEARTBEATS_PER_LEASE, LOG_LIMIT_BYTES } from './runner-api.ts'
import type { Claim, LeaseRef, RunnerApi } from './runner-api.ts'
import { mirrorId, mirrorReport } from './imports/report.ts'
import { sha256 } from './spec.ts'
import type { RunBlock } from './spec.ts'
import { logPath } from './store.ts'
import type { Job, Lease, Runner, Store } from './store.ts'

const CLAIM_WAIT_MS = 25_000
const CONNECTED_MS = 60_000
const TRUNCATED = '\n[log truncated at 1 MB]\n'

export function runNow(store: Store, jobId: string, now: Date): string {
  return store.transaction(() => {
    const job = store.getJob(jobId)
    if (!job) throw new Error(`no job ${jobId}`)
    if (job.mode === 'observe') throw new Error(`${jobId} is an observe job, its own platform runs it`)
    const waiting = store
      .listLeases(['pending'])
      .find((lease) => lease.jobId === jobId && lease.origin === 'manual' && lease.attempts.length === 0)
    if (waiting) return waiting.occurrence
    const occurrence = now.toISOString()
    store.createLease(jobId, occurrence, 'manual', job.hash)
    return occurrence
  })
}

const newToken = () => randomBytes(32).toString('base64url')

export function pairRunner(store: Store, name: string, labels: string[]): { id: string; token: string } {
  const id = randomBytes(4).toString('hex')
  const token = newToken()
  store.addRunner(id, name, labels, token)
  return { id, token }
}

export function linkFeed(store: Store): { token: string; replaced: boolean } {
  const token = newToken()
  return { token, replaced: store.setFeedToken(token) }
}

export function isConnected({ lastSeen, revokedAt }: Runner, now: Date): boolean {
  return !revokedAt && lastSeen !== null && now.getTime() - Date.parse(lastSeen) <= CONNECTED_MS
}

const busyJobs = (store: Store) => new Set(store.listLeases(['leased', 'running']).map(({ jobId }) => jobId))

function heldBack({ id, spec }: Job, { origin }: Lease, busy: Set<string>): string | undefined {
  if (!spec.run) return 'its own platform runs this job'
  if (!spec.enabled && origin !== 'manual') return 'the job is disabled'
  if (busy.has(id)) return 'another run of this job is active'
}

function lacking(run: RunBlock, { labels, adapters }: Pick<Runner, 'labels' | 'adapters'>): string[] {
  const adapter = adapters.some(({ id }) => id === run.adapter) ? [] : [`the ${run.adapter} adapter`]
  return [...adapter, ...run.labels.filter((label) => !labels.includes(label)).map((label) => `the label ${label}`)]
}

export function unclaimedReason(store: Store, lease: Lease, now: Date): string | undefined {
  const job = store.getJob(lease.jobId)!
  const held = heldBack(job, lease, busyJobs(store))
  if (held) return held
  const runners = store.listRunners().filter((runner) => isConnected(runner, now))
  if (runners.length === 0) return 'no runner is connected'
  const gaps = runners.map((runner) => ({ name: runner.name, lacks: lacking(job.spec.run!, runner) }))
  if (gaps.some(({ lacks }) => lacks.length === 0)) return
  return `no connected runner can take it: ${gaps.map(({ name, lacks }) => `${name} lacks ${lacks.join(', ')}`).join('; ')}`
}

export function originalWarning({ source, mirror }: Job): string | undefined {
  if (source === 'import' || mirror?.state !== 'on') return
  return `the original is still on in ${mirror.platform}, switch it off there, or both run`
}

function removeMirror(store: Store, jobId: string, keyHash: string, now: Date): void {
  const job = store.getJob(jobId)
  if (!job?.mirror || job.mirror.state === 'removed') return
  if (job.source === 'import') store.putJob({ ...job.spec, enabled: false }, 'import', now)
  store.putMirror(jobId, keyHash, { platform: job.mirror.platform, state: 'removed', nextRun: null })
}

export function applyMirrorReport(store: Store, runnerId: string, input: unknown, now: Date): void {
  const { timezone, sources } = mirrorReport.parse(input)
  store.transaction(() => {
    const reported = new Set<string>()
    for (const { key, platform, read } of sources) {
      const keyHash = sha256(key)
      reported.add(keyHash)
      store.putSource(keyHash, platform, runnerId, 'problem' in read ? read.problem : null, now)
      if ('problem' in read) continue
      const seen = new Set<string>()
      for (const { originalId, name, enabled, schedule, runs = [] } of read.jobs) {
        const id = mirrorId(platform, key, originalId)
        seen.add(id)
        const cron = 'cron' in schedule
        const nextRun = enabled && !cron && schedule.next ? new Date(schedule.next).toISOString() : null
        store.putMirror(id, keyHash, { platform, state: enabled ? 'on' : 'off', nextRun })
        const existing = store.getJob(id)
        if (existing && existing.source !== 'import') continue
        const job = store.putJob(
          {
            id,
            name,
            schedule: cron ? schedule.cron : null,
            timezone: (cron && schedule.timezone) || timezone,
            mode: 'observe',
            platform,
            enabled,
            catchup: 'skip',
          },
          'import',
          now,
        )
        for (const { occurrence, ...run } of runs) {
          store.importRun(job, { ...run, occurrence: new Date(occurrence).toISOString() })
        }
      }
      for (const id of store.listMirrorIds(keyHash)) if (!seen.has(id)) removeMirror(store, id, keyHash, now)
    }
    for (const { keyHash, runnerId: owner } of store.listSources()) {
      if (owner !== runnerId || reported.has(keyHash)) continue
      for (const id of store.listMirrorIds(keyHash)) removeMirror(store, id, keyHash, now)
      store.deleteSource(keyHash)
    }
  })
}

export interface HubOptions {
  dataDir: string
  clock: () => Date
  leaseTtlMs?: number
  pollMs?: number
}

export function runnerApi(
  store: Store,
  runnerId: string,
  { dataDir, clock, leaseTtlMs = 60_000, pollMs = 1_000 }: HubOptions,
): RunnerApi {
  const expiry = (now: Date) => new Date(now.getTime() + leaseTtlMs)

  const append = (lease: Lease, chunk: string) => {
    const path = join(dataDir, logPath(lease.jobId, lease.occurrence))
    mkdirSync(dirname(path), { recursive: true })
    const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0
    const room = LOG_LIMIT_BYTES - TRUNCATED.length - size
    if (room < 0) return
    const bytes = Buffer.from(chunk)
    appendFileSync(
      path,
      bytes.length <= room ? bytes : new StringDecoder('utf8').write(bytes.subarray(0, room)) + TRUNCATED,
    )
  }

  const held = ({ jobId, occurrence, attempt }: LeaseRef, now: Date): Lease => {
    const lease = store.getLease(jobId, occurrence)
    if (
      !lease ||
      (lease.state !== 'leased' && lease.state !== 'running') ||
      lease.runnerId !== runnerId ||
      lease.attempt !== attempt ||
      lease.expiresAt! < now.toISOString()
    ) {
      throw new ConflictError(`attempt ${attempt} of ${jobId} at ${occurrence} is not leased to this runner`)
    }
    return lease
  }

  const claimNext = (): Claim | undefined =>
    store.transaction(() => {
      const runner = store.getRunner(runnerId)!
      if (runner.revokedAt) return
      const busy = busyJobs(store)
      for (const lease of store.listLeases(['pending'])) {
        const job = store.getJob(lease.jobId)!
        if (heldBack(job, lease, busy) || lacking(job.spec.run!, runner).length > 0) continue
        const now = clock()
        const { occurrence, attempt, expiresAt } = store.openAttempt(lease, runnerId, job, now, expiry(now))
        const separator = attempt > 1 ? '\n' : ''
        append(lease, `${separator}--- attempt ${attempt} on ${runnerId} at ${now.toISOString()} ---\n`)
        return { job: job.spec, occurrence, attempt, expiresAt: expiresAt! }
      }
    })

  return {
    async hello({ labels, adapters }) {
      store.updateRunner(runnerId, labels ?? store.getRunner(runnerId)!.labels, adapters, clock())
      return { runnerId, heartbeatMs: Math.floor(leaseTtlMs / HEARTBEATS_PER_LEASE), claimWaitMs: CLAIM_WAIT_MS }
    },
    async claim(waitMs, signal) {
      const deadline = performance.now() + Math.min(waitMs, CLAIM_WAIT_MS)
      store.touchRunner(runnerId, clock())
      while (!signal.aborted) {
        const claim = claimNext()
        if (claim) return claim
        const left = deadline - performance.now()
        if (left <= 0) break
        await sleep(Math.min(pollMs, left), undefined, { signal }).catch(() => {})
      }
      return null
    },
    async heartbeat(ref) {
      return store.transaction(() => {
        const now = clock()
        const { expiresAt } = store.extendLease(held(ref, now), expiry(now))
        store.touchRunner(runnerId, now)
        return { expiresAt: expiresAt! }
      })
    },
    async log(ref, chunk) {
      append(held(ref, clock()), chunk)
    },
    async complete(ref, { status, ...result }) {
      store.transaction(() => {
        const now = clock()
        store.closeAttempt(held(ref, now), { ...result, outcome: status }, now)
      })
    },
    async mirror(report) {
      applyMirrorReport(store, runnerId, report, clock())
      store.touchRunner(runnerId, clock())
    },
  }
}
