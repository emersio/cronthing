import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { ownerId, setPassword } from '../src/owner.ts'
import { browser } from './helpers.ts'
import type { startHub } from './helpers.ts'
import { softPasskey } from './passkey.ts'

type Hub = Awaited<ReturnType<typeof startHub>>
type Browser = ReturnType<typeof browser>
type Passkey = ReturnType<typeof softPasskey>

export interface App {
  clientId: string
  accessToken: string
  refreshToken: string
}

export const OWNER = { username: 'admin', password: 'correct horse 1' }
export const RETURN_ADDRESS = 'http://localhost:9999/callback'

export async function nextPage(response: Response): Promise<URL> {
  const target = response.headers.get('location') ?? (await response.json()).url
  assert.ok(target, `${response.url} answered ${response.status} without a next page`)
  const url = new URL(target, response.url)
  if (url.searchParams.has('error')) throw new Error(url.searchParams.get('error')!)
  return url
}

export async function registerApp(hub: Hub, name = 'Test app', returnAddresses = [RETURN_ADDRESS]): Promise<string> {
  const response = await fetch(`${hub.url}/api/auth/oauth2/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: returnAddresses,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  })
  assert.ok(response.ok, await response.clone().text())
  return (await response.json()).client_id
}

export function authorize(
  visit: Browser,
  clientId: string,
  challenge: string,
  resource: string,
  returnAddress = RETURN_ADDRESS,
  prompt?: string,
): Promise<Response> {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: returnAddress,
    scope: 'openid profile email offline_access',
    state: 'state',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource,
    ...(prompt && { prompt }),
  })
  return visit(`/api/auth/oauth2/authorize?${query}`)
}

async function signIn(visit: Browser, query: string, key?: Passkey): Promise<Response> {
  if (!key) return visit('/api/auth/sign-in/username', { ...OWNER, oauth_query: query })
  const options = await (await visit('/api/auth/passkey/generate-authenticate-options')).json()
  return visit('/api/auth/passkey/verify-authentication', { response: key.signIn(options), oauth_query: query })
}

export async function ownerPasskey(hub: Hub): Promise<Passkey> {
  const visit = browser(hub.url)
  const key = softPasskey(hub.url)
  const token = hub.store.createOwnerSetup('passkey', new Date())
  const options = await (await visit(`/api/auth/passkey/generate-register-options?context=${token}`)).json()
  assert.equal((await visit('/api/auth/passkey/verify-registration', { response: key.register(options) })).status, 200)
  return key
}

export async function approvalPage(hub: Hub, clientId: string, options: { resource?: string; key?: Passkey; returnAddress?: string } = {}) {
  if (!options.key && !(await ownerId(hub.auth))) await setPassword(hub.auth, OWNER.username, OWNER.password)
  const visit = browser(hub.url)
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const resource = options.resource ?? `${hub.url}/mcp`
  const login = await nextPage(await authorize(visit, clientId, challenge, resource, options.returnAddress))
  assert.equal(login.pathname, '/login')
  const page = await nextPage(await signIn(visit, login.search.slice(1), options.key))
  return { visit, verifier, page }
}

async function trade(hub: Hub, clientId: string, form: Record<string, string>): Promise<App> {
  const response = await fetch(`${hub.url}/api/auth/oauth2/token`, {
    method: 'POST',
    body: new URLSearchParams({ client_id: clientId, resource: `${hub.url}/mcp`, ...form }),
  })
  const body = await response.json()
  if (!response.ok) throw new Error(body.error)
  return { clientId, accessToken: body.access_token, refreshToken: body.refresh_token }
}

export async function approveForCode(hub: Hub, clientId: string, options: { resource?: string; key?: Passkey } = {}) {
  const { visit, verifier, page } = await approvalPage(hub, clientId, options)
  const approve = () => visit('/api/auth/oauth2/consent', { accept: true, oauth_query: page.search.slice(1) })
  const back = page.pathname === '/consent' ? await nextPage(await approve()) : page
  assert.equal(back.origin + back.pathname, RETURN_ADDRESS)
  assert.equal(back.searchParams.get('state'), 'state')
  const code = back.searchParams.get('code')!
  return () => trade(hub, clientId, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: RETURN_ADDRESS })
}

export async function approveApp(
  hub: Hub,
  options: { resource?: string; key?: Passkey; name?: string; clientId?: string } = {},
): Promise<App> {
  const tradeCode = await approveForCode(hub, options.clientId ?? (await registerApp(hub, options.name)), options)
  return tradeCode()
}

export const refresh = (hub: Hub, app: App) =>
  trade(hub, app.clientId, { grant_type: 'refresh_token', refresh_token: app.refreshToken })

export const claims = (token: string) => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString())

export const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
}

export const postMcp = (hub: Hub, token?: string, body: unknown = INITIALIZE) =>
  fetch(`${hub.url}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  })
