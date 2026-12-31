import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createContext, Script } from 'node:vm'
import { ownerId, setPassword } from '../src/owner.ts'
import { browser, rawRequest, shellJob, signedIn, startHub } from './helpers.ts'
import { authorize, nextPage, OWNER, registerApp } from './oauth.ts'

const DATA = ['/api/plan?from=2026-01-01T00:00:00Z&to=2026-01-02T00:00:00Z&tz=UTC', '/api/runners', '/api/jobs/job']

test('without signing in the page leads to the sign-in page and no data is given', async () => {
  const hub = await startHub()
  hub.store.putJob(shellJob('job', { prompt: 'private prompt' }), 'cli', new Date())
  const visit = browser(hub.url)
  const page = await visit('/')
  assert.deepEqual([page.status, page.headers.get('location'), page.headers.get('cache-control')], [302, '/login', 'no-store'])
  for (const path of [...DATA, '/api/log?job=job&occurrence=x', '/api/none']) {
    const response = await visit(path)
    assert.deepEqual([response.status, await response.json()], [401, { error: 'sign in first' }], path)
  }
  for (const path of ['/api/health', '/calendar.ics', '/manifest.webmanifest', '/icon-192.png']) {
    assert.equal((await visit(path)).status, 200, path)
  }
})

test('a one-time link signs a browser in without a password, once', async () => {
  const hub = await startHub()
  hub.store.putJob(shellJob('job'), 'cli', new Date())
  const token = hub.store.createOwnerSetup('link', new Date())
  const visit = browser(hub.url)
  const page = await visit(`/owner/setup?token=${token}`)
  const html = await page.text()
  assert.equal(page.status, 200)
  assert.ok(html.includes('<h1>Sign in</h1>'))
  assert.equal(html.includes('type="password"'), false)
  assert.equal(await ownerId(hub.auth), undefined)

  const signIn = await visit('/api/auth/owner/link', { token })
  assert.equal(signIn.status, 200)
  assert.match(signIn.headers.get('set-cookie')!, /^cronthing\.session_token=[^;]+; Max-Age=43200; Path=\/; HttpOnly; SameSite=Lax/)
  assert.equal((await visit('/')).status, 200)
  for (const path of DATA) {
    const response = await visit(path)
    assert.deepEqual([response.status, response.headers.get('cache-control')], [200, 'no-store'], path)
  }
  const again = browser(hub.url)
  assert.equal((await again('/api/auth/owner/link', { token })).status, 410)
  assert.equal((await again('/')).status, 302)
})

test('a link signs in only while it is valid and only as a sign-in link', async () => {
  const hub = await startHub()
  const visit = browser(hub.url)
  const late = hub.store.createOwnerSetup('link', new Date(Date.now() - 11 * 60_000))
  assert.equal((await visit('/api/auth/owner/link', { token: late })).status, 410)
  for (const kind of ['password', 'passkey'] as const) {
    const token = hub.store.createOwnerSetup(kind, new Date())
    assert.equal((await visit('/api/auth/owner/link', { token })).status, 410, kind)
  }
  const token = hub.store.createOwnerSetup('link', new Date())
  assert.equal((await visit('/owner/setup', { token, ...OWNER })).status, 410)
  assert.equal((await visit(`/api/auth/passkey/generate-register-options?context=${token}`)).status, 410)
  assert.equal((await visit('/api/auth/owner/link', {})).status, 400)
  assert.equal((await visit('/')).status, 302)
})

test('a link keeps the login the owner has set', async () => {
  const hub = await startHub()
  await setPassword(hub.auth, OWNER.username, OWNER.password)
  await signedIn(hub)
  const visit = browser(hub.url)
  assert.equal((await visit('/api/auth/sign-in/username', OWNER)).status, 200)
  assert.equal((await visit('/')).status, 200)
})

test('signing out, a new login and the end of the session each close the page', async () => {
  const hub = await startHub()
  const [first, second, third] = [await signedIn(hub), await signedIn(hub), await signedIn(hub)]
  assert.equal((await first('/api/auth/sign-out', {})).status, 200)
  assert.equal((await first('/api/runners')).status, 401)
  assert.equal((await second('/api/runners')).status, 200)
  await setPassword(hub.auth, OWNER.username, OWNER.password)
  assert.equal((await second('/api/runners')).status, 401)
  assert.equal((await third('/api/runners')).status, 401)

  const last = await signedIn(hub)
  assert.equal((await last('/api/runners')).status, 200)
  const { adapter } = await hub.auth.$context
  await adapter.updateMany({ model: 'session', where: [], update: { expiresAt: new Date(Date.now() - 1_000) } })
  assert.equal((await last('/api/runners')).status, 401)
})

