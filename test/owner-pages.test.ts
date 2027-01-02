import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { request } from 'node:http'
import { test } from 'node:test'
import { Script } from 'node:vm'
import { browser, startHub } from './helpers.ts'
import { softPasskey } from './passkey.ts'

const PASSWORD = { username: 'admin', password: 'correct horse 1' }
const SPENT = 'this link has expired or been used, run cronthing owner setup or cronthing owner link again'
const SPENT_PAGE = 'It has expired or been used. Run <code>cronthing owner setup</code> or <code>cronthing owner link</code> again.'

type Hub = Awaited<ReturnType<typeof startHub>>
type Browser = ReturnType<typeof browser>
type Passkey = ReturnType<typeof softPasskey>

const setupLink = (hub: Hub, kind: 'password' | 'passkey') => hub.store.createOwnerSetup(kind, new Date())

async function passwordHub() {
  const hub = await startHub()
  const visit = browser(hub.url)
  assert.equal((await visit('/owner/setup', { token: setupLink(hub, 'password'), ...PASSWORD })).status, 200)
  return { ...hub, visit }
}

const signedIn = async (visit: Browser) => (await (await visit('/api/auth/get-session')).json()) !== null
const passwordStatus = async (visit: Browser) => (await visit('/api/auth/sign-in/username', PASSWORD)).status
const registerOptions = (visit: Browser, token: string) => visit(`/api/auth/passkey/generate-register-options?context=${token}`)

async function register(visit: Browser, token: string, key: Passkey): Promise<number> {
  const options = await registerOptions(visit, token)
  if (!options.ok) return options.status
  return (await visit('/api/auth/passkey/verify-registration', { response: key.register(await options.json()) })).status
}

async function passkeyStatus(visit: Browser, key: Passkey): Promise<number> {
  const options = await (await visit('/api/auth/passkey/generate-authenticate-options')).json()
  return (await visit('/api/auth/passkey/verify-authentication', { response: key.signIn(options) })).status
}

test('the owner pages cannot be framed and run only their own script', async () => {
  const hub = await startHub()
  const pages = {
    '/login': ['Sign in to Cronthing', 'Sign in'],
    [`/owner/setup?token=${setupLink(hub, 'password')}`]: ["Set the owner's password", "Set the owner's password"],
  }
  for (const [path, [title, heading]] of Object.entries(pages)) {
    const response = await fetch(hub.url + path)
    const html = await response.text()
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.ok(html.includes(`<title>${title}</title>`) && html.includes(`<h1>${heading}</h1>`), path)
    assert.match(html, /<p class="wordmark" aria-hidden="true"><svg class="thing".*<\/svg>cronthing<\/p>/, path)
    const policy = response.headers.get('content-security-policy')!
    assert.match(policy, /^default-src 'none';.* form-action 'none'; frame-ancestors 'none'$/)
    for (const [, script] of html.matchAll(/<script>([^]*?)<\/script>/g)) {
      assert.ok(policy.includes(createHash('sha256').update(script!).digest('base64')))
      new Script(script!)
    }
    assert.doesNotMatch(html, /innerHTML|\sstyle=|cronthing\.invalid/)
  }
  const passkey = await (await fetch(`${hub.url}/owner/setup?token=${setupLink(hub, 'passkey')}`)).text()
  assert.ok(passkey.includes("<h1>Create the owner's passkey</h1>"))
})

test('a password setup link works once', async () => {
  const hub = await startHub()
  const visit = browser(hub.url)
  const token = setupLink(hub, 'password')
  assert.equal((await visit('/owner/setup', { token, ...PASSWORD })).status, 200)
  const again = await visit('/owner/setup', { token, ...PASSWORD })
  assert.deepEqual([again.status, await again.json()], [410, { error: SPENT }])
  const page = await visit(`/owner/setup?token=${token}`)
  assert.equal(page.status, 410)
  assert.ok((await page.text()).includes(SPENT_PAGE))
  assert.equal(await passwordStatus(visit), 200)
})

test('a refused username or password says why and keeps the link', async () => {
  const hub = await startHub()
  const visit = browser(hub.url)
  const token = setupLink(hub, 'password')
  const refused = async (body: object) => {
    const response = await visit('/owner/setup', { token, ...PASSWORD, ...body })
    return [response.status, (await response.json()).error]
  }
  assert.deepEqual(await refused({ password: 'short' }), [400, 'Password too short'])
  assert.deepEqual(await refused({ username: 'no spaces' }), [400, 'Username is invalid'])
  assert.deepEqual(await refused({ username: 1 }), [400, 'invalid body'])
  assert.equal((await visit('/owner/setup', { token, ...PASSWORD })).status, 200)
})

