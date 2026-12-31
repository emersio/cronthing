import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import type { IncomingMessage, RequestListener, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { oauthProviderAuthServerMetadata, verifyOAuthQueryParams } from '@better-auth/oauth-provider'
import { isAPIError } from 'better-auth/api'
import { fromNodeHeaders, toNodeHandler } from 'better-auth/node'
import { z } from 'zod'
import { LINK_SPENT } from './auth.ts'
import type { HubAuth } from './auth.ts'
import { coloursOf, meetApps, pickColour } from './colours.ts'
import { appName, documentOf, dropUnapprovedApps, plainName, returnPlace } from './grants.ts'
import { isConnected, originalWarning, runnerApi, unclaimedReason } from './hub.ts'
import type { HubOptions } from './hub.ts'
import { calendarFeed } from './ical.ts'
import type { MirrorReport } from './imports/report.ts'
import { mcpRoute } from './mcp-route.ts'
import { setPassword } from './owner.ts'
import { closedPage, consentPage, loginPage, ownerPageHeaders, setupPage, spentPage, staleRequestPage } from './owner-pages.ts'
import { newestRuns, planEvents } from './plan.ts'
import { ConflictError, LOOPBACK_HOST } from './runner-api.ts'
import type { RunnerApi } from './runner-api.ts'
import { describeProblems, timeZone } from './spec.ts'
import { logPath } from './store.ts'
import type { Job, Store } from './store.ts'
import { DAY } from './tz.ts'
import { assets, page, pageHeaders } from './ui.ts'

export const LOOPBACK_ADDRESSES = ['127.0.0.1', '::1', '::ffff:127.0.0.1']
const NO_SUCH_ADDRESS = ['EADDRNOTAVAIL', 'EAFNOSUPPORT']
const OWNER_PATH = /^\/(api\/(?!health$).*)?$/
const LOOPBACK_ONLY = { error: 'loopback clients only' }
const BODY_LIMIT_BYTES = 2_000_000
const SIGN_IN_BODY_LIMIT_BYTES = 16_384
const WINDOW_LIMIT_DAYS = 62
const RECENT_RUNS = 100
const RUN_WINDOW_LIMIT_HOURS = 25
const SIGN_IN_PATH = /^\/(login|consent|mcp|owner\/setup|api\/auth\/.*|\.well-known\/.*)$/
const SERVICE_METADATA_PATH = /^\/\.well-known\/oauth-authorization-server(\/api\/auth)?$/
const FEED_PATH = /^\/feed\/([\w-]{43})\.ics$/

const lease = z.object({ jobId: z.string(), occurrence: z.string(), attempt: z.int() })
const helloBody = z.object({
  labels: z.array(z.string()).optional(),
  adapters: z.array(z.object({ id: z.string(), version: z.string() })),
})
const claimBody = z.object({ waitMs: z.number().min(0) })
const heartbeatBody = z.object({ lease })
const logBody = z.object({ lease, chunk: z.string() })
const completeBody = z.object({
  lease,
  completion: z.object({
    status: z.enum(['ok', 'failed']),
    reason: z.string().optional(),
    summary: z.string().optional(),
    exitCode: z.int().optional(),
    model: z.string().optional(),
    adapterVersion: z.string(),
    agentVersion: z.string().optional(),
  }),
})

const ownerSetupBody = z.object({ token: z.string(), username: z.string(), password: z.string() })

const colourBody = z.object({ app: z.string(), colour: z.string().regex(/^#[0-9a-f]{6}$/).nullable() })

const instant = z.iso.datetime({ offset: true, abort: true }).transform((text) => new Date(text))
const planQuery = z
  .object({ from: instant, to: instant, tz: timeZone })
  .refine(({ from, to }) => to > from, { path: ['to'], error: 'must be after from' })
  .refine(({ from, to }) => to.getTime() - from.getTime() <= WINDOW_LIMIT_DAYS * DAY, {
    path: ['to'],
    error: `must be at most ${WINDOW_LIMIT_DAYS} days after from`,
  })
const feedQuery = z.object({ tz: timeZone.default('UTC') })
const jobQuery = z
  .object({ occurrence: instant.optional(), from: instant.optional(), to: instant.optional() })
  .transform(({ occurrence, from, to }, context) => {
    const asked = occurrence?.toISOString()
    if (!from && !to) return { asked }
    const refuse = (name: string, message: string) => {
      context.addIssue({ code: 'custom', path: [name], message })
      return z.NEVER
    }
    if (!from || !to) return refuse('from', 'must be given together with to')
    if (to <= from) return refuse('to', 'must be after from')
    if (to.getTime() - from.getTime() > (RUN_WINDOW_LIMIT_HOURS / 24) * DAY) {
      return refuse('to', `must be at most ${RUN_WINDOW_LIMIT_HOURS} hours after from`)
    }
    return { asked, window: { from, to } }
  })
const logQuery = z.object({ job: z.string(), occurrence: z.string() })

type Endpoint = (api: RunnerApi, body: unknown, signal: AbortSignal) => Promise<unknown>

const endpoints = new Map<string, Endpoint>([
  ['/runner/v1/hello', (api, body) => api.hello(helloBody.parse(body))],
  ['/runner/v1/claim', (api, body, signal) => api.claim(claimBody.parse(body).waitMs, signal)],
  ['/runner/v1/heartbeat', (api, body) => api.heartbeat(heartbeatBody.parse(body).lease)],
  [
    '/runner/v1/log',
    (api, body) => {
      const { lease, chunk } = logBody.parse(body)
      return api.log(lease, chunk)
    },
  ],
  [
    '/runner/v1/complete',
    (api, body) => {
      const { lease, completion } = completeBody.parse(body)
      return api.complete(lease, completion)
    },
  ],
  ['/runner/v1/mirror', (api, body) => api.mirror(body as MirrorReport)],
])

export function isLoopback(remoteAddress: string | undefined, host: string | undefined): boolean {
  return LOOPBACK_ADDRESSES.includes(remoteAddress ?? '') && LOOPBACK_HOST.test(host ?? '')
}

export async function listenLoopback([first, second]: [Server, Server], port: number): Promise<Server[]> {
  await once(first.listen(port, '127.0.0.1'), 'listening')
  try {
    await once(second.listen((first.address() as AddressInfo).port, '::1'), 'listening')
  } catch (error) {
    if (!NO_SUCH_ADDRESS.includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    return [first]
  }
  return [first, second]
}

const isSameOrigin = ({ headers }: IncomingMessage) => [undefined, 'same-origin'].includes(headers['sec-fetch-site'] as string | undefined)

function send(response: ServerResponse, status: number, type: string, body: string | Buffer): void {
  response.writeHead(status, { 'content-type': type }).end(body)
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  send(response, status, 'application/json', JSON.stringify(body))
}

async function readBody(request: IncomingMessage, limit = BODY_LIMIT_BYTES): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size <= limit) chunks.push(chunk)
  }
  return size <= limit ? Buffer.concat(chunks) : undefined
}

function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString())
  } catch {
    return undefined
  }
}

