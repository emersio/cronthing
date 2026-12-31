import type { HubAuth } from './auth.ts'
import type { Store } from './store.ts'
import { DAY } from './tz.ts'

const UNAPPROVED_APPS_KEPT = 100
const DROP_UNAPPROVED_APPS = `
  WITH unapproved AS (SELECT rowid, updatedAt FROM oauthClient WHERE clientId NOT IN (SELECT clientId FROM oauthConsent))
  DELETE FROM oauthClient WHERE rowid IN (SELECT rowid FROM unapproved WHERE updatedAt <= ?)
    OR rowid IN (SELECT rowid FROM unapproved ORDER BY rowid DESC LIMIT -1 OFFSET ${UNAPPROVED_APPS_KEPT})
`

interface Consent {
  id: string
  clientId: string
  userId: string
  createdAt: Date
}

interface App {
  clientId: string
  name?: string | null
  redirectUris: string[]
}

export interface Grant {
  id: string
  app: string
  identifiedBy: string
  returnHost: string
  approvedAt: string
  lastUsedAt: string | null
}

const heldBy = ({ clientId, userId }: { clientId: string; userId: string }) => [
  { field: 'clientId', value: clientId },
  { field: 'userId', value: userId },
]

export const plainName = (name: string) => name.replace(/[\p{Cc}\p{Cf}]+/gu, ' ')

export function returnPlace(address: string): string {
  const { protocol, host } = new URL(address)
  if (protocol === 'https:' || protocol === 'http:') return host
  return host ? `${protocol}//${host}` : protocol
}

function returnHostOf(address: string): string {
  const url = new URL(address)
  url.port = ''
  return returnPlace(url.href)
}

export const documentOf = (clientId: string) => (clientId.startsWith('https://') ? clientId : null)

export function appName(auth: HubAuth, clientId: string): string {
  const app = auth.options.database.prepare('SELECT name FROM oauthClient WHERE clientId = ?').get(clientId)
  return plainName((app?.name as string | null | undefined) ?? clientId)
}

export async function hasGrant(auth: HubAuth, clientId: string, userId: string, issuedAt: Date): Promise<boolean> {
  const { adapter } = await auth.$context
  const consent = await adapter.findOne<Consent>({ model: 'oauthConsent', where: heldBy({ clientId, userId }) })
  return consent !== null && consent.createdAt <= issuedAt
}

export async function listGrants(auth: HubAuth, store: Store): Promise<Grant[]> {
  const { adapter } = await auth.$context
  const consents = await adapter.findMany<Consent>({
    model: 'oauthConsent',
    sortBy: { field: 'createdAt', direction: 'asc' },
    limit: Number.MAX_SAFE_INTEGER,
  })
  const uses = store.listAgentUse()
  const describe = async ({ id, clientId, userId, createdAt }: Consent): Promise<Grant> => {
    const app = await adapter.findOne<App>({ model: 'oauthClient', where: [{ field: 'clientId', value: clientId }] })
    const { name, redirectUris } = app!
    const use = uses.find((use) => use.clientId === clientId && use.userId === userId)
    return {
      id,
      app: plainName(name ?? clientId),
      identifiedBy: documentOf(clientId) ?? 'self-registered',
      returnHost: [...new Set(redirectUris.map(returnHostOf))].join(','),
      approvedAt: createdAt.toISOString(),
      lastUsedAt: use?.lastUsedAt ?? null,
    }
  }
  return Promise.all(consents.map(describe))
}

export function dropUnapprovedApps(auth: HubAuth, now: Date): void {
  auth.options.database.prepare(DROP_UNAPPROVED_APPS).run(new Date(now.getTime() - DAY).toISOString())
}

export async function revokeGrant(auth: HubAuth, store: Store, id: string, now: Date): Promise<boolean> {
  const { adapter } = await auth.$context
  const consent = await adapter.findOne<Consent>({ model: 'oauthConsent', where: [{ field: 'id', value: id }] })
  if (!consent) return false
  await adapter.updateMany({
    model: 'oauthClient',
    where: [{ field: 'clientId', value: consent.clientId }],
    update: { updatedAt: now },
  })
  await adapter.deleteMany({ model: 'oauthConsent', where: [{ field: 'id', value: id }] })
  await adapter.deleteMany({
    model: 'verification',
    where: [
      { field: 'value', operator: 'contains', value: '"type":"authorization_code"' },
      { field: 'value', operator: 'contains', value: JSON.stringify(consent.clientId) },
    ],
  })
  await adapter.updateMany({
    model: 'oauthRefreshToken',
    where: [...heldBy(consent), { field: 'revoked', value: null }],
    update: { revoked: now },
  })
  store.forgetAgentUse(consent.clientId, consent.userId)
  return true
}
