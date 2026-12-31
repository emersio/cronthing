import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { inspect } from 'node:util'
import { linkFeed, pairRunner } from '../src/hub.ts'
import { isLoopback, listenLoopback } from '../src/server.ts'
import { sha256, specHash } from '../src/spec.ts'
import { rawRequest, shellJob, startHub, until } from './helpers.ts'

const OCCURRENCE = '2026-01-01T00:00:00.000Z'
const LEASE = { jobId: 'job', occurrence: OCCURRENCE, attempt: 1 }

async function pairedHub() {
  const hub = await startHub()
  const { id, token } = pairRunner(hub.store, 'box', ['home'])
  const post = (
    endpoint: string,
    body: unknown,
    { authorization = `Bearer ${token}`, signal }: { authorization?: string; signal?: AbortSignal } = {},
  ) =>
    fetch(`${hub.url}/runner/v1/${endpoint}`, {
      method: 'POST',
      headers: { authorization },
      body: typeof body === 'string' ? body : JSON.stringify(body),
      signal,
    })
  const offer = () => {
    const job = shellJob('job', { labels: ['home'] })
    hub.store.putJob(job, 'cli', new Date())
    hub.store.createLease('job', OCCURRENCE, 'schedule', specHash(job))
    return job
  }
  return { ...hub, id, token, post, offer }
}

function getter(server: Server) {
  const { port } = server.address() as AddressInfo
  return async (path: string, { host = 'localhost', method = 'GET' } = {}) => {
    const sent = request({ host: '127.0.0.1', port, path, method, headers: { host }, agent: false }).end()
    const [response] = await once(sent, 'response')
    let body = ''
    for await (const chunk of response) body += chunk
    return [response.statusCode, body, response.headers['content-type']]
  }
}

const NOT_FOUND = [404, '{"error":"not found"}', 'application/json']
const outside = { host: 'cron.example' }

test('only a loopback client that names a loopback host is loopback', () => {
  for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    for (const host of ['localhost', 'localhost:4270', '127.0.0.1:1', '[::1]', '[::1]:4270']) {
      assert.equal(isLoopback(address, host), true, `${address} ${host}`)
    }
  }
  for (const host of [undefined, '', 'evil.example', 'localhost.evil.example', '127.0.0.1.evil.example:4270', '::1', 'x@localhost']) {
    assert.equal(isLoopback('127.0.0.1', host), false, String(host))
  }
  for (const address of [undefined, '192.168.1.5', '::ffff:192.168.1.5', 'fe80::1']) {
    assert.equal(isLoopback(address, 'localhost'), false, String(address))
  }
})

