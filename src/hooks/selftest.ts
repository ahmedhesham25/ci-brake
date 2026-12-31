/**
 * Hook checks for `ci-brake doctor`: find the ci-brake hook entries in the
 * project's agent settings, flag settings that weaken them, check agent
 * versions, and run each configured hook command once against a synthetic
 * `gh pr merge` with CI_BRAKE_SIMULATE=pause to prove it really blocks.
 */
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { DEFAULT_HOOK_TIMEOUT_MS } from './index.js';
import { HOOK_AGENTS, type HookAgent } from './protocol.js';

/** Minimum versions with `onFailure: "block"` on command hooks. */
export const MIN_AGENT_VERSIONS: Record<HookAgent, string> = {
  'claude-code': '2.1.295',
  codex: '0.173.0',
};

export interface HookEntry {
  agent: HookAgent;
  /** Settings file, relative to the repository root. */
  file: string;
  event: string;
  matcher: string | null;
  command: string;
  args: string[] | null;
  /** Seconds, as configured; null means the host default (600 s). */
  timeout: number | null;
  onFailure: string | null;
  /** Claude Code `if` filter, when present. */
  if: string | null;
  async: boolean;
}

export interface HookFinding {
  level: 'error' | 'warn' | 'info';
  file: string;
  message: string;
}

export interface HookInspection {
  entries: HookEntry[];
  findings: HookFinding[];
}

const SETTINGS: Array<{ agent: HookAgent; file: string }> = [
  { agent: 'claude-code', file: '.claude/settings.json' },
  { agent: 'claude-code', file: '.claude/settings.local.json' },
  { agent: 'codex', file: '.codex/hooks.json' },
];

/** `ci-brake hook`, `ci-brake.cmd" hook`, `ci-brake/dist/cli/bin.js hook`, … */
const CI_BRAKE_HOOK = /ci-brake(?:\.cmd|\.js|[\\/]dist[\\/]cli[\\/](?:bin|main)\.js)?["']?\s+hook\b/;

function isCiBrakeHook(command: string, args: string[] | null): boolean {
  return CI_BRAKE_HOOK.test([command, ...(args ?? [])].join(' '));
}

/** Whether a hook matcher selects `tool` (exact or `|`-list when plain, else an unanchored regex). */
export function matcherMatches(matcher: string | null, tool: string): boolean {
  if (matcher === null || matcher === '' || matcher === '*') return true;
  if (/^[A-Za-z0-9_|, -]+$/.test(matcher)) return matcher.split(/[|,]/).map((s) => s.trim()).includes(tool);
  try {
    return new RegExp(matcher).test(tool);
  } catch {
    return false;
  }
}

export function inspectHooks(
  root: string,
  read: (path: string) => string | null = readOrNull,
  platform: NodeJS.Platform = process.platform,
): HookInspection {
  const entries: HookEntry[] = [];
  const findings: HookFinding[] = [];
  for (const { agent, file } of SETTINGS) {
    const text = read(join(root, file));
    if (text === null) continue;
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      findings.push({ level: 'error', file, message: 'not valid JSON: the agent ignores every hook in it' });
      continue;
    }
    for (const e of entriesOf(json, agent, file)) {
      entries.push(e);
      findings.push(...checkEntry(e, platform));
    }
  }
  if (entries.length === 0) {
    findings.push({
      level: 'warn',
      file: '.claude/settings.json, .codex/hooks.json',
      message: 'no ci-brake hook is configured for Claude Code or Codex in this repository',
    });
  }
  if (entries.some((e) => e.agent === 'codex')) {
    findings.push({
      level: 'info',
      file: '.codex/hooks.json',
      message:
        'Codex runs a project hook only when the project is trusted and you have trusted this exact hook in /hooks; `codex exec` skips an untrusted hook silently (the command then runs unchecked). Re-trust after editing the hook.',
    });
  }
  return { entries, findings };
}

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function entriesOf(json: unknown, agent: HookAgent, file: string): HookEntry[] {
  const out: HookEntry[] = [];
  const hooks = (json as { hooks?: Record<string, unknown> } | null)?.hooks;
  if (!hooks || typeof hooks !== 'object') return out;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups as Array<Record<string, unknown>>) {
      const list = Array.isArray(g?.hooks) ? (g.hooks as Array<Record<string, unknown>>) : [];
      for (const h of list) {
        if (typeof h?.command !== 'string') continue;
        const args = Array.isArray(h.args) ? h.args.filter((a): a is string => typeof a === 'string') : null;
        if (!isCiBrakeHook(h.command, args)) continue;
        out.push({
          agent,
          file,
          event,
          matcher: typeof g.matcher === 'string' ? g.matcher : null,
          command: h.command,
          args,
          timeout: typeof h.timeout === 'number' ? h.timeout : null,
          onFailure: typeof h.onFailure === 'string' ? h.onFailure : null,
          if: typeof h.if === 'string' ? h.if : null,
          async: h.async === true,
        });
      }
    }
  }
  return out;
}

