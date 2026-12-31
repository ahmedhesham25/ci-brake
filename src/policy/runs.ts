/** Failure, default-branch health and PR concurrency rules. */
import { isActiveAt } from '../time.js';
import type {
  Config,
  FailedRun,
  FailureFacts,
  Finding,
  HealthFacts,
  IgnoreRule,
  MainState,
  PullRequestFacts,
  Report,
} from '../types.js';
import { count, finding, list, plural, shortSha } from './format.js';

/** The runner's generic last annotation on any failed step; it says nothing about why. */
const GENERIC_EXIT_ANNOTATION = /^Process completed with exit code \d+\.?$/;

function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** A run path without the `@ref` suffix some run paths carry (as the collector strips it). */
function withoutRef(path: string): string {
  const at = path.indexOf('@');
  return at >= 0 ? path.slice(0, at) : path;
}

/** Whether an active ignore rule covers this failed run (see `IgnoreRule`). */
export function ignoreRuleMatches(rule: IgnoreRule, run: FailedRun): boolean {
  const file = withoutRef(run.workflow);
  if (rule.workflow !== run.workflow && rule.workflow !== file && rule.workflow !== basename(file)) return false;
  if (rule.event !== undefined && rule.event !== run.event) return false;
  const jobs = run.detail?.failedJobs;
  if (!jobs || jobs.length !== 1) return false;
  const job = jobs[0];
  if (!job || job.name !== rule.onlyFailedJob) return false;
  if (rule.annotationPrefix !== undefined) {
    const prefix = rule.annotationPrefix;
    const meaningful = job.failureAnnotations.map((a) => a.trim()).filter((a) => !GENERIC_EXIT_ANNOTATION.test(a));
    if (meaningful.length === 0 || !meaningful.every((a) => a.startsWith(prefix))) return false;
  }
  return true;
}

