/**
 * Shared contracts: configuration, facts, request and report.
 *
 * Three boundaries keep the tool honest:
 *   collect (GitHub I/O)  ->  Facts (plain, versioned JSON)
 *   evaluate(Facts, Config, Request, now)  ->  Report   (pure: no clock, no network)
 *   render / hook adapters consume the Report.
 *
 * Everything that crosses a process boundary (facts files, reports) is
 * versioned. Additive changes keep the version; renames or semantic changes
 * bump it.
 */

// ---------------------------------------------------------------------------
// Intents
// ---------------------------------------------------------------------------

/**
 * What the caller is about to do. Rules apply per intent (see
 * `APPLICABILITY` in codes.ts), so a full PR-slot allocation can stop a new
 * ready PR without stopping the merge that frees a slot.
 */
export type Intent =
  | 'start' // begin new implementation work (a task or a batch of tasks)
  | 'open-pr' // open a pull request ready for review
  | 'open-draft-pr' // open a draft pull request
  | 'ready-pr' // mark a draft pull request ready for review
  | 'push' // push commits that trigger CI on an existing branch or PR
  | 'dispatch' // manually dispatch a workflow
  | 'rerun' // re-run failed jobs or runs
  | 'merge' // merge a pull request
  | 'release' // cut a release or deploy
  | 'recover' // work whose purpose is restoring a failing default branch
  | 'cancel'; // cancel runs (reduces spend; never blocked)

export type Decision = 'proceed' | 'wait' | 'pause';
export type Severity = 'pause' | 'wait' | 'notice';
export type BudgetUnit = 'usd' | 'minutes';
export type AccountType = 'organization' | 'user' | 'enterprise';
export type RunnerOs = 'linux' | 'windows' | 'macos';

// ---------------------------------------------------------------------------
// Configuration (policy file), version 1
// ---------------------------------------------------------------------------

/**
 * The owner's policy. JSON, validated strictly: unknown keys are errors and
 * there are no default spending limits. An optional section that is absent
 * disables its rule, and every report says so (`rule.disabled`).
 */
export interface Config {
  $schema?: string;
  version: 1;
  github: {
    /** `owner/name`: runs, pull requests and the default branch are read here. */
    repository: string;
    /** The account whose billing usage is read (billing mode). */
    account: { type: AccountType; login: string };
    /** Branch whose tip CI is the health signal. Default: the repository's default branch. */
    defaultBranch?: string;
  };
  accounting: {
    /**
     * `billing`: GitHub's billing usage API (authoritative totals).
     * `estimated`: rebuilt from workflow jobs of `github.repository` only. Never
     * a billing total; selected explicitly, never a fallback.
     */
    mode: 'billing' | 'estimated';
    /**
     * First UTC day (YYYY-MM-DD) usage data exists for this account, e.g. a
     * billing-platform migration. A period that starts earlier is incomplete.
     */
    availableFrom?: string;
    /** Usage with no newer compute day than this, while billable runs happen, is stale. */
    staleAfterHours: number;
    /** Billing mode: count only usage items whose repository is listed (names without owner). */
    repositories?: string[];
    /**
     * Required when `budget.unit` is `minutes`: the single normalized compute
     * SKU all billed minutes must belong to (e.g. `actions_linux`). Usage on any
     * other compute SKU makes minute totals unknown.
     */
    minutesSku?: string;
    /** Estimated mode: USD per minute by runner OS, or by exact runner label. */
    estimated?: {
      prices: Partial<Record<RunnerOs, number>> & Record<string, number>;
    };
  };
  budget: {
    unit: BudgetUnit;
    /** Included allowance per period, in `unit`. Used for the reserve and "included left". */
    allowance: number;
    /** The most automated work may consume per period (gross usage), in `unit`. */
    allocation: number;
    /** Pause once `amount` is used before day `beforeDay` of the period. */
    earlyPause?: { amount: number; beforeDay: number };
    /**
     * Billing mode: the largest allowed actual billed (net) Actions spend this
     * period, in USD. Spend above it pauses every spending intent; 0 means any
     * billed spend pauses. Must be omitted in estimated mode, which cannot see
     * billed spend.
     */
    maxBilledUsd?: number;
    /** USD mode: converts minute estimates to USD. Required in USD mode. */
    pricePerMinute?: number;
    /** When true, a spending intent without an in-flight estimate pauses. */
    requireInFlight?: boolean;
  };
  /** Owner-set minute estimates per intent. A caller's estimate can raise, never lower, these. */
  estimates?: Partial<Record<Intent, number>>;
  runaway?: { /** Most usage (in `unit`) allowed on today or yesterday (UTC). */ maxDaily: number };
  failures?: {
    windowHours: number;
    /** Largest allowed number of failed runs in the window. */
    maxInWindow: number;
    /** Largest allowed number of failed runs on one commit in the window. */
    maxPerCommit: number;
    /** Largest allowed re-runs of one run (run_attempt - 1) in the window. */
    maxRerunsPerRun?: number;
    ignore?: IgnoreRule[];
  };
  health?: {
    /** Workflows whose runs on the default branch tip decide its health. */
    workflows: Array<{ file: string; event?: string }>;
  };
  concurrency?: {
    /** Largest allowed number of open, ready (non-draft) PRs that count as slots. */
    maxReadyPRs: number;
    /** Leave bot-authored PRs out of the count. */
    excludeBots?: boolean;
    excludeAuthors?: string[];
    /** When set, only PRs carrying one of these labels count. */
    onlyLabels?: string[];
    excludeLabels?: string[];
  };
  decision?: {
    /** How long a decision stays valid after `decidedAt`. Default 300. */
    ttlSeconds?: number;
    /** Facts older than this at evaluation time pause (`facts.stale`). Default 600. */
    maxFactsAgeSeconds?: number;
  };
  exceptions?: Exception[];
}