function checkEntry(e: HookEntry, platform: NodeJS.Platform): HookFinding[] {
  const f: HookFinding[] = [];
  const at = (level: HookFinding['level'], message: string): void => void f.push({ level, file: e.file, message });
  if (e.event !== 'PreToolUse') at('error', `registered for ${e.event}: ci-brake only acts on PreToolUse`);
  if (!matcherMatches(e.matcher, 'Bash')) at('error', `matcher ${JSON.stringify(e.matcher)} does not select the Bash tool, so the hook never runs for shell commands`);
  if (e.agent === 'claude-code' && platform === 'win32' && !matcherMatches(e.matcher, 'PowerShell')) {
    at('warn', 'matcher does not select PowerShell: on Windows without Git Bash, Claude Code has no Bash tool and the hook never runs');
  }
  if (e.agent === 'claude-code' && !matcherMatches(e.matcher, 'Monitor')) {
    at('warn', 'matcher does not select Monitor: Claude Code\'s Monitor tool runs shell commands the hook then never sees; add Monitor to the matcher');
  }
  if (e.onFailure !== 'block') {
    at('warn', 'onFailure is not "block": if ci-brake crashes, times out or is missing, the agent runs the command unchecked (fail open)');
  }
  const own = ownTimeoutMs(e);
  if (e.timeout === null) at('warn', 'no timeout: the host default is 600 s; set "timeout": 30');
  else if (e.timeout * 1000 <= own) {
    at('error', `timeout ${e.timeout} s is not above ci-brake's own limit (${own} ms): the host would kill it first; raise timeout or lower --timeout-ms`);
  }
  if (e.if !== null) at('warn', 'the "if" filter is bypassable (bash -c, absolute paths); remove it: ci-brake does its own matching');
  if (e.async) at('error', 'async hooks cannot block; remove "async"');
  if (/[\\/]dist[\\/]cli[\\/]main\.js/.test([e.command, ...(e.args ?? [])].join(' '))) {
    at('error', 'dist/cli/main.js is a library module and does nothing when run (the hook would exit 0); run dist/cli/bin.js or the ci-brake binary');
  }
  if (/\bnpx\b/.test(e.command) && !/\bnpx\s+(--no\b|--no-install\b)/.test(e.command)) {
    at('warn', 'npx without --no may download and run the latest ci-brake from the registry inside the hook; use the local binary or `npx --no ci-brake`');
  }
  return f;
}

