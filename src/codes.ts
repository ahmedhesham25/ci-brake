/**
 * The stable vocabulary: intents, reason codes, which rules apply to which
 * intent, and exit codes. Consumers act on `severity` and `decision`; a code
 * is never renamed and its severity never changes within a major version.
 */
import type { HookCode, Intent, ReasonCode, RuleGroup, Severity } from './types.js';

/**
 * Freezes `value` and everything it holds. These tables decide what applies
 * to which intent, so a consumer's accidental `INTENTS.sort()` or
 * `APPLICABILITY.health.length = 0` must fail rather than change decisions.
 */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

export const INTENTS: readonly Intent[] = deepFreeze([
  'start',
  'open-pr',
  'open-draft-pr',
  'ready-pr',
  'push',
  'dispatch',
  'rerun',
  'merge',
  'release',
  'recover',
  'cancel',
] as const);

/** Intents that make GitHub Actions spend money. `cancel` is the only one that does not. */
export const SPENDING_INTENTS: readonly Intent[] = deepFreeze(INTENTS.filter((i) => i !== 'cancel'));

export interface CodeInfo {
  readonly severity: Severity;
  /** Rule group; notices have none. */
  readonly group: RuleGroup | null;
  /** Whether an owner exception may name it in `overrides`. */
  readonly overridable: boolean;
  readonly summary: string;
}