/**
 * An owner-approved, time-boxed rule that keeps a failed run out of the
 * failure counts (for example, a draft gate that fails by design).
 */
export interface IgnoreRule {
  id: string;
  /** Workflow file, as a path (`.github/workflows/ci.yml`) or a basename (`ci.yml`). */
  workflow: string;
  event?: string;
  /** The run's one and only failed job must have this name. */
  onlyFailedJob: string;
  /**
   * When set, every failure annotation on that job (ignoring the runner's
   * generic "Process completed with exit code N" line) must start with this.
   */
  annotationPrefix?: string;
  /** Inclusive UTC end: `YYYY-MM-DD` or an ISO timestamp. */
  expires: string;
  approvedBy: string;
  approvedOn: string;
  reason: string;
}

/**
 * An owner exception: explicit, attributed and expiring. It can name reason
 * codes it overrides (they become visible `overridden` entries) and can
 * authorize a consumption cap for one period. It never silently disables a
 * rule it does not name.
 */
export interface Exception {
  id: string;
  approvedBy: string;
  approvedOn: string;
  reason: string;
  /** Inclusive UTC end: `YYYY-MM-DD` or an ISO timestamp. */
  expires: string;
  /** Intents it applies to. Default: every intent. */
  intents?: Intent[];
  /** Overridable reason codes (see `REASON_CODES[code].overridable`). */
  overrides?: ReasonCode[];
  /**
   * Authorizes consumption in one period. `used = observed - baseline`;
   * reaching `amount` pauses. In a partly covered period it stands in for the
   * missing month total. A cap whose `amount + baseline` exceeds the
   * allocation must also override `budget.allocation_reached`. An exception
   * with a cap applies (cap and overrides alike) only in `period`.
   */
  periodCap?: { period: string; amount: number; baseline: number };
}

/** Where the configuration came from, for the report. */
export interface ConfigSource {
  kind: 'file' | 'default-branch' | 'inline';
  /** File path, or `owner/repo:path`. */
  location: string;
  /** For `default-branch`: branch and commit SHA the file was read at. */
  ref?: string;
  sha256: string;
  /**
   * True only when read from the default branch, so a change had to pass the
   * repository's review rules. A working-tree file can be edited by whoever
   * runs the check.
   */
  trusted: boolean;
}

// ---------------------------------------------------------------------------
// Facts, version 1
// ---------------------------------------------------------------------------

export const FACTS_SCHEMA_VERSION = 1 as const;

/** Everything evaluate() needs, as read from GitHub at `collectedAt`. */
export interface Facts {
  schemaVersion: typeof FACTS_SCHEMA_VERSION;
  tool: { name: 'ci-brake'; version: string };
  collectedAt: string;
  repository: string;
  account: { type: AccountType; login: string };
  /** Null when no section could establish it. */
  defaultBranch: string | null;
  /** Null when not collected; the reason is in `errors`. */
  usage: UsageFacts | null;
  activity: ActivityFacts | null;
  /** Null when health is not configured, or when it failed (see `errors`). */
  health: HealthFacts | null;
  failures: FailureFacts | null;
  pullRequests: PullRequestFacts | null;
  errors: CollectError[];
}

