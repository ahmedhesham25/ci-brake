/** Reads GitHub into Facts. Never throws for API errors: they land in facts.errors. */
import type {
  ActivityFacts,
  CollectError,
  ComputeRow,
  Config,
  FailedRun,
  FailureFacts,
  Facts,
  HealthFacts,
  IgnoreRule,
  PullRequestFacts,
  Transport,
  UsageFacts,
} from '../types.js';
import { FACTS_SCHEMA_VERSION } from '../types.js';
import { addDays, dayOf, isActiveAt, periodOf, periodStart, previousPeriod, recentWindowStartMs } from '../time.js';
import { TOOL } from '../version.js';
import { isComputeItem, isActionsItem, isStorageItem, normalizeSku, parseUsageItems, usagePath, type UsageItem } from './billing.js';
import {
  GitHubFailure,
  encodeSegments,
  getOk,
  invalid,
  isoSeconds,
  limitConcurrency,
  repoPath,
  toCollectError,
} from './http.js';
import { listJobs, listPulls, listRuns, mapLimit } from './lists.js';
import {
  type Job,
  type Run,
  basename,
  billableJobMinutes,
  isFreeRun,
  isStandardHosted,
  listOf,
  osOf,
  parseRun,
  workflowFile,
} from './model.js';

/** Requests in flight at once, across all sections. */
export const CONCURRENCY = 4;

const FAILED_RUN = new Set(['failure', 'timed_out', 'startup_failure']);
const FAILED_JOB = new Set(['failure', 'timed_out', 'cancelled', 'startup_failure']);
/** Gap detection reads at most this many runs' jobs per day before assuming the day was billable. */
const MAX_JOB_READS_PER_DAY = 20;
const SOURCE_ORDER: CollectError['source'][] = [
  'repository',
  'billing',
  'estimate',
  'activity',
  'health',
  'failures',
  'pullRequests',
];

