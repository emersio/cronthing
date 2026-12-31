import { APIError } from 'better-auth/api'
import { createHubAuth, migrateAuth, OWNER_EMAIL, OWNER_NAME, SESSION_HOURS } from './auth.ts'
import type { HubAuth } from './auth.ts'
import type { Store } from './store.ts'

const findOwner = async (auth: HubAuth) => (await (await auth.$context).internalAdapter.findUserByEmail(OWNER_EMAIL))?.user

export async function ownerId(auth: HubAuth): Promise<string | undefined> {
  return (await findOwner(auth))?.id
}

async function createOwner(auth: HubAuth, login: { username?: string } = {}): Promise<string> {
  const { internalAdapter } = await auth.$context
  const owner = { email: OWNER_EMAIL, name: OWNER_NAME, emailVerified: true, ...login }
  return (await internalAdapter.createUser(owner, { method: 'email-password' })).id
}

export async function ensureOwner(auth: HubAuth): Promise<string> {
  return (await ownerId(auth)) ?? createOwner(auth)
}

export async function endLogin(auth: HubAuth, userId: string): Promise<void> {
  const { adapter, internalAdapter } = await auth.$context
  await internalAdapter.deleteAccounts(userId)
  await adapter.deleteMany({ model: 'passkey', where: [{ field: 'userId', value: userId }] })
  await internalAdapter.deleteUserSessions(userId)
}

export async function setPassword(auth: HubAuth, username: string, password: string): Promise<void> {
  const { internalAdapter, password: passwords } = await auth.$context
  const { minPasswordLength, maxPasswordLength } = passwords.config
  if (password.length < minPasswordLength) throw new APIError('BAD_REQUEST', { message: 'Password too short' })
  if (password.length > maxPasswordLength) throw new APIError('BAD_REQUEST', { message: 'Password too long' })
  const hash = await passwords.hash(password)
  const owner = (await findOwner(auth)) as { id: string; username?: string | null } | undefined
  if (owner && owner.username !== username.toLowerCase()) {
    await internalAdapter.updateUser(owner.id, { username, displayUsername: username })
  }
  const userId = owner?.id ?? (await createOwner(auth, { username }))
  await endLogin(auth, userId)
  await internalAdapter.linkAccount({ userId, providerId: 'credential', accountId: userId, password: hash })
}

export async function hubAuth(
  store: Store,
  dbPath: string,
  baseUrl: string,
  clock: () => Date,
  sessionHours = SESSION_HOURS,
): Promise<HubAuth> {
  const auth: HubAuth = createHubAuth({
    dbPath,
    baseUrl,
    secret: store.authSecret(),
    sessionHours,
    setupOwner: async (token) => (store.ownerSetup(token, clock()) === 'passkey' ? ensureOwner(auth) : undefined),
    passkeyAdded: async (userId) => {
      store.endOwnerSetup()
      await endLogin(auth, userId)
    },
    linkedOwner: async (token) => {
      if (store.ownerSetup(token, clock()) !== 'link') return
      store.endOwnerSetup()
      return ensureOwner(auth)
    },
  })
  await migrateAuth(auth)
  return auth
}