export interface UsageFacts {
  /** `billing`: GitHub's billing usage API. `estimated`: rebuilt from jobs. */
  source: 'billing' | 'estimated';
  /** UTC calendar month (YYYY-MM) of `collectedAt`. */
  period: string;
  /**
   * Compute usage (Actions minutes) in the period, one row per UTC day x
   * normalized SKU x repository. Amounts are null when the source cannot
   * know them (estimated mode has no discount or net).
   */
  compute: ComputeRow[];
  /** Net USD billed this period for Actions items that are not compute (storage). Null when unknown. */
  otherActionsNetUsd: number | null;
  /**
   * Newest UTC day with compute usage, in this period or (early in a period)
   * the previous one. A usage item's date is the day its usage began: it
   * shows usage was reported for that day, not when data was last updated nor
   * that the day is final.
   */
  latestComputeDay: string | null;
  /** Estimated mode: the run listing hit an API limit, so totals are a lower bound. */
  truncated: boolean;
  /** Estimated mode: jobs whose runner could not be priced (label list), else empty. */
  unpricedLabels: string[];
  /**
   * Estimated mode: the `accounting.estimated.prices` the jobs were priced
   * with (`{}` when the policy has none). The policy refuses estimated facts
   * that were priced differently or do not record their prices
   * (`facts.invalid`). Optional so that older facts files still validate;
   * ignored in billing mode.
   */
  prices?: Record<string, number>;
}

export interface ComputeRow {
  day: string;
  /** Lower-case, non-alphanumerics as `_`, e.g. `actions_linux`. */
  sku: string;
  repository: string | null;
  minutes: number;
  grossUsd: number | null;
  discountUsd: number | null;
  netUsd: number | null;
}

export interface ActivityFacts {
  /**
   * Days checked for billable activity: covered days with no compute usage,
   * up to the day before yesterday (today and yesterday are left to the
   * freshness rule because usage arrives with a lag).
   */
  checkedDays: string[];
  /** The subset of `checkedDays` on which a billable run completed in the repository. */
  billableRunDays: string[];
  /** Whether a billable run started within `recentWindowHours` of `collectedAt`. */
  recentBillableRun: boolean;
  /**
   * Hours from the window's start to `collectedAt`. The window starts at the
   * earlier of `collectedAt - staleAfterHours` and 00:00 UTC yesterday, so it
   * covers the days `checkedDays` leaves out.
   */
  recentWindowHours: number;
}

export interface HealthFacts {
  branch: string;
  sha: string;
  workflows: Array<{
    file: string;
    event: string | null;
    /**
     * Runs of this workflow for `sha` (newest first), unfiltered by event.
     * `event` is the run's trigger, so a consumer can apply the workflow's
     * `event` filter; absent only in hand-written facts.
     */
    runs: Array<{ id: number; status: string; conclusion: string | null; runAttempt: number; event?: string }>;
  }>;
}

export interface FailureFacts {
  windowHours: number;
  since: string;
  /** Completed runs created since `since` that concluded failure, timed_out or startup_failure. */
  failed: FailedRun[];
  /** Completed runs in the window with run_attempt > 1, any conclusion. */
  rerun: Array<{ id: number; workflow: string; headSha: string; runAttempt: number }>;
  /** The listing hit an API limit: counts are a lower bound. */
  truncated: boolean;
}

export interface FailedRun {
  id: number;
  /** Workflow file path, e.g. `.github/workflows/ci.yml`. */
  workflow: string;
  name: string;
  event: string;
  headSha: string;
  headBranch: string | null;
  conclusion: string;
  runAttempt: number;
  createdAt: string;
  /**
   * Present only for runs some ignore rule could match: its failed jobs and
   * their failure annotations. Absent means it cannot be ignored.
   */
  detail?: { failedJobs: Array<{ name: string; failureAnnotations: string[] }> };
}

export interface PullRequestFacts {
  open: Array<{
    number: number;
    draft: boolean;
    author: string;
    /** GitHub's `user.type`: `User`, `Bot`, `Organization`. */
    authorType: string;
    labels: string[];
    headRef: string;
  }>;
  truncated: boolean;
}

