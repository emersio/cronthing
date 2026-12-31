import type { JobSpec } from '../spec.ts'

export interface Adapter {
  id: string
  detect(): Promise<{ version: string } | null>
  run(job: JobSpec, ctx: RunContext): Promise<RunResult>
  export?(jobs: JobSpec[]): Promise<void>
}

export interface RunContext {
  occurrence: string
  attempt: number
  cwd: string
  env: Record<string, string>
  signal: AbortSignal
  log(chunk: string): void
}

export interface RunResult {
  status: 'ok' | 'failed'
  summary?: string
  exitCode?: number
  model?: string
}
