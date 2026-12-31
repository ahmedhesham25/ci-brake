/**
 * The few fields ci-brake reads from GitHub's workflow-run, job and pull
 * request objects, validated on the way in, plus the billing heuristics that
 * several collectors share.
 */
import { isTimestamp } from '../time.js';
import type { RunnerOs } from '../types.js';
import { invalid } from './http.js';

export interface Run {
  id: number;
  name: string;
  /** Workflow file path, e.g. `.github/workflows/ci.yml`; `dynamic/...` for GitHub-managed runs. */
  path: string;
  event: string;
  status: string;
  conclusion: string | null;
  runAttempt: number;
  headSha: string;
  headBranch: string | null;
  headRepository: string | null;
  createdAt: string;
  /** PRs GitHub links to the run. They can belong to other repositories (forks), see `baseRepository`. */
  pullRequests: Array<{ number: number; baseRepository: string | null }>;
}

export interface Job {
  id: number;
  runId: number;
  name: string;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  labels: string[];
  runnerGroupName: string | null;
}

export interface Pull {
  number: number;
  draft: boolean;
  author: string;
  authorType: string;
  labels: string[];
  headRef: string;
  headRepository: string | null;
}

type Obj = Record<string, unknown>;

function obj(x: unknown, what: string, name: string): Obj {
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw invalid(what, `a ${name} is not an object`);
  return x as Obj;
}
function str(o: Obj, k: string, what: string, name: string): string {
  const v = o[k];
  if (typeof v !== 'string') throw invalid(what, `${name} field "${k}" is not a string`);
  return v;
}
function optStr(o: Obj, k: string, what: string, name: string): string | null {
  const v = o[k];
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') throw invalid(what, `${name} field "${k}" is not a string`);
  return v;
}
function int(o: Obj, k: string, what: string, name: string): number {
  const v = o[k];
  if (typeof v !== 'number' || !Number.isInteger(v)) throw invalid(what, `${name} field "${k}" is not an integer`);
  return v;
}
function time(o: Obj, k: string, what: string, name: string): string | null {
  const v = optStr(o, k, what, name);
  if (v !== null && !isTimestamp(v)) throw invalid(what, `${name} field "${k}" is not a time`);
  return v;
}
function repoFullName(x: unknown): string | null {
  if (!x || typeof x !== 'object') return null;
  const o = x as Obj;
  if (typeof o['full_name'] === 'string') return o['full_name'];
  // A run's pull_requests[].base.repo carries only `name` and an API `url`.
  if (typeof o['url'] === 'string') {
    const m = /\/repos\/([^/]+\/[^/]+)$/.exec(o['url']);
    if (m?.[1]) return m[1];
  }
  return null;
}

export function parseRun(x: unknown, what: string): Run {
  const o = obj(x, what, 'workflow run');
  const n = 'workflow run';
  const prs = Array.isArray(o['pull_requests']) ? o['pull_requests'] : [];
  const attempt = o['run_attempt'];
  const createdAt = time(o, 'created_at', what, n);
  if (createdAt === null) throw invalid(what, 'workflow run field "created_at" is missing');
  return {
    id: int(o, 'id', what, n),
    name: optStr(o, 'name', what, n) ?? '',
    path: optStr(o, 'path', what, n) ?? '',
    event: str(o, 'event', what, n),
    status: optStr(o, 'status', what, n) ?? 'unknown',
    conclusion: optStr(o, 'conclusion', what, n),
    runAttempt: typeof attempt === 'number' && Number.isInteger(attempt) && attempt > 0 ? attempt : 1,
    headSha: str(o, 'head_sha', what, n),
    headBranch: optStr(o, 'head_branch', what, n),
    headRepository: repoFullName(o['head_repository']),
    createdAt,
    pullRequests: prs.flatMap((p) => {
      if (!p || typeof p !== 'object') return [];
      const po = p as Obj;
      if (typeof po['number'] !== 'number') return [];
      const base = po['base'] && typeof po['base'] === 'object' ? (po['base'] as Obj)['repo'] : undefined;
      return [{ number: po['number'], baseRepository: repoFullName(base) }];
    }),
  };
}

export function parseJob(x: unknown, what: string): Job {
  const o = obj(x, what, 'job');
  const n = 'job';
  const labels = o['labels'];
  if (labels !== undefined && labels !== null && !(Array.isArray(labels) && labels.every((l) => typeof l === 'string'))) {
    throw invalid(what, 'job field "labels" is not a list of strings');
  }
  return {
    id: int(o, 'id', what, n),
    runId: int(o, 'run_id', what, n),
    name: optStr(o, 'name', what, n) ?? '',
    status: optStr(o, 'status', what, n) ?? 'unknown',
    conclusion: optStr(o, 'conclusion', what, n),
    startedAt: time(o, 'started_at', what, n),
    completedAt: time(o, 'completed_at', what, n),
    labels: (labels as string[] | null | undefined) ?? [],
    runnerGroupName: optStr(o, 'runner_group_name', what, n),
  };
}

