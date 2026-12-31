import { readdir, readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { z } from 'zod'
import { parseCron } from '../cron.ts'
import { displayName, localPath, readShape } from './reader.ts'
import type { Reader, Reading } from './reader.ts'

const SESSIONS = 'claude-code-sessions'
const TASKS = 'scheduled-tasks.json'

const tasksFile = z.looseObject({
  scheduledTasks: z.array(
    z.looseObject({
      id: z.string().min(1),
      enabled: z.boolean(),
      cronExpression: z.string().optional(),
      fireAt: z.number().optional(),
      displayName: z.string().optional(),
    }),
  ),
})

const fullTasksFile = z.looseObject({
  scheduledTasks: z.array(
    z.looseObject({
      id: z.string(),
      filePath: z.string(),
      cwd: z.string().optional(),
      permissionMode: z.string().optional(),
      cronExpression: z.string().optional(),
      fireAt: z.number().optional(),
    }),
  ),
})

function prefixOf(path: string): string {
  const organization = dirname(path)
  return `${basename(dirname(organization))}/${basename(organization)}/`
}

async function folders(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return []
    throw error
  })
  return entries.filter((entry) => entry.isDirectory()).map(({ name }) => join(path, name))
}

async function taskFiles(sessions: string): Promise<string[]> {
  const files = []
  for (const account of await folders(sessions)) {
    for (const organization of await folders(account)) {
      const names = await readdir(organization)
      if (names.includes(TASKS)) files.push(join(organization, TASKS))
    }
  }
  return files
}

export const claudeDesktop: Reader = {
  defaultFolder: () => undefined,
  async files(folder) {
    const profiles = [folder, ...(await readdir(folder, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map(({ name }) => join(folder, name))]
    const files = (await Promise.all(profiles.map((profile) => taskFiles(join(profile, SESSIONS))))).flat()
    if (files.length === 0) throw new Error(`no ${SESSIONS}/*/*/${TASKS} in ${folder} or one folder below it`)
    return files.sort()
  },
  async read(_folder, files) {
    const reading: Reading = { jobs: [], leftOut: [] }
    for (const path of files) {
      const prefix = prefixOf(path)
      for (const task of (await readShape(path, tasksFile, JSON.parse)).scheduledTasks) {
        const originalId = prefix + task.id
        const name = displayName(task.displayName ?? task.id, task.id)
        if (task.cronExpression !== undefined) {
          try {
            parseCron(task.cronExpression)
          } catch {
            reading.leftOut.push({ originalId, name, why: `cronthing cannot read its schedule ${task.cronExpression}` })
            continue
          }
          reading.jobs.push({ originalId, name, enabled: task.enabled, schedule: { cron: task.cronExpression } })
        } else if (task.fireAt !== undefined) {
          const next = task.enabled ? new Date(task.fireAt).toISOString() : null
          reading.jobs.push({ originalId, name, enabled: task.enabled, schedule: { next } })
        } else {
          reading.leftOut.push({ originalId, name, why: 'it has no schedule and is started only by hand' })
        }
      }
    }
    return reading
  },
  async full(_folder, files, originalId) {
    for (const path of files) {
      const prefix = prefixOf(path)
      if (!originalId.startsWith(prefix)) continue
      const task = (await readShape(path, fullTasksFile, JSON.parse)).scheduledTasks.find(
        ({ id }) => prefix + id === originalId,
      )
      if (!task) continue
      const skill = await readFile(localPath(task.filePath), 'utf8')
      return {
        prompt: skill.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim(),
        ...(task.cwd ? { cwd: localPath(task.cwd) } : {}),
        adapter: 'claude-code',
        schedule: task.cronExpression ?? (task.fireAt === undefined ? 'by hand' : `once at ${new Date(task.fireAt).toISOString()}`),
        leftBehind: [
          ...(task.permissionMode ? [`the permission mode ${task.permissionMode}`] : []),
          'a model or effort chosen in the app',
          'its notifications in the app',
        ],
      }
    }
  },
}
