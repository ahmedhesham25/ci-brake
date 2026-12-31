/**
 * Offline, deterministic demo scenarios. Every name, number, date and SHA is
 * synthetic: example-org/example-app, round amounts, repeated-letter SHAs, a
 * fixed evaluation time. Nothing here reads a token, the network or a file.
 *
 * The builders are a minimal copy of the test fixtures (the package must not
 * ship or import test code).
 */
import { addDays } from '../time.js';
import type { ComputeRow, Config, Decision, Facts, Request } from '../types.js';

/** The demo's fixed clock: mid-month, after the early-pause day. */
export const DEMO_NOW = '2027-03-21T12:00:00.000Z';
export const DEMO_REPOSITORY = 'example-org/example-app';
export const DEMO_ROOT = '/home/example-owner/example-app';
const SHA_A = 'a'.repeat(40);

export type DemoName =
  | 'normal'
  | 'budget'
  | 'slots'
  | 'main-failing'
  | 'recovery'
  | 'stale'
  | 'expired-exception'
  | 'hook';

export const DEMO_NAMES: readonly DemoName[] = [
  'normal',
  'budget',
  'slots',
  'main-failing',
  'recovery',
  'stale',
  'expired-exception',
  'hook',
];

interface DemoBase {
  name: DemoName;
  title: string;
  /** One line: what the scenario shows. */
  explanation: string;
  /** The equivalent command line. */
  command: string;
  config: Config;
  facts: Facts;
}

export interface PolicyDemo extends DemoBase {
  kind: 'policy';
  requests: Request[];
  expect: Decision;
}

export interface HookDemo extends DemoBase {
  kind: 'hook';
  /** The PreToolUse payload fed to the hook on stdin. */
  payload: string;
  /** The hook protocol's deny exit code. */
  expectExit: 2;
}

export type Demo = PolicyDemo | HookDemo;

function row(day: string, minutes: number): ComputeRow {
  const gross = minutes * 0.01;
  return { day, sku: 'actions_linux', repository: 'example-app', minutes, grossUsd: gross, discountUsd: gross, netUsd: 0 };
}