const isPublicAuth = (auth: HubAuth) => new URL(auth.options.baseURL).protocol === 'https:'

function leadHome(auth: HubAuth, { headers, url }: IncomingMessage, response: ServerResponse): boolean {
  const home = new URL(auth.options.baseURL)
  if (headers.host === home.host || headers['x-forwarded-for']) return false
  response.writeHead(302, { location: home.origin + url, 'cache-control': 'no-store' }).end()
  return true
}

function signInListener(store: Store, auth: HubAuth, clock: () => Date): (path: string, ...at: Parameters<RequestListener>) => void {
  const isPublic = isPublicAuth(auth)
  const answerMcp = mcpRoute(store, auth, clock)
  const handleAuth = toNodeHandler(auth)
  const handleMetadata = toNodeHandler(oauthProviderAuthServerMetadata(auth))

  async function answerAuth(path: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      if (SERVICE_METADATA_PATH.test(path)) return await handleMetadata(request, response)
      if (path.startsWith('/api/auth/sign-in/') && (request.method !== 'POST' || !isSameOrigin(request))) {
        return sendJson(response, 403, { error: "only the hub's own sign-in page may sign in" })
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        const body = await readBody(request, SIGN_IN_BODY_LIMIT_BYTES)
        if (!body) return sendJson(response, 413, { error: 'body over 16 KB' })
        Object.assign(request, { body: body.toString() })
      }
      request.headers['x-forwarded-for'] ??= request.socket.remoteAddress
      await handleAuth(request, response)
      dropUnapprovedApps(auth, clock())
    } catch (error) {
      if (request.errored) return
      console.error('sign-in request failed:', (error as Error).message)
      if (response.headersSent) response.destroy()
      else sendJson(response, 400, { error: 'bad request' })
    }
  }

  async function answerOwnerSetup(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const body = await readBody(request, SIGN_IN_BODY_LIMIT_BYTES)
      if (!body) return sendJson(response, 413, { error: 'body over 16 KB' })
      const { token, username, password } = ownerSetupBody.parse(parseJson(body))
      if (store.ownerSetup(token, clock()) !== 'password') return sendJson(response, 410, { error: LINK_SPENT })
      await setPassword(auth, username, password)
      store.endOwnerSetup()
      sendJson(response, 200, { ok: true })
    } catch (error) {
      if (request.errored) return
      if (error instanceof z.ZodError) return sendJson(response, 400, { error: 'invalid body' })
      if (isAPIError(error)) return sendJson(response, 400, { error: error.message })
      console.error('owner setup failed:', error)
      sendJson(response, 500, { error: 'internal error' })
    }
  }

  async function answerConsent(query: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const sendPage = (status: number, page: string) => void response.writeHead(status, ownerPageHeaders).end(page)
    try {
      const asked = new URLSearchParams(query)
      const [clientId, returnAddress] = [asked.get('client_id'), asked.get('redirect_uri')]
      const { secret } = await auth.$context
      if (!clientId || !returnAddress || !(await verifyOAuthQueryParams(query, secret))) return sendPage(400, staleRequestPage)
      const headers = fromNodeHeaders(request.headers)
      const client = await auth.api.getOAuthClientPublic({ query: { client_id: clientId }, headers })
      const document = documentOf(clientId)
      sendPage(200, consentPage({ app: plainName(client.client_name ?? clientId), document, returnHost: returnPlace(returnAddress) }))
    } catch (error) {
      if (isAPIError(error)) return sendPage(400, staleRequestPage)
      console.error('approval page failed:', error)
      sendJson(response, 500, { error: 'internal error' })
    }
  }

  return (path, request, response) => {
    if (path === '/mcp') return answerMcp(request, response)
    if (!isPublic && !isLoopback(request.socket.remoteAddress, request.headers.host)) return sendJson(response, 403, LOOPBACK_ONLY)
    if (path.startsWith('/api/auth/') || path.startsWith('/.well-known/')) return void answerAuth(path, request, response)
    if (request.method === 'POST' && path === '/owner/setup') return void answerOwnerSetup(request, response)
    if (request.method !== 'GET') return sendJson(response, 404, { error: 'not found' })
    const query = request.url!.slice(path.length + 1)
    if (path === '/consent') return void answerConsent(query, request, response)
    if (path === '/login') {
      if (!leadHome(auth, request, response)) response.writeHead(200, ownerPageHeaders).end(loginPage)
      return
    }
    const kind = store.ownerSetup(new URLSearchParams(query).get('token') ?? '', clock())
    response.writeHead(kind ? 200 : 410, ownerPageHeaders).end(kind ? setupPage(kind) : spentPage)
  }
}