function ownTimeoutMs(e: HookEntry): number {
  const m = /--timeout-ms[=\s]+["']?(\d+)/.exec([e.command, ...(e.args ?? [])].join(' '));
  return m ? Number(m[1]) : DEFAULT_HOOK_TIMEOUT_MS;
}

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------

export interface AgentVersion {
  agent: HookAgent;
  installed: boolean;
  version: string | null;
  minimum: string;
  /** null when not installed or the version could not be read. */
  ok: boolean | null;
}

const BINARIES: Record<HookAgent, string> = { 'claude-code': 'claude', codex: 'codex' };

export function checkAgentVersions(
  run: (bin: string) => string | null = runVersion,
): AgentVersion[] {
  return (Object.keys(BINARIES) as HookAgent[]).map((agent) => {
    const out = run(BINARIES[agent]);
    const minimum = MIN_AGENT_VERSIONS[agent];
    if (out === null) return { agent, installed: false, version: null, minimum, ok: null };
    const version = /(\d+\.\d+\.\d+)/.exec(out)?.[1] ?? null;
    return { agent, installed: true, version, minimum, ok: version === null ? null : compareVersions(version, minimum) >= 0 };
  });
}

function runVersion(bin: string): string | null {
  try {
    return execFileSync(bin, ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
      shell: process.platform === 'win32',
    });
  } catch {
    return null;
  }
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Self-test
// ---------------------------------------------------------------------------

export interface SelfTestResult {
  agent: HookAgent;
  command: string;
  pass: boolean;
  /** Not run: the configured command is not a plain ci-brake invocation (a warning, not a failure). */
  skipped?: boolean;
  /** Observed exit code; null when it did not exit (spawn failure, timeout, skipped). */
  exitCode: number | null;
  denyJson: boolean;
  stderrNonEmpty: boolean;
  /** The deny reason (first line), when there was one. */
  reason: string | null;
  /** Why it failed or was skipped. */
  problem: string | null;
}

export const NOT_PLAIN = 'not self-tested: not a plain ci-brake invocation';

/** A synthetic PreToolUse payload shaped like the agents' own. */
export function selfTestPayload(agent: HookAgent, root: string): string {
  const base = {
    session_id: 'ci-brake-selftest',
    transcript_path: '',
    cwd: root,
    hook_event_name: 'PreToolUse',
    permission_mode: 'default',
    model: 'ci-brake-selftest',
    tool_name: 'Bash',
    tool_input: { command: 'gh pr merge 1' },
    tool_use_id: 'ci-brake-selftest',
  };
  return JSON.stringify(agent === 'codex' ? { ...base, turn_id: 'ci-brake-selftest' } : base);
}

// ---------------------------------------------------------------------------
// What the self-test is willing to run
// ---------------------------------------------------------------------------

/** The two prefixes our examples use; nothing else that expands is accepted. */
const PREFIXES = ['${CLAUDE_PROJECT_DIR}', '$(git rev-parse --show-toplevel)'] as const;
const MARK = '\u0000';
/** A plain word: an optional `--flag=`, an optional allowed prefix (marked), then no shell syntax at all. */
const PLAIN = /^(--[A-Za-z][A-Za-z-]*=)?\u0000?[A-Za-z0-9_.,:@%+=/\\ -]*$/;
const PROGRAM = /(^|[\\/])ci-brake$|[\\/]ci-brake\.(cmd|exe)$/i;
const NODE_MAIN = /[\\/]ci-brake[\\/]dist[\\/]cli[\\/]bin\.js$/;

function mark(s: string, prefixes: readonly string[]): string {
  let out = s;
  for (const p of prefixes) out = out.split(p).join(MARK);
  return out;
}

/** Whole-word quoting only (`"…"`, `'…'` or bare); null otherwise. */
function words(text: string): string[] | null {
  const out: string[] = [];
  const re = /\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))/y;
  const t = text.trim();
  let i = 0;
  while (i < t.length) {
    re.lastIndex = i;
    const m = re.exec(t);
    if (!m) return null;
    i = re.lastIndex;
    if (i < t.length && !/\s/.test(t[i]!)) return null; // `a"b"`, `"a"b`
    out.push(m[1] ?? m[2] ?? m[3]!);
  }
  return out;
}

/**
 * Whether a configured hook is a plain `ci-brake hook <agent> [flags]`
 * invocation: a path to the ci-brake binary (optionally quoted, optionally
 * starting with `${CLAUDE_PROJECT_DIR}` or `$(git rev-parse
 * --show-toplevel)`), `npx --no ci-brake`, or `node <…>/ci-brake/dist/cli/bin.js`;
 * then `hook <agent>`, then simple flag arguments. No other shell syntax,
 * no newlines.
 */
