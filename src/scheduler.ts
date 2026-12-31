import { occurrences } from './cron.ts'
import type { Job, Store } from './store.ts'

const DOWNTIME_MS = 60_000
const CATCHUP_LIMIT = 100

function expireLeases(store: Store, now: Date): void {
  for (const lease of store.listLeases(['leased', 'running'])) {
    if (lease.expiresAt! < now.toISOString()) {
      store.closeAttempt(lease, { outcome: 'expired', reason: 'runner lost' }, now)
    }
  }
}

function discardReason({ mode, spec }: Job): string | undefined {
  if (mode === 'observe') return 'the job became an observe job'
  if (!spec.enabled) return 'the job was disabled'
}

function discardBacklog(store: Store, now: Date): void {
  for (const lease of store.listLeases(['pending'])) {
    if (lease.origin === 'manual') continue
    const reason = discardReason(store.getJob(lease.jobId)!)
    if (reason) store.skipLease(lease, reason, now)
  }
}

function dueOccurrences({ id, spec }: Job, after: Date, now: Date): Date[] {
  try {
    return occurrences(spec.schedule!, spec.timezone, after, now)
  } catch (error) {
    console.error(`job ${id} cannot be scheduled:`, error)
    return []
  }
}

function createDueLeases(store: Store, job: Job, lastTick: Date | undefined, now: Date): void {
  const created = new Date(job.createdAt)
  const after = lastTick && lastTick > created ? lastTick : created
  const due = dueOccurrences(job, after, now)
  const latest = due.at(-1)
  if (!latest) return

  const late = now.getTime() - after.getTime() > DOWNTIME_MS
  const wanted = late ? { skip: [], once: [latest], all: due.slice(-CATCHUP_LIMIT) }[job.spec.catchup] : due
  for (const occurrence of wanted) {
    store.createLease(job.id, occurrence.toISOString(), late ? 'catchup' : 'schedule', job.hash)
  }
  for (const missed of due.slice(0, due.length - wanted.length)) {
    const occurrence = missed.toISOString()
    if (occurrence > job.scheduledSince && store.createLease(job.id, occurrence, 'catchup', job.hash)) {
      store.skipLease(store.getLease(job.id, occurrence)!, 'missed while the hub was not running', now)
    }
  }

  for (const lease of store.listLeases(['pending'])) {
    const waiting = lease.jobId === job.id && lease.origin === 'schedule' && lease.attempts.length === 0
    if (waiting && lease.occurrence < latest.toISOString()) {
      store.skipLease(lease, 'still waiting when the next occurrence became due', now)
    }
  }
}

export function tick(store: Store, now: Date): void {
  store.transaction(() => {
    expireLeases(store, now)
    discardBacklog(store, now)
    const lastTick = store.getLastTick()
    for (const job of store.listJobs()) {
      if (job.mode === 'trigger' && job.spec.enabled) createDueLeases(store, job, lastTick, now)
    }
    store.setLastTick(now)
  })
}

export function startScheduler(
  store: Store,
  { clock, intervalMs = 15_000 }: { clock: () => Date; intervalMs?: number },
): () => void {
  tick(store, clock())
  const timer = setInterval(() => {
    try {
      tick(store, clock())
    } catch (error) {
      console.error('scheduler tick failed:', error)
    }
  }, intervalMs)
  return () => clearInterval(timer)
}
