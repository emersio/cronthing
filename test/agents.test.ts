import assert from 'node:assert/strict'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { claudeCode } from '../src/adapters/claude-code.ts'
import { codex } from '../src/adapters/codex.ts'
import { adapters, detectAdapters } from '../src/adapters/index.ts'
import { detectVersion } from '../src/adapters/process.ts'
import type { Adapter, RunContext } from '../src/adapters/types.ts'
import { alive, shellJob, tempDir, until } from './helpers.ts'

const PROMPT = '--version /config\nsecond line'
const COMMANDS = { 'claude-code': 'claude', codex: 'codex' } as Record<string, string>

function install(command: string, script: string): string {
  const dir = tempDir()
  writeFileSync(join(dir, command), `#!/bin/sh\ncd "$(dirname "$0")"\n${script}\n`)
  chmodSync(join(dir, command), 0o755)
  return dir
}

async function onPath<T>(dir: string, action: () => Promise<T>): Promise<T> {
  const path = process.env.PATH
  process.env.PATH = `${dir}:/usr/bin:/bin`
  try {
    return await action()
  } finally {
    process.env.PATH = path
  }
}

function start(adapter: Adapter, access: string, prompt: string, signal = new AbortController().signal) {
  const logged: string[] = []
  const ctx: RunContext = {
    occurrence: '2026-01-01T00:00:00.000Z',
    attempt: 1,
    cwd: tempDir(),
    env: {},
    signal,
    log: (chunk) => void logged.push(chunk),
  }
  return { logged, running: adapter.run(shellJob('job', { adapter: adapter.id, prompt, access }), ctx) }
}

async function replay(adapter: Adapter, output: string, { code = 0, access = 'read-only', stderr = '' } = {}) {
  const dir = install(
    COMMANDS[adapter.id]!,
    `printf '%s\\n' "$@" > args; cat > stdin; cat stdout; cat stderr >&2; exit ${code}`,
  )
  writeFileSync(join(dir, 'stdout'), output)
  writeFileSync(join(dir, 'stderr'), stderr)
  return onPath(dir, async () => {
    const { logged, running } = start(adapter, access, PROMPT)
    const result = await running
    return {
      result,
      log: logged.join(''),
      args: readFileSync(join(dir, 'args'), 'utf8').trimEnd().split('\n'),
      stdin: readFileSync(join(dir, 'stdin'), 'utf8'),
    }
  })
}

const lines = (...events: unknown[]) => events.map((event) => `${JSON.stringify(event)}\n`).join('')

const claudeSays = (content: unknown[], model = 'claude-haiku-5-5', parent: string | null = null) => ({
  type: 'assistant',
  message: { model, role: 'assistant', type: 'message', content },
  parent_tool_use_id: parent,
})
const claudeInit = { type: 'system', subtype: 'init', tools: ['Glob', 'Grep', 'Read'], model: 'claude-opus-5-5' }
const claudeResult = { type: 'result', subtype: 'success', is_error: false, num_turns: 2, result: 'It says €5.' }
const CLAUDE_OK = lines(
  claudeInit,
  claudeSays([{ type: 'thinking', thinking: 'hidden' }]),
  claudeSays([{ type: 'text', text: 'I will read it.' }]),
  claudeSays([{ type: 'tool_use', name: 'Read', input: { file_path: 'notes.txt' } }]),
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'raw' }] } },
  claudeSays([{ type: 'tool_use', name: 'Grep', input: {} }], 'claude-other', 'toolu_1'),
  claudeSays([{ type: 'text', text: 'It says €5.' }]),
  claudeResult,
)

const CODEX_OK = lines(
  { type: 'thread.started', thread_id: 'thread' },
  { type: 'turn.started' },
  { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'I will look.' } },
  { type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: 'bash -lc ls', status: 'in_progress' } },
  { type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: 'bash -lc ls', status: 'completed' } },
  { type: 'item.started', item: { id: 'item_2', type: 'mcp_tool_call', server: 'docs', tool: 'search', status: 'in_progress' } },
  { type: 'item.completed', item: { id: 'item_2', type: 'mcp_tool_call', server: 'docs', tool: 'search', status: 'completed' } },
  { type: 'item.completed', item: { id: 'item_3', type: 'web_search', query: 'weather' } },
  { type: 'item.completed', item: { id: 'item_4', type: 'file_change', changes: [{ path: 'a.txt', kind: 'add' }], status: 'completed' } },
  { type: 'item.completed', item: { id: 'item_5', type: 'file_change', changes: [{ path: 'b.txt', kind: 'add' }], status: 'failed' } },
  { type: 'item.completed', item: { id: 'item_6', type: 'agent_message', text: 'Repo contains docs.' } },
  { type: 'turn.completed', usage: { input_tokens: 24763, output_tokens: 122 } },
)

