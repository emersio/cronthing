import type { RunResult } from './adapters/types.ts'
import type { MirrorReport } from './imports/report.ts'
import type { JobSpec } from './spec.ts'

export const HEARTBEATS_PER_LEASE = 3
export const LOG_LIMIT_BYTES = 1_000_000
export const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i

export interface RunnerInfo {
  labels?: string[]
  adapters: { id: string; version: string }[]
}

export interface RunnerSettings {
  runnerId: string
  heartbeatMs: number
  claimWaitMs: number
}

export interface LeaseRef {
  jobId: string
  occurrence: string
  attempt: number
}

export interface Claim {
  job: JobSpec
  occurrence: string
  attempt: number
  expiresAt: string
}

export interface Completion extends RunResult {
  reason?: string
  adapterVersion: string
  agentVersion?: string
}

export interface RunnerApi {
  hello(info: RunnerInfo): Promise<RunnerSettings>
  claim(waitMs: number, signal: AbortSignal): Promise<Claim | null>
  heartbeat(lease: LeaseRef): Promise<{ expiresAt: string }>
  log(lease: LeaseRef, chunk: string): Promise<void>
  complete(lease: LeaseRef, completion: Completion): Promise<void>
  mirror(report: MirrorReport): Promise<void>
}

export function occurrenceName(occurrence: string): string {
  return occurrence.replaceAll(':', '-')
}

export class ConflictError extends Error {}