export interface CollectError {
  source: 'billing' | 'activity' | 'health' | 'failures' | 'pullRequests' | 'estimate' | 'repository';
  kind: 'auth' | 'not_found' | 'rate_limited' | 'network' | 'invalid_response' | 'unsupported';
  status?: number;
  /** Safe to show: never contains a token. */
  message: string;
}

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

/** What the caller asks. Caller inputs can only tighten a decision. */
export interface Request {
  intent: Intent;
  /** Minutes the action is expected to use. Missing and 0 are different. */
  estimateMinutes?: number | null;
  /** Minutes still expected from work already in flight. */
  inFlightMinutes?: number | null;
  /** A PR count the caller knows about; it can raise the measured count, never lower it. */
  prsInFlight?: number | null;
}

export interface EvaluateInput {
  facts: Facts;
  config: Config;
  request: Request;
  /** Evaluation time. Default: `facts.collectedAt` (exact replay). */
  now?: Date;
  configSource?: ConfigSource;
  /** sha256 of the canonical facts JSON, when the caller has it. */
  factsSha256?: string;
}

// ---------------------------------------------------------------------------
// Report, version 1
// ---------------------------------------------------------------------------

export const REPORT_SCHEMA_VERSION = 1 as const;
/** The policy file format version (`version` in .github/ci-brake.json; schema/config.v1.json). */
export const CONFIG_VERSION = 1 as const;

export type ReasonCode =
  // budget
  | 'budget.allocation_reached'
  | 'budget.early_pause'
  | 'budget.estimate_exceeds_allocation'
  | 'budget.cap_reached'
  | 'budget.estimate_exceeds_cap'
  | 'budget.billed_limit'
  | 'runaway.daily'
  // failures
  | 'failures.window'
  | 'failures.per_commit'
  | 'failures.reruns'
  // default branch
  | 'main.failed'
  | 'main.unvalidated'
  | 'main.unknown'
  | 'main.in_progress'
  // concurrency
  | 'concurrency.slots_full'
  // accounting integrity
  | 'accounting.incomplete'
  | 'accounting.missing_days'
  | 'accounting.unavailable'
  | 'accounting.stale'
  | 'accounting.unsupported'
  | 'accounting.contradictory'
  // collection and inputs
  | 'collect.failed'
  | 'collect.truncated'
  | 'auth.insufficient'
  | 'facts.stale'
  | 'facts.invalid'
  | 'estimate.missing'
  | 'estimate.in_flight_missing'
  // notices (never change the decision)
  | 'rule.disabled'
  | 'rule.unavailable'
  | 'exception.applied'
  | 'exception.expired'
  | 'failures.ignored'
  | 'ignore_rule.expired'
  | 'accounting.estimated'
  | 'accounting.experimental'
  | 'accounting.no_usage_yet'
  | 'estimate.in_flight_assumed_zero'
  | 'config.untrusted'
  | 'intent.never_blocked';

/**
 * Codes an agent hook denies with when there is no policy decision to give:
 * its own failures, unreadable input and commands it cannot read. They are
 * not reason codes (no report carries them); `HOOK_CODES` describes each.
 * A hook also denies with the reason code `facts.invalid` for an unusable
 * facts file.
 */
export type HookCode =
  | 'hook.usage'
  | 'hook.input_invalid'
  | 'hook.timeout'
  | 'hook.error'
  | 'classify.uncertain'
  | 'config.invalid';

export interface Finding {
  code: ReasonCode;
  severity: Severity;
  message: string;
  data?: Record<string, unknown>;
}

export type RuleGroup =
  | 'accounting'
  | 'budget'
  | 'runaway'
  | 'failures'
  | 'health'
  | 'concurrency'
  | 'estimate';

export type RuleStatus = 'applied' | 'not-applicable' | 'disabled';

export type MainState = 'success' | 'in_progress' | 'failure' | 'unvalidated' | 'unknown';