test('claude-code maps each access level to its flags and passes the prompt on stdin', async () => {
  const base = ['-p', '--output-format', 'stream-json', '--verbose', '--no-session-persistence']
  const expected = {
    'read-only': [
      '--restricted', '--safe-mode', '--permission-mode', 'dontAsk', '--tools', 'Read,Glob,Grep',
      '--strict-mcp-config', '--disallowedTools', 'mcp__*', '--disable-slash-commands',
    ],
    workspace: ['--permission-mode', 'acceptEdits', '--permission-prompts', 'none'],
    full: ['--permission-mode', 'bypassPermissions', '--permission-prompts', 'none'],
  }
  for (const [access, flags] of Object.entries(expected)) {
    const { args, stdin } = await replay(claudeCode, CLAUDE_OK, { access })
    assert.deepEqual(args, [...base, ...flags])
    assert.equal(stdin, PROMPT)
  }
})

test('codex maps each access level to its flags and passes the prompt on stdin', async () => {
  const base = ['exec', '--json', '--ephemeral', '--skip-git-repo-check']
  const expected = {
    'read-only': [
      '--sandbox', 'read-only', '--ignore-user-config', '--ignore-rules',
      '--disable', 'apps', '--disable', 'plugins', '--disable', 'hooks', '--disable', 'image_generation',
    ],
    workspace: ['--sandbox', 'workspace-write', '--config', 'approval_policy="never"'],
    full: ['--dangerously-bypass-approvals-and-sandbox'],
  }
  for (const [access, flags] of Object.entries(expected)) {
    const { args, stdin } = await replay(codex, CODEX_OK, { access })
    assert.deepEqual(args, [...base, ...flags, '-'])
    assert.equal(stdin, PROMPT)
  }
})

test('claude-code reports the final text and the model that answered, and logs text and tool names', async () => {
  const { result, log } = await replay(claudeCode, CLAUDE_OK)
  assert.deepEqual(result, { status: 'ok', summary: 'It says €5.', exitCode: 0, model: 'claude-haiku-5-5' })
  assert.equal(log, 'I will read it.\n[Read]\n[Grep]\nIt says €5.\n')
})

test('claude-code fails with the reason when it is not signed in', async () => {
  const reason = 'Not logged in · Please run /login'
  const output = lines(claudeInit, claudeSays([{ type: 'text', text: reason }], '<synthetic>'), {
    ...claudeResult,
    is_error: true,
    result: reason,
  })
  for (const code of [0, 1]) {
    const { result } = await replay(claudeCode, output, { code })
    assert.deepEqual(result, { status: 'failed', summary: reason, exitCode: code, model: undefined })
  }
})

test('claude-code fails with its errors, a missing result or an exit code', async () => {
  const turns = { type: 'result', subtype: 'error_max_turns', is_error: false, errors: ['Reached the turn limit', 'x'] }
  const limited = (await replay(claudeCode, lines(claudeInit, turns))).result
  assert.deepEqual([limited.status, limited.summary], ['failed', 'Reached the turn limit\nx'])
  const old = await replay(claudeCode, '', { code: 1, stderr: "error: unknown option '--restricted'\n" })
  assert.deepEqual([old.result.status, old.result.summary], ['failed', 'claude ended without a result'])
  assert.equal(old.log, "error: unknown option '--restricted'\n")
  assert.equal((await replay(claudeCode, lines(claudeInit))).result.status, 'failed')
  assert.equal((await replay(claudeCode, CLAUDE_OK, { code: 143 })).result.status, 'failed')
})

test('the last result of claude-code counts', async () => {
  const { result } = await replay(claudeCode, CLAUDE_OK + lines({ ...claudeResult, result: 'Later.' }))
  assert.equal(result.summary, 'Later.')
})

test('codex reports the final message and logs messages, commands and tools', async () => {
  const { result, log } = await replay(codex, CODEX_OK)
  assert.deepEqual(result, { status: 'ok', summary: 'Repo contains docs.', exitCode: 0 })
  assert.equal(
    log,
    'I will look.\n[command] bash -lc ls\n[docs.search]\n[web_search] weather\n[file_change] a.txt\n[file_change] b.txt (failed)\nRepo contains docs.\n',
  )
})

