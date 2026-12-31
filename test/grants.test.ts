import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { listGrants, revokeGrant } from '../src/grants.ts'
import { setPassword } from '../src/owner.ts'
import { browser, cli, rawRequest, startHub, until } from './helpers.ts'
import { approveApp, approveForCode, authorize, postMcp, refresh, registerApp, RETURN_ADDRESS } from './oauth.ts'

test('revoking one app leaves the other working', async () => {
  const hub = await startHub()
  const [first, second] = [await approveApp(hub, { name: 'First' }), await approveApp(hub, { name: 'Second' })]
  await postMcp(hub, first.accessToken)
  const grants = await listGrants(hub.auth, hub.store)
  assert.deepEqual(
    grants.map(({ app, identifiedBy, returnHost, lastUsedAt }) => [app, identifiedBy, returnHost, lastUsedAt !== null]),
    [['First', 'self-registered', 'localhost', true], ['Second', 'self-registered', 'localhost', false]],
  )
  assert.equal(await revokeGrant(hub.auth, hub.store, grants[0]!.id, new Date()), true)
  assert.equal(await revokeGrant(hub.auth, hub.store, grants[0]!.id, new Date()), false)
  assert.equal((await postMcp(hub, first.accessToken)).status, 401)
  await assert.rejects(refresh(hub, first), /invalid_grant/)
  assert.equal((await postMcp(hub, second.accessToken)).status, 200)
  assert.ok((await refresh(hub, second)).accessToken)
  assert.deepEqual((await listGrants(hub.auth, hub.store)).map(({ app }) => app), ['Second'])
  assert.deepEqual(hub.store.listAgentUse().map(({ clientId }) => clientId), [second.clientId])
})

test('a new owner login keeps the approved apps', async () => {
  const hub = await startHub()
  const app = await approveApp(hub)
  await setPassword(hub.auth, 'admin', 'another password 3')
  assert.equal((await postMcp(hub, app.accessToken)).status, 200)
  assert.ok((await refresh(hub, app)).accessToken)
})

test('cronthing agents lists grants and agent revoke ends one', async () => {
  const hub = await startHub()
  const at = ['--data-dir', hub.dataDir]
  const early = await cli('agents', ...at)
  assert.deepEqual([early.code, early.stderr], [1, 'cronthing: start cronthing serve first\n'])
  hub.store.setHubUrl(hub.url)
  const app = await approveApp(hub, { name: 'Tab\tbed\u001b[31m app' })
  const { id, approvedAt } = (await listGrants(hub.auth, hub.store))[0]!
  assert.deepEqual(await cli('agents', ...at), {
    code: 0,
    stdout: `${id}\tTab bed [31m app\tself-registered\tlocalhost\tapproved ${approvedAt}\tlast used never\n`,
    stderr: '',
  })
  assert.deepEqual(await cli('agent', 'revoke', 'none', ...at), { code: 1, stdout: '', stderr: 'cronthing: no grant none\n' })
  const revoked = await cli('agent', 'revoke', id, ...at)
  assert.deepEqual(revoked, { code: 0, stdout: `revoked ${id}, the app has to be approved again\n`, stderr: '' })
  assert.equal((await postMcp(hub, app.accessToken)).status, 401)
})

test('approving an app again does not revive what was revoked', async () => {
  const hub = await startHub()
  const first = await approveApp(hub)
  const tradeLate = await approveForCode(hub, first.clientId)
  await revokeGrant(hub.auth, hub.store, (await listGrants(hub.auth, hub.store))[0]!.id, new Date())
  await assert.rejects(tradeLate(), /invalid_grant/)
  await sleep(1_100)
  const second = await approveApp(hub, { clientId: first.clientId })
  assert.equal((await postMcp(hub, second.accessToken)).status, 200)
  assert.equal((await postMcp(hub, first.accessToken)).status, 401)
  await assert.rejects(refresh(hub, first), /invalid_grant/)
})

test('an app that returns to several ports is listed with each host once', async () => {
  const hub = await startHub()
  const others = ['http://127.0.0.1:9998/callback', 'http://127.0.0.1:9999/callback', 'com.example.app:/callback']
  await approveApp(hub, { clientId: await registerApp(hub, 'Many', [RETURN_ADDRESS, ...others]) })
  const [grant] = await listGrants(hub.auth, hub.store)
  assert.equal(grant!.returnHost, 'localhost,127.0.0.1,com.example.app:')
})

test('an app named by a document is listed with the address of that document', async () => {
  const hub = await startHub()
  const { adapter } = await hub.auth.$context
  await approveApp(hub, { name: 'Named' })
  const { id: _, ...registered } = (await adapter.findOne<{ id: string }>({ model: 'oauthClient', where: [] }))!
  const { id: __, ...consent } = (await adapter.findOne<{ id: string }>({ model: 'oauthConsent', where: [] }))!
  const clientId = 'https://apps.example/client.json'
  await adapter.create({ model: 'oauthClient', data: { ...registered, clientId, name: 'Published' } })
  await adapter.create({ model: 'oauthConsent', data: { ...consent, clientId } })
  const grants = await listGrants(hub.auth, hub.store)
  assert.deepEqual(grants.map(({ app, identifiedBy }) => [app, identifiedBy]).sort(), [['Named', 'self-registered'], ['Published', clientId]])
})

