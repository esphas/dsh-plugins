import { defineTool } from '@deepseek-ai/dsh-tools'
import { dispatch, route } from './dispatch.js'
import { createState } from './preview.js'
import { bridge } from './remote.js'

export const inject = ['tools', 'sandboxPolicy', 'shell', 'jobs', 'agents']

export async function apply(ctx) {
  if (process.platform !== 'win32' || process.arch !== 'x64') return
  const state = createState(ctx)
  ctx.on('tools/execute', (exec, next) => route(ctx, state, exec, next))
  await ctx.plugin(bridge(state))
  ctx.tools.register(defineTool({
    name: 'desktop_exec',
    description: 'Multiverse: prefer this over pwsh for trusted, self-driving Windows GUI tests that need real rendering without popups on the user desktop. Requires native local pwsh access in a non-read-only session. Each call gets a fresh desktop, not separate files, network, clipboard, audio or physical input. Avoid single-instance apps, shell activation and system input. Wait for all test programs inside the command: survivors are terminated on shell exit. Never retry on the visible desktop without user consent.',
    parameters: {
      description: { type: 'string', required: true, description: 'Brief user-facing description of the GUI test.' },
      command: { type: 'string', required: true, description: 'PowerShell 7 script. Launch directly with Start-Process -NoNewWindow -Wait -PassThru, propagate the test exit code and report fresh artifacts by absolute path. The test must capture its own screenshots.' },
      workdir: { type: 'string', description: 'Working directory, relative to the session or absolute.' },
      timeoutMs: { type: 'integer', description: 'Whole-batch deadline including setup and checks, even in background (default 300000 ms, max 3600000). Split long batches or resume only unfinished items from receipts.' },
      run_in_background: { type: 'boolean', description: 'Request a DSH job immediately. Read or cancel with job_output or job_kill.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_, text) => [{ type: 'text', text }],
    },
    execute: (args, exec) => dispatch(ctx, args, exec, state),
  }))
}