export function isPlainCiBrakeInvocation(command: string, args: string[] | null): boolean {
  if ([command, ...(args ?? [])].some((x) => /[\r\n\u0000]/.test(x))) return false;
  // Exec form runs no shell, so only the substitution the agent itself performs is allowed there.
  const prefixes = args ? PREFIXES.slice(0, 1) : PREFIXES;
  const marked = [mark(command, prefixes), ...(args ?? []).map((a) => mark(a, prefixes))];
  if (marked.some((x) => /[;|&`$<>(){}\[\]!*?#~]/.test(x))) return false;
  const head = words(marked[0]!);
  if (!head) return false;
  const all = args ? [...head, ...marked.slice(1)] : head;
  if (args && (head.length > 2 || (head.length === 2 && head[0] !== 'node'))) return false;
  if (!all.every((w) => PLAIN.test(w))) return false;
  const atStartOnly = (w: string): boolean => !w.slice(1).includes(MARK);
  let rest: string[];
  if (all[0] === 'npx') {
    if (all[1] !== '--no' || all[2] !== 'ci-brake') return false;
    rest = all.slice(3);
  } else if (all[0] === 'node') {
    const main = all[1] ?? '';
    if (!NODE_MAIN.test(main) || !atStartOnly(main)) return false;
    rest = all.slice(2);
  } else {
    const program = all[0] ?? '';
    if (!PROGRAM.test(program) || !atStartOnly(program)) return false;
    rest = all.slice(1);
  }
  return rest[0] === 'hook' && HOOK_AGENTS.includes(rest[1] as HookAgent);
}

/**
 * The self-test's environment: PATH and HOME (plus SystemRoot, ComSpec and
 * PATHEXT on Windows), CI_BRAKE_SIMULATE=pause and CLAUDE_PROJECT_DIR. No
 * token variables and nothing else of the caller's: doctor is often run with
 * the billing token set, and the command comes from a file the agent can edit.
 */
export function selfTestEnv(source: Record<string, string | undefined>, root: string, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const keep = platform === 'win32' ? ['PATH', 'HOME', 'SystemRoot', 'ComSpec', 'PATHEXT'] : ['PATH', 'HOME'];
  const env: Record<string, string> = {};
  for (const want of keep) {
    // Windows names are case-insensitive (`Path`).
    const key = platform === 'win32' ? Object.keys(source).find((k) => k.toLowerCase() === want.toLowerCase() && source[k] !== undefined) : want;
    const v = key !== undefined ? source[key] : undefined;
    if (v !== undefined) env[want] = v;
  }
  env.CI_BRAKE_SIMULATE = 'pause';
  env.CLAUDE_PROJECT_DIR = root;
  return env;
}

export interface SelfTestOptions {
  /** Exec-form arguments (Claude Code `args`): spawn without a shell. */
  args?: string[] | null;
  timeoutMs?: number;
  /** The caller's environment; only the selfTestEnv allowlist reaches the command. */
  env?: Record<string, string | undefined>;
}

/**
 * Runs the configured hook command the way the agent would (shell form via
 * the system shell, exec form directly, `$CLAUDE_PROJECT_DIR` set), with
 * CI_BRAKE_SIMULATE=pause, and expects a block: exit 2, a parseable deny
 * JSON on stdout and a non-empty stderr. Only a plain ci-brake invocation is
 * run (isPlainCiBrakeInvocation), with a minimal environment (selfTestEnv);
 * anything else is skipped with a warning.
 */
export function selfTestHook(agent: HookAgent, command: string, root: string, opts: SelfTestOptions = {}): Promise<SelfTestResult> {
  const result = (r: Omit<SelfTestResult, 'agent' | 'command' | 'skipped'>, skipped = false): SelfTestResult => ({ agent, command, skipped, ...r });
  if (!isPlainCiBrakeInvocation(command, opts.args ?? null)) {
    return Promise.resolve(
      result({ pass: false, exitCode: null, denyJson: false, stderrNonEmpty: false, reason: null, problem: NOT_PLAIN }, true),
    );
  }
  const env = selfTestEnv(opts.env ?? process.env, root);
  const sub = (s: string): string => s.replaceAll('${CLAUDE_PROJECT_DIR}', root);
  const timeoutMs = opts.timeoutMs ?? 30_000;

  return new Promise((resolvePromise) => {
    let settled = false;
    const settle = (r: SelfTestResult): void => {
      if (settled) return;
      settled = true;
      resolvePromise(r);
    };
    const child = opts.args
      ? spawn(sub(command), opts.args.map(sub), { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] })
      : spawn(sub(command), { cwd: root, env, shell: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (b: Buffer) => (stdout += b.toString('utf8')));
    child.stderr.on('data', (b: Buffer) => (stderr += b.toString('utf8')));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      settle(result({ pass: false, exitCode: null, denyJson: false, stderrNonEmpty: false, reason: null, problem: `no answer within ${timeoutMs} ms` }));
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      settle(result({ pass: false, exitCode: null, denyJson: false, stderrNonEmpty: false, reason: null, problem: `could not start: ${err.message}` }));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const reason = denyReason(stdout);
      const denyJson = reason !== null;
      const stderrNonEmpty = stderr.trim().length > 0;
      const problems: string[] = [];
      if (code !== 2) problems.push(`exit code ${code} (expected 2: ${code === 0 ? 'the command would run' : 'the agent fails open unless onFailure is "block"'})`);
      if (!denyJson) problems.push('stdout is not a PreToolUse deny');
      if (!stderrNonEmpty) problems.push('stderr is empty (Codex fails open)');
      settle(
        result({
          pass: problems.length === 0,
          exitCode: code,
          denyJson,
          stderrNonEmpty,
          reason: reason?.split('\n')[0] ?? null,
          problem: problems.length ? problems.join('; ') : null,
        }),
      );
    });
    child.stdin.on('error', () => {});
    child.stdin.end(selfTestPayload(agent, root));
  });
}

function denyReason(stdout: string): string | null {
  try {
    const o = JSON.parse(stdout) as { hookSpecificOutput?: Record<string, unknown> };
    const h = o.hookSpecificOutput;
    if (h?.hookEventName === 'PreToolUse' && h.permissionDecision === 'deny' && typeof h.permissionDecisionReason === 'string') {
      return h.permissionDecisionReason;
    }
  } catch {
    // not JSON
  }
  return null;
}
