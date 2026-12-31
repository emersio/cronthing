import { readFile } from 'node:fs/promises'
import type { z } from 'zod'
import { describeProblems } from '../spec.ts'
import type { Original } from './report.ts'

export interface Reading {
  jobs: Original[]
  leftOut: { originalId: string; name: string; why: string }[]
}

export interface FullJob {
  prompt: string
  cwd?: string
  adapter?: 'claude-code' | 'codex'
  schedule: string
  leftBehind: string[]
}

export interface Reader {
  defaultFolder(): string | undefined
  files(folder: string): Promise<string[]>
  read(folder: string, files: string[]): Promise<Reading>
  full(folder: string, files: string[], originalId: string): Promise<FullJob | undefined>
}

export function localPath(path: string): string {
  const drive = /^([A-Za-z]):[\\/]/.exec(path)?.[1]
  return drive ? `/mnt/${drive.toLowerCase()}/${path.slice(3).replaceAll('\\', '/')}` : path
}

const NAME_LIMIT = 200

export function displayName(text: string, fallback: string): string {
  const name = text.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim().slice(0, NAME_LIMIT).trim()
  return name || fallback.slice(0, NAME_LIMIT)
}

export async function readShape<T extends z.ZodType>(path: string, shape: T, parse: (text: string) => unknown) {
  const text = await readFile(path, 'utf8')
  let data: unknown
  try {
    data = parse(text)
  } catch (error) {
    throw new Error(`${path} cannot be read: ${(error as Error).message}`)
  }
  const result = shape.safeParse(data)
  if (!result.success) throw new Error(`${path} is not in the expected format: ${describeProblems(result.error, 'file')}`)
  return result.data as z.infer<T>
}
