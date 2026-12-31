import assert from 'node:assert/strict'
import { test } from 'node:test'
import { endLogin, ownerId, setPassword } from '../src/owner.ts'
import { authHub } from './helpers.ts'

async function ownerHub() {
  const hub = await authHub()
  const signIn = async (username: string, password: string) => (await hub.post('/sign-in/username', { username, password })).status
  const sessions = async () => (await (await hub.auth.$context).adapter.findMany({ model: 'session' })).length
  return { ...hub, signIn, sessions }
}

test('a password owner signs in by username only', async () => {
  const { auth, signIn } = await ownerHub()
  assert.equal(await ownerId(auth), undefined)
  await setPassword(auth, 'admin', 'correct horse 1')
  assert.equal(await signIn('admin', 'correct horse 1'), 200)
  assert.equal(await signIn('admin', 'wrong horse 12'), 401)
  assert.equal(await signIn('nobody', 'correct horse 1'), 401)
})

test('a new password replaces the old one and ends sessions', async () => {
  const { auth, signIn, sessions } = await ownerHub()
  await setPassword(auth, 'admin', 'first password 1')
  const id = await ownerId(auth)
  assert.equal(await signIn('admin', 'first password 1'), 200)
  await setPassword(auth, 'owner', 'second password 2')
  assert.equal(await sessions(), 0)
  assert.equal(await signIn('admin', 'first password 1'), 401)
  assert.equal(await signIn('owner', 'second password 2'), 200)
  await setPassword(auth, 'Owner', 'third password 3')
  assert.equal(await signIn('owner', 'second password 2'), 401)
  assert.equal(await signIn('owner', 'third password 3'), 200)
  assert.equal(await ownerId(auth), id)
})

test('a refused username or password leaves the login as it was', async () => {
  const { auth, signIn, sessions } = await ownerHub()
  await assert.rejects(setPassword(auth, 'admin', 'short'), /too short/)
  await assert.rejects(setPassword(auth, 'admin', 'x'.repeat(129)), /too long/)
  await assert.rejects(setPassword(auth, 'no spaces', 'first password 1'), /invalid/)
  assert.equal(await ownerId(auth), undefined)
  await setPassword(auth, 'admin', 'first password 1')
  await signIn('admin', 'first password 1')
  await assert.rejects(setPassword(auth, 'x', 'second password 2'), /too short/)
  assert.equal(await sessions(), 1)
  assert.equal(await signIn('admin', 'first password 1'), 200)
})

test('ending the login leaves the owner without a password or a session', async () => {
  const { auth, signIn, sessions } = await ownerHub()
  await setPassword(auth, 'admin', 'first password 1')
  await signIn('admin', 'first password 1')
  await endLogin(auth, (await ownerId(auth))!)
  assert.equal(await sessions(), 0)
  assert.equal(await signIn('admin', 'first password 1'), 401)
})