test('codex survives a reconnect but fails with the reason when its turn fails', async () => {
  const reconnecting = lines({ type: 'error', message: 'Reconnecting... 2/5' })
  const recovered = await replay(codex, reconnecting + CODEX_OK)
  assert.equal(recovered.result.status, 'ok')
  assert.match(recovered.log, /^Reconnecting\.\.\. 2\/5\n/)
  const message = 'workspace routing discovery unauthorized (401)'
  const failed = lines({ type: 'turn.started' }, { type: 'error', message }, { type: 'turn.failed', error: { message } })
  for (const code of [0, 1]) {
    const { result } = await replay(codex, failed, { code })
    assert.deepEqual(result, { status: 'failed', summary: message, exitCode: code })
  }
  const cut = await replay(codex, lines({ type: 'turn.started' }))
  assert.deepEqual(cut.result, { status: 'failed', summary: 'codex ended without a result', exitCode: 0 })
  assert.equal((await replay(codex, CODEX_OK, { code: 1 })).result.status, 'failed')
})

test('the summary is the first 2,000 characters of the final message', async () => {
  const text = 'a'.repeat(2000)
  const claude = await replay(claudeCode, lines({ ...claudeResult, result: `${text}tail` }))
  assert.equal(claude.result.summary, text)
  const message = { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: `${text}tail` } }
  const { result } = await replay(codex, lines(message, { type: 'turn.completed', usage: {} }))
  assert.equal(result.summary, text)
})

test('a line split across chunks and one without a newline are read, and other lines are logged as they are', async () => {
  const dir = install('claude', 'cat a; sleep 0.1; cat b')
  const output = `warning: {not json\n{"type":"assistant"}\nnull\n\n${CLAUDE_OK.trimEnd()}`
  const middle = output.indexOf('It says') + 3
  writeFileSync(join(dir, 'a'), output.slice(0, middle))
  writeFileSync(join(dir, 'b'), output.slice(middle))
  const { logged, running } = await onPath(dir, async () => start(claudeCode, 'read-only', PROMPT))
  assert.equal((await running).summary, 'It says €5.')
  assert.ok(logged.join('').startsWith('warning: {not json\n{"type":"assistant"}\nnull\nI will read it.\n'))
})

test('abort ends an agent run and kills the agent', async () => {
  for (const adapter of [claudeCode, codex]) {
    const dir = install(COMMANDS[adapter.id]!, 'echo $$ >&2; exec sleep 30')
    const controller = new AbortController()
    const { logged, running } = await onPath(dir, async () => start(adapter, 'read-only', PROMPT, controller.signal))
    const pid = await until(() => Number(logged.join('')))
    controller.abort()
    assert.equal((await running).status, 'failed')
    await until(async () => !(await alive(pid)), 1_000)
  }
})

test('detection reads the version and gives null when the agent is absent, failing or silent', async () => {
  const detected = async (dir: string) => (await onPath(dir, () => detectAdapters(adapters))).slice(1)
  assert.deepEqual(await detected(install('claude', '[ "$*" = --version ] && echo "2.1.319 (Claude Code)"')), [
    { id: 'claude-code', version: '2.1.319' },
  ])
  assert.deepEqual(await detected(install('codex', '[ "$*" = --version ] && echo "codex-cli 0.163.0"')), [
    { id: 'codex', version: '0.163.0' },
  ])
  assert.deepEqual(await detected(install('codex', 'echo "codex-cli 0.163.0"; exit 1')), [])
  assert.deepEqual(await detected(install('codex', 'echo hello')), [])
  const none = tempDir()
  assert.deepEqual(await onPath(none, () => detectAdapters(adapters)), [{ id: 'shell', version: 'posix' }])
})

test('detection kills an agent that hangs', async () => {
  const dir = install('claude', 'echo $$ > pid; exec sleep 30')
  assert.equal(await onPath(dir, () => detectVersion('claude', 300)), null)
  const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'))
  await until(async () => !(await alive(pid)), 1_000)
})

for (const adapter of [claudeCode, codex]) {
  test(`${adapter.id} answers a one-line prompt`, async (t) => {
    if (!(await adapter.detect())) return t.skip(`${COMMANDS[adapter.id]} is not installed or does not run`)
    const { logged, running } = start(adapter, 'read-only', 'Reply with the single word ready.', AbortSignal.timeout(120_000))
    const { status, summary } = await running
    const output = `${logged.join('')}${summary}`
    if (status === 'failed' && /log ?in|sign(ed)? ?in|authenticat|unauthorized/i.test(output)) {
      return t.skip(`${COMMANDS[adapter.id]} is not signed in`)
    }
    assert.equal(status, 'ok', output)
    assert.match(summary!, /ready/i)
  })
}
