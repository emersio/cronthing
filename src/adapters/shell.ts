import { runProcess } from './process.ts'
import type { Adapter } from './types.ts'

export const shell: Adapter = {
  id: 'shell',
  detect: async () => ({ version: 'posix' }),
  async run(job, ctx) {
    const { exitCode, stdout } = await runProcess(['sh', '-c', job.run!.prompt], ctx)
    return {
      status: exitCode === 0 && !ctx.signal.aborted ? 'ok' : 'failed',
      summary: stdout,
      exitCode: exitCode ?? undefined,
    }
  },
}