test('the server answers health and refuses a foreign host outside the runner routes', async () => {
  const { server } = await startHub()
  const get = getter(server)
  const json = 'application/json'
  assert.deepEqual(await get('/api/health'), [200, '{"status":"ok"}', json])
  assert.deepEqual(await get('/api/health?x=1'), [200, '{"status":"ok"}', json])
  for (const path of ['/api/health', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png']) {
    assert.deepEqual(await get(path, { host: 'evil.example' }), [403, '{"error":"loopback clients only"}', json], path)
  }
  assert.deepEqual(await get('/api/health', { method: 'POST' }), NOT_FOUND)
  assert.deepEqual(await get('//'), NOT_FOUND)
  assert.deepEqual(await get('/runner/v1/none', { host: 'evil.example' }), NOT_FOUND)
  assert.deepEqual(await get('/runner/v1/hello'), NOT_FOUND)
})

test('the feed link works from outside until it is replaced or revoked, and opens no other route', async () => {
  const { server, store } = await startHub(() => new Date('2026-01-20T15:00:00Z'))
  const get = getter(server)
  store.putJob(shellJob('job', { prompt: 'private prompt' }, { schedule: '0 * * * *' }), 'cli', new Date(0))
  const local = await get('/calendar.ics?tz=Asia/Tokyo')
  assert.deepEqual([local[0], local[2]], [200, 'text/calendar; charset=utf-8'])
  assert.equal(local[1].includes('private prompt'), false)
  assert.notEqual(local[1], (await get('/calendar.ics'))[1])

  const first = linkFeed(store)
  assert.deepEqual(await get(`/feed/${first.token}.ics?tz=Asia%2FTokyo`, outside), local)
  assert.deepEqual(await get(`/feed/${first.token}.ics`, outside), await get('/calendar.ics'))
  const second = linkFeed(store)
  assert.deepEqual([first.replaced, second.replaced], [false, true])
  assert.deepEqual(await get(`/feed/${first.token}.ics`, outside), NOT_FOUND)
  assert.deepEqual(await get(`/feed/${second.token}.ics?tz=Asia/Tokyo`, outside), local)

  for (const path of ['/', '/calendar.ics', '/api/health', '/api/plan', '/api/runners', '/api/jobs/job', '/api/log', '/feed', '//feed/x', '/Feed/x']) {
    assert.equal((await get(path, outside))[0], 403, path)
  }
  assert.equal(store.revokeFeedToken(), true)
  assert.equal(store.revokeFeedToken(), false)
  assert.deepEqual(await get(`/feed/${second.token}.ics`, outside), NOT_FOUND)
})

test('everything under /feed/ but the exact link is the same 404', async () => {
  const { server, store } = await startHub()
  const get = getter(server)
  const { token } = linkFeed(store)
  const wrong = `${token[0] === 'A' ? 'B' : 'A'}${token.slice(1)}`
  const paths = [
    '', token, `${token}.ics/`, `${token}.icsx`, `${token}.ICS`, `${token}xics`, `/${token}.ics`, `x/${token}.ics`,
    `${token}x.ics`, `${token.slice(1)}.ics`, `%${token.charCodeAt(0).toString(16)}${token.slice(1)}.ics`, '.ics',
    `${wrong}.ics`, `${wrong}.ics?tz=Mars/Olympus`, `${sha256(token)}.ics`, `${token}?x=.ics`, '../api/health', '..%2fapi/health',
  ]
  for (const path of paths) assert.deepEqual(await get(`/feed/${path}`, outside), NOT_FOUND, path)
  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
    assert.deepEqual(await get(`/feed/${token}.ics`, { ...outside, method }), NOT_FOUND, method)
  }
  assert.equal((await get(`/feed/${token}.ics`, { ...outside, method: 'HEAD' }))[0], 404)
  assert.deepEqual(await get(`/feed/${token}.ics?tz=Mars/Olympus`, outside), [400, '{"error":"tz: unknown time zone"}', 'application/json'])
})

test('no cache may keep the private feed', async () => {
  const { store, url } = await startHub()
  const cacheControl = async (path: string) => (await fetch(url + path)).headers.get('cache-control')
  assert.equal(await cacheControl(`/feed/${linkFeed(store).token}.ics`), 'no-store')
  assert.equal(await cacheControl('/calendar.ics'), null)
})

test('a feed request is logged only when the hub fails, without its path or token', async (t) => {
  const logged = [t.mock.method(console, 'error', () => {}), t.mock.method(console, 'log', () => {})]
  const { server, store } = await startHub()
  const get = getter(server)
  const { token } = linkFeed(store)
  const link = `/feed/${token}.ics`
  const statuses = [(await get(link, outside))[0], (await get('/feed/x.ics', outside))[0], (await get(`${link}?tz=x`, outside))[0]]
  assert.deepEqual(statuses, [200, 404, 400])
  assert.deepEqual(logged.map(({ mock }) => mock.callCount()), [0, 0])
  store.close()
  assert.deepEqual(await get(link, outside), [500, '{"error":"internal error"}', 'application/json'])
  assert.deepEqual(logged.map(({ mock }) => mock.callCount()), [1, 0])
  const [message, error] = logged[0]!.mock.calls[0]!.arguments as unknown[]
  assert.equal(message, 'calendar feed failed:')
  assert.ok(error instanceof Error)
  for (const secret of [token, sha256(token), '/feed/']) assert.equal(inspect(error).includes(secret), false)
})