test('a browser stays signed in for the chosen hours, however often it is used', async () => {
  const hub = await startHub(undefined, { sessionHours: 720 })
  const visit = await signedIn(hub)
  const { adapter } = await hub.auth.$context
  const ends = async () => (await adapter.findMany<{ expiresAt: Date }>({ model: 'session' }))[0]!.expiresAt.getTime()
  assert.ok(Math.abs((await ends()) - Date.now() - 720 * 3_600_000) < 60_000)
  const soon = new Date(Math.floor(Date.now() / 1_000) * 1_000 + 3_600_000)
  await adapter.updateMany({ model: 'session', where: [], update: { expiresAt: soon } })
  assert.equal((await visit('/api/runners')).status, 200)
  assert.equal((await visit('/api/auth/get-session')).status, 200)
  assert.equal(await ends(), soon.getTime())
})

test('the page and the sign-in page lead to the address where the owner can sign in', async () => {
  const { port, url } = await startHub()
  for (const host of [`127.0.0.1:${port}`, `[::1]:${port}`]) {
    for (const path of ['/', '/login', '/login?client_id=a%20b&sig=c']) {
      const { status, headers } = await rawRequest(port, path, { headers: { host } })
      assert.deepEqual([status, headers.location], [302, url + path])
    }
  }
  const hub = await startHub(undefined, { publicUrl: 'https://cron.example' })
  const local = { host: `localhost:${hub.port}` }
  assert.equal((await rawRequest(hub.port, '/', { headers: local })).headers.location, 'https://cron.example/')
  const proxied = await rawRequest(hub.port, '/', { headers: { ...local, 'x-forwarded-for': '203.0.113.7' } })
  assert.equal(proxied.headers.location, '/login')
})

type Visit = Awaited<ReturnType<typeof signedIn>>

async function openLogin(visit: Visit, address: string) {
  const html = await (await visit(address)).text()
  const left: string[] = []
  const listeners: Record<string, () => void> = {}
  const { search, hash } = new URL(address, 'http://localhost')
  const section = { id: 'sign-in', hidden: true }
  const document = {
    getElementById: () => ({ addEventListener: () => {} }),
    querySelectorAll: (selector: string) => (selector === 'section' ? [section] : []),
  }
  const addEventListener = (event: string, run: () => void) => (listeners[event] = run)
  const go = (url: string) => left.push(url)
  const fetchPage = async (path: string) => visit(path)
  const location = { search, hash, replace: go, assign: go }
  const settle = () => new Promise((done) => setTimeout(done, 300))
  new Script([...html.matchAll(/<script>([^]*?)<\/script>/g)].at(-1)![1]!).runInContext(createContext({ document, addEventListener, location, fetch: fetchPage, URLSearchParams }))
  await settle()
  const comeBack = async () => {
    listeners.focus!()
    await settle()
  }
  return { left, section, comeBack }
}

test('the sign-in page goes on to the calendar when the browser is signed in', async () => {
  const hub = await startHub()
  const { left, section } = await openLogin(await signedIn(hub), '/login#job=x')
  assert.deepEqual([left, section.hidden], [['/#job=x'], true])
  const out = await openLogin(browser(hub.url), '/login#job=x')
  assert.deepEqual([out.left, out.section.hidden], [[], false])
})

test("an app's sign-in goes on once the browser is signed in by a link", async () => {
  const hub = await startHub()
  const visit = browser(hub.url)
  const ask = async (prompt?: string) => {
    const response = await authorize(visit, await registerApp(hub), 'x'.repeat(43), `${hub.url}/mcp`, undefined, prompt)
    const { pathname, search } = await nextPage(response)
    return openLogin(visit, pathname + search)
  }
  const waiting = await ask()
  assert.deepEqual([waiting.left, waiting.section.hidden], [[], false])
  const token = hub.store.createOwnerSetup('link', new Date())
  assert.equal((await visit('/api/auth/owner/link', { token })).status, 200)
  await waiting.comeBack()
  assert.equal(waiting.left.length, 1)
  assert.equal((await nextPage(await visit(waiting.left[0]!))).pathname, '/consent')

  const again = await ask('login')
  assert.deepEqual([again.left, again.section.hidden], [[], false])
})
