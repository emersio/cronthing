import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createHubAuth, migrateAuth } from '../src/auth.ts'
import { hubAuth } from '../src/owner.ts'
import { hubListener } from '../src/server.ts'
import { parseSpec } from '../src/spec.ts'
import { openStore } from '../src/store.ts'

export const CLI = join(import.meta.dirname, '../src/cli.ts')

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cronthing-'))
  after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

export async function until<T>(condition: () => T | Promise<T>, deadlineMs = 20_000): Promise<NonNullable<T>> {
  const deadline = performance.now() + deadlineMs
  while (performance.now() < deadline) {
    const value = await condition()
    if (value) return value
    await sleep(10)
  }
  throw new Error(`condition not met within ${deadlineMs} ms: ${condition}`)
}

export async function alive(pid: number): Promise<boolean> {
  const { stdout, error } = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' })
  if (error) throw error
  return /^\s*[^\sZ]/.test(stdout)
}

type Rgb = [red: number, green: number, blue: number]

export function contrast(one: Rgb, other: Rgb): number {
  const luminance = (rgb: Rgb) => {
    const [red, green, blue] = rgb.map((part) => (part / 255 <= 0.04045 ? part / 255 / 12.92 : ((part / 255 + 0.055) / 1.055) ** 2.4)) as Rgb
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue
  }
  const [dark, light] = [luminance(one), luminance(other)].sort((a, b) => a - b) as [number, number]
  return (light + 0.05) / (dark + 0.05)
}

export function shellJob(id: string, run: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) {
  return parseSpec({
    id,
    name: id,
    schedule: '0 3 * * *',
    mode: 'trigger',
    run: { adapter: 'shell', prompt: 'true', ...run },
    ...overrides,
  })
}

export async function authHub() {
  const dbPath = join(tempDir(), 'cronthing.db')
  const store = openStore(dbPath)
  const auth = createHubAuth({
    dbPath,
    baseUrl: 'http://localhost:4270',
    sessionHours: 12,
    secret: 'x7Jq0dTn4vKcR2mWbY9sLhG5fZaE8uPi1oQtN6rXyBk',
    setupOwner: async () => undefined,
    passkeyAdded: async () => {},
    linkedOwner: async () => undefined,
  })
  await migrateAuth(auth)
  const post = (path: string, body: unknown) =>
    auth.handler(
      new Request(`http://localhost:4270/api/auth${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:4270' },
        body: JSON.stringify(body),
      }),
    )
  return { dbPath, store, auth, post }
}

export async function startHub(clock = () => new Date(), { dataDir = tempDir(), publicUrl, sessionHours }: { dataDir?: string; publicUrl?: string; sessionHours?: number } = {}) {
  const dbPath = join(dataDir, 'cronthing.db')
  const store = openStore(dbPath)
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  after(() => {
    server.close()
    server.closeAllConnections()
  })
  const { port } = server.address() as AddressInfo
  const url = `http://localhost:${port}`
  const auth = await hubAuth(store, dbPath, publicUrl ?? url, clock, sessionHours)
  server.on('request', hubListener(store, { dataDir, clock, pollMs: 10, auth }))
  return { dataDir, store, server, auth, port, url, clock }
}

export async function rawRequest(
  port: number,
  path: string,
  { method = 'GET', headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string } = {},
) {
  const sent = request({ host: '127.0.0.1', port, path, method, headers, agent: false }).end(body)
  const [response] = await once(sent, 'response')
  let text = ''
  for await (const chunk of response) text += chunk
  return { status: response.statusCode as number, headers: response.headers, text }
}

export function browser(base: string, origin = base) {
  const cookies = new Map<string, string>()
  return async (path: string, body?: unknown) => {
    const response = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'manual',
      headers: {
        origin,
        'content-type': 'application/json',
        cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    for (const cookie of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!
      if (value) cookies.set(name!, value)
      else cookies.delete(name!)
    }
    return response
  }
}

export async function signedIn(hub: Awaited<ReturnType<typeof startHub>>) {
  const visit = browser(hub.url)
  const response = await visit('/api/auth/owner/link', { token: hub.store.createOwnerSetup('link', hub.clock()) })
  if (!response.ok) throw new Error(`the link answered ${response.status}`)
  return visit
}

export function start(args: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [CLI, ...args], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  after(() => void child.kill('SIGKILL'))
  const output = { stdout: '', stderr: '' }
  child.stdout.setEncoding('utf8').on('data', (chunk) => (output.stdout += chunk))
  child.stderr.setEncoding('utf8').on('data', (chunk) => (output.stderr += chunk))
  const exit = once(child, 'close').then(([code]) => code as number | null)
  return { child, output, exit }
}

export async function cli(...args: string[]) {
  const { output, exit } = start(args)
  return { code: await exit, ...output }
}

export async function serve(dataDir: string, ...args: string[]) {
  const server = start(['serve', '--port', '0', '--data-dir', dataDir, ...args])
  const url = await until(() => /http:\S+/.exec(server.output.stdout)?.[0])
  return { ...server, url }
}
