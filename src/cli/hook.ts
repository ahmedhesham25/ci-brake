/**
 * `hook <claude-code|codex> [options]`: the agent PreToolUse adapter, with
 * the real stdin. The hook protocol allows only exit 0 (no opinion) or 2
 * (deny), so even a bad agent name answers with a deny, never 64.
 */
import { HOOK_AGENTS, runHook, type HookAgent } from '../hooks/index.js';
import { denyOutput, formatErrorReason } from '../hooks/protocol.js';
import { type Ctx } from './context.js';

export async function cmdHook(ctx: Ctx, argv: string[]): Promise<number> {
  const [agent, ...rest] = argv;
  if (!HOOK_AGENTS.includes(agent as HookAgent)) {
    const d = denyOutput(
      'codex',
      formatErrorReason('unknown', 'hook.usage', `unknown agent "${agent ?? ''}": use ${HOOK_AGENTS.join(' or ')}`),
      'ci-brake: hook misconfigured',
    );
    ctx.io.stdout(d.stdout);
    ctx.io.stderr(d.stderr);
    return d.exitCode;
  }
  let stdin = '';
  try {
    stdin = ctx.io.stdin ? await ctx.io.stdin() : '';
  } catch {
    stdin = ''; // runHook denies unreadable input
  }
  const code = await runHook(
    agent as HookAgent,
    rest,
    { stdin, stdout: ctx.io.stdout, stderr: ctx.io.stderr },
    { env: ctx.io.env, processCwd: () => ctx.io.cwd, now: ctx.now, run: ctx.deps.run },
  );
  return code === 0 ? 0 : 2;
}