interface Ctx {
  t: Transport;
  config: Config;
  now: Date;
  repo: string;
  today: string;
  period: string;
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const HOUR_MS = 3_600_000;
const repoName = (repository: string) => repository.slice(repository.indexOf('/') + 1);

export async function collectFacts(config: Config, opts: { transport: Transport; now?: Date }): Promise<Facts> {
  const now = opts.now ?? new Date();
  const ctx: Ctx = {
    t: limitConcurrency(opts.transport, CONCURRENCY),
    config,
    now,
    repo: config.github.repository,
    today: dayOf(now),
    period: periodOf(now),
  };
  const errors: CollectError[] = [];
  const section = async <T>(source: CollectError['source'], fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (e) {
      errors.push(toCollectError(e, source));
      return null;
    }
  };

  const estimated = config.accounting.mode === 'estimated';
  const branchP: Promise<string | null> = config.github.defaultBranch
    ? Promise.resolve(config.github.defaultBranch)
    : section('repository', () => readDefaultBranch(ctx.t, ctx.repo));
  const usageP = section(estimated ? 'estimate' : 'billing', () =>
    estimated ? estimatedUsage(ctx) : billingUsage(ctx),
  );
  const activityP = usageP.then((usage) =>
    section('activity', async () => {
      if (!estimated && usage === null) {
        throw new GitHubFailure('unsupported', 'Billing activity was not checked: billing usage could not be read.');
      }
      return activity(ctx, estimated ? null : usage);
    }),
  );
  const healthP = config.health
    ? branchP.then((branch) =>
        section('health', async () => {
          if (branch === null) {
            throw new GitHubFailure('unsupported', 'Default-branch health was not read: the default branch is unknown.');
          }
          return health(ctx, branch);
        }),
      )
    : Promise.resolve(null);
  const failuresP = config.failures ? section('failures', () => failures(ctx)) : Promise.resolve(null);
  const prsP = config.concurrency ? section('pullRequests', () => pullRequests(ctx)) : Promise.resolve(null);

  const [defaultBranch, usage, activityFacts, healthFacts, failureFacts, prs] = await Promise.all([
    branchP,
    usageP,
    activityP,
    healthP,
    failuresP,
    prsP,
  ]);
  errors.sort((a, b) => SOURCE_ORDER.indexOf(a.source) - SOURCE_ORDER.indexOf(b.source));

  return {
    schemaVersion: FACTS_SCHEMA_VERSION,
    tool: { name: TOOL.name, version: TOOL.version },
    collectedAt: now.toISOString(),
    repository: ctx.repo,
    account: { type: config.github.account.type, login: config.github.account.login },
    defaultBranch,
    usage,
    activity: activityFacts,
    health: healthFacts,
    failures: failureFacts,
    pullRequests: prs,
    errors,
  };
}

export async function readDefaultBranch(t: Transport, repository: string): Promise<string> {
  const what = `reading repository ${repository}`;
  const res = await getOk(t, repoPath(repository), what);
  const b = (res.body as { default_branch?: unknown } | null)?.default_branch;
  if (typeof b !== 'string' || b === '') throw invalid(what, 'no default branch');
  return b;
}

export async function readBranchSha(t: Transport, repository: string, branch: string): Promise<string> {
  const what = `reading the tip of branch ${branch} in ${repository}`;
  const res = await getOk(t, `${repoPath(repository)}/git/ref/heads/${encodeSegments(branch)}`, what);
  const sha = (res.body as { object?: { sha?: unknown } } | null)?.object?.sha;
  if (typeof sha !== 'string' || !/^[0-9a-f]{40,64}$/.test(sha)) throw invalid(what, 'no commit SHA');
  return sha;
}

// ---------------------------------------------------------------------------
// Usage: billing mode
// ---------------------------------------------------------------------------

async function readUsage(ctx: Ctx, period: string): Promise<UsageItem[]> {
  const { type, login } = ctx.config.github.account;
  const what = `reading the ${type} billing usage of ${login} for ${period}`;
  const res = await getOk(ctx.t, usagePath(type, login, period), what, 'billing');
  return parseUsageItems(res.body, what);
}

/** Sums compute items into one row per (day, normalized SKU, repository). */
export function computeRows(items: UsageItem[]): ComputeRow[] {
  const rows = new Map<string, ComputeRow>();
  for (const i of items) {
    if (!isComputeItem(i)) continue;
    const sku = normalizeSku(i.sku);
    const key = JSON.stringify([i.day, sku, i.repository]);
    const row = rows.get(key) ?? {
      day: i.day,
      sku,
      repository: i.repository,
      minutes: 0,
      grossUsd: 0,
      discountUsd: 0,
      netUsd: 0,
    };
    row.minutes = round6(row.minutes + i.quantity);
    row.grossUsd = round6((row.grossUsd ?? 0) + i.grossAmount);
    row.discountUsd = round6((row.discountUsd ?? 0) + i.discountAmount);
    row.netUsd = round6((row.netUsd ?? 0) + i.netAmount);
    rows.set(key, row);
  }
  return sortRows([...rows.values()]);
}

function sortRows(rows: ComputeRow[]): ComputeRow[] {
  return rows.sort(
    (a, b) =>
      a.day.localeCompare(b.day) || a.sku.localeCompare(b.sku) || (a.repository ?? '').localeCompare(b.repository ?? ''),
  );
}

const latestDay = (rows: ComputeRow[]): string | null =>
  rows.reduce<string | null>((m, r) => (m === null || r.day > m ? r.day : m), null);

async function billingUsage(ctx: Ctx): Promise<UsageFacts> {
  const items = await readUsage(ctx, ctx.period);
  // An Actions unit that is neither compute nor storage could be either: refuse it rather than leave it uncounted.
  const unknownUnit = items.find((i) => isActionsItem(i) && !isComputeItem(i) && !isStorageItem(i));
  if (unknownUnit) {
    throw new GitHubFailure(
      'unsupported',
      `The billing usage has an Actions item with unit type "${unknownUnit.unitType.slice(0, 40)}", which ci-brake cannot classify as compute or storage.`,
    );
  }
  // Rows dated after today are kept, not dropped: a local clock behind
  // GitHub's would otherwise hide today's usage, and the policy refuses them
  // as contradictory.
  const current = computeRows(items).filter((r) => r.day.startsWith(`${ctx.period}-`));
  const firstDay = ctx.today === periodStart(ctx.period);
  let latest = latestDay(current);
  const compute = [...current];
  if (current.length === 0 || firstDay) {
    const prev = computeRows(await readUsage(ctx, previousPeriod(ctx.period)));
    if (latest === null) latest = latestDay(prev);
    // Day 1: yesterday belongs to the previous period, and the runaway rule needs it.
    if (firstDay) {
      const yesterday = addDays(ctx.today, -1);
      compute.unshift(...prev.filter((r) => r.day === yesterday));
    }
  }
  const other = items.filter((i) => isActionsItem(i) && !isComputeItem(i));
  return {
    source: 'billing',
    period: ctx.period,
    compute,
    otherActionsNetUsd: round6(other.reduce((s, i) => s + i.netAmount, 0)),
    latestComputeDay: latest,
    truncated: false,
    unpricedLabels: [],
  };
}

// ---------------------------------------------------------------------------
// Usage: estimated mode
// ---------------------------------------------------------------------------

/**
 * Rebuilds compute rows from `github.repository`'s jobs.
 *
 * API cost: per UTC day of the period so far, one run listing per 100 runs,
 * plus one jobs listing per run (`filter=all`, every attempt). A month with
 * 50 runs a day costs about 30 + 1,500 requests by its last day, against a
 * 5,000-request hourly limit for a token.
 */
async function estimatedUsage(ctx: Ctx): Promise<UsageFacts> {
  const first = periodStart(ctx.period);
  const yesterday = addDays(ctx.today, -1);
  const firstDay = ctx.today === first;
  const days: string[] = [];
  for (let d = firstDay ? yesterday : first; d <= ctx.today; d = addDays(d, 1)) days.push(d);
  // In the period (a job dated after today is kept for the policy to refuse), or yesterday on day 1.
  const inScope = (day: string) => day.startsWith(`${ctx.period}-`) || (firstDay && day === yesterday);

  let truncated = false;
  const runs = new Map<number, Run>();
  const listings = await mapLimit(days, CONCURRENCY, (d) =>
    listRuns(ctx.t, ctx.repo, `created=${d}`, `listing workflow runs of ${ctx.repo} created on ${d}`),
  );
  for (const l of listings) {
    truncated ||= l.truncated;
    for (const r of l.items) runs.set(r.id, r);
  }
  const billable = [...runs.values()].filter((r) => !isFreeRun(r));
  const jobLists = await mapLimit(billable, CONCURRENCY, (r) => listJobs(ctx.t, ctx.repo, r.id, 'all'));
  const jobs = new Map<number, Job>();
  for (const l of jobLists) {
    truncated ||= l.truncated;
    for (const j of l.items) jobs.set(j.id, j);
  }

  const minutesMode = ctx.config.budget.unit === 'minutes';
  const prices = ctx.config.accounting.estimated?.prices ?? {};
  const unpriced = new Set<string>();
  const rows = new Map<string, ComputeRow>();
  const repository = repoName(ctx.repo);
  for (const j of [...jobs.values()].sort((a, b) => a.id - b.id)) {
    const minutes = billableJobMinutes(j);
    if (minutes === null || j.startedAt === null) continue;
    const day = dayOf(new Date(j.startedAt));
    if (!inScope(day)) continue;
    const os = osOf(j.labels);
    const standard = isStandardHosted(j);
    // Larger and other non-standard hosted runners bill under their own SKUs
    // at their own rates: only an exact-label price can price them.
    const sku = standard && os ? `actions_${os}` : `actions_${os ?? 'unknown'}_nonstandard`;
    const exact = j.labels.map((l) => prices[l]).find((p) => typeof p === 'number');
    const price = exact ?? (standard && os ? prices[os] : undefined);
    const key = JSON.stringify([day, sku]);
    const row = rows.get(key) ?? {
      day,
      sku,
      repository,
      minutes: 0,
      grossUsd: minutesMode ? null : 0,
      discountUsd: null,
      netUsd: null,
    };
    row.minutes += minutes;
    if (!minutesMode) {
      if (price === undefined) {
        unpriced.add(j.labels.join(',') || '(no label)');
        row.grossUsd = null;
      } else if (row.grossUsd !== null) {
        row.grossUsd = round6(row.grossUsd + minutes * price);
      }
    }
    rows.set(key, row);
  }
  const compute = sortRows([...rows.values()]);
  return {
    source: 'estimated',
    period: ctx.period,
    compute,
    otherActionsNetUsd: null,
    latestComputeDay: latestDay(compute.filter((r) => r.minutes > 0)),
    truncated,
    unpricedLabels: [...unpriced].sort(),
    // Recorded so the policy can refuse facts priced under other prices.
    prices: { ...prices },
  };
}

// ---------------------------------------------------------------------------
// Activity
// ---------------------------------------------------------------------------

/** Whether some run created on `day` used the account's hosted minutes. */
async function billableRunOn(ctx: Ctx, day: string): Promise<boolean> {
  const l = await listRuns(
    ctx.t,
    ctx.repo,
    `status=completed&created=${day}`,
    `listing completed workflow runs of ${ctx.repo} created on ${day}`,
  );
  const candidates = l.items.filter((r) => !isFreeRun(r) && r.conclusion !== 'skipped');
  for (const run of candidates.slice(0, MAX_JOB_READS_PER_DAY)) {
    try {
      const jobs = await listJobs(ctx.t, ctx.repo, run.id, 'all');
      // A cut-short job list could hide a billable job behind the free ones.
      if (jobs.truncated || jobs.items.some((j) => billableJobMinutes(j) !== null)) return true;
    } catch {
      // Unreadable jobs: assume the run was billable, so a gap is not hidden.
      return true;
    }
  }
  // Runs left unread, or a listing cut short, could still be billable.
  return candidates.length > MAX_JOB_READS_PER_DAY || l.truncated;
}

/** The recent-run window start (see `recentWindowStartMs`), on a whole second: the `created` qualifier's precision. */
function recentWindowStart(now: Date, staleAfterHours: number): Date {
  return new Date(Math.floor(recentWindowStartMs(now.getTime(), staleAfterHours) / 1000) * 1000);
}

async function activity(ctx: Ctx, usage: UsageFacts | null): Promise<ActivityFacts> {
  const since = recentWindowStart(ctx.now, ctx.config.accounting.staleAfterHours);
  const what = `listing recent workflow runs of ${ctx.repo}`;
  const recentP = getOk(ctx.t, `${repoPath(ctx.repo)}/actions/runs?created=${encodeURIComponent(`>=${isoSeconds(since)}`)}&per_page=30`, what).then(
    (res) => {
      const raw = listOf('workflow_runs')(res.body);
      if (raw === null) throw invalid(what, 'the list is missing');
      const runs = raw.map((x) => parseRun(x, what));
      // A full page of free runs may hide a billable one behind it.
      return runs.length >= 30 || runs.some((r) => !isFreeRun(r));
    },
  );

  const checkedDays: string[] = [];
  if (usage) {
    // Must match the policy's notion of a day with usage: counted rows with minutes > 0.
    const repos =
      ctx.config.accounting.mode === 'billing' && ctx.config.accounting.repositories
        ? new Set(ctx.config.accounting.repositories.map((r) => r.toLowerCase()))
        : null;
    const withUsage = new Set(
      usage.compute
        .filter((r) => r.minutes > 0 && (repos === null || (r.repository !== null && repos.has(r.repository.toLowerCase()))))
        .map((r) => r.day),
    );
    const availableFrom = ctx.config.accounting.availableFrom;
    const start = periodStart(ctx.period);
    const from = availableFrom && availableFrom > start ? availableFrom : start;
    for (let d = from; d <= addDays(ctx.today, -2); d = addDays(d, 1)) {
      if (!withUsage.has(d)) checkedDays.push(d);
    }
  }
  const [billable, recentBillableRun] = await Promise.all([
    mapLimit(checkedDays, CONCURRENCY, (d) => billableRunOn(ctx, d)),
    recentP,
  ]);
  return {
    checkedDays,
    billableRunDays: checkedDays.filter((_, i) => billable[i]),
    recentBillableRun,
    recentWindowHours: round6((ctx.now.getTime() - since.getTime()) / HOUR_MS),
  };
}

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

async function health(ctx: Ctx, branch: string): Promise<HealthFacts> {
  const sha = await readBranchSha(ctx.t, ctx.repo, branch);
  const workflows = await mapLimit(ctx.config.health?.workflows ?? [], CONCURRENCY, async (wf) => {
    const file = basename(wf.file);
    const what = `listing runs of workflow ${file} for ${branch} in ${ctx.repo}`;
    const res = await getOk(
      ctx.t,
      `${repoPath(ctx.repo)}/actions/workflows/${encodeURIComponent(file)}/runs?branch=${encodeURIComponent(branch)}&head_sha=${sha}&per_page=20`,
      what,
    );
    const raw = listOf('workflow_runs')(res.body);
    if (raw === null) throw invalid(what, 'the list is missing');
    const runs = raw
      .map((x) => parseRun(x, what))
      .filter((r) => r.headSha === sha)
      .map((r) => ({ id: r.id, status: r.status, conclusion: r.conclusion, runAttempt: r.runAttempt, event: r.event }));
    return { file: wf.file, event: wf.event ?? null, runs };
  });
  return { branch, sha, workflows };
}

// ---------------------------------------------------------------------------
// Failures
// ---------------------------------------------------------------------------

/** Whether `rule` could apply to a run of `run.path` triggered by `run.event`. */
export function ruleCouldMatch(rule: IgnoreRule, run: Pick<Run, 'path' | 'event'>): boolean {
  const file = workflowFile(run.path);
  const wfMatch = rule.workflow.includes('/') ? file === rule.workflow : basename(file) === rule.workflow;
  return wfMatch && (rule.event === undefined || rule.event === run.event);
}

async function runDetail(ctx: Ctx, run: Run): Promise<FailedRun['detail']> {
  try {
    const jobs = await listJobs(ctx.t, ctx.repo, run.id, 'latest');
    const failed = jobs.items.filter((j) => j.conclusion !== null && FAILED_JOB.has(j.conclusion));
    const failedJobs = [];
    for (const j of failed) {
      const what = `reading annotations of job ${j.id} in ${ctx.repo}`;
      const res = await getOk(ctx.t, `${repoPath(ctx.repo)}/check-runs/${j.id}/annotations?per_page=100`, what);
      if (!Array.isArray(res.body)) return undefined;
      const failureAnnotations = res.body.flatMap((a) => {
        const o = a as { annotation_level?: unknown; message?: unknown } | null;
        return o && o.annotation_level === 'failure' && typeof o.message === 'string' ? [o.message] : [];
      });
      failedJobs.push({ name: j.name, failureAnnotations });
    }
    if (jobs.truncated) return undefined;
    return { failedJobs };
  } catch {
    // Unreadable detail (annotations need Checks: read, which fine-grained
    // tokens cannot grant): leave it absent, so the run keeps counting.
    return undefined;
  }
}

async function failures(ctx: Ctx): Promise<FailureFacts> {
  const cfg = ctx.config.failures!;
  const since = new Date(ctx.now.getTime() - cfg.windowHours * 3_600_000);
  const sinceIso = isoSeconds(since);
  // One `status=completed` listing; conclusions are filtered here (an
  // unknown status value makes GitHub silently return nothing).
  const l = await listRuns(
    ctx.t,
    ctx.repo,
    `status=completed&created=${encodeURIComponent(`>=${sinceIso}`)}`,
    `listing completed workflow runs of ${ctx.repo} since ${sinceIso}`,
  );
  const runs = l.items.filter((r) => Date.parse(r.createdAt) >= since.getTime());
  const activeRules = (cfg.ignore ?? []).filter((r) => isActiveAt(r.expires, ctx.now));
  const failedRuns = runs.filter((r) => r.conclusion !== null && FAILED_RUN.has(r.conclusion));
  const failed = await mapLimit(failedRuns, CONCURRENCY, async (r): Promise<FailedRun> => {
    const f: FailedRun = {
      id: r.id,
      workflow: r.path,
      name: r.name,
      event: r.event,
      headSha: r.headSha,
      headBranch: r.headBranch,
      conclusion: r.conclusion as string,
      runAttempt: r.runAttempt,
      createdAt: r.createdAt,
    };
    if (activeRules.some((rule) => ruleCouldMatch(rule, r))) {
      const detail = await runDetail(ctx, r);
      if (detail) f.detail = detail;
    }
    return f;
  });
  return {
    windowHours: cfg.windowHours,
    since: since.toISOString(),
    failed,
    rerun: runs
      .filter((r) => r.runAttempt > 1)
      .map((r) => ({ id: r.id, workflow: r.path, headSha: r.headSha, runAttempt: r.runAttempt })),
    truncated: l.truncated,
  };
}

// ---------------------------------------------------------------------------
// Pull requests
// ---------------------------------------------------------------------------

async function pullRequests(ctx: Ctx): Promise<PullRequestFacts> {
  const l = await listPulls(ctx.t, ctx.repo, 'state=open', 10);
  return {
    open: l.items.map((p) => ({
      number: p.number,
      draft: p.draft,
      author: p.author,
      authorType: p.authorType,
      labels: p.labels,
      headRef: p.headRef,
    })),
    truncated: l.truncated,
  };
}