test('a setup link opened late, or without a token, shows a page that says so', async () => {
  const hub = await startHub()
  const token = hub.store.createOwnerSetup('password', new Date(Date.now() - 11 * 60_000))
  for (const path of [`/owner/setup?token=${token}`, '/owner/setup']) {
    const response = await fetch(hub.url + path)
    assert.equal(response.status, 410)
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8')
    assert.ok((await response.text()).includes(SPENT_PAGE))
  }
  const visit = browser(hub.url)
  assert.equal((await visit('/owner/setup', { token, ...PASSWORD })).status, 410)
  assert.equal((await visit('/owner/setup', { token: setupLink(hub, 'passkey'), ...PASSWORD })).status, 410)
})

test('signing in lasts 12 hours and signing out ends it', async () => {
  const { visit } = await passwordHub()
  const response = await visit('/api/auth/sign-in/username', PASSWORD)
  assert.match(response.headers.get('set-cookie')!, /session_token=[^;]+; Max-Age=43200; Path=\/; HttpOnly; SameSite=Lax/)
  assert.equal(await signedIn(visit), true)
  assert.equal((await visit('/api/auth/sign-out', {})).status, 200)
  assert.equal(await signedIn(visit), false)
})

test('another site cannot sign in or out', async () => {
  const { url } = await passwordHub()
  const visit = browser(url, 'https://evil.example')
  for (const path of ['sign-in/username', 'sign-out']) {
    assert.equal((await visit(`/api/auth/${path}`, PASSWORD)).status, 403, path)
  }
})

test('a passkey replaces the password, ends sessions and signs in', async () => {
  const { visit, ...hub } = await passwordHub()
  assert.equal(await passwordStatus(visit), 200)
  const token = setupLink(hub, 'passkey')
  const other = browser(hub.url)
  const key = softPasskey(hub.url)
  const options = await registerOptions(other, token)
  const text = await options.text()
  assert.equal(text.includes('cronthing.invalid'), false)
  assert.equal(JSON.parse(text).authenticatorSelection.residentKey, 'required')
  assert.equal(await register(other, token, key), 200)
  assert.equal(await signedIn(visit), false)
  assert.equal(await passwordStatus(visit), 401)
  assert.equal(await passkeyStatus(other, key), 200)
  assert.equal(await signedIn(other), true)
  assert.equal(await register(browser(hub.url), token, softPasskey(hub.url)), 410)
})

test('a new passkey replaces the old one, and a password replaces the passkey', async () => {
  const hub = await startHub()
  const [first, second] = [softPasskey(hub.url), softPasskey(hub.url)]
  assert.equal(await register(browser(hub.url), setupLink(hub, 'passkey'), first), 200)
  assert.equal(await register(browser(hub.url), setupLink(hub, 'passkey'), second), 200)
  assert.equal(await passkeyStatus(browser(hub.url), first), 401)
  const visit = browser(hub.url)
  assert.equal(await passkeyStatus(visit, second), 200)
  await browser(hub.url)('/owner/setup', { token: setupLink(hub, 'password'), ...PASSWORD })
  assert.equal(await signedIn(visit), false)
  assert.equal(await passkeyStatus(visit, second), 401)
  assert.equal(await passwordStatus(visit), 200)
})

test('a passkey needs a setup link that is still valid when it is registered', async () => {
  const { visit, ...hub } = await passwordHub()
  const late = browser(hub.url)
  const token = setupLink(hub, 'passkey')
  const options = await (await registerOptions(late, token)).json()
  const newer = setupLink(hub, 'passkey')
  const key = softPasskey(hub.url)
  assert.equal((await late('/api/auth/passkey/verify-registration', { response: key.register(options) })).status, 410)
  assert.equal(await register(browser(hub.url), setupLink(hub, 'password'), key), 410)
  assert.equal(await register(browser(hub.url), newer, key), 410)

  assert.equal(await passwordStatus(visit), 200)
  assert.equal(await register(visit, 'x', key), 410)
  assert.equal(await passkeyStatus(browser(hub.url), key), 401)
  assert.equal(await signedIn(visit), true)
})

test('a malformed sign-in request is answered and leaves the hub up', async (t) => {
  t.mock.method(console, 'error', () => {})
  const { port, url } = await startHub()
  const malformed: [string, Record<string, string>][] = [
    ['TRACE', { host: 'localhost' }],
    ['GET', { host: 'localhost:99999' }],
    ['GET', { host: 'localhost', 'x-forwarded-proto': 'a b' }],
  ]
  for (const [method, headers] of malformed) {
    const sent = request({ host: '127.0.0.1', port, path: '/api/auth/x', method, headers, agent: false, timeout: 2_000 }).end()
    sent.once('timeout', () => sent.destroy(new Error(`${method} was not answered`)))
    const [response] = await once(sent, 'response')
    response.resume()
    assert.equal(response.statusCode, 400)
  }
  assert.equal((await fetch(`${url}/api/health`)).status, 200)
})

test('the owner pages stay on this computer', async () => {
  const { port } = await startHub()
  for (const path of ['/login', '/owner/setup', '/api/auth/get-session']) {
    const sent = request({ host: '127.0.0.1', port, path, headers: { host: 'cron.example.com' }, agent: false }).end()
    const [response] = await once(sent, 'response')
    response.resume()
    assert.equal(response.statusCode, 403, path)
  }
})