export function assessFailures(
  config: NonNullable<Config['failures']>,
  facts: FailureFacts,
  now: Date,
): { view: NonNullable<Report['failures']>; findings: Finding[] } {
  const findings: Finding[] = [];
  const rules = config.ignore ?? [];
  const active: IgnoreRule[] = [];
  for (const rule of rules) {
    if (isActiveAt(rule.expires, now)) active.push(rule);
    else {
      findings.push(
        finding('ignore_rule.expired', `Ignore rule ${rule.id} expired (${rule.expires}) and has no effect.`, {
          ruleId: rule.id,
          expires: rule.expires,
        }),
      );
    }
  }

  const ignored: Array<{ runId: number; ruleId: string }> = [];
  const counted: FailedRun[] = [];
  for (const run of facts.failed) {
    const rule = active.find((r) => ignoreRuleMatches(r, run));
    if (rule) ignored.push({ runId: run.id, ruleId: rule.id });
    else counted.push(run);
  }
  if (ignored.length) {
    const ruleIds = [...new Set(ignored.map((i) => i.ruleId))];
    findings.push(
      finding('failures.ignored', `${plural(ignored.length, 'failed run')} matched ignore rule ${list(ruleIds)} and were not counted.`, {
        count: ignored.length,
        ruleIds,
      }),
    );
  }

  if (counted.length > config.maxInWindow) {
    findings.push(
      finding(
        'failures.window',
        `${plural(counted.length, 'failed run')} in the last ${count(config.windowHours)} h (largest allowed ${count(config.maxInWindow)}).`,
        { counted: counted.length, maxInWindow: config.maxInWindow, windowHours: config.windowHours },
      ),
    );
  }

  const perCommit = new Map<string, number>();
  for (const run of counted) perCommit.set(run.headSha, (perCommit.get(run.headSha) ?? 0) + 1);
  const commits = [...perCommit.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  for (const [sha, n] of commits) {
    if (n > config.maxPerCommit) {
      findings.push(
        finding(
          'failures.per_commit',
          `${plural(n, 'failed run')} on commit ${shortSha(sha)} (largest allowed ${count(config.maxPerCommit)}).`,
          { sha, count: n, maxPerCommit: config.maxPerCommit },
        ),
      );
    }
  }

  const maxReruns = facts.rerun.reduce((m, r) => Math.max(m, r.runAttempt - 1), 0);
  if (config.maxRerunsPerRun !== undefined) {
    const max = config.maxRerunsPerRun;
    const over = facts.rerun
      .filter((r) => r.runAttempt - 1 > max)
      .map((r) => ({ runId: r.id, workflow: r.workflow, reruns: r.runAttempt - 1 }));
    if (over.length) {
      findings.push(
        finding(
          'failures.reruns',
          `${plural(over.length, 'run')} re-run more than ${plural(max, 'time')} (most: ${count(maxReruns)}).`,
          { runs: over, maxRerunsPerRun: max },
        ),
      );
    }
  }

  if (facts.truncated) {
    findings.push(
      finding('collect.truncated', 'The failed-run listing hit an API limit, so failure counts are only a lower bound.', {
        source: 'failures',
      }),
    );
  }

  const worst = commits[0];
  return {
    view: {
      windowHours: config.windowHours,
      counted: counted.length,
      ignored,
      worstCommit: worst ? { sha: worst[0], count: worst[1] } : null,
      maxReruns,
      truncated: facts.truncated,
    },
    findings,
  };
}

type RunList = HealthFacts['workflows'][number]['runs'];

/** CI state of one workflow's runs for the tip commit. */
export function workflowState(runs: RunList): Exclude<MainState, 'unknown'> {
  if (runs.some((r) => r.status === 'completed' && r.conclusion === 'success')) return 'success';
  if (runs.some((r) => r.status !== 'completed')) return 'in_progress';
  if (runs.some((r) => r.status === 'completed')) return 'failure';
  return 'unvalidated';
}

const STATE_RANK: Record<MainState, number> = { unknown: 4, failure: 3, unvalidated: 2, in_progress: 1, success: 0 };

export function assessHealth(
  config: NonNullable<Config['health']>,
  facts: HealthFacts,
): { view: NonNullable<Report['health']>; findings: Finding[] } {
  const states: Array<{ file: string; state: MainState }> = config.workflows.map((w) => {
    const entry = facts.workflows.find(
      (f) =>
        (f.file === w.file || basename(f.file) === w.file || f.file === basename(w.file)) &&
        (w.event === undefined || f.event === w.event),
    );
    // Only runs for the configured event count. A run without `event` (hand-written facts) can't be told apart, so it stays.
    const runs = entry && w.event !== undefined ? entry.runs.filter((r) => r.event === undefined || r.event === w.event) : entry?.runs;
    return { file: w.file, state: runs ? workflowState(runs) : 'unknown' };
  });
  const overall = states.reduce<MainState>((acc, s) => (STATE_RANK[s.state] > STATE_RANK[acc] ? s.state : acc), 'success');
  const at = `${facts.branch} at ${shortSha(facts.sha)}`;
  const which = (state: MainState) => states.filter((s) => s.state === state).map((s) => s.file);
  const data = { branch: facts.branch, sha: facts.sha, workflows: states };
  const findings: Finding[] = [];
  switch (overall) {
    case 'unknown':
      findings.push(finding('main.unknown', `CI state of ${at} could not be read for ${list(which('unknown'))}.`, data));
      break;
    case 'failure':
      findings.push(finding('main.failed', `CI on ${at} did not succeed: ${list(which('failure'))}.`, data));
      break;
    case 'unvalidated':
      findings.push(finding('main.unvalidated', `No CI run validates ${at}: ${list(which('unvalidated'))}.`, data));
      break;
    case 'in_progress':
      findings.push(finding('main.in_progress', `CI on ${at} is still running: ${list(which('in_progress'))}.`, data));
      break;
    case 'success':
      break;
  }
  return { view: { branch: facts.branch, sha: facts.sha, state: overall }, findings };
}

export function assessConcurrency(
  config: NonNullable<Config['concurrency']>,
  facts: PullRequestFacts | null,
  supplied: number | null,
): { view: NonNullable<Report['concurrency']>; findings: Finding[] } {
  const findings: Finding[] = [];
  let measured: number | null = null;
  let counted: number[] = [];
  if (facts) {
    const excludeAuthors = new Set((config.excludeAuthors ?? []).map((a) => a.toLowerCase()));
    const only = config.onlyLabels ? new Set(config.onlyLabels.map((l) => l.toLowerCase())) : null;
    const excludeLabels = new Set((config.excludeLabels ?? []).map((l) => l.toLowerCase()));
    counted = facts.open
      .filter((pr) => {
        if (pr.draft) return false;
        if (config.excludeBots && pr.authorType === 'Bot') return false;
        if (excludeAuthors.has(pr.author.toLowerCase())) return false;
        const labels = pr.labels.map((l) => l.toLowerCase());
        if (only && !labels.some((l) => only.has(l))) return false;
        if (labels.some((l) => excludeLabels.has(l))) return false;
        return true;
      })
      .map((pr) => pr.number)
      .sort((a, b) => a - b);
    measured = counted.length;
    if (facts.truncated) {
      findings.push(
        finding('collect.truncated', 'The pull request listing hit an API limit, so the PR count is only a lower bound.', {
          source: 'pullRequests',
        }),
      );
    }
  }
  const used = measured === null && supplied === null ? null : Math.max(measured ?? 0, supplied ?? 0);
  const limit = config.maxReadyPRs;
  if (used !== null && used >= limit) {
    findings.push(
      finding(
        'concurrency.slots_full',
        `${plural(used, 'ready PR')} in flight and the largest allowed is ${count(limit)}: wait for one to merge or close.`,
        { used, measured, supplied, maxReadyPRs: limit },
      ),
    );
  }
  return { view: { measured, supplied, used, limit, counted }, findings };
}
