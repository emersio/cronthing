import { setTimeout as sleep } from 'node:timers/promises'
import { ConflictError, LOOPBACK_HOST } from './runner-api.ts'
import type { RunnerApi, RunnerSettings } from './runner-api.ts'

export class RefusedError extends Error {}

function reasonOf(error: Error): string {
  const cause = error.cause as NodeJS.ErrnoException | undefined
  return cause?.message || cause?.code || error.message
}

export function baseUrl(name: string, text: string, rule: string, allows: (url: URL) => boolean): URL {
  const url = URL.canParse(text) ? new URL(text) : undefined
  if (!url || !allows(url)) throw new Error(`the ${name} URL must be ${rule}`)
  if (url.username || url.password) throw new Error(`the ${name} URL may not contain a username or password`)
  url.pathname = url.pathname.replace(/\/*$/, '/')
  return url
}

export function hubClient(
  hub: string,
  token: string,
  { retryMs = 5_000 }: { retryMs?: number } = {},
): RunnerApi & { refused: Promise<RefusedError> } {
  const base = baseUrl(
    'hub',
    hub,
    'https://, or http:// on a loopback host, because the runner token travels with it',
    ({ protocol, host }) => protocol === 'https:' || (protocol === 'http:' && LOOPBACK_HOST.test(host)),
  )
  if (!/^[\x21-\x7e]+$/.test(token)) throw new Error('the runner token may contain only printable ASCII without spaces')
  let timeoutMs = 20_000
  let refuse!: (error: RefusedError) => void
  const refused = new Promise<RefusedError>((resolve) => (refuse = resolve))

  async function call<T>(endpoint: keyof RunnerApi, body: unknown, signal = AbortSignal.timeout(timeoutMs)): Promise<T> {
    const response = await fetch(new URL(`runner/v1/${endpoint}`, base), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal,
    }).catch((error: Error) => {
      throw new Error(`cannot reach the hub at ${base}: ${reasonOf(error)}`)
    })
    if (response.ok) return (await response.json()) as T
    await response.body?.cancel()
    if (response.status === 409) throw new ConflictError('the lease is no longer held by this runner')
    if (response.status === 401) {
      const error = new RefusedError(`the hub at ${base} refused the runner token`)
      refuse(error)
      throw error
    }
    throw new Error(`the hub at ${base} answered ${response.status}`)
  }

  return {
    refused,
    async hello(info) {
      for (let reported = false; ; reported = true) {
        try {
          const settings = await call<RunnerSettings>('hello', info)
          timeoutMs = settings.heartbeatMs
          return settings
        } catch (error) {
          if (error instanceof RefusedError) throw error
          if (!reported) console.error(`${(error as Error).message}, retrying`)
          await sleep(retryMs)
        }
      }
    },
    claim: (waitMs, signal) =>
      call('claim', { waitMs }, AbortSignal.any([signal, AbortSignal.timeout(waitMs + timeoutMs)])),
    heartbeat: (lease) => call('heartbeat', { lease }),
    log: (lease, chunk) => call('log', { lease, chunk }),
    complete: (lease, completion) => call('complete', { lease, completion }),
    mirror: (report) => call('mirror', report),
  }
}
