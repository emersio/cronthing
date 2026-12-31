import type { RunBlock } from '../spec.ts'
import { detectVersion, runJsonLines } from './process.ts'
import type { Adapter } from './types.ts'

type Item =
  | { type: 'agent_message'; text: string }
  | { type: 'error'; message: string }
  | { type: 'command_execution'; command: string }
  | { type: 'mcp_tool_call'; server: string; tool: string }
  | { type: 'web_search'; query: string }
  | { type: 'file_change'; status: 'in_progress' | 'completed' | 'failed'; changes: { path: string }[] }

type CodexEvent =
  | { type: 'item.started' | 'item.completed'; item: Item }
  | { type: 'error'; message: string }
  | { type: 'turn.failed'; error: { message: string } }
  | { type: 'turn.completed' }

const ACCESS: Record<RunBlock['access'], string[]> = {
  'read-only': [
    '--sandbox', 'read-only',
    '--ignore-user-config',
    '--ignore-rules',
    '--disable', 'apps',
    '--disable', 'plugins',
    '--disable', 'hooks',
    '--disable', 'image_generation',
  ],
  workspace: ['--sandbox', 'workspace-write', '--config', 'approval_policy="never"'],
  full: ['--dangerously-bypass-approvals-and-sandbox'],
}

function started(item: Item): string | undefined {
  if (item.type === 'command_execution') return `[command] ${item.command}`
  if (item.type === 'mcp_tool_call') return `[${item.server}.${item.tool}]`
}

function completed(item: Item): string | undefined {
  if (item.type === 'agent_message') return item.text
  if (item.type === 'error') return item.message
  if (item.type === 'web_search') return `[web_search] ${item.query}`
  if (item.type === 'file_change') {
    const paths = item.changes.map(({ path }) => path).join(' ')
    return `[file_change] ${paths}${item.status === 'completed' ? '' : ` (${item.status})`}`
  }
}

export const codex: Adapter = {
  id: 'codex',
  detect: () => detectVersion('codex'),
  async run(job, ctx) {
    const { prompt, access } = job.run!
    let message: string | undefined
    let outcome: { status: 'ok' | 'failed'; summary?: string } = {
      status: 'failed',
      summary: 'codex ended without a result',
    }
    const exitCode = await runJsonLines<CodexEvent>(
      ['codex', 'exec', '--json', '--ephemeral', '--skip-git-repo-check', ...ACCESS[access], '-'],
      ctx,
      prompt,
      (event) => {
        if (event.type === 'turn.failed') outcome = { status: 'failed', summary: event.error.message }
        if (event.type === 'turn.completed') outcome = { status: 'ok', summary: message }
        if (event.type === 'error') ctx.log(`${event.message}\n`)
        if (event.type !== 'item.started' && event.type !== 'item.completed') return
        const line = event.type === 'item.started' ? started(event.item) : completed(event.item)
        if (line !== undefined) ctx.log(`${line}\n`)
        if (event.item.type === 'agent_message') message = event.item.text
      },
    )
    return {
      status: exitCode === 0 && !ctx.signal.aborted ? outcome.status : 'failed',
      summary: outcome.summary?.slice(0, 2000),
      exitCode: exitCode ?? undefined,
    }
  },
}
