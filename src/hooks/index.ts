/**
 * Agent hook adapters for Claude Code and Codex CLI (PreToolUse on the shell
 * tool). `ci-brake hook claude-code|codex` reads the hook payload on stdin,
 * recognizes CI-spending commands, asks the shared pipeline for a decision
 * and answers in the agent's protocol (see protocol.ts).
 *
 * Exit codes are only ever 0 (no opinion) or 2 (deny). Anything that goes
 * wrong while checking a CI command denies it: fail closed.
 */
import { resolve } from 'node:path';

import { ConfigError } from '../config.js';
import { NetworkError, GitHubFailure } from '../github/http.js';
import { FactsError, REPOSITORY_RE, UsageError, decide, obtainConfig, obtainFacts, worstDecision, type RunDeps } from '../run.js';
import { SubprocessError } from '../subprocess.js';
import type { Decision, Intent, ReasonCode, Report, Request } from '../types.js';
import { classifyCommand } from './classify.js';
import {
  EXIT_DENY,
  EXIT_NO_OPINION,
  SHELL_TOOLS,
  denyOutput,
  formatErrorReason,
  formatReportReason,
  formatUncertainReason,
  parseHookInput,
  systemMessageFor,
  type HookAgent,
  type HookDenyCode,
} from './protocol.js';

export type { HookAgent } from './protocol.js';
export { HOOK_AGENTS, EXIT_DENY, EXIT_NO_OPINION } from './protocol.js';
export { classifyCommand, type Classification } from './classify.js';

export interface HookIO {
  stdin: string;
  stdout: (s: string) => void;
  stderr: (s: string) => void;
}

export interface HookOptions {
  configPath?: string;
  fromDefaultBranch: boolean;
  /** `owner/name` to read the default-branch policy from (else GITHUB_REPOSITORY). */
  repository?: string;
  factsPath?: string;
  /** The repository root; relative paths resolve against it. */
  root?: string;
  timeoutMs: number;
}

export const DEFAULT_HOOK_TIMEOUT_MS = 20_000;

/** Codes a `CI_BRAKE_INTENT=recover` declaration may lift: a red, unvalidated or running default branch. */
export const RECOVERABLE_CODES: ReadonlySet<string> = new Set(['main.failed', 'main.unvalidated', 'main.in_progress']);

export interface EvaluateArgs {
  /**
   * The repository root: `--root`, else CLAUDE_PROJECT_DIR (Claude Code),
   * else the hook process's working directory. Never the agent's shell cwd.
   * Relative `--config` and `--facts` paths resolve against it.
   */
  root: string;
  options: HookOptions;
  intents: Intent[];
  env: Record<string, string | undefined>;
  now: Date;
  /** Aborted when the hook's own time limit runs out: ends pending git, gh and GitHub calls. */
  signal?: AbortSignal;
}

export interface HookDeps {
  env: Record<string, string | undefined>;
  /** The hook process's working directory (the last choice for the root). */
  processCwd: () => string;
  now: () => Date;
  /** Pipeline dependencies (file system, git, GitHub, policy). */
  run: Partial<RunDeps>;
  /** Loads policy and facts once and evaluates every intent. */
  evaluateIntents: (args: EvaluateArgs, run: Partial<RunDeps>) => Promise<Report[]>;
}

const defaultHookDeps: HookDeps = {
  env: process.env,
  processCwd: () => process.cwd(),
  now: () => new Date(),
  run: {},
  evaluateIntents: defaultEvaluateIntents,
};

export async function defaultEvaluateIntents(args: EvaluateArgs, run: Partial<RunDeps>): Promise<Report[]> {
  const { root, options, env, now, signal } = args;
  const loaded = await obtainConfig(
    {
      cwd: root,
      root,
      env,
      fromDefaultBranch: options.fromDefaultBranch,
      ...(options.configPath ? { configPath: options.configPath } : {}),
      ...(options.repository ? { repository: options.repository } : {}),
      ...(signal ? { signal } : {}),
    },
    run,
  );
  const { facts, sha256 } = await obtainFacts(
    {
      config: loaded.config,
      cwd: root,
      env,
      now,
      ...(options.factsPath ? { factsPath: options.factsPath } : {}),
      ...(signal ? { signal } : {}),
    },
    run,
  );
  // A hook cannot supply estimates: they come from the policy's `estimates`.
  const requests: Request[] = args.intents.map((intent) => ({ intent }));
  return decide({ config: loaded.config, configSource: loaded.source, facts, factsSha256: sha256, requests, now }, run);
}

