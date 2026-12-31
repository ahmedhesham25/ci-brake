/**
 * Facts file validation.
 *
 * Structural: every required field, its type and the shape of every
 * section, reporting all problems at once. Unknown keys are allowed, so a
 * facts file from a newer tool with additive fields still reads. Kept in
 * agreement with schema/facts.v1.json (a test mutates facts and checks that
 * both accept or reject the same documents).
 */
import type { Facts } from './types.js';
import { DAY_RE, PERIOD_RE, isDay, isPeriod, isTimestamp } from './time.js';

export type FactsValidation = { ok: true; facts: Facts } | { ok: false; errors: string[] };

type V = (v: unknown, path: string, errs: string[]) => void;

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
export const REPOSITORY_RE = /^[^/\s]+\/[^/\s]+$/;

const typeName = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

const str: V = (v, p, e) => {
  if (typeof v !== 'string') e.push(`${p}: expected a string, got ${typeName(v)}`);
};
const pattern =
  (re: RegExp, label: string, check: (s: string) => boolean = () => true): V =>
  (v, p, e) => {
    if (typeof v !== 'string') e.push(`${p}: expected ${label}, got ${typeName(v)}`);
    else if (!re.test(v) || !check(v)) e.push(`${p}: expected ${label}, got "${v.slice(0, 40)}"`);
  };
const day = pattern(DAY_RE, 'a UTC day (YYYY-MM-DD)', isDay);
const period = pattern(PERIOD_RE, 'a period (YYYY-MM)', isPeriod);
const iso = pattern(ISO_RE, 'a UTC ISO timestamp', isTimestamp);
const num =
  (min?: number): V =>
  (v, p, e) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) e.push(`${p}: expected a number, got ${typeName(v)}`);
    else if (min !== undefined && v < min) e.push(`${p}: expected a number >= ${min}`);
  };
const int =
  (min?: number): V =>
  (v, p, e) => {
    if (typeof v !== 'number' || !Number.isInteger(v)) e.push(`${p}: expected an integer, got ${typeName(v)}`);
    else if (min !== undefined && v < min) e.push(`${p}: expected an integer >= ${min}`);
  };
const bool: V = (v, p, e) => {
  if (typeof v !== 'boolean') e.push(`${p}: expected a boolean, got ${typeName(v)}`);
};
const oneOf =
  (values: readonly unknown[]): V =>
  (v, p, e) => {
    if (!values.includes(v)) e.push(`${p}: expected one of ${values.map((x) => JSON.stringify(x)).join(', ')}`);
  };
const nullable =
  (inner: V): V =>
  (v, p, e) => {
    if (v !== null) inner(v, p, e);
  };
const arr =
  (inner: V): V =>
  (v, p, e) => {
    if (!Array.isArray(v)) {
      e.push(`${p}: expected an array, got ${typeName(v)}`);
      return;
    }
    v.forEach((x, i) => inner(x, `${p}[${i}]`, e));
  };
const obj =
  (required: Record<string, V>, optional: Record<string, V> = {}): V =>
  (v, p, e) => {
    if (typeName(v) !== 'object') {
      e.push(`${p}: expected an object, got ${typeName(v)}`);
      return;
    }
    const o = v as Record<string, unknown>;
    for (const [k, check] of Object.entries(required)) {
      if (!(k in o)) e.push(`${p}.${k}: required`);
      else check(o[k], `${p}.${k}`, e);
    }
    for (const [k, check] of Object.entries(optional)) {
      if (k in o && o[k] !== undefined) check(o[k], `${p}.${k}`, e);
    }
  };

const computeRow = obj({
  day,
  sku: str,
  repository: nullable(str),
  minutes: num(0),
  grossUsd: nullable(num()),
  discountUsd: nullable(num()),
  netUsd: nullable(num()),
});

/** An open map of runner key (OS or label) to a price >= 0. */
const priceMap: V = (v, p, e) => {
  if (typeName(v) !== 'object') {
    e.push(`${p}: expected an object, got ${typeName(v)}`);
    return;
  }
  for (const [k, price] of Object.entries(v as Record<string, unknown>)) num(0)(price, `${p}.${k}`, e);
};

const usage = obj(
  {
    source: oneOf(['billing', 'estimated']),
    period,
    compute: arr(computeRow),
    otherActionsNetUsd: nullable(num()),
    latestComputeDay: nullable(day),
    truncated: bool,
    unpricedLabels: arr(str),
  },
  { prices: priceMap },
);

const activity = obj({
  checkedDays: arr(day),
  billableRunDays: arr(day),
  recentBillableRun: bool,
  recentWindowHours: num(0),
});

const health = obj({
  branch: str,
  sha: str,
  workflows: arr(
    obj({
      file: str,
      event: nullable(str),
      runs: arr(
        obj({ id: int(), status: str, conclusion: nullable(str), runAttempt: int(1) }, { event: str }),
      ),
    }),
  ),
});

const failedRun = obj(
  {
    id: int(),
    workflow: str,
    name: str,
    event: str,
    headSha: str,
    headBranch: nullable(str),
    conclusion: str,
    runAttempt: int(1),
    createdAt: iso,
  },
  { detail: obj({ failedJobs: arr(obj({ name: str, failureAnnotations: arr(str) })) }) },
);

const failures = obj({
  windowHours: num(0),
  since: iso,
  failed: arr(failedRun),
  rerun: arr(obj({ id: int(), workflow: str, headSha: str, runAttempt: int(1) })),
  truncated: bool,
});

const pullRequests = obj({
  open: arr(
    obj({ number: int(), draft: bool, author: str, authorType: str, labels: arr(str), headRef: str }),
  ),
  truncated: bool,
});

export const COLLECT_SOURCES = ['billing', 'activity', 'health', 'failures', 'pullRequests', 'estimate', 'repository'] as const;
export const COLLECT_KINDS = ['auth', 'not_found', 'rate_limited', 'network', 'invalid_response', 'unsupported'] as const;

const collectError = obj({ source: oneOf(COLLECT_SOURCES), kind: oneOf(COLLECT_KINDS), message: str }, { status: int() });

const facts = obj({
  schemaVersion: oneOf([1]),
  tool: obj({ name: oneOf(['ci-brake']), version: str }),
  collectedAt: iso,
  repository: pattern(REPOSITORY_RE, 'owner/name'),
  account: obj({ type: oneOf(['organization', 'user', 'enterprise']), login: str }),
  defaultBranch: nullable(str),
  usage: nullable(usage),
  activity: nullable(activity),
  health: nullable(health),
  failures: nullable(failures),
  pullRequests: nullable(pullRequests),
  errors: arr(collectError),
});

export function validateFacts(raw: unknown): FactsValidation {
  const errors: string[] = [];
  if (typeName(raw) === 'object' && (raw as { schemaVersion?: unknown }).schemaVersion !== 1) {
    const v = (raw as { schemaVersion?: unknown }).schemaVersion;
    return {
      ok: false,
      errors: [`facts.schemaVersion: this tool reads facts version 1, got ${JSON.stringify(v ?? null)}`],
    };
  }
  facts(raw, 'facts', errors);
  return errors.length ? { ok: false, errors } : { ok: true, facts: raw as Facts };
}