export function hubListener(store: Store, options: HubOptions & { auth?: HubAuth }): RequestListener {
  const { auth } = options
  const answerSignIn = auth && signInListener(store, auth, options.clock)
  const isPublic = auth !== undefined && isPublicAuth(auth)

  async function answerRunner(endpoint: Endpoint, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const gone = new AbortController()
    response.once('close', () => gone.abort())
    try {
      const token = /^Bearer (\S+)$/i.exec(request.headers.authorization ?? '')?.[1]
      const runner = token && store.findRunner(token)
      if (!runner) return sendJson(response, 401, { error: 'unknown or revoked runner token' })
      const body = await readBody(request)
      if (!body) return sendJson(response, 413, { error: 'body over 2 MB' })
      const result = await endpoint(runnerApi(store, runner.id, options), parseJson(body), gone.signal)
      sendJson(response, 200, result ?? null)
    } catch (error) {
      if (request.errored) return
      if (error instanceof ConflictError) return sendJson(response, 409, { error: error.message })
      if (error instanceof z.ZodError) return sendJson(response, 400, { error: 'invalid body' })
      console.error('runner request failed:', error)
      sendJson(response, 500, { error: 'internal error' })
    }
  }

  function jobDetail(
    job: Job,
    { asked, window }: { asked?: string; window?: { from: Date; to: Date } },
  ) {
    const { id, name, source, createdAt, updatedAt, hash, spec, mirror } = job
    const names = new Map(store.listRunners().map((runner) => [runner.id, runner.name]))
    const [held, ended] = window
      ? [store.listLeasesBetween(id, window.from, window.to), store.listRunsBetween(id, window.from, window.to)]
      : [store.listRecentLeases(id, RECENT_RUNS), store.listRecentRuns(id, RECENT_RUNS)]
    const listed = newestRuns(held, ended)
    if (!window) listed.splice(RECENT_RUNS)
    if (asked && !listed.some(({ occurrence }) => occurrence === asked)) {
      const lease = store.getLease(id, asked)
      const run = store.getRun(id, asked)
      listed.push(...newestRuns(lease ? [lease] : [], run ? [run] : []))
    }
    const runs = listed.map(({ occurrence, state, lease, run }) => ({
      occurrence,
      state,
      origin: lease?.origin ?? null,
      unclaimedReason: (lease?.state === 'pending' && unclaimedReason(store, lease, options.clock())) || null,
      attempts: (lease?.attempts ?? []).map((attempt) => ({ ...attempt, runnerName: names.get(attempt.runnerId)! })),
      summary: run?.summary ?? null,
      reason: run?.reason ?? null,
      imported: run?.imported ?? false,
      reportedBy: run?.reportedBy ? (auth ? appName(auth, run.reportedBy) : run.reportedBy) : null,
      specHash: (run ?? lease)!.specHash,
      adapterVersion: run?.adapterVersion ?? null,
      agentVersion: run?.agentVersion ?? null,
      model: run?.model ?? null,
      exitCode: run?.exitCode ?? null,
      startedAt: run?.startedAt ?? null,
      endedAt: run?.endedAt ?? null,
    }))
    return { id, name, source, createdAt, updatedAt, hash, spec, mirror: mirror ?? null, warning: originalWarning(job) ?? null, runs }
  }

  const appsOf = (jobs: Job[]) => [...new Set(jobs.map(({ spec }) => spec.platform))]

  function appColours(jobs: Job[]) {
    const apps = appsOf(jobs)
    const met = meetApps(store.getColours(), apps)
    if (met) store.setColours(met)
    return coloursOf(met ?? store.getColours(), apps)
  }

  function runnerList() {
    const active = store.listLeases(['leased', 'running'])
    const sources = store.listSources()
    return store.listRunners().map((runner) => ({
      ...runner,
      connected: isConnected(runner, options.clock()),
      activeLeases: active
        .filter(({ runnerId }) => runnerId === runner.id)
        .map(({ jobId, occurrence, attempt, state }) => ({ jobId, occurrence, attempt, state })),
      sources: sources
        .filter(({ runnerId }) => runnerId === runner.id)
        .map(({ platform, reportedAt, problem, jobs }) => ({ platform, reportedAt, problem, jobs })),
    }))
  }

  function readLog(job: string, occurrence: string): Buffer | undefined {
    const lease = store.getLease(job, occurrence)
    if (!lease) return
    const path = join(options.dataDir, logPath(lease.jobId, lease.occurrence))
    return existsSync(path) ? readFileSync(path) : undefined
  }

  function answerCalendar(query: Record<string, string>, response: ServerResponse): void {
    const feed = calendarFeed(store.listJobs(), feedQuery.parse(query).tz, options.clock())
    send(response, 200, 'text/calendar; charset=utf-8', feed)
  }

  function answerFeed(path: string, query: Record<string, string>, response: ServerResponse): void {
    const token = FEED_PATH.exec(path)?.[1]
    if (!token || !store.isFeedToken(token)) return sendJson(response, 404, { error: 'not found' })
    response.setHeader('cache-control', 'no-store')
    answerCalendar(query, response)
  }

  function answerRead(path: string, query: Record<string, string>, response: ServerResponse): void {
    if (path === '/') return void response.writeHead(200, pageHeaders).end(page)
    const asset = assets.get(path)
    if (asset) return send(response, 200, asset.type, asset.body)
    if (path === '/api/health') return sendJson(response, 200, { status: 'ok' })
    if (path === '/api/plan') {
      const { from, to, tz } = planQuery.parse(query)
      const jobs = store.listJobs()
      const leases = store.listLeaseStates(from, to)
      const runs = store.listRunStatuses(from, to)
      return sendJson(response, 200, {
        jobs: jobs.map(({ id, name, mode, source, spec: { platform, enabled }, mirror }) => ({
          id,
          name,
          platform,
          mode,
          enabled,
          removed: source === 'import' && mirror?.state === 'removed',
        })),
        events: planEvents({ jobs, leases, runs, from, to, timezone: tz, now: options.clock() }),
        colours: appColours(jobs),
      })
    }
    if (path === '/api/runners') return sendJson(response, 200, runnerList())
    if (path === '/api/log') {
      const { job, occurrence } = logQuery.parse(query)
      const log = readLog(job, occurrence)
      return log ? send(response, 200, 'text/plain; charset=utf-8', log) : sendJson(response, 404, { error: 'no log' })
    }
    if (path === '/calendar.ics') return answerCalendar(query, response)
    const id = /^\/api\/jobs\/([^/]+)$/.exec(path)?.[1]
    const job = id && store.getJob(id)
    if (job) return sendJson(response, 200, jobDetail(job, jobQuery.parse(query)))
    sendJson(response, 404, { error: 'not found' })
  }

  function answerGet(answer: typeof answerRead, path: string, query: string | undefined, response: ServerResponse): void {
    try {
      answer(path, Object.fromEntries(new URLSearchParams(query)), response)
    } catch (error) {
      if (error instanceof z.ZodError) return sendJson(response, 400, { error: describeProblems(error, 'query') })
      console.error(`${answer === answerFeed ? 'calendar feed' : path} failed:`, error)
      sendJson(response, 500, { error: 'internal error' })
    }
  }

  async function answerOwner(path: string, query: string | undefined, request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!auth) {
      if (path === '/') return void response.writeHead(403, ownerPageHeaders).end(closedPage)
      return sendJson(response, 403, { error: 'this hub offers no sign-in' })
    }
    if (path === '/' && leadHome(auth, request, response)) return
    response.setHeader('cache-control', 'no-store')
    try {
      const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) })
      if (session) return answerGet(answerRead, path, query, response)
      if (path === '/') return void response.writeHead(302, { location: '/login' }).end()
      sendJson(response, 401, { error: 'sign in first' })
    } catch (error) {
      console.error('session check failed:', error)
      sendJson(response, 500, { error: 'internal error' })
    }
  }

  async function answerColour(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!auth) return sendJson(response, 403, { error: 'this hub offers no sign-in' })
    if (!isSameOrigin(request)) return sendJson(response, 403, { error: "only the hub's own page may change colours" })
    response.setHeader('cache-control', 'no-store')
    try {
      if (!(await auth.api.getSession({ headers: fromNodeHeaders(request.headers) }))) {
        return sendJson(response, 401, { error: 'sign in first' })
      }
      const body = await readBody(request, SIGN_IN_BODY_LIMIT_BYTES)
      if (!body) return sendJson(response, 413, { error: 'body over 16 KB' })
      const { app, colour } = colourBody.parse(parseJson(body))
      const jobs = store.listJobs()
      if (!appsOf(jobs).includes(app)) return sendJson(response, 400, { error: 'no job belongs to this app' })
      appColours(jobs)
      store.setColours(pickColour(store.getColours(), app, colour))
      sendJson(response, 200, { colours: appColours(jobs) })
    } catch (error) {
      if (request.errored) return
      if (error instanceof z.ZodError) return sendJson(response, 400, { error: 'invalid body' })
      console.error('saving a colour failed:', error)
      sendJson(response, 500, { error: 'internal error' })
    }
  }

  return (request, response) => {
    const [path = '', query] = request.url!.split('?', 2)
    if (SIGN_IN_PATH.test(path)) {
      return answerSignIn ? answerSignIn(path, request, response) : sendJson(response, 404, { error: 'this hub offers no sign-in' })
    }
    const feed = path.startsWith('/feed/')
    const open = feed || path.startsWith('/runner/') || (isPublic && (OWNER_PATH.test(path) || assets.has(path)))
    if (!open && !isLoopback(request.socket.remoteAddress, request.headers.host)) {
      return sendJson(response, 403, LOOPBACK_ONLY)
    }
    const endpoint = endpoints.get(path)
    if (request.method === 'POST' && endpoint) return void answerRunner(endpoint, request, response)
    if (request.method === 'POST' && path === '/api/colours') return void answerColour(request, response)
    if (request.method !== 'GET') return sendJson(response, 404, { error: 'not found' })
    if (OWNER_PATH.test(path)) return void answerOwner(path, query, request, response)
    answerGet(feed ? answerFeed : answerRead, path, query, response)
  }
}