/** Parses the adapter's own flags. Throws UsageError. */
export function parseHookArgs(argv: string[]): HookOptions {
  const out: HookOptions = { fromDefaultBranch: false, timeoutMs: DEFAULT_HOOK_TIMEOUT_MS };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    const value = (): string => {
      const v = eq > 0 ? arg.slice(eq + 1) : argv[++i];
      if (v === undefined || v === '') throw new UsageError(`${flag} needs a value`);
      return v;
    };
    if (flag === '--config') out.configPath = value();
    else if (flag === '--facts') out.factsPath = value();
    else if (flag === '--root') out.root = value();
    else if (flag === '--repository') {
      const v = value();
      if (!REPOSITORY_RE.test(v)) throw new UsageError(`--repository must be owner/name, not "${v}"`);
      out.repository = v;
    } else if (flag === '--config-from') {
      const v = value();
      if (v !== 'default-branch') throw new UsageError(`--config-from accepts only "default-branch", not "${v}"`);
      out.fromDefaultBranch = true;
    } else if (flag === '--timeout-ms') {
      const v = value();
      const n = Number(v);
      if (!/^\d+$/.test(v) || n < 1 || n > 600_000) {
        throw new UsageError(`--timeout-ms must be a whole number of milliseconds (1-600000), not "${v}"`);
      }
      out.timeoutMs = n;
    } else throw new UsageError(`unknown hook option "${arg}"`);
  }
  if (out.repository !== undefined && !out.fromDefaultBranch) {
    throw new UsageError('--repository only applies with --config-from default-branch');
  }
  return out;
}

/** Where relative paths resolve: `--root`, then CLAUDE_PROJECT_DIR (Claude Code only), then the hook process's cwd. */
export function hookRoot(agent: HookAgent, options: HookOptions, env: Record<string, string | undefined>, processCwd: string): string {
  if (options.root) return resolve(processCwd, options.root);
  const project = agent === 'claude-code' ? env.CLAUDE_PROJECT_DIR?.trim() : undefined;
  if (project) return resolve(processCwd, project);
  return processCwd;
}

class HookTimeout extends Error {}

/** Returns the process exit code required by the agent's hook protocol: 0 or 2, nothing else. */
export async function runHook(agent: HookAgent, argv: string[], io: HookIO, deps?: Partial<HookDeps>): Promise<number> {
  const d: HookDeps = { ...defaultHookDeps, ...deps };
  try {
    return await runHookInner(agent, argv, io, d);
  } catch (err) {
    // Not expected; still never exit with anything but 0 or 2.
    debugError(d.env, io, err);
    return deny(agent, io, formatErrorReason('unknown', 'hook.error', unexpected(err)), ['hook.error'], []);
  }
}

async function runHookInner(agent: HookAgent, argv: string[], io: HookIO, d: HookDeps): Promise<number> {
  const input = parseHookInput(io.stdin);
  if (!input || input.toolName === null) return invalidInput(agent, io);
  if (input.hookEventName !== null && input.hookEventName !== 'PreToolUse') {
    io.stderr(`ci-brake: registered for ${input.hookEventName}; it only acts on PreToolUse\n`);
    return EXIT_NO_OPINION;
  }
  if (!SHELL_TOOLS.has(input.toolName)) return EXIT_NO_OPINION;
  // A shell tool whose command cannot be read may still run one: fail closed.
  if (input.command === null) {
    if (input.noShellCommand) return EXIT_NO_OPINION; // Monitor watching a WebSocket runs no shell
    return invalidInput(agent, io);
  }

  // Fast path: most shell commands are not CI actions. No policy, no GitHub.
  const c = classifyCommand(input.command);
  const spending = c.intents.filter((i) => i !== 'cancel'); // cancelling reduces spend: never blocked
  if (!c.uncertain && spending.length === 0) return EXIT_NO_OPINION;

  if (c.uncertain) {
    const details = c.matched.filter((m) => m.startsWith('uncertain:')).map((m) => m.slice('uncertain:'.length).trim());
    return deny(agent, io, formatUncertainReason(details), ['classify.uncertain'], []);
  }

  // A recover declaration is evaluated next to the declared intent; see chooseReports.
  const plain: Intent[] = spending.filter((i) => i !== 'recover');
  const declared = c.declared.filter((i) => !plain.includes(i));
  const evaluated = [...new Set<Intent>([...plain, ...declared, ...(spending.includes('recover') ? (['recover'] as Intent[]) : [])])];

  const first = spending[0]!;
  let options: HookOptions;
  try {
    options = parseHookArgs(argv);
  } catch (err) {
    const message = `${err instanceof Error ? err.message : String(err)} (fix the hook command in the agent settings)`;
    return deny(agent, io, formatErrorReason(first, 'hook.usage', message), ['hook.usage'], spending);
  }

  const now = d.now();
  let timer: NodeJS.Timeout | undefined;
  const controller = new AbortController();
  let reports: Report[];
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new HookTimeout());
        controller.abort();
      }, options.timeoutMs);
    });
    const work = (async () => {
      const root = hookRoot(agent, options, d.env, d.processCwd());
      return d.evaluateIntents({ root, options, intents: evaluated, env: d.env, now, signal: controller.signal }, d.run);
    })();
    reports = await Promise.race([work, timeout]);
  } catch (err) {
    const [code, message] = errorCode(err, options.timeoutMs);
    if (code === 'hook.error') debugError(d.env, io, err);
    return deny(agent, io, formatErrorReason(first, code, message), [code], spending);
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort(); // nothing may outlive the decision
  }
  reports = chooseReports(reports, declared);
  if (reports.length === 0) {
    return deny(agent, io, formatErrorReason(first, 'hook.error', 'no decision was produced'), ['hook.error'], spending);
  }

  const real = worstDecision(reports.map((r) => r.decision));
  const simulate = simulated(d.env);
  const decision = worstDecision(simulate ? [real, simulate] : [real]);
  if (decision === 'proceed') return EXIT_NO_OPINION;
  const forced = simulate !== null && decision !== real;
  const codes = [...new Set(reports.flatMap((r) => r.reasons.map((f) => f.code)))];
  return deny(
    agent,
    io,
    formatReportReason(reports, decision, forced),
    forced ? ['simulated', ...codes] : codes,
    spending,
    decision,
  );
}

