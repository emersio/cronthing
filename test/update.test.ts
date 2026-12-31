import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { compiledBinary, update } from '../src/update.ts'
import { tempDir } from './helpers.ts'

async function releases(installer?: string) {
  let requests = 0
  const server = createServer((request, response) => {
    requests += 1
    if (installer === undefined || request.url !== '/latest/download/install.sh') response.writeHead(404).end()
    else response.end(installer)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  after(() => {
    server.close()
    server.closeAllConnections()
  })
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests: () => requests }
}

test('only a compiled binary counts as one', () => {
  assert.equal(compiledBinary('file:///$bunfs/root/cronthing', '/opt/cronthing'), '/opt/cronthing')
  assert.equal(compiledBinary('file:///srv/cronthing/src/cli.ts', '/usr/bin/node'), undefined)
})

test('an update runs the newest installer for the folder of the binary', async () => {
  const dir = tempDir()
  const seen = join(dir, 'seen')
  const { url } = await releases(`printf '%s\\n%s\\n' "$CRONTHING_INSTALL_DIR" "$CRONTHING_RELEASES" >'${seen}'\n`)
  await update(join(dir, 'bin', 'cronthing'), url)
  assert.equal(readFileSync(seen, 'utf8'), `${join(dir, 'bin')}\n${url}\n`)
})

test('a copy run from a repository is not updated', async () => {
  const { url, requests } = await releases('exit 0\n')
  await assert.rejects(update(undefined, url), /git pull and npm ci --omit=dev/)
  assert.equal(requests(), 0)
})

test('a failed update says so', async () => {
  const missing = await releases()
  await assert.rejects(update('/opt/cronthing', missing.url), /cannot download the installer: HTTP 404/)
  const failing = await releases('exit 3\n')
  await assert.rejects(update('/opt/cronthing', failing.url), /the update failed/)
})