test('grants are listed however many apps registered', async () => {
  const hub = await startHub()
  const { adapter } = await hub.auth.$context
  await registerApp(hub)
  const { id: _, ...registered } = (await adapter.findOne<{ id: string }>({ model: 'oauthClient', where: [] }))!
  const { clientId } = await approveApp(hub, { name: 'Real' })
  const { id: __, ...consent } = (await adapter.findOne<{ id: string }>({ model: 'oauthConsent', where: [] }))!
  for (let i = 0; i < 120; i++) {
    await adapter.create({ model: 'oauthClient', data: { ...registered, clientId: `other-${i}`, name: `Other ${i}` } })
    await adapter.create({ model: 'oauthConsent', data: { ...consent, clientId: `other-${i}` } })
  }
  const grants = await listGrants(hub.auth, hub.store)
  assert.equal(grants.length, 121)
  assert.ok(grants.some(({ app }) => app === 'Real'), clientId)
})

test('only the 100 newest apps nobody approved are kept, and approved ones always', async () => {
  const hub = await startHub()
  const { adapter } = await hub.auth.$context
  const approved = await approveApp(hub, { name: 'Approved' })
  const revoked = await approveApp(hub, { name: 'Revoked' })
  const { id } = (await listGrants(hub.auth, hub.store)).find(({ app }) => app === 'Revoked')!
  await revokeGrant(hub.auth, hub.store, id, new Date())
  const row = (await adapter.findOne<{ id: string }>({
    model: 'oauthClient',
    where: [{ field: 'clientId', value: revoked.clientId }],
  }))!
  const { id: _, ...registered } = row
  for (let i = 0; i < 105; i++) await adapter.create({ model: 'oauthClient', data: { ...registered, clientId: `idle-${i}` } })
  const kept = async () => (await adapter.findMany<{ clientId: string }>({ model: 'oauthClient', limit: 1_000 })).map(({ clientId }) => clientId)
  assert.equal((await kept()).length, 107)

  const newest = await registerApp(hub)
  await until(async () => (await kept()).length === 101)
  const expected = [approved.clientId, ...Array.from({ length: 99 }, (_, i) => `idle-${i + 6}`), newest]
  assert.deepEqual((await kept()).sort(), expected.sort())
  assert.equal((await postMcp(hub, approved.accessToken)).status, 200)
  assert.ok((await refresh(hub, approved)).accessToken)

  await adapter.create({ model: 'oauthClient', data: { ...registered, clientId: 'one-more' } })
  await authorize(browser(hub.url), newest, 'x'.repeat(43), `${hub.url}/mcp`)
  await until(async () => !(await kept()).includes('idle-6'))
  const headers = { host: `localhost:${hub.port}`, 'content-type': 'application/json' }
  const body = JSON.stringify({ redirect_uris: [RETURN_ADDRESS], token_endpoint_auth_method: 'none' })
  const dotted = await rawRequest(hub.port, '/api/auth/oauth2/x/../register', { method: 'POST', headers, body })
  assert.equal(dotted.status, 201)
  await until(async () => !(await kept()).includes('idle-7'), 3_000)
  assert.equal((await kept()).length, 101)
})

test('an app nobody approved is dropped after 24 hours, a revoked one 24 hours after the revoke', async () => {
  const time = { ms: Date.now() }
  const hub = await startHub(() => new Date(time.ms))
  const { adapter } = await hub.auth.$context
  const approved = await approveApp(hub, { name: 'Approved' })
  const revoked = await approveApp(hub, { name: 'Revoked' })
  const idle = await registerApp(hub, 'Idle')
  const kept = async () => (await adapter.findMany<{ clientId: string }>({ model: 'oauthClient' })).map(({ clientId }) => clientId)
  const visitAt = async (hours: number) => {
    time.ms = start + hours * 3_600_000
    await fetch(`${hub.url}/api/auth/get-session`)
    await sleep(50)
    return kept()
  }
  const start = time.ms
  assert.deepEqual(await visitAt(23.9), [approved.clientId, revoked.clientId, idle])
  const { id } = (await listGrants(hub.auth, hub.store)).find(({ app }) => app === 'Revoked')!
  await revokeGrant(hub.auth, hub.store, id, new Date(time.ms))
  assert.deepEqual(await visitAt(24.1), [approved.clientId, revoked.clientId])
  assert.deepEqual(await visitAt(47.8), [approved.clientId, revoked.clientId])
  assert.deepEqual(await visitAt(48), [approved.clientId])
  assert.ok((await refresh(hub, approved)).accessToken)
})
