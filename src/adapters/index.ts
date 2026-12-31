import { claudeCode } from './claude-code.ts'
import { codex } from './codex.ts'
import { shell } from './shell.ts'
import type { Adapter } from './types.ts'

export const adapters: Adapter[] = [shell, claudeCode, codex]

export async function detectAdapters(adapters: Adapter[]): Promise<{ id: string; version: string }[]> {
  const detected = await Promise.all(
    adapters.map(async (adapter) => {
      const found = await adapter.detect()
      return found ? [{ id: adapter.id, version: found.version }] : []
    }),
  )
  return detected.flat()
}