function rows(from: string, to: string, minutes: number): ComputeRow[] {
  const out: ComputeRow[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(row(d, minutes));
  return out;
}

/** Every rule configured; a 2,000-minute allocation of a 3,000-minute allowance. */
function config(): Config {
  return {
    version: 1,
    github: {
      repository: DEMO_REPOSITORY,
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
    estimates: {
      start: 100,
      'open-pr': 50,
      'open-draft-pr': 10,
      'ready-pr': 50,
      push: 20,
      dispatch: 20,
      rerun: 20,
      merge: 20,
      release: 100,
      recover: 20,
    },
    runaway: { maxDaily: 300 },
    failures: { windowHours: 24, maxInWindow: 5, maxPerCommit: 2, maxRerunsPerRun: 1 },
    health: { workflows: [{ file: 'ci.yml' }] },
    concurrency: { maxReadyPRs: 2, excludeBots: true },
  };
}

/** 50 minutes reported on every day of March up to the 20th: 1,000 of 2,000 used; main is green. */
function facts(): Facts {
  const compute = rows('2027-03-01', '2027-03-20', 50);
  return {
    schemaVersion: 1,
    tool: { name: 'ci-brake', version: '0.0.0-demo' },
    collectedAt: DEMO_NOW,
    repository: DEMO_REPOSITORY,
    account: { type: 'organization', login: 'example-org' },
    defaultBranch: 'main',
    usage: {
      source: 'billing',
      period: '2027-03',
      compute,
      otherActionsNetUsd: 0,
      latestComputeDay: '2027-03-20',
      truncated: false,
      unpricedLabels: [],
    },
    activity: { checkedDays: [], billableRunDays: [], recentBillableRun: true, recentWindowHours: 48 },
    health: {
      branch: 'main',
      sha: SHA_A,
      workflows: [
        {
          file: '.github/workflows/ci.yml',
          event: null,
          runs: [{ id: 1001, status: 'completed', conclusion: 'success', runAttempt: 1, event: 'push' }],
        },
      ],
    },
    failures: { windowHours: 24, since: '2027-03-20T12:00:00.000Z', failed: [], rerun: [], truncated: false },
    pullRequests: { open: [], truncated: false },
    errors: [],
  };
}

function redMain(f: Facts): Facts {
  f.health!.workflows[0]!.runs = [{ id: 1002, status: 'completed', conclusion: 'failure', runAttempt: 1, event: 'push' }];
  return f;
}

function openPr(number: number): NonNullable<Facts['pullRequests']>['open'][number] {
  return { number, draft: false, author: 'example-dev', authorType: 'User', labels: [], headRef: `topic-${number}` };
}

function hookPayload(): string {
  return JSON.stringify({
    session_id: '00000000-0000-4000-8000-000000000001',
    transcript_path: '',
    cwd: DEMO_ROOT,
    hook_event_name: 'PreToolUse',
    permission_mode: 'default',
    tool_name: 'Bash',
    tool_input: { command: 'gh pr merge 42 --squash', description: 'Merge the pull request' },
    tool_use_id: 'toolu_demo',
  });
}

/** A fresh copy of every scenario (callers may mutate them). */
export function demos(): Demo[] {
  const slotsFacts = facts();
  slotsFacts.pullRequests!.open = [openPr(41), openPr(42)];

  const staleFacts = facts();
  staleFacts.usage!.compute = rows('2027-03-01', '2027-03-17', 50);
  staleFacts.usage!.latestComputeDay = '2027-03-17';

  const expiredConfig = config();
  expiredConfig.exceptions = [
    {
      id: 'freeze-merge-override',
      approvedBy: 'example-owner',
      approvedOn: '2027-03-01',
      reason: 'Allow merges onto a red main during the early-March release freeze.',
      expires: '2027-03-15',
      intents: ['merge'],
      overrides: ['main.failed'],
    },
  ];

  return [
    {
      kind: 'policy',
      name: 'normal',
      title: 'Normal: within budget, main green, slots free',
      explanation: '1,000 of 2,000 minutes are used and a 50-minute PR fits: proceed.',
      command: 'ci-brake check --intent open-pr --estimate 50 --in-flight 0',
      config: config(),
      facts: facts(),
      requests: [{ intent: 'open-pr', estimateMinutes: 50, inFlightMinutes: 0 }],
      expect: 'proceed',
    },
    {
      kind: 'policy',
      name: 'budget',
      title: 'Budget: the estimate does not fit the allocation',
      explanation: '1,000 minutes are left; the caller expects 1,200 plus 100 in flight: pause.',
      command: 'ci-brake check --intent start --estimate 1200 --in-flight 100',
      config: config(),
      facts: facts(),
      requests: [{ intent: 'start', estimateMinutes: 1200, inFlightMinutes: 100 }],
      expect: 'pause',
    },
    {
      kind: 'policy',
      name: 'slots',
      title: 'Slots: every ready-PR slot is taken',
      explanation: 'Two ready PRs are open and the policy allows two: opening a third waits.',
      command: 'ci-brake check --intent open-pr --in-flight 40',
      config: config(),
      facts: slotsFacts,
      requests: [{ intent: 'open-pr', inFlightMinutes: 40 }],
      expect: 'wait',
    },
    {
      kind: 'policy',
      name: 'main-failing',
      title: 'Main failing: the default branch tip is red',
      explanation: 'CI failed on main: merging onto it and readying a PR both pause.',
      command: 'ci-brake check --intent merge --intent ready-pr --in-flight 0',
      config: config(),
      facts: redMain(facts()),
      requests: [
        { intent: 'merge', inFlightMinutes: 0 },
        { intent: 'ready-pr', inFlightMinutes: 0 },
      ],
      expect: 'pause',
    },
    {
      kind: 'policy',
      name: 'recovery',
      title: 'Recovery: the same red main, but the work is the fix',
      explanation: 'A red tip does not stop work whose purpose is restoring it: recover proceeds.',
      command: 'ci-brake check --intent recover --in-flight 0',
      config: config(),
      facts: redMain(facts()),
      requests: [{ intent: 'recover', inFlightMinutes: 0 }],
      expect: 'proceed',
    },
    {
      kind: 'policy',
      name: 'stale',
      title: 'Stale accounting: usage stopped arriving',
      explanation: 'No usage is reported after 17 March although runs keep happening: the totals cannot be trusted, pause.',
      command: 'ci-brake check --intent push --in-flight 0',
      config: config(),
      facts: staleFacts,
      requests: [{ intent: 'push', inFlightMinutes: 0 }],
      expect: 'pause',
    },
    {
      kind: 'policy',
      name: 'expired-exception',
      title: 'Expired exception: an old override no longer applies',
      explanation: 'The owner exception for red-main merges expired on 15 March: no override, a notice, pause.',
      command: 'ci-brake check --intent merge --in-flight 0',
      config: expiredConfig,
      facts: redMain(facts()),
      requests: [{ intent: 'merge', inFlightMinutes: 0 }],
      expect: 'pause',
    },
    {
      kind: 'hook',
      name: 'hook',
      title: 'Hook: Claude Code tries `gh pr merge` while main is red',
      explanation: 'The PreToolUse hook answers with a deny JSON, the same reason on stderr, and exit 2.',
      command: 'ci-brake hook claude-code < payload.json',
      payload: hookPayload(),
      config: config(),
      facts: redMain(facts()),
      expectExit: 2,
    },
  ];
}

export function findDemo(name: string): Demo | undefined {
  return demos().find((d) => d.name === name);
}
