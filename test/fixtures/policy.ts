/**
 * Synthetic scenarios for policy tests. Every name, number and SHA here is
 * illustrative: example-org/example-app, round amounts, repeated-letter SHAs.
 *
 * `scenario()` is a green baseline (every rule configured, everything within
 * limits); tests mutate a fresh copy to build the case they need.
 */
import { evaluate } from '../../src/policy.js';
import { addDays } from '../../src/time.js';
import type { ComputeRow, Config, EvaluateInput, FailedRun, Facts, Intent, Report, Request } from '../../src/types.js';

export const SHA_A = 'a'.repeat(40);
export const SHA_B = 'b'.repeat(40);
export const SHA_C = 'c'.repeat(40);

/** Baseline evaluation time: mid-month, after the early-pause day. */
export const NOW = '2027-03-21T12:00:00.000Z';

export interface Scenario {
  config: Config;
  facts: Facts;
}

/** One usage row: `minutes` Linux minutes at $0.01/min, all covered by the included allowance. */
export function row(day: string, minutes: number, over: Partial<ComputeRow> = {}): ComputeRow {
  const gross = minutes * 0.01;
  return {
    day,
    sku: 'actions_linux',
    repository: 'example-app',
    minutes,
    grossUsd: gross,
    discountUsd: gross,
    netUsd: 0,
    ...over,
  };
}

/** A row per day from `from` to `to` inclusive. */
export function rows(from: string, to: string, minutes: number, over: Partial<ComputeRow> = {}): ComputeRow[] {
  const out: ComputeRow[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(row(d, minutes, over));
  return out;
}

export function baseConfig(): Config {
  return {
    version: 1,
    github: {
      repository: 'example-org/example-app',
      account: { type: 'organization', login: 'example-org' },
      defaultBranch: 'main',
    },
    accounting: { mode: 'billing', staleAfterHours: 48, minutesSku: 'actions_linux' },
    budget: {
      unit: 'minutes',
      allowance: 3000,
      allocation: 2000,
      earlyPause: { amount: 1200, beforeDay: 16 },
      maxBilledUsd: 0,
    },
    estimates: { start: 100, 'open-pr': 50, 'ready-pr': 50, push: 20, merge: 20, release: 100, recover: 20, rerun: 20, dispatch: 20, 'open-draft-pr': 10 },
    runaway: { maxDaily: 300 },
    failures: { windowHours: 24, maxInWindow: 5, maxPerCommit: 2, maxRerunsPerRun: 1 },
    health: { workflows: [{ file: 'ci.yml' }] },
    concurrency: { maxReadyPRs: 2, excludeBots: true },
  };
}

/**
 * Facts for `now` with 50 minutes reported on every day of the period up to
 * the day before (usage lags a day): 1,000 minutes on the 21st.
 */
export function baseFacts(now = NOW): Facts {
  const today = now.slice(0, 10);
  const period = now.slice(0, 7);
  const yesterday = addDays(today, -1);
  const first = `${period}-01`;
  const compute = first <= yesterday ? rows(first, yesterday, 50) : [];
  return {
    schemaVersion: 1,
    tool: { name: 'ci-brake', version: '0.1.0' },
    collectedAt: now,
    repository: 'example-org/example-app',
    account: { type: 'organization', login: 'example-org' },
    defaultBranch: 'main',
    usage: {
      source: 'billing',
      period,
      compute,
      otherActionsNetUsd: 0,
      latestComputeDay: compute.length ? yesterday : null,
      truncated: false,
      unpricedLabels: [],
    },
    activity: { checkedDays: [], billableRunDays: [], recentBillableRun: true, recentWindowHours: 48 },
    health: {
      branch: 'main',
      sha: SHA_A,
      workflows: [
        { file: '.github/workflows/ci.yml', event: null, runs: [{ id: 101, status: 'completed', conclusion: 'success', runAttempt: 1 }] },
      ],
    },
    failures: { windowHours: 24, since: addDays(today, -1) + now.slice(10), failed: [], rerun: [], truncated: false },
    pullRequests: { open: [], truncated: false },
    errors: [],
  };
}

export function scenario(now = NOW): Scenario {
  return { config: baseConfig(), facts: baseFacts(now) };
}

export function run(
  s: Scenario,
  request: Partial<Request> & { intent?: Intent } = {},
  extra: Partial<Omit<EvaluateInput, 'facts' | 'config' | 'request'>> = {},
): Report {
  return evaluate({ facts: s.facts, config: s.config, request: { intent: 'start', ...request }, ...extra });
}

/** Codes of the reasons (pause and wait) of a report. */
export function reasonCodes(r: Report): string[] {
  return r.reasons.map((f) => f.code);
}

export function noticeCodes(r: Report): string[] {
  return r.notices.map((f) => f.code);
}

export function failedRun(id: number, over: Partial<FailedRun> = {}): FailedRun {
  return {
    id,
    workflow: '.github/workflows/ci.yml',
    name: 'CI',
    event: 'pull_request',
    headSha: SHA_B,
    headBranch: 'feature',
    conclusion: 'failure',
    runAttempt: 1,
    createdAt: '2027-03-21T10:00:00Z',
    ...over,
  };
}

type OpenPr = NonNullable<Facts['pullRequests']>['open'][number];

export function pr(number: number, over: Partial<OpenPr> = {}): OpenPr {
  return { number, draft: false, author: 'dev-one', authorType: 'User', labels: [], headRef: `topic-${number}`, ...over };
}

/** Replaces the usage rows; `latestComputeDay` follows the newest row with minutes. */
export function setRows(s: Scenario, compute: ComputeRow[]): void {
  const usage = s.facts.usage;
  if (!usage) throw new Error('scenario has no usage');
  usage.compute = compute;
  const days = compute.filter((r) => r.minutes > 0).map((r) => r.day).sort();
  usage.latestComputeDay = days.at(-1) ?? null;
}

/** Turns the baseline into a USD budget: $0.01 per minute, so 1,000 minutes is $10. */
export function toUsd(s: Scenario): void {
  s.config.budget = {
    unit: 'usd',
    allowance: 30,
    allocation: 20,
    earlyPause: { amount: 12, beforeDay: 16 },
    maxBilledUsd: 0,
    pricePerMinute: 0.01,
  };
  delete s.config.accounting.minutesSku;
  s.config.runaway = { maxDaily: 3 };
}

/**
 * Turns the baseline into estimated mode: usage rebuilt from jobs, no discount
 * or net. A test that sets `accounting.estimated.prices` sets `usage.prices` to match.
 */
export function toEstimated(s: Scenario): void {
  s.config.accounting = { mode: 'estimated', staleAfterHours: 48, minutesSku: 'actions_linux' };
  delete s.config.budget.maxBilledUsd;
  const usage = s.facts.usage;
  if (!usage) throw new Error('scenario has no usage');
  usage.source = 'estimated';
  usage.otherActionsNetUsd = null;
  usage.compute = usage.compute.map((r) => ({ ...r, discountUsd: null, netUsd: null }));
  usage.prices = {}; // the policy above has no estimated prices
}
