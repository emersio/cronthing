import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { OWNER_EMAIL } from '../src/auth.ts'
import { authHub } from './helpers.ts'

test("Better Auth keeps its tables beside cronthing's in one file", async () => {
  const { dbPath } = await authHub()
  const db = new DatabaseSync(dbPath)
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(({ name }) => name)
  db.close()
  for (const name of ['jobs', 'runners', 'user', 'session', 'account', 'verification', 'passkey']) assert.ok(names.includes(name), name)
})

test('email sign-in and sign-up are closed', async () => {
  const { post } = await authHub()
  assert.equal((await post('/sign-in/email', { email: OWNER_EMAIL, password: 'x'.repeat(12) })).status, 404)
  const signUp = { email: 'a@b.example', password: 'x'.repeat(12), name: 'a', username: 'abc' }
  assert.equal((await post('/sign-up/email', signUp)).status, 400)
})