test('a run goes from hello to complete over HTTP', async () => {
  const { store, id, post, offer } = await pairedHub()
  const json = async (endpoint: string, body: unknown) => {
    const response = await post(endpoint, body)
    assert.equal(response.status, 200)
    return response.json()
  }
  assert.deepEqual(await json('hello', { adapters: [{ id: 'shell', version: 'posix' }] }), {
    runnerId: id,
    heartbeatMs: 20_000,
    claimWaitMs: 25_000,
  })
  assert.equal(await json('claim', { waitMs: 0 }), null)
  const job = offer()
  const claim = await json('claim', { waitMs: 0 })
  assert.deepEqual([claim.job, claim.occurrence, claim.attempt], [job, OCCURRENCE, 1])
  assert.ok((await json('heartbeat', { lease: LEASE })).expiresAt >= claim.expiresAt)
  assert.equal(store.getLease('job', OCCURRENCE)!.state, 'running')
  assert.equal(await json('log', { lease: LEASE, chunk: 'hi\n' }), null)
  const completion = { status: 'failed', reason: 'r', summary: 's', exitCode: 3, model: 'm', adapterVersion: '1', agentVersion: '2' }
  assert.equal(await json('complete', { lease: LEASE, completion }), null)
  const run = store.getRun('job', OCCURRENCE)!
  assert.deepEqual(
    [run.status, run.reason, run.summary, run.exitCode, run.model, run.adapterVersion, run.agentVersion, run.runnerId],
    ['failed', 'r', 's', 3, 'm', '1', '2', id],
  )
  assert.equal((await post('complete', { lease: LEASE, completion })).status, 409)
})

test('a missing, unknown or revoked token is refused', async () => {
  const { store, id, token, post } = await pairedHub()
  store.addRunner('local', 'local')
  for (const authorization of ['', 'Bearer', 'Bearer null', 'Bearer wrong', `Basic ${token}`, `Bearer ${token}x`]) {
    assert.equal((await post('claim', { waitMs: 0 }, { authorization })).status, 401, authorization)
  }
  assert.equal((await post('claim', { waitMs: 0 })).status, 200)
  store.revokeRunner(id, new Date())
  assert.equal((await post('claim', { waitMs: 0 })).status, 401)
})

test('a malformed body is 400 and one over 2 MB is 413', async () => {
  const { post } = await pairedHub()
  const completion = { status: 'ok', adapterVersion: '1' }
  const cases: [string, unknown][] = [
    ['hello', '{'],
    ['hello', ''],
    ['hello', { labels: 'home', adapters: [] }],
    ['hello', { adapters: [{ id: 'shell' }] }],
    ['claim', {}],
    ['claim', { waitMs: '5' }],
    ['heartbeat', LEASE],
    ['heartbeat', { lease: { ...LEASE, attempt: '1' } }],
    ['log', { lease: LEASE }],
    ['complete', { lease: LEASE, completion: { ...completion, status: 'expired' } }],
    ['complete', { lease: LEASE, completion: { status: 'ok' } }],
  ]
  for (const [endpoint, body] of cases) {
    assert.equal((await post(endpoint, body)).status, 400, `${endpoint} ${JSON.stringify(body)}`)
  }
  const sized = (bytes: number) => {
    const empty = JSON.stringify({ lease: LEASE, chunk: '' }).length
    return { lease: LEASE, chunk: 'x'.repeat(bytes - empty) }
  }
  assert.equal((await post('log', sized(2_000_000))).status, 409)
  assert.equal((await post('log', sized(2_000_001))).status, 413)
})

test('a client that disconnects while it waits is handed no lease', async () => {
  const { store, server, id, post, offer } = await pairedHub()
  await post('hello', { adapters: [{ id: 'shell', version: 'posix' }] })
  const seen = store.getRunner(id)!.lastSeen
  const controller = new AbortController()
  const waiting = post('claim', { waitMs: 25_000 }, { signal: controller.signal })
  await until(() => store.getRunner(id)!.lastSeen !== seen)
  controller.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
  await until(() => new Promise<boolean>((resolve) => server.getConnections((_, count) => resolve(count === 0))))
  offer()
  await sleep(100)
  assert.equal(store.getLease('job', OCCURRENCE)!.state, 'pending')
})

