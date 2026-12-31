import type { RequestListener } from 'node:http'
import { requireMcpAuth } from '@better-auth/mcp'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { createMcpHandler } from '@modelcontextprotocol/server'
import { resourceOf } from './auth.ts'
import type { HubAuth } from './auth.ts'
import { hasGrant } from './grants.ts'
import { createMcpServer } from './mcp.ts'
import type { Store } from './store.ts'

const BODY_LIMIT_BYTES = 2 * 1024 * 1024

export function mcpRoute(store: Store, auth: HubAuth, clock: () => Date): RequestListener {
  const resource = resourceOf(auth.options.baseURL)
  const metadata = new URL('/.well-known/oauth-protected-resource/mcp', resource).href
  const handler = createMcpHandler(({ authInfo }) => createMcpServer(store, clock, authInfo!.clientId))
  const guarded = requireMcpAuth(
    auth,
    async (request, { azp, sub, iat, scope }) => {
      const [clientId, userId] = [azp as string, sub!]
      if (!(await hasGrant(auth, clientId, userId, new Date(iat! * 1_000)))) {
        const headers = { 'www-authenticate': `Bearer error="invalid_token", resource_metadata="${metadata}"` }
        return Response.json({ error: "this app's approval was revoked" }, { status: 401, headers })
      }
      store.markAgentUsed(clientId, userId, clock())
      const token = request.headers.get('authorization')!.replace(/^Bearer /i, '')
      const scopes = typeof scope === 'string' ? scope.split(' ') : []
      return handler.fetch(request, { authInfo: { token, clientId, scopes } })
    },
    { resource },
  )
  const onerror = (error: unknown) => console.error('agent request failed:', error)
  const answer = toNodeHandler({ fetch: guarded }, { maxRequestBodySize: BODY_LIMIT_BYTES, onerror })
  return (request, response) => void answer(request, response)
}
