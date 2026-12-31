import assert from 'node:assert/strict'
import { test } from 'node:test'
import { consentPage } from '../src/owner-pages.ts'
import { browser, rawRequest, startHub } from './helpers.ts'
import { approvalPage, approveApp, authorize, claims, OWNER, ownerPasskey, refresh, registerApp, RETURN_ADDRESS } from './oauth.ts'

test('the hub describes itself as a sign-in service for its /mcp', async () => {
  const { url } = await startHub()
  const read = async (path: string) => (await fetch(url + path)).json()
  for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
    const resource = await read(path)
    assert.equal(resource.resource, `${url}/mcp`)
    assert.deepEqual(resource.authorization_servers, [`${url}/api/auth`])
  }
  for (const path of ['/.well-known/oauth-authorization-server/api/auth', '/.well-known/oauth-authorization-server']) {
    const server = await read(path)
    assert.equal(server.issuer, `${url}/api/auth`)
    assert.equal(server.client_id_metadata_document_supported, true)
    assert.deepEqual(server.code_challenge_methods_supported, ['S256'])
    assert.equal(server.registration_endpoint, `${url}/api/auth/oauth2/register`)
  }
})

test('routes that hand out tokens or change the login beside owner setup are closed', async () => {
  const hub = await startHub()
  const visit = browser(hub.url)
  await approveApp(hub)
  assert.equal((await visit('/api/auth/sign-in/username', OWNER)).status, 200)
  assert.equal((await visit('/api/auth/token')).status, 404)
  const closed = {
    'update-user': { username: 'other' },
    'change-password': { currentPassword: OWNER.password, newPassword: 'another password 3' },
    'passkey/delete-passkey': { id: 'x' },
    'is-username-available': { username: OWNER.username },
  }
  for (const [path, body] of Object.entries(closed)) assert.equal((await visit(`/api/auth/${path}`, body)).status, 404, path)
})

test("an approved app gets a token for this hub's /mcp that lasts an hour", async () => {
  const hub = await startHub()
  const { accessToken, refreshToken } = await approveApp(hub)
  const { aud, exp, iat } = claims(accessToken)
  assert.deepEqual(aud, [`${hub.url}/mcp`, `${hub.url}/api/auth/oauth2/userinfo`])
  assert.equal(exp - iat, 3600)
  assert.ok(refreshToken)
})

test('approval by passkey carries on to the approval page', async () => {
  const hub = await startHub()
  assert.ok((await approveApp(hub, { key: await ownerPasskey(hub) })).accessToken)
})

test('a token for another address is refused at the approval step', async () => {
  const hub = await startHub()
  await assert.rejects(approveApp(hub, { resource: `${hub.url}/other` }), /invalid_target/)
})

test('a refresh replaces the refresh token', async () => {
  const hub = await startHub()
  const app = await approveApp(hub)
  const next = await refresh(hub, app)
  assert.notEqual(next.refreshToken, app.refreshToken)
  await assert.rejects(refresh(hub, app), /invalid_grant/)
})

test('the approval page names the app, who named it and where it returns', async () => {
  const hub = await startHub()
  const { visit, page } = await approvalPage(hub, await registerApp(hub, '<b>Sly</b> & "app"'))
  const response = await visit(page.pathname + page.search)
  const html = await response.text()
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-security-policy')!, /frame-ancestors 'none'/)
  assert.ok(html.includes('<h1>Let &#60;b&#62;Sly&#60;/b&#62; &#38; &#34;app&#34; use this hub?</h1>'))
  assert.equal(html.includes('<b>Sly'), false)
  assert.ok(html.includes('The app gave this name itself. Nobody has checked it.'))
  assert.ok(html.includes('localhost:9999'))
  assert.ok(html.includes('<p>It cannot read logs, the prompts of jobs you added, or what the jobs it adds find.</p>'))
  assert.doesNotMatch(html, /secrets/)

  const tampered = new URLSearchParams(page.search)
  tampered.set('redirect_uri', 'https://evil.example/')
  assert.equal((await visit(`/consent?${tampered}`)).status, 400)
  assert.equal((await visit('/consent')).status, 400)
  assert.equal((await browser(hub.url)(page.pathname + page.search)).status, 400)
})

test('the approval page names the host of the document a name comes from, and says nobody checked it', () => {
  const html = consentPage({ app: 'Claude Code', document: 'https://apps.example:8443/claude/<i>.json', returnHost: 'localhost' })
  assert.ok(html.includes('<p class="care">The name comes from a document at <b>apps.example:8443</b>. Nobody has checked it.</p>'))
  assert.doesNotMatch(html, /its maker|gave this name itself|<i>/)
})

test('denying an app sends it back without a code', async () => {
  const hub = await startHub()
  const { visit, page } = await approvalPage(hub, await registerApp(hub))
  const denied = await visit('/api/auth/oauth2/consent', { accept: false, oauth_query: page.search.slice(1) })
  const { url } = await denied.json()
  assert.ok(url.startsWith(`${RETURN_ADDRESS}?error=access_denied`))
})

test('a metadata document on an internal address is refused', async () => {
  const hub = await startHub()
  for (const clientId of ['https://127.0.0.1/meta.json', 'https://localhost/meta.json']) {
    const response = await authorize(browser(hub.url), clientId, 'x'.repeat(43), `${hub.url}/mcp`)
    assert.equal(response.status, 400)
    assert.match(await response.text(), /"error":"invalid_client"/)
  }
})

test('five password attempts in 15 minutes are answered and the sixth is not', async () => {
  const hub = await startHub()
  await approveApp(hub)
  const visit = browser(hub.url)
  const attempt = async () => (await visit('/api/auth/sign-in/username', { ...OWNER, password: 'wrong horse 12' })).status
  const statuses = []
  for (let i = 0; i < 5; i++) statuses.push(await attempt())
  assert.deepEqual(statuses, [401, 401, 401, 401, 429])
  assert.equal((await visit('/api/auth/sign-in/username', OWNER)).status, 429)
})

test('a sign-in body over 16 KB is refused', async () => {
  const { url } = await startHub()
  const response = await fetch(`${url}/api/auth/oauth2/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'x'.repeat(16_400) }),
  })
  assert.equal(response.status, 413)
})

test('the approval page shows the whole return address of an app that is not a web page', async () => {
  const hub = await startHub()
  for (const [address, shown] of [['com.example.app:/cb', 'com.example.app:'], ['evil://localhost:1234/cb', 'evil://localhost:1234']]) {
    const clientId = await registerApp(hub, 'Turned \u202e app', [address!])
    const { visit, page } = await approvalPage(hub, clientId, { returnAddress: address })
    const html = await (await visit(page.pathname + page.search)).text()
    assert.ok(html.includes(`<b>${shown}</b>`), shown)
    assert.equal(html.includes('\u202e'), false)
  }
})

test("another site's requests do not use up the owner's sign-in attempts", async () => {
  const hub = await startHub()
  await approveApp(hub)
  const path = '/api/auth/sign-in/username'
  for (const site of ['cross-site', 'same-site', 'cross-site', 'same-site', 'cross-site', 'same-site']) {
    assert.equal((await rawRequest(hub.port, path, { headers: { host: 'localhost', 'sec-fetch-site': site } })).status, 403)
  }
  for (let i = 0; i < 6; i++) assert.equal((await rawRequest(hub.port, path, { headers: { host: 'localhost' } })).status, 403)
  assert.equal((await browser(hub.url)(path, OWNER)).status, 200)
})
