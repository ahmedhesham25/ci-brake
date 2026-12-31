/**
 * The PreToolUse hook wire protocol shared by Claude Code and Codex CLI.
 *
 * Only two outputs are ever produced:
 *   - no opinion: exit 0, empty stdout (the agent's normal permission flow
 *     still applies; this is never an approval);
 *   - deny: a `permissionDecision: "deny"` JSON on stdout, the same reason on
 *     stderr (Codex reads stderr and ignores stdout on exit 2; it fails open
 *     when stderr is empty), and exit 2.
 * `allow`, `ask`, `defer`, `updatedInput` and `continue` are never printed:
 * `allow` grants permission the user never gave.
 */
import type { Decision, Finding, HookCode, Intent, ReasonCode, Report } from '../types.js';

export type HookAgent = 'claude-code' | 'codex';
export const HOOK_AGENTS: readonly HookAgent[] = ['claude-code', 'codex'];

/**
 * Tool names in hook input that run shell commands. Claude Code on Windows
 * also registers `PowerShell`; Claude Code's `Monitor` runs a shell command
 * (`tool_input.command`) in the same environment as Bash.
 */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(['Bash', 'PowerShell', 'Monitor']);

export const EXIT_NO_OPINION = 0;
export const EXIT_DENY = 2;

/** Hard cap on the reason text, in bytes. Both agents put it in the model's context. */
export const MAX_REASON_BYTES = 2000;
const MAX_REASON_LINES = 6;

export interface HookInput {
  hookEventName: string | null;
  toolName: string | null;
  /** The command text; null when it is missing or cannot be read (a shell tool then denies). */
  command: string | null;
  /** The tool input names no shell command on purpose: `Monitor` watching a WebSocket (`ws`, no `command`). */
  noShellCommand: boolean;
}

/** Parses hook stdin. Returns null when it is not a JSON object. */
export function parseHookInput(text: string): HookInput | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const toolInput =
    o.tool_input && typeof o.tool_input === 'object' && !Array.isArray(o.tool_input) ? (o.tool_input as Record<string, unknown>) : null;
  const toolName = typeof o.tool_name === 'string' ? o.tool_name : null;
  const hasCommand = toolInput !== null && Object.hasOwn(toolInput, 'command');
  return {
    hookEventName: typeof o.hook_event_name === 'string' ? o.hook_event_name : null,
    toolName,
    command: hasCommand ? commandText(toolInput.command) : null,
    noShellCommand:
      toolName === 'Monitor' && toolInput !== null && !hasCommand && toolInput.ws !== null && typeof toolInput.ws === 'object',
  };
}

/** The command as one string. Older Codex builds sent an argv array: quote and join it. */
function commandText(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string')) {
    return (v as string[]).map(shellQuote).join(' ');
  }
  return null;
}

function shellQuote(s: string): string {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

export interface DenyOutput {
  stdout: string;
  stderr: string;
  exitCode: typeof EXIT_DENY;
}

/** The deny bytes for `agent`. Claude Code also gets a short `systemMessage` for the user. */
export function denyOutput(agent: HookAgent, reason: string, systemMessage: string): DenyOutput {
  const text = capBytes(reason, MAX_REASON_BYTES);
  const body: Record<string, unknown> = {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: text },
  };
  if (agent === 'claude-code') body.systemMessage = capBytes(systemMessage, 300);
  return { stdout: JSON.stringify(body), stderr: `${text}\n`, exitCode: EXIT_DENY };
}

/** `s` cut to at most `max` UTF-8 bytes, at a code point boundary (never half a surrogate pair or a UTF-8 sequence). */
export function capBytes(s: string, max: number): string {
  if (Buffer.byteLength(s, 'utf8') <= max) return s;
  const marker = '\n…(truncated)';
  const budget = max - Buffer.byteLength(marker, 'utf8');
  let out = '';
  let bytes = 0;
  for (const ch of s) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (bytes + n > budget) break;
    out += ch;
    bytes += n;
  }
  return out + marker;
}

// ---------------------------------------------------------------------------
// Reason text, written for the agent that has to act on it
// ---------------------------------------------------------------------------

const TAIL: Record<Exclude<Decision, 'proceed'>, string> = {
  wait: "Nothing is broken. Don't retry in a loop; continue local work or end your turn and retry later.",
  pause:
    "Stop. Don't work around this (no gh api, curl, scripts or the web UI). Report these reasons to the user; only the owner resumes it — fix the cause or, where the reason allows it, add an expiring exception to the policy.",
};