export const REASON_CODES: Readonly<Record<ReasonCode, CodeInfo>> = deepFreeze({
  'budget.allocation_reached': {
    severity: 'pause',
    group: 'budget',
    overridable: true,
    summary: 'Usage this period has reached the engineering allocation.',
  },
  'budget.early_pause': {
    severity: 'pause',
    group: 'budget',
    overridable: true,
    summary: 'Usage reached the early-pause amount before the configured day.',
  },
  'budget.estimate_exceeds_allocation': {
    severity: 'pause',
    group: 'budget',
    overridable: true,
    summary: 'The estimate plus in-flight work exceeds what is left of the allocation.',
  },
  'budget.cap_reached': {
    severity: 'pause',
    group: 'budget',
    overridable: false,
    summary: "The owner's period cap is used up.",
  },
  'budget.estimate_exceeds_cap': {
    severity: 'pause',
    group: 'budget',
    overridable: false,
    summary: "The estimate plus in-flight work exceeds what is left of the owner's period cap.",
  },
  'budget.billed_limit': {
    severity: 'pause',
    group: 'budget',
    overridable: false,
    summary: 'Actual billed Actions spend exceeded the configured limit.',
  },
  'runaway.daily': {
    severity: 'pause',
    group: 'runaway',
    overridable: true,
    summary: 'Usage today or yesterday is above the daily runaway limit.',
  },
  'failures.window': {
    severity: 'pause',
    group: 'failures',
    overridable: true,
    summary: 'More failed runs in the window than allowed.',
  },
  'failures.per_commit': {
    severity: 'pause',
    group: 'failures',
    overridable: true,
    summary: 'More failed runs on one commit than allowed.',
  },
  'failures.reruns': {
    severity: 'pause',
    group: 'failures',
    overridable: true,
    summary: 'A run was re-run more often than allowed.',
  },
  'main.failed': {
    severity: 'pause',
    group: 'health',
    overridable: true,
    summary: 'CI on the default branch tip did not succeed.',
  },
  'main.unvalidated': {
    severity: 'pause',
    group: 'health',
    overridable: true,
    summary: 'No CI run validates the default branch tip.',
  },
  'main.unknown': {
    severity: 'pause',
    group: 'health',
    overridable: false,
    summary: 'The default branch CI state could not be read.',
  },
  'main.in_progress': {
    severity: 'wait',
    group: 'health',
    overridable: true,
    summary: 'CI on the default branch tip is still running.',
  },
  'concurrency.slots_full': {
    severity: 'wait',
    group: 'concurrency',
    overridable: true,
    summary: 'All ready-PR slots are taken.',
  },
  'accounting.incomplete': {
    severity: 'pause',
    group: 'accounting',
    overridable: false,
    summary: "Usage data does not cover the whole period and no owner cap applies.",
  },
  'accounting.missing_days': {
    severity: 'pause',
    group: 'accounting',
    overridable: false,
    summary: 'Billable runs ran on days with no reported usage.',
  },
  'accounting.unavailable': {
    severity: 'pause',
    group: 'accounting',
    overridable: false,
    summary: 'Usage could not be read.',
  },
  'accounting.stale': {
    severity: 'pause',
    group: 'accounting',
    overridable: false,
    summary: 'No recent compute usage is reported although billable runs happened.',
  },
  'accounting.unsupported': {
    severity: 'pause',
    group: 'accounting',
    overridable: false,
    summary: 'The usage cannot be totalled in the configured unit.',
  },
  'accounting.contradictory': {
    severity: 'pause',
    group: 'accounting',
    overridable: false,
    summary: 'The usage data is internally inconsistent.',
  },
  'collect.failed': {
    severity: 'pause',
    group: 'accounting',
    overridable: false,
    summary: 'A GitHub read the decision needs failed.',
  },
  'collect.truncated': {
    severity: 'pause',
    group: 'accounting',
    overridable: false,
    summary: 'A GitHub listing hit an API limit, so a count is only a lower bound.',
  },
  'auth.insufficient': {
    severity: 'pause',
    group: 'accounting',
    overridable: false,
    summary: 'The credential cannot read data the decision needs.',
  },
  'facts.stale': {
    severity: 'pause',
    group: 'accounting',
    overridable: false,
    summary: 'The facts are older than the configured maximum age.',
  },
  'facts.invalid': {
    severity: 'pause',
    group: 'accounting',
    overridable: false,
    summary: 'The facts are malformed or lack a section the decision needs.',
  },
  'estimate.missing': {
    severity: 'pause',
    group: 'estimate',
    overridable: false,
    summary: 'A spending action needs an estimate and none was supplied or configured.',
  },
  'estimate.in_flight_missing': {
    severity: 'pause',
    group: 'estimate',
    overridable: false,
    summary: 'The policy requires an in-flight estimate and none was supplied.',
  },
  'rule.disabled': {
    severity: 'notice',
    group: null,
    overridable: false,
    summary: 'A rule is not configured, so it was not checked.',
  },
  'rule.unavailable': {
    severity: 'notice',
    group: null,
    overridable: false,
    summary: 'A rule cannot be checked in this accounting mode.',
  },
  'exception.applied': {
    severity: 'notice',
    group: null,
    overridable: false,
    summary: 'An owner exception changed the outcome of named rules.',
  },
  'exception.expired': {
    severity: 'notice',
    group: null,
    overridable: false,
    summary: 'An owner exception has expired and has no effect.',
  },
  'failures.ignored': {
    severity: 'notice',
    group: null,
    overridable: false,
    summary: 'Failed runs matched an ignore rule and were not counted.',
  },
  'ignore_rule.expired': {
    severity: 'notice',
    group: null,
    overridable: false,
    summary: 'A failure ignore rule has expired and has no effect.',
  },
  'accounting.estimated': {
    severity: 'notice',
    group: null,
    overridable: false,
    summary: 'Usage is estimated from workflow jobs, not read from billing.',
  },
  'accounting.experimental': {
    severity: 'notice',
    group: null,
    overridable: false,
    summary: 'Billing usage for this account type is not yet verified end to end; organization billing is the supported path.',
  },
  'accounting.no_usage_yet': {
    severity: 'notice',
    group: null,
    overridable: false,
    summary: 'No compute usage is reported yet and nothing billable ran recently.',
  },
  'estimate.in_flight_assumed_zero': {
    severity: 'notice',
    group: null,
    overridable: false,
    summary: 'No in-flight estimate was supplied; in-flight work was counted as zero.',
  },
  'config.untrusted': {
    severity: 'notice',
    group: null,
    overridable: false,
    summary: 'The configuration was read from the working tree, which the caller can edit.',
  },
  'intent.never_blocked': {
    severity: 'notice',
    group: null,
    overridable: false,
    summary: 'This intent reduces spend and is never blocked.',
  },
});

export interface HookCodeInfo {
  /** What made the hook deny. */
  readonly meaning: string;
  /** What clears it. */
  readonly remedy: string;
}

