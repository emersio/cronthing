import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request } from 'node:http'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { pairRunner } from '../src/hub.ts'
import { rawRequest, startHub } from './helpers.ts'
import { approveApp, claims, INITIALIZE, postMcp } from './oauth.ts'

const challenge = (url: string, error = '') =>
  `Bearer ${error}resource_metadata="${url}/.well-known/oauth-protected-resource/mcp"`

test('no token gets 401 that leads into sign-in', async () => {
  const hub = await startHub()
  const response = await postMcp(hub)
  assert.equal(response.status, 401)
  assert.equal(response.headers.get('www-authenticate'), challenge(hub.url))
})

test('a junk token and a runner token get 401', async () => {
  const hub = await startHub()
  for (const token of ['abc.def.ghi', pairRunner(hub.store, 'box', []).token]) {
    assert.equal((await postMcp(hub, token)).status, 401)
  }
})

test('an approved app uses the five tools and its use is recorded', async () => {
  const now = new Date()
  const hub = await startHub(() => now)
  const { accessToken, clientId } = await approveApp(hub)
  assert.deepEqual(hub.store.listAgentUse(), [])
  const client = new Client({ name: 'test', version: '1' })
  const requestInit = { headers: { authorization: `Bearer ${accessToken}` } }
  await client.connect(new StreamableHTTPClientTransport(new URL(`${hub.url}/mcp`), { requestInit }))
  after(() => client.close())
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(({ name }) => name), ['register_job', 'list_jobs', 'show_job', 'run_now', 'report_run'])
  const { properties, required } = tools[0]!.inputSchema as { properties: Record<string, any>; required: string[] }
  assert.deepEqual(required, ['name', 'schedule', 'mode'])
  assert.deepEqual(properties.run.required, ['adapter', 'prompt'])
  assert.equal(properties.run.properties.timeout.type, 'string')
  assert.doesNotMatch(JSON.stringify(tools), /\\p\{/i)
  const job = { id: 'seen', name: 'Seen', schedule: '0 3 * * *', mode: 'observe', platform: 'cron' }
  assert.notEqual((await client.callTool({ name: 'register_job', arguments: job })).isError, true)
  assert.equal(hub.store.getJob('seen')!.source, 'mcp')
  assert.deepEqual(hub.store.listAgentUse(), [{ clientId, userId: claims(accessToken).sub, lastUsedAt: now.toISOString() }])
  const report = { id: 'seen', status: 'ok', occurrence: '2026-01-01T03:00:00Z' }
  assert.notEqual((await client.callTool({ name: 'report_run', arguments: report })).isError, true)
  assert.equal(hub.store.getRun('seen', '2026-01-01T03:00:00.000Z')!.reportedBy, clientId)
})

test("an app's token stops working once its approval is gone", async () => {
  const hub = await startHub()
  const { accessToken } = await approveApp(hub)
  assert.equal((await postMcp(hub, accessToken)).status, 200)
  const { adapter } = await hub.auth.$context
  await adapter.deleteMany({ model: 'oauthConsent', where: [{ field: 'userId', value: claims(accessToken).sub }] })
  const response = await postMcp(hub, accessToken)
  assert.equal(response.status, 401)
  assert.equal(response.headers.get('www-authenticate'), challenge(hub.url, 'error="invalid_token", '))
})

test('an app from before the hub moved to another address gets 401 and can sign in again', async () => {
  const first = await startHub()
  const { accessToken, clientId } = await approveApp(first)
  const moved = await startHub(undefined, { dataDir: first.dataDir })
  const response = await postMcp(moved, accessToken)
  assert.equal(response.status, 401)
  assert.ok(response.headers.get('www-authenticate')!.includes(challenge(moved.url).slice('Bearer '.length)))
  await sleep(1_100)
  const again = await approveApp(moved, { clientId })
  assert.equal((await postMcp(moved, again.accessToken)).status, 200)
})

test('an access token is refused on /runner/', async () => {
  const hub = await startHub()
  const { accessToken } = await approveApp(hub)
  const headers = { authorization: `Bearer ${accessToken}` }
  const response = await fetch(`${hub.url}/runner/v1/hello`, { method: 'POST', headers, body: '{"adapters":[]}' })
  assert.equal(response.status, 401)
})

test('/mcp answers a client on another computer, and only POST', async () => {
  const hub = await startHub()
  const { accessToken } = await approveApp(hub)
  const headers = {
    host: 'cron.example.com',
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${accessToken}`,
  }
  assert.equal((await rawRequest(hub.port, '/mcp', { method: 'POST', headers, body: JSON.stringify(INITIALIZE) })).status, 200)
  for (const method of ['GET', 'DELETE']) assert.equal((await rawRequest(hub.port, '/mcp', { method, headers })).status, 405, method)
})

test('a body over 2 MB gets 413 before it is sent', async () => {
  const hub = await startHub()
  const { accessToken } = await approveApp(hub)
  const sent = request({
    host: '127.0.0.1',
    port: hub.port,
    path: '/mcp',
    method: 'POST',
    agent: false,
    signal: AbortSignal.timeout(5_000),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}`, 'content-length': 3_000_000 },
  })
  sent.flushHeaders()
  const [response] = await once(sent, 'response')
  assert.equal(response.statusCode, 413)
  sent.destroy()
})