test('an upload that breaks off is dropped quietly, a hub failure is 500 and reported', async (t) => {
  const logged = t.mock.method(console, 'error', () => {})
  const { store, server, token, post } = await pairedHub()
  const { port } = server.address() as AddressInfo
  const broken = request({
    host: '127.0.0.1',
    port,
    path: '/runner/v1/log',
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-length': 100 },
  })
  broken.on('error', () => {})
  const received = once(server, 'request')
  broken.write('{')
  await received
  broken.destroy()
  await until(() => new Promise<boolean>((resolve) => server.getConnections((_, count) => resolve(count === 0))))
  assert.equal((await post('claim', { waitMs: 0 })).status, 200)
  assert.equal(logged.mock.callCount(), 0)
  store.close()
  assert.equal((await post('claim', { waitMs: 0 })).status, 500)
  assert.equal(logged.mock.callCount(), 1)
})

test('a computer without an IPv6 loopback address is served on the other one', async (t) => {
  for (const code of ['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EADDRINUSE']) {
    const [first, second] = [createServer(), createServer()]
    t.after(() => first.close())
    second.listen = function (this: Server) {
      process.nextTick(() => second.emit('error', Object.assign(new Error(code), { code })))
      return this
    } as Server['listen']
    const listening = listenLoopback([first, second], 0)
    if (code === 'EADDRINUSE') await assert.rejects(listening, { code })
    else assert.deepEqual(await listening, [first])
    assert.equal((first.address() as AddressInfo).address, '127.0.0.1')
  }
})

const SIGN_IN_PATHS = ['/login', '/api/auth/ok', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server/api/auth']

test('a hub on this computer signs in only here', async () => {
  const { port } = await startHub()
  for (const path of [...SIGN_IN_PATHS, '/consent', '/owner/setup']) {
    assert.equal((await rawRequest(port, path, { headers: outside })).status, 403, path)
    assert.notEqual((await rawRequest(port, path, { headers: { host: 'localhost' } })).status, 403, path)
  }
})

test('a hub with a public address signs in there, sets the owner there and shows the calendar only to the owner', async () => {
  const { port, store } = await startHub(undefined, { publicUrl: 'https://cron.example' })
  const get = (path: string) => rawRequest(port, path, { headers: outside })
  for (const path of SIGN_IN_PATHS) assert.equal((await get(path)).status, 200, path)
  assert.equal(JSON.parse((await get('/.well-known/oauth-protected-resource/mcp')).text).resource, 'https://cron.example/mcp')
  assert.equal((await get('/consent')).status, 400)
  const token = store.createOwnerSetup('password', new Date())
  assert.equal((await get(`/owner/setup?token=${token}`)).status, 200)
  const headers = { ...outside, origin: 'https://cron.example', 'content-type': 'application/json' }
  const post = (path: string, body: object) => rawRequest(port, path, { method: 'POST', headers, body: JSON.stringify(body) })
  const login = { username: 'admin', password: 'correct horse 1' }
  assert.equal((await post('/owner/setup', { token, ...login })).status, 200)
  const signedIn = await post('/api/auth/sign-in/username', login)
  assert.equal(signedIn.status, 200)
  assert.match(signedIn.headers['set-cookie']![0]!, /^__Secure-[^;]+;.* Secure/)
  const cookie = signedIn.headers['set-cookie']!.map((text: string) => text.split(';')[0]).join('; ')
  const owned = { '/': 302, '/api/runners': 401, '/api/jobs/none': 401 }
  for (const [path, refused] of Object.entries(owned)) {
    assert.equal((await get(path)).status, refused, path)
    const answered = await rawRequest(port, path, { headers: { ...outside, cookie } })
    assert.equal(answered.status, path === '/api/jobs/none' ? 404 : 200, path)
  }
  for (const path of ['/manifest.webmanifest', '/icon-192.png']) assert.equal((await get(path)).status, 200, path)
  for (const path of ['/api/health', '/calendar.ics', '/none']) assert.equal((await get(path)).status, 403, path)
})
