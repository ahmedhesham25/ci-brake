/**
 * One line per reason code: what would clear it. Written for the person (or
 * agent) reading `ci-brake check`; a test checks every ReasonCode has one.
 * Notices get a line too, saying what they mean for the decision.
 */
import type { Finding, ReasonCode } from '../types.js';

export const HINTS: Record<ReasonCode, string> = {
  'budget.allocation_reached': 'Wait for the next period, or the owner raises budget.allocation or adds an expiring exception.',
  'budget.early_pause': 'Wait until the early-pause day passes, or the owner adds an expiring exception that overrides it.',
  'budget.estimate_exceeds_allocation': 'Split the work into smaller steps, wait for in-flight work to finish, or the owner raises the allocation.',
  'budget.cap_reached': "The owner's period cap is used up: only the owner can raise it (a new exception).",
  'budget.estimate_exceeds_cap': "Use a smaller step, or the owner raises the period cap's amount.",
  'budget.billed_limit': 'Billed spend is above budget.maxBilledUsd: the owner reviews spend and raises the limit if intended.',
  'runaway.daily': 'Find what used so much today (`ci-brake attribute`), stop it, and wait for the next UTC day.',
  'failures.window': 'Fix the failing runs before starting more; the count clears as failures leave the window.',
  'failures.per_commit': 'Stop re-running this commit: fix it and push a new commit.',
  'failures.reruns': 'Stop re-running: investigate the failure instead.',
  'main.failed': 'Fix the default branch first (intent recover), or the owner adds an expiring exception.',
  'main.unvalidated': 'Run CI on the default branch tip (or wait for it to start).',
  'main.unknown': 'Check the health workflows exist and the token can read Actions (`ci-brake doctor`).',
  'main.in_progress': 'Wait for CI on the default branch tip to finish, then ask again.',
  'concurrency.slots_full': 'Merge or close a ready PR (or convert one to draft), then ask again.',
  'accounting.incomplete': 'The owner adds a periodCap exception for this partly covered period, or waits for the next period.',
  'accounting.missing_days': 'Wait for GitHub to report usage for those days, then collect again.',
  'accounting.unavailable': 'Check the billing token and permissions (`ci-brake doctor`).',
  'accounting.stale': 'Wait for GitHub to report recent usage, then collect again; check `ci-brake doctor` if it persists.',
  'accounting.unsupported': 'Use a USD budget, or set accounting.minutesSku to the one SKU your runs use.',
  'accounting.contradictory': 'Collect again; if it persists, report the facts file as a bug.',
  'collect.failed': 'Run `ci-brake doctor` to see which GitHub read failed, then retry.',
  'collect.truncated': 'Narrow the window or wait for the API limit to reset, then collect again.',
  'auth.insufficient': 'Give the token the permission `ci-brake doctor` names.',
  'facts.stale': 'Collect fresh facts (`ci-brake facts --out <file>`) or drop --facts.',
  'facts.invalid': 'Regenerate the facts with `ci-brake facts --out <file>` for this repository and policy.',
  'estimate.missing': 'Pass a valid estimate or PR count (--estimate <minutes>, --prs <n>), or the owner sets estimates.<intent> in the policy.',
  'estimate.in_flight_missing': 'Pass --in-flight <minutes> (0 if nothing is running).',
  'rule.disabled': 'Not checked because the policy has no such section; add it to enable the rule.',
  'rule.unavailable': 'This rule cannot be checked in the current accounting mode.',
  'exception.applied': 'An owner exception is in effect; it expires on the date shown.',
  'exception.expired': 'The exception no longer applies; the owner removes it or approves a new one.',
  'failures.ignored': 'Matched an owner ignore rule, so these failures were not counted.',
  'ignore_rule.expired': 'The ignore rule no longer applies; the owner removes or renews it.',
  'accounting.estimated': 'Totals are rebuilt from workflow jobs: an estimate, not a bill.',
  'accounting.experimental': 'Organization billing is the supported path; treat these totals with care.',
  'accounting.no_usage_yet': 'Nothing to count yet this period.',
  'estimate.in_flight_assumed_zero': 'Pass --in-flight <minutes> to count work already running.',
  'config.untrusted': 'Use --config-from default-branch so the policy is the reviewed one.',
  'intent.never_blocked': 'Cancelling reduces spend.',
};

/** Hints for a finding whose data names the field at fault. */
const FIELD_HINTS: Partial<Record<ReasonCode, Record<string, string>>> = {
  'estimate.missing': {
    prsInFlight: 'Pass --prs as a whole number ≥ 0 (the ready PRs you know of), or leave it out.',
  },
};

/** The hint for one finding: keyed on data.field when there is one for it, else on the code. */
export function hintFor(f: Pick<Finding, 'code' | 'data'>): string | undefined {
  const field = f.data?.['field'];
  return (typeof field === 'string' ? FIELD_HINTS[f.code]?.[field] : undefined) ?? HINTS[f.code];
}
