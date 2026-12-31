import { DatabaseSync } from 'node:sqlite'
import { cimd } from '@better-auth/cimd'
import { fetchClientMetadataResource } from '@better-auth/cimd/node'
import { mcp } from '@better-auth/mcp'
import { passkey } from '@better-auth/passkey'
import { betterAuth } from 'better-auth'
import { APIError, createAuthEndpoint } from 'better-auth/api'
import { setSessionCookie } from 'better-auth/cookies'
import { getMigrations } from 'better-auth/db/migration'
import { jwt } from 'better-auth/plugins/jwt'
import { username } from 'better-auth/plugins/username'
import { z } from 'zod'

export const OWNER_EMAIL = 'owner@cronthing.invalid'
export const OWNER_NAME = 'cronthing owner'
export const LINK_SPENT = 'this link has expired or been used, run cronthing owner setup or cronthing owner link again'
export const SESSION_HOURS = 12

const CLOSED_PATHS = [
  '/token',
  '/sign-in/email',
  '/is-username-available',
  '/update-user',
  '/change-password',
  '/passkey/delete-passkey',
]

export const resourceOf = (baseUrl: string) => new URL('/mcp', baseUrl).href

export interface HubAuthOptions {
  dbPath: string
  baseUrl: string
  secret: string
  sessionHours: number
  setupOwner: (token: string) => Promise<string | undefined>
  passkeyAdded: (userId: string) => Promise<void>
  linkedOwner: (token: string) => Promise<string | undefined>
}

export type HubAuth = ReturnType<typeof createHubAuth>

export function createHubAuth(options: HubAuthOptions) {
  const { dbPath, baseUrl, secret, sessionHours, setupOwner, passkeyAdded, linkedOwner } = options
  const database = new DatabaseSync(dbPath)
  database.exec('PRAGMA busy_timeout = 5000')
  const { hostname, origin } = new URL(baseUrl)

  const ownerFor = async (token: string | null | undefined, owner = setupOwner) => {
    const id = token && (await owner(token))
    if (!id) throw new APIError('GONE', { message: LINK_SPENT })
    return id
  }

  const signInByLink = createAuthEndpoint(
    '/owner/link',
    { method: 'POST', body: z.object({ token: z.string() }) },
    async (ctx) => {
      const { internalAdapter } = ctx.context
      const user = (await internalAdapter.findUserById(await ownerFor(ctx.body.token, linkedOwner)))!
      await setSessionCookie(ctx, { session: await internalAdapter.createSession(user.id), user })
      return ctx.json({ ok: true })
    },
  )

  return betterAuth({
    appName: 'cronthing',
    advanced: { cookiePrefix: 'cronthing' },
    baseURL: baseUrl,
    secret,
    database,
    emailAndPassword: { enabled: true, disableSignUp: true },
    disabledPaths: CLOSED_PATHS,
    rateLimit: { enabled: true, storage: 'database', customRules: { '/sign-in/username': { window: 15 * 60, max: 5 } } },
    session: { expiresIn: sessionHours * 3600, disableSessionRefresh: true },
    plugins: [
      { id: 'owner-link', endpoints: { signInByLink } },
      username(),
      passkey({
        rpID: hostname,
        rpName: 'cronthing',
        origin,
        authenticatorSelection: { residentKey: 'required' },
        registration: {
          requireSession: false,
          resolveUser: async ({ context }) => ({ id: await ownerFor(context), name: OWNER_NAME }),
          afterVerification: async ({ context }) => passkeyAdded(await ownerFor(context)),
        },
      }),
      jwt({ disableSettingJwtHeader: true }),
      mcp({
        loginPage: '/login',
        consentPage: '/consent',
        resource: resourceOf(baseUrl),
        enforcePerClientResources: false,
        accessTokenExpiresIn: 3600,
        refreshTokenExpiresIn: 30 * 86_400,
        refreshTokenReuseInterval: 0,
        codeExpiresIn: 600,
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: 'infer',
      }),
      cimd({ fetchClientMetadataResource, metadataProfile: 'mcp-2026-07-28' }),
    ],
  })
}

export async function migrateAuth(auth: HubAuth): Promise<void> {
  const { runMigrations } = await getMigrations(auth.options)
  await runMigrations()
}
