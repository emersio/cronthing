import { spawn } from 'node:child_process'
import type { RunContext } from './types.ts'

export function runProcess(
  [command, ...args]: string[],
  ctx: Pick<RunContext, 'cwd' | 'env' | 'signal' | 'log'>,
  { stdin, onStdout = (chunk) => ctx.log(chunk) }: { stdin?: string; onStdout?: (chunk: string) => void } = {},
): Promise<{ exitCode: number | null; stdout: string }> {
  return new Promise((resolve) => {
    let stdout = ''
    if (ctx.signal.aborted) return resolve({ exitCode: null, stdout })
    const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith('CRONTHING_'))
    const child = spawn(command, args, {
      cwd: ctx.cwd,
      env: { ...Object.fromEntries(inherited), ...ctx.env },
      detached: true,
      stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    })
    const kill = () => {
      child.stdout!.destroy()
      child.stderr!.destroy()
      try {
        process.kill(-child.pid!, 'SIGKILL')
        process.kill(child.pid!, 'SIGKILL')
      } catch (error) {
        const { code, message } = error as NodeJS.ErrnoException
        if (code === 'ESRCH') return
        ctx.log(`the run could not be stopped: ${message}\n`)
        child.unref()
        resolve({ exitCode: null, stdout })
      }
    }
    if (child.pid !== undefined) ctx.signal.addEventListener('abort', kill, { once: true })
    child.on('error', (error) => ctx.log(`${error.message}\n`))
    child.stdin?.on('error', () => {})
    child.stdin?.end(stdin)
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
      if (stdout.length < 2000) stdout = (stdout + chunk).slice(0, 2000)
      onStdout(chunk)
    })
    child.stderr!.setEncoding('utf8').on('data', (chunk: string) => ctx.log(chunk))
    child.on('close', (code) => {
      ctx.signal.removeEventListener('abort', kill)
      resolve({ exitCode: child.pid === undefined ? null : code, stdout })
    })
  })
}

export async function runJsonLines<Event>(
  command: string[],
  ctx: RunContext,
  stdin: string,
  onEvent: (event: Event) => void,
): Promise<number | null> {
  let rest = ''
  const read = (line: string) => {
    if (!line.trim()) return
    try {
      onEvent(JSON.parse(line) as Event)
    } catch {
      ctx.log(`${line}\n`)
    }
  }
  const { exitCode } = await runProcess(command, ctx, {
    stdin,
    onStdout(chunk) {
      const lines = (rest + chunk).split('\n')
      rest = lines.pop()!
      lines.forEach(read)
    },
  })
  read(rest)
  return exitCode
}

export async function detectVersion(command: string, limitMs = 5_000): Promise<{ version: string } | null> {
  const { exitCode, stdout } = await runProcess([command, '--version'], {
    cwd: '/',
    env: {},
    signal: AbortSignal.timeout(limitMs),
    log: () => {},
  })
  const version = /\d+\.\d+\.\d+\S*/.exec(stdout)?.[0]
  return exitCode === 0 && version ? { version } : null
}