/**
 * The reports that decide. Without a recover declaration, all of them. For
 * an intent declared recover (and not also used undeclared), the recover
 * report replaces the intent's own only when every reason blocking the
 * intent is one recovery exists for (RECOVERABLE_CODES): a red, unvalidated
 * or running default branch. A green branch, a budget or a slot limit is
 * never loosened by the declaration.
 */
export function chooseReports(reports: Report[], declared: readonly Intent[]): Report[] {
  if (declared.length === 0) return reports;
  const recover = reports.find((r) => r.intent === 'recover');
  const out: Report[] = [];
  for (const r of reports) {
    if (r.intent === 'recover') continue;
    const lift =
      declared.includes(r.intent) &&
      recover !== undefined &&
      r.decision !== 'proceed' &&
      r.reasons.length > 0 &&
      r.reasons.every((f) => RECOVERABLE_CODES.has(f.code));
    const chosen = lift ? recover : r;
    if (!out.includes(chosen)) out.push(chosen);
  }
  return out;
}

function invalidInput(agent: HookAgent, io: HookIO): number {
  return deny(
    agent,
    io,
    formatErrorReason('unknown', 'hook.input_invalid', 'ci-brake could not read the hook input; check agent and ci-brake versions.'),
    ['hook.input_invalid'],
    [],
  );
}

/** `CI_BRAKE_SIMULATE=wait|pause` forces at least that decision (doctor self-test, demos). It can only tighten; other values are ignored. */
function simulated(env: Record<string, string | undefined>): Exclude<Decision, 'proceed'> | null {
  const v = env.CI_BRAKE_SIMULATE;
  return v === 'wait' || v === 'pause' ? v : null;
}

function errorCode(err: unknown, timeoutMs: number): [HookDenyCode, string] {
  if (err instanceof HookTimeout) {
    return ['hook.timeout', `ci-brake did not reach a decision within ${timeoutMs} ms (GitHub slow or unreachable?).`];
  }
  if (err instanceof ConfigError) {
    const detail = err.errors.slice(0, 3).join('; ');
    const more = err.errors.length > 3 ? ` (+${err.errors.length - 3} more)` : '';
    return ['config.invalid', `${err.message}${detail ? `: ${detail}${more}` : ''}`];
  }
  if (err instanceof FactsError) {
    const detail = err.errors.slice(0, 3).join('; ');
    return ['facts.invalid', `${err.message}${detail ? `: ${detail}` : ''}`];
  }
  if (err instanceof UsageError) return ['hook.usage', err.message];
  // Our own messages are safe to show; they never carry a credential or request data.
  if (err instanceof GitHubFailure || err instanceof NetworkError || err instanceof SubprocessError) return ['hook.error', err.message];
  return ['hook.error', unexpected(err)];
}

/**
 * The text shown for an error ci-brake did not expect: its name only, never
 * its message, which could quote anything (a token, a path, source text).
 */
export function unexpected(err: unknown): string {
  const raw = err instanceof Error ? err.name : typeof err;
  const name = /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(raw) ? raw : 'Error';
  return `unexpected internal error (${name}); rerun it by hand with CI_BRAKE_DEBUG=1 to print the details to stderr`;
}

/** With CI_BRAKE_DEBUG=1, the full error and stack go to stderr (only there). They may contain sensitive data. */
export function debugError(env: Record<string, string | undefined>, io: { stderr: (s: string) => void }, err: unknown): void {
  if (env.CI_BRAKE_DEBUG !== '1') return;
  const text = err instanceof Error ? (err.stack ?? `${err.name}: ${err.message}`) : String(err);
  try {
    io.stderr(`ci-brake debug (may contain sensitive data): ${text}\n`);
  } catch {
    // stderr gone
  }
}

/** What the user-facing system message lists: the deny codes, with `simulated` first for a CI_BRAKE_SIMULATE deny. */
type ShownCode = HookDenyCode | ReasonCode | 'simulated';

function deny(
  agent: HookAgent,
  io: HookIO,
  reason: string,
  codes: readonly ShownCode[],
  intents: Intent[],
  decision: Exclude<Decision, 'proceed'> = 'pause',
): number {
  const out = denyOutput(agent, reason, systemMessageFor(decision, intents, codes));
  try {
    io.stdout(out.stdout);
  } catch {
    // stdout gone: stderr plus exit 2 still blocks in both agents.
  }
  try {
    io.stderr(out.stderr);
  } catch {
    // Exit 2 alone still blocks in Claude Code.
  }
  return EXIT_DENY;
}