export function parsePull(x: unknown, what: string): Pull {
  const o = obj(x, what, 'pull request');
  const n = 'pull request';
  const user = obj(o['user'], what, 'pull request user');
  const head = obj(o['head'], what, 'pull request head');
  const labels = Array.isArray(o['labels']) ? o['labels'] : [];
  return {
    number: int(o, 'number', what, n),
    draft: o['draft'] === true,
    author: str(user, 'login', what, 'pull request user'),
    authorType: optStr(user, 'type', what, 'pull request user') ?? 'User',
    labels: labels.flatMap((l) =>
      l && typeof l === 'object' && typeof (l as Obj)['name'] === 'string' ? [(l as Obj)['name'] as string] : [],
    ),
    headRef: str(head, 'ref', what, 'pull request head'),
    headRepository: repoFullName(head['repo']),
  };
}

export const listOf =
  (key: string) =>
  (body: unknown): unknown[] | null => {
    if (!body || typeof body !== 'object') return null;
    const v = (body as Obj)[key];
    return Array.isArray(v) ? v : null;
  };

export const arrayBody = (body: unknown): unknown[] | null => (Array.isArray(body) ? body : null);

// ---------------------------------------------------------------------------
// Billing heuristics
// ---------------------------------------------------------------------------

/**
 * Dependabot's own update runs (event `dynamic`, path `dynamic/dependabot/...`)
 * do not use the account's Actions minutes. Other `dynamic` runs (Copilot
 * coding agent, code scanning default setup, ...) run on the account's
 * minutes, so they count as billable: treating them as free could hide a
 * gap in billing data.
 */
export function isFreeRun(run: Pick<Run, 'event' | 'path'>): boolean {
  return run.event === 'dynamic' && run.path.startsWith('dynamic/dependabot/');
}

/**
 * Self-hosted runners always carry the `self-hosted` label. Larger
 * GitHub-hosted runners can sit in custom runner groups with custom labels,
 * so a runner group other than "GitHub Actions" alone does not prove a job
 * was free: such jobs are treated as hosted (billable), the conservative side
 * for both estimates and gap detection.
 */
export function isSelfHosted(job: Pick<Job, 'labels'>): boolean {
  return job.labels.some((l) => l.toLowerCase() === 'self-hosted');
}

/** The runner group of GitHub's standard hosted runners. */
export const STANDARD_RUNNER_GROUP = 'GitHub Actions';

/**
 * A standard GitHub-hosted runner (e.g. `ubuntu-latest`), billed at the
 * per-OS rate. Larger runners sit in other groups and bill under other SKUs.
 */
export function isStandardHosted(job: Pick<Job, 'labels' | 'runnerGroupName'>): boolean {
  return !isSelfHosted(job) && job.runnerGroupName === STANDARD_RUNNER_GROUP;
}

/** Older Dependabot jobs carried a `dependabot` label. */
export function isDependabotJob(job: Pick<Job, 'labels'>): boolean {
  return job.labels.some((l) => l.toLowerCase() === 'dependabot');
}

/**
 * Minutes GitHub bills for one job: each job is rounded up to a whole
 * minute, with a 1-minute minimum (timestamps have second resolution, so a
 * short job can start and complete in the same second). Null when the job
 * does not count (never ran, skipped, self-hosted or Dependabot).
 */
export function billableJobMinutes(job: Job): number | null {
  if (!job.startedAt || !job.completedAt || job.conclusion === 'skipped') return null;
  if (isSelfHosted(job) || isDependabotJob(job)) return null;
  const ms = Date.parse(job.completedAt) - Date.parse(job.startedAt);
  return Math.max(1, Math.ceil(ms / 60_000));
}

/** Runner OS from a job's labels (`ubuntu-*`/`*linux*`, `windows-*`, `macos-*`), or null. */
export function osOf(labels: string[]): RunnerOs | null {
  for (const raw of labels) {
    const l = raw.toLowerCase();
    if (l.startsWith('ubuntu') || l.includes('linux')) return 'linux';
    if (l.startsWith('windows')) return 'windows';
    if (l.startsWith('macos')) return 'macos';
  }
  return null;
}

/** Strips a `@ref` suffix some run paths carry. */
export function workflowFile(path: string): string {
  const at = path.indexOf('@');
  return at >= 0 ? path.slice(0, at) : path;
}

export function basename(path: string): string {
  const p = workflowFile(path);
  return p.slice(p.lastIndexOf('/') + 1);
}
