import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { dirname } from 'node:path'

export const RELEASES = 'https://github.com/emersio/cronthing/releases'

export function compiledBinary(url: string, execPath: string): string | undefined {
  return url.includes('/$bunfs/') ? execPath : undefined
}

export async function update(binary: string | undefined, releases: string): Promise<void> {
  if (binary === undefined) {
    throw new Error('this copy runs from a repository, update it with git pull and npm ci --omit=dev')
  }
  const response = await fetch(`${releases}/latest/download/install.sh`)
  if (!response.ok) throw new Error(`cannot download the installer: HTTP ${response.status}`)
  const installer = await response.text()
  const child = spawn('sh', ['-s'], {
    env: { ...process.env, CRONTHING_RELEASES: releases, CRONTHING_INSTALL_DIR: dirname(binary) },
    stdio: ['pipe', 'inherit', 'inherit'],
  })
  child.stdin.end(installer)
  const [code] = await once(child, 'close')
  if (code !== 0) throw new Error('the update failed')
}