export interface Report {
  schemaVersion: typeof REPORT_SCHEMA_VERSION;
  tool: { name: 'ci-brake'; version: string };
  decision: Decision;
  exitCode: 0 | 10 | 20;
  intent: Intent;
  decidedAt: string;
  /**
   * Consumers must not act on the decision after this. Expiry bounds how old
   * a decision can be; it does not stop two callers racing for the same
   * remaining budget.
   */
  expiresAt: string;
  /** Active findings with severity pause or wait. */
  reasons: Finding[];
  /** Findings an active owner exception overrode. Visible, but they do not affect the decision. */
  overridden: Array<Finding & { exceptionId: string }>;
  notices: Finding[];
  rules: Record<RuleGroup, RuleStatus>;
  usage: UsageView | null;
  health: { branch: string; sha: string; state: MainState } | null;
  failures: {
    windowHours: number;
    counted: number;
    ignored: Array<{ runId: number; ruleId: string }>;
    worstCommit: { sha: string; count: number } | null;
    maxReruns: number;
    truncated: boolean;
  } | null;
  concurrency: {
    measured: number | null;
    supplied: number | null;
    used: number | null;
    limit: number | null;
    counted: number[];
  } | null;
  estimate: {
    unit: BudgetUnit;
    suppliedMinutes: number | null;
    configuredMinutes: number | null;
    /** max(supplied, configured); null when neither exists. */
    usedMinutes: number | null;
    /** `usedMinutes` in the budget unit. */
    amount: number | null;
    inFlightMinutes: number | null;
    inFlightAmount: number | null;
  };
  exceptions: Array<{
    id: string;
    /**
     * `out-of-period`: it has a period cap for another period, so neither the
     * cap nor its overrides apply now.
     */
    status: 'active' | 'expired' | 'out-of-period' | 'not-applicable';
    expires: string;
    approvedBy: string;
    applied: ReasonCode[];
  }>;
  config: ConfigSource | null;
  facts: {
    collectedAt: string;
    ageSeconds: number;
    sha256: string | null;
    /** Only when the facts could not be used: collectedAt and ageSeconds are then placeholders. */
    status?: 'unusable';
  };
  /**
   * How the decision was made. `live`: at the real time (evaluate was given
   * `now`). `replay`: at facts.collectedAt. `demo`: over synthetic facts.
   * Only a `live` report is a decision to act on.
   */
  evaluation?: { mode: EvaluationMode };
  /** Set by the CLI's --json output (`report`); evaluate() leaves it out. */
  kind?: 'report';
}

export type EvaluationMode = 'live' | 'replay' | 'demo';

export interface UsageView {
  unit: BudgetUnit;
  source: 'billing' | 'estimated';
  period: string;
  coverage: {
    /** First day counted: the later of the period start and `availableFrom`. */
    from: string;
    /** Newest day with compute usage, or null. */
    through: string | null;
    /** Whether the counted days are the whole period so far. */
    complete: boolean;
    missingDays: string[];
  };
  /** Gross usage over the counted days, in `unit`. A lower bound when coverage is incomplete. */
  observed: number | null;
  /** The period's total so far; null when coverage is incomplete or the unit cannot be totalled. */
  periodToDate: number | null;
  today: number | null;
  yesterday: number | null;
  allowance: number;
  allocation: number;
  /** allocation - periodToDate; null when the total is unknown. */
  allocationRemaining: number | null;
  /** allowance - allocation, floored at 0. */
  reserve: number;
  /** Included allowance consumed (sum of discounts), USD; null when unknown. */
  includedUsedUsd: number | null;
  /** Actual billed Actions spend (net), USD; null when unknown. */
  billedUsd: number | null;
  cap: {
    exceptionId: string;
    period: string;
    amount: number;
    baseline: number;
    used: number;
    remaining: number;
  } | null;
  freshness: {
    latestUsageDay: string | null;
    ageHours: number | null;
    recentBillableRun: boolean | null;
    /** current: newest day is recent; quiet: old but nothing billable ran; stale; unknown. */
    status: 'current' | 'quiet' | 'stale' | 'unknown';
  };
}

// ---------------------------------------------------------------------------
// Transport (the only I/O seam)
// ---------------------------------------------------------------------------

export interface TransportResponse {
  status: number;
  /** Lower-cased header names. */
  headers: Record<string, string>;
  body: unknown;
}

export interface Transport {
  /**
   * GET a GitHub REST path (`/repos/...`, with query string). `credential`
   * selects the billing token for billing endpoints. Never throws for HTTP
   * status; throws only for network failures.
   */
  get(path: string, opts?: { credential?: 'billing' | 'repo' }): Promise<TransportResponse>;
}
