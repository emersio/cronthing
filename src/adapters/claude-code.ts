import type { RunBlock } from '../spec.ts'
import { detectVersion, runJsonLines } from './process.ts'
import type { Adapter } from './types.ts'

interface AssistantEvent {
  type: 'assistant'
  parent_tool_use_id: string | null
  message: { model: string; content: { type: string; text?: string; name?: string }[] }
}

interface ResultEvent {
  type: 'result'
  subtype: string
  is_error: boolean
  result?: string
  errors?: string[]
}

const ACCESS: Record<RunBlock['access'], string[]> = {
  'read-only': [
    '--restricted',
    '--safe-mode',
    '--permission-mode', 'dontAsk',
    '--tools', 'Read,Glob,Grep',
    '--strict-mcp-config',
    '--disallowedTools', 'mcp__*',
    '--disable-slash-commands',
  ],
  workspace: ['--permission-mode', 'acceptEdits', '--permission-prompts', 'none'],
  full: ['--permission-mode', 'bypassPermissions', '--permission-prompts', 'none'],
}

export const claudeCode: Adapter = {
  id: 'claude-code',
  detect: () => detectVersion('claude'),
  async run(job, ctx) {
    const { prompt, access } = job.run!
    let model: string | undefined
    let final: ResultEvent | undefined
    const exitCode = await runJsonLines<AssistantEvent | ResultEvent>(
      ['claude', '-p', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', ...ACCESS[access]],
      ctx,
      prompt,
      (event) => {
        if (event.type === 'result') final = event
        if (event.type !== 'assistant') return
        for (const { type, text, name } of event.message.content) {
          if (type === 'text') ctx.log(`${text}\n`)
          if (type === 'tool_use') ctx.log(`[${name}]\n`)
        }
        if (!event.parent_tool_use_id && event.message.model !== '<synthetic>') model = event.message.model
      },
    )
    const succeeded = final?.subtype === 'success' && !final.is_error
    return {
      status: succeeded && exitCode === 0 && !ctx.signal.aborted ? 'ok' : 'failed',
      summary: (final?.result ?? final?.errors?.join('\n') ?? 'claude ended without a result').slice(0, 2000),
      exitCode: exitCode ?? undefined,
      model,
    }
  },
}
