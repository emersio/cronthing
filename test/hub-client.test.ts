import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { shell } from '../src/adapters/shell.ts'
import { hubClient, RefusedError } from '../src/hub-client.ts'
import { pairRunner } from '../src/hub.ts'
import { ConflictError } from '../src/runner-api.ts'
import { startRunner } from '../src/runner.ts'
import { specHash } from '../src/spec.ts'
import { shellJob, startHub, tempDir, until } from './helpers.ts'

const OCCURRENCE = '2026-01-01T00:00:00.000Z'
const LEASE = { jobId: 'job', occurrence: OCCURRENCE, attempt: 1 }
const never = new AbortController().signal

async function stub(listener: RequestListener) {
  const server = createServer(listener).listen(0, '127.0.0.1')
  await once(server, 'listening')
  after(() => {
    server.close()
    server.closeAllConnections()
  })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

test('a runner works through the client and keeps its pairing labels', async (t) => {
  const { store, url } = await startHub()
  const { id, token } = pairRunner(store, 'box', ['home'])
  const job = shellJob('job', { labels: ['home'], prompt: 'echo remote' })
  store.putJob(job, 'cli', new Date())
  store.createLease('job', OCCURRENCE, 'schedule', specHash(job))
  const runner = await startRunner({ api: hubClient(url, token), adapters: [shell], dataDir: join(tempDir(), 'runner') })
  t.after(() => runner.stop())
  const run = await until(() => store.getRun('job', OCCURRENCE))
  assert.deepEqual([run.status, run.summary, run.runnerId], ['ok', 'remote\n', id])
  assert.deepEqual(store.getRunner(id)!.labels, ['home'])
})

test('409 becomes a conflict and 401 a refusal', async () => {
  const { store, url } = await startHub()
  const { id, token } = pairRunner(store, 'box', [])
  const client = hubClient(url, token)
  await assert.rejects(client.heartbeat(LEASE), ConflictError)
  await assert.rejects(client.log(LEASE, 'x'), ConflictError)
  await assert.rejects(client.complete(LEASE, { status: 'ok', adapterVersion: '1' }), ConflictError)
  store.revokeRunner(id, new Date())
  await assert.rejects(client.claim(0, never), RefusedError)
  assert.ok((await client.refused) instanceof RefusedError)
  await assert.rejects(client.hello({ adapters: [] }), RefusedError)
})

test('the hub must be https unless it is on loopback', () => {
  for (const hub of ['https://hub.example', 'https://hub.example/prefix/', 'http://localhost:1', 'http://127.0.0.1', 'http://[::1]:1']) {
    assert.doesNotThrow(() => hubClient(hub, 'token'), hub)
  }
  for (const hub of ['http://hub.example', 'http://localhost.example', 'http://10.0.0.1:4270', 'localhost:4270', 'ftp://localhost', 'hub', '']) {
    assert.throws(() => hubClient(hub, 'token'), /hub URL must be https/, hub)
  }
})

test('credentials that cannot be used are refused without being shown', () => {
  const refuses = (hub: string, token: string, expected: RegExp) =>
    assert.throws(
      () => hubClient(hub, token),
      (error: Error) => expected.test(error.message) && !error.message.includes('hunter2'),
    )
  for (const hub of ['https://user:hunter2@hub.example', 'https://hunter2@hub.example', 'http://:hunter2@localhost']) {
    refuses(hub, 'token', /hub URL may not contain a username or password/)
  }
  for (const token of ['hunter2\nx', 'hunter2\r', 'hunter2 x', 'hunter2…', '']) {
    refuses('https://hub.example', token, /runner token/)
  }
})

test('the client keeps a path prefix and sends its token to no other host', async () => {
  const seen: string[] = []
  const other = await stub((request, response) => {
    seen.push(`other ${request.url}`)
    response.end('null')
  })
  const url = await stub((request, response) => {
    seen.push(`${request.url} ${request.headers.authorization}`)
    if (request.url!.startsWith('/moved/')) response.writeHead(307, { location: `${other}/elsewhere` })
    response.end('null')
  })
  for (const prefix of ['', '/', '/a/b', '/a/b/']) await hubClient(url + prefix, 'secret').log(LEASE, 'x')
  await assert.rejects(hubClient(`${url}/moved`, 'secret').log(LEASE, 'x'), /answered 307/)
  assert.deepEqual(seen, [
    '/runner/v1/log Bearer secret',
    '/runner/v1/log Bearer secret',
    '/a/b/runner/v1/log Bearer secret',
    '/a/b/runner/v1/log Bearer secret',
    '/moved/runner/v1/log Bearer secret',
  ])
})

test('a call the hub leaves hanging ends after the heartbeat interval, a claim after its wait as well', async () => {
  const url = await stub((request, response) => {
    if (request.url!.endsWith('/hello')) response.end(JSON.stringify({ runnerId: 'r', heartbeatMs: 100, claimWaitMs: 200 }))
  })
  const client = hubClient(url, 'token')
  await client.hello({ adapters: [] })
  const settled: string[] = []
  const started = performance.now()
  const ends = async (name: string, call: Promise<unknown>) => {
    await assert.rejects(call, /cannot reach the hub at .*timeout/)
    settled.push(name)
  }
  await Promise.all([ends('claim', client.claim(200, never)), ends('log', client.log(LEASE, 'x'))])
  assert.deepEqual(settled, ['log', 'claim'])
  assert.ok(performance.now() - started >= 295)
})

test('hello says once that the hub is unreachable and keeps trying', async (t) => {
  const logged = t.mock.method(console, 'error', () => {})
  let calls = 0
  const settings = { runnerId: 'r', heartbeatMs: 100, claimWaitMs: 200 }
  const url = await stub((request, response) => {
    calls++
    if (calls === 1) return void request.socket.destroy()
    if (calls < 4) response.writeHead(502)
    response.end(JSON.stringify(settings))
  })
  assert.deepEqual(await hubClient(url, 'token', { retryMs: 10 }).hello({ adapters: [] }), settings)
  assert.equal(calls, 4)
  assert.equal(logged.mock.callCount(), 1)
  assert.match(String(logged.mock.calls[0]!.arguments[0]), /^cannot reach the hub at http:\S+: .+, retrying$/)
})
