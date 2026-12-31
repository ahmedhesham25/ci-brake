/** Informational, approximate per-workflow and per-PR minutes. Never feeds a decision. */
import type { Config, Transport } from '../types.js';
import { isoSeconds, limitConcurrency } from './http.js';
import { listJobs, listPulls, listRuns, mapLimit } from './lists.js';
import { type Pull, type Run, billableJobMinutes, isFreeRun } from './model.js';
import { CONCURRENCY } from './collect.js';

export interface Attribution {
  approximate: true;
  windowHours: number;
  runs: number;
  minutesByWorkflow: Record<string, number>;
  /** Keys: `#123`, `push:<branch>`, or `unattributed:<event>`. */
  minutesByPullRequest: Record<string, number>;
  /** The run listing hit its limit, or some runs' jobs could not be read: totals are a lower bound. */
  truncated: boolean;
  /** Runs whose jobs could not be read (left out of the totals). */
  unreadRuns: number;
}

const add = (m: Record<string, number>, k: string, v: number) => {
  m[k] = (m[k] ?? 0) + v;
};

/** The run's PR in this repository. Runs also list PRs of forks that share the commit. */
export function prKey(run: Run, repository: string, pulls: Pull[] | null): string | null {
  const own = run.pullRequests.find((p) => p.baseRepository === null || p.baseRepository === repository);
  if (own) return `#${own.number}`;
  if (pulls && run.headBranch !== null) {
    const pr = pulls.find(
      (p) =>
        p.headRef === run.headBranch &&
        (p.headRepository === null || run.headRepository === null || p.headRepository === run.headRepository),
    );
    if (pr) return `#${pr.number}`;
  }
  return null;
}

/**
 * Completed runs created in the last `hours` hours, their jobs (every
 * attempt, each job rounded up to a minute; self-hosted, skipped and
 * Dependabot jobs left out), summed by workflow name and by pull request.
 * Throws a GitHubFailure when the run listing itself cannot be read.
 */
export async function attribute(
  config: Config,
  opts: { transport: Transport; hours: number; now?: Date },
): Promise<Attribution> {
  const t = limitConcurrency(opts.transport, CONCURRENCY);
  const repo = config.github.repository;
  const now = opts.now ?? new Date();
  const since = isoSeconds(new Date(now.getTime() - opts.hours * 3_600_000));
  const listing = await listRuns(
    t,
    repo,
    `status=completed&created=${encodeURIComponent(`>=${since}`)}`,
    `listing completed workflow runs of ${repo} since ${since}`,
  );
  const runs = listing.items.filter((r) => !isFreeRun(r));

  let unreadRuns = 0;
  let truncated = listing.truncated;
  const minutes = await mapLimit(runs, CONCURRENCY, async (r) => {
    try {
      const jobs = await listJobs(t, repo, r.id, 'all');
      truncated ||= jobs.truncated;
      const seen = new Set<number>();
      let total = 0;
      for (const j of jobs.items) {
        if (seen.has(j.id)) continue;
        seen.add(j.id);
        total += billableJobMinutes(j) ?? 0;
      }
      return total;
    } catch {
      unreadRuns++;
      return null;
    }
  });

  // Head-branch matching needs the PR list only when some run has no PR link.
  let pulls: Pull[] | null = null;
  if (runs.some((r) => prKey(r, repo, null) === null)) {
    try {
      pulls = (await listPulls(t, repo, 'state=all&sort=updated&direction=desc', 1)).items;
    } catch {
      pulls = null;
    }
  }

  // Workflow names come from GitHub: no prototype, so "__proto__" or "constructor" is an ordinary key.
  const minutesByWorkflow: Record<string, number> = Object.create(null) as Record<string, number>;
  const minutesByPullRequest: Record<string, number> = Object.create(null) as Record<string, number>;
  runs.forEach((r, i) => {
    const m = minutes[i];
    if (m === null || m === undefined) return;
    add(minutesByWorkflow, r.name || r.path, m);
    const key =
      prKey(r, repo, pulls) ??
      (r.event === 'push' && r.headBranch !== null ? `push:${r.headBranch}` : `unattributed:${r.event}`);
    add(minutesByPullRequest, key, m);
  });

  return {
    approximate: true,
    windowHours: opts.hours,
    runs: runs.length,
    minutesByWorkflow,
    minutesByPullRequest,
    truncated: truncated || unreadRuns > 0,
    unreadRuns,
  };
}
