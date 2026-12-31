/** Paginated listings of runs, jobs and pull requests. */
import type { Transport } from '../types.js';
import { type Paged, paginate, repoPath } from './http.js';
import { type Job, type Pull, type Run, arrayBody, listOf, parseJob, parsePull, parseRun } from './model.js';

/**
 * GitHub returns at most 1,000 runs for a filtered listing (10 pages of
 * 100), and its `total_count` is capped separately, so it is never trusted.
 */
export const MAX_RUN_PAGES = 10;

/** `query` is the filter part, e.g. `status=completed&created=2026-01-02`. */
export function listRuns(transport: Transport, repository: string, query: string, what: string): Promise<Paged<Run>> {
  return paginate(transport, `${repoPath(repository)}/actions/runs?${query}&per_page=100`, {
    what,
    extract: listOf('workflow_runs'),
    parse: (x) => parseRun(x, what),
    perPage: 100,
    maxPages: MAX_RUN_PAGES,
  });
}

/**
 * A run's jobs. `all` returns every attempt's jobs (each attempt is billed),
 * `latest` only the latest attempt's.
 */
export function listJobs(
  transport: Transport,
  repository: string,
  runId: number,
  filter: 'all' | 'latest',
): Promise<Paged<Job>> {
  const what = `listing the jobs of run ${runId} in ${repository}`;
  return paginate(transport, `${repoPath(repository)}/actions/runs/${runId}/jobs?filter=${filter}&per_page=100`, {
    what,
    extract: listOf('jobs'),
    parse: (x) => parseJob(x, what),
    perPage: 100,
    maxPages: 10,
  });
}

export function listPulls(transport: Transport, repository: string, query: string, maxPages: number): Promise<Paged<Pull>> {
  const what = `listing pull requests of ${repository}`;
  return paginate(transport, `${repoPath(repository)}/pulls?${query}&per_page=100`, {
    what,
    extract: arrayBody,
    parse: (x) => parsePull(x, what),
    perPage: 100,
    maxPages,
  });
}

/** Runs `fn` over `items` with at most `limit` in flight, keeping order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