function hintFor(code: string, intent: Intent): string | null {
  switch (code) {
    case 'estimate.missing':
      return `estimate.missing: a hook cannot supply an estimate. The owner sets one in the policy: "estimates": { "${intent}": <minutes> }.`;
    case 'estimate.in_flight_missing':
      return 'estimate.in_flight_missing: the policy requires an in-flight estimate, which a hook cannot supply. An orchestrator calls `ci-brake check` with an in-flight estimate instead, or the owner turns off budget.requireInFlight.';
    case 'auth.insufficient':
    case 'collect.failed':
      return `${code}: run \`ci-brake doctor\` to see which GitHub read failed and which token permission is missing.`;
    case 'facts.stale':
      return 'facts.stale: the facts are too old. Refresh the facts file (`ci-brake facts --out <file>` in the trusted process that writes it), or drop --facts so ci-brake reads GitHub.';
    case 'facts.invalid':
      return 'facts.invalid: the facts file is malformed or incomplete; regenerate it with `ci-brake facts --out <file>`.';
    case 'main.failed':
    case 'main.unvalidated':
      return `${code}: if this command is the fix for the default branch, ask the user: the owner can authorize it as recovery (prefix the command with CI_BRAKE_INTENT=recover) or with an expiring exception. Don't add the prefix on your own.`;
    case 'config.invalid':
      return 'config.invalid: the owner fixes the policy file; run `ci-brake doctor` to list the errors.';
    default:
      return null;
  }
}

interface Line {
  intent: Intent;
  finding: Pick<Finding, 'code' | 'message' | 'severity'>;
}

/** The agent-facing reason for a wait or pause over one or more reports. */
export function formatReportReason(reports: Report[], decision: Exclude<Decision, 'proceed'>, simulated: boolean): string {
  const lines: Line[] = [];
  for (const r of reports) for (const f of r.reasons) lines.push({ intent: r.intent, finding: f });
  lines.sort((a, b) => rank(b.finding.severity) - rank(a.finding.severity));
  const out: string[] = [];
  if (simulated) {
    out.push(`ci-brake ${decision.toUpperCase()}: simulated by CI_BRAKE_SIMULATE=${decision} (a test of the hook; the real decision was ${worstOf(reports)}).`);
  }
  for (const l of lines.slice(0, MAX_REASON_LINES)) {
    out.push(`ci-brake ${upper(l.finding.severity)} (${l.intent}): ${l.finding.code} — ${oneLine(l.finding.message)}`);
  }
  if (lines.length > MAX_REASON_LINES) out.push(`+${lines.length - MAX_REASON_LINES} more`);
  out.push(TAIL[decision]);
  const seen = new Set<string>();
  for (const l of lines) {
    if (seen.has(l.finding.code)) continue;
    seen.add(l.finding.code);
    const h = hintFor(l.finding.code, l.intent);
    if (h) out.push(`Hint — ${h}`);
  }
  // An expired exception or ignore rule often explains why something pauses again.
  const notes = new Set<string>();
  for (const r of reports) {
    for (const n of r.notices) {
      if (n.code === 'exception.expired' || n.code === 'ignore_rule.expired') notes.add(`Note — ${n.code}: ${oneLine(n.message)}`);
    }
  }
  out.push(...[...notes].slice(0, 3));
  const ref = reports.find((r) => r.decision === decision) ?? reports[0];
  if (ref) out.push(`Decided ${ref.decidedAt}; valid until ${ref.expiresAt}.`);
  return out.join('\n');
}

/**
 * A code a hook denies with: a hook refusal code (HOOK_CODES), or `facts.invalid`
 * for an unusable facts file. A free-text code does not compile.
 */
export type HookDenyCode = HookCode | Extract<ReasonCode, 'facts.invalid'>;

/** The reason for a deny that has no report: bad input, policy or facts errors, timeouts. */
export function formatErrorReason(intent: Intent | 'unknown', code: HookDenyCode, message: string): string {
  const out = [`ci-brake PAUSE (${intent}): ${code} — ${oneLine(message)}`, TAIL.pause];
  const h = intent === 'unknown' ? null : hintFor(code, intent);
  if (h) out.push(`Hint — ${h}`);
  return out.join('\n');
}

/** The reason when the command could not be read but may reach GitHub. */
export function formatUncertainReason(details: string[]): string {
  const code: HookCode = 'classify.uncertain';
  return [
    `ci-brake PAUSE (unknown): ${code} — ci-brake could not read this command (${details.join('; ')}), and it may call GitHub.`,
    "Rewrite it as plain commands (balanced quotes, literal gh/git subcommands, no variables as subcommands) so ci-brake can check it. Don't hide the command from the check.",
  ].join('\n');
}

export function systemMessageFor(decision: Exclude<Decision, 'proceed'>, intents: readonly string[], codes: readonly string[]): string {
  const shown = codes.slice(0, 3).join(', ');
  const more = codes.length > 3 ? ` +${codes.length - 3}` : '';
  return `ci-brake ${decision}: blocked ${intents.join(', ') || 'a command'}${shown ? ` (${shown}${more})` : ''}`;
}

function rank(s: string): number {
  return s === 'pause' ? 2 : s === 'wait' ? 1 : 0;
}

function upper(s: string): string {
  return s.toUpperCase();
}

/**
 * One line, with C0/C1 controls, DEL, bidi/zero-width/invisible format
 * characters and Unicode tag characters removed: finding messages can quote GitHub-sourced strings (workflow
 * names, runner labels, error text) that reach the model.
 */
export function oneLine(s: string): string {
  return s
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function worstOf(reports: Report[]): Decision {
  return reports.some((r) => r.decision === 'pause') ? 'pause' : reports.some((r) => r.decision === 'wait') ? 'wait' : 'proceed';
}
