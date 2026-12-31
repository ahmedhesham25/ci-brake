#!/usr/bin/env node
/**
 * Minimal process entry for the hook adapter: `node dist/hooks/bin.js
 * claude-code|codex [options]`. The CLI's `hook` subcommand delegates to the
 * same runHook; this entry exists so the adapter can be tested end to end on
 * its own.
 */
import { HOOK_AGENTS, debugError, runHook, unexpected, type HookAgent } from './index.js';
import { denyOutput, formatErrorReason } from './protocol.js';
import { readStdinCapped } from './stdin.js';

/** Writes everything, then exits with `code` once stdout and stderr have drained. */
function finish(stdout: string, stderr: string, code: number): void {
  let pending = 2;
  const done = (): void => {
    if (--pending === 0) process.exit(code);
  };
  process.stdout.write(stdout, done);
  process.stderr.write(stderr, done);
}

async function main(): Promise<void> {
  const [agentArg, ...rest] = process.argv.slice(2);
  let out = '';
  let err = '';
  let code: number;
  try {
    if (!HOOK_AGENTS.includes(agentArg as HookAgent)) {
      // Unknown agent: still answer in the shared deny format, never exit 1.
      const d = denyOutput(
        'codex',
        formatErrorReason('unknown', 'hook.usage', `unknown agent "${agentArg ?? ''}": use claude-code or codex`),
        'ci-brake: hook misconfigured',
      );
      out = d.stdout;
      err = d.stderr;
      code = d.exitCode;
    } else {
      let stdin = '';
      try {
        stdin = await readStdinCapped(process.stdin);
      } catch {
        stdin = ''; // too large or unreadable: runHook denies it as hook.input_invalid
      }
      code = await runHook(agentArg as HookAgent, rest, {
        stdin,
        stdout: (s) => (out += s),
        stderr: (s) => (err += s),
      });
    }
  } catch (e) {
    debugError(process.env, { stderr: (s) => (err += s) }, e);
    const d = denyOutput('codex', formatErrorReason('unknown', 'hook.error', unexpected(e)), 'ci-brake: hook error');
    out = d.stdout;
    err += d.stderr;
    code = d.exitCode;
  }
  finish(out, err, code === 0 ? 0 : 2);
}

void main();