/**
 * The codes an agent hook denies with when it has no policy decision to give.
 * Every one is a pause: the command is denied (exit 2), and the code appears
 * in the reason text and on stderr as `ci-brake PAUSE (<intent>): <code> — …`.
 * Like reason codes, they are never renamed within a major version.
 * docs/decisions.md#hook-refusal-codes is checked against this table.
 */
export const HOOK_CODES: Readonly<Record<HookCode, HookCodeInfo>> = deepFreeze({
  'hook.usage': {
    meaning: 'The hook command is wrong: an unknown agent name or a bad adapter flag.',
    remedy: 'Fix the hook command in the agent settings. `ci-brake doctor` runs each configured hook command.',
  },
  'hook.input_invalid': {
    meaning: 'The hook payload could not be read: not a JSON object, larger than 1 MiB, no tool name, or a shell tool call without a readable `command`.',
    remedy: 'Use an agent version from the support matrix; `ci-brake doctor` runs a deny self-test.',
  },
  'hook.timeout': {
    meaning: 'No decision was reached within `--timeout-ms` (default 20000).',
    remedy: 'Check that GitHub is reachable and the token works (`ci-brake doctor`). Raise `--timeout-ms`, keeping it below the agent\'s hook timeout, or evaluate a facts file (`--facts`).',
  },
  'hook.error': {
    meaning: 'ci-brake failed while deciding: a GitHub, network or subprocess error, an unexpected internal error (shown by name only), or no decision produced.',
    remedy: 'Retry once the cause is fixed. `ci-brake doctor` shows which GitHub read fails; to see an unexpected error, run the hook by hand, with the payload on stdin and `CI_BRAKE_DEBUG=1`; never set it in agent settings, because the stderr of a hook goes to the model.',
  },
  'classify.uncertain': {
    meaning: 'The command could not be read reliably (unbalanced quotes, deep nesting, a `gh` or `git` subcommand or API endpoint held in a variable or substitution) and may call GitHub.',
    remedy: 'Rewrite it as plain commands with literal `gh` and `git` subcommands so ci-brake can check it.',
  },
  'config.invalid': {
    meaning: 'The policy is missing, unreadable or invalid; with `--config-from default-branch`, also no repository to read it from. The same code as the CLI\'s `--json` error.',
    remedy: 'The owner fixes the policy (`ci-brake validate` lists each error), or passes `--repository` or sets `GITHUB_REPOSITORY`.',
  },
});

/**
 * Which rule groups apply to which intent. `health` is split: a red or
 * unvalidated tip (`main.failed`, `main.unvalidated`, `main.unknown`) and a
 * running tip (`main.in_progress`) apply to different intents.
 */
const ALL_SPENDING = SPENDING_INTENTS;
const NEW_WORK: readonly Intent[] = ['start', 'open-pr', 'open-draft-pr', 'ready-pr', 'merge', 'release'];

export const APPLICABILITY: Readonly<Record<RuleGroup | 'health.in_progress', readonly Intent[]>> = deepFreeze({
  accounting: ALL_SPENDING,
  budget: ALL_SPENDING,
  runaway: ALL_SPENDING,
  failures: ALL_SPENDING,
  estimate: ALL_SPENDING,
  /** A red tip stops new work and merges onto it, not pushes, re-runs, dispatches or recovery. */
  health: NEW_WORK,
  'health.in_progress': ['start', 'open-pr', 'ready-pr', 'merge', 'release'],
  concurrency: ['start', 'open-pr', 'ready-pr'],
});

/** Whether a pause or wait code is checked for `intent`. */
export function codeApplies(code: ReasonCode, intent: Intent): boolean {
  const info = REASON_CODES[code];
  if (info.group === null) return true;
  const key = code === 'main.in_progress' ? 'health.in_progress' : info.group;
  return APPLICABILITY[key].includes(intent);
}

export const EXIT = deepFreeze({
  proceed: 0,
  wait: 10,
  pause: 20,
  /** Bad command line. Callers treat it as pause. */
  usage: 64,
  /** Invalid or missing configuration. Callers treat it as pause. */
  config: 78,
  /** An informational command (`attribute`) could not read GitHub. Callers treat it as pause. */
  unavailable: 69,
  /** An unexpected internal error. Callers treat it as pause. */
  internal: 70,
} as const);

export const DEFAULT_TTL_SECONDS = 300;
export const DEFAULT_MAX_FACTS_AGE_SECONDS = 600;
