/**
 * Policy validation and loading.
 *
 * The validator is strict on purpose: every error is collected (so an owner
 * fixes a file in one pass), unknown keys are errors at every level, and a
 * `null` left by `ci-brake init` is reported as a choice the owner still has
 * to make. There are no default spending limits.
 */
import { readFile } from 'node:fs/promises';

import { INTENTS, REASON_CODES, SPENDING_INTENTS } from './codes.js';
import { sha256 } from './digest.js';
import { DAY_RE, dayStartMs, expiryEndMs, isDay, isPeriod, isTimestamp } from './time.js';
import type { Config, ConfigSource, ReasonCode } from './types.js';

export type ConfigValidation =
  | { ok: true; config: Config; warnings: string[] }
  | { ok: false; errors: string[]; warnings: string[] };

export interface LoadedConfig {
  config: Config;
  source: ConfigSource;
  warnings: string[];
}

/** Thrown by the loaders; the CLI maps it to exit 78. */
export class ConfigError extends Error {
  constructor(
    message: string,
    readonly errors: string[] = [],
  ) {
    super(message);
    this.name = 'ConfigError';
  }
}

export const DEFAULT_CONFIG_PATH = '.github/ci-brake.json';

/**
 * Every key the validator accepts, by location (`[]` marks array items).
 * `accounting.estimated.prices` is an open map of runner OS or label to price.
 * A test checks this against schema/config.v1.json in both directions.
 */
export const CONFIG_SHAPE: Readonly<Record<string, readonly string[]>> = {
  '': [
    '$schema',
    'version',
    'github',
    'accounting',
    'budget',
    'estimates',
    'runaway',
    'failures',
    'health',
    'concurrency',
    'decision',
    'exceptions',
  ],
  github: ['repository', 'account', 'defaultBranch'],
  'github.account': ['type', 'login'],
  accounting: ['mode', 'availableFrom', 'staleAfterHours', 'repositories', 'minutesSku', 'estimated'],
  'accounting.estimated': ['prices'],
  budget: ['unit', 'allowance', 'allocation', 'earlyPause', 'maxBilledUsd', 'pricePerMinute', 'requireInFlight'],
  'budget.earlyPause': ['amount', 'beforeDay'],
  estimates: SPENDING_INTENTS,
  runaway: ['maxDaily'],
  failures: ['windowHours', 'maxInWindow', 'maxPerCommit', 'maxRerunsPerRun', 'ignore'],
  'failures.ignore[]': [
    'id',
    'workflow',
    'event',
    'onlyFailedJob',
    'annotationPrefix',
    'expires',
    'approvedBy',
    'approvedOn',
    'reason',
  ],
  health: ['workflows'],
  'health.workflows[]': ['file', 'event'],
  concurrency: ['maxReadyPRs', 'excludeBots', 'excludeAuthors', 'onlyLabels', 'excludeLabels'],
  decision: ['ttlSeconds', 'maxFactsAgeSeconds'],
  'exceptions[]': ['id', 'approvedBy', 'approvedOn', 'reason', 'expires', 'intents', 'overrides', 'periodCap'],
  'exceptions[].periodCap': ['period', 'amount', 'baseline'],
};

/** `owner/name`, GitHub's allowed characters. */
const REPOSITORY_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** A normalized SKU, as the collector writes it. */
const SKU_RE = /^[a-z0-9_]+$/;
/** An ISO timestamp with an explicit zone, so expiry never depends on the local clock. */
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

const OWNER_CHOICE = "not set — this is the owner's choice (see docs/configuration.md)";

type Obj = Record<string, unknown>;

interface NumberRule {
  min?: number;
  /** Exclusive lower bound. */
  above?: number;
  max?: number;
  integer?: boolean;
}

function join(path: string, key: string): string {
  return path === '' ? key : `${path}.${key}`;
}

/** Whether `s` is a valid `expires` value: an inclusive UTC day or a zoned ISO timestamp. */
export function isExpires(s: unknown): s is string {
  if (typeof s !== 'string') return false;
  if (DAY_RE.test(s)) return isDay(s);
  return TIMESTAMP_RE.test(s) && isTimestamp(s);
}

/** Collects errors and warnings while walking one config value. */
class Checker {
  readonly errors: string[] = [];
  readonly warnings: string[] = [];

  error(path: string, problem: string): void {
    this.errors.push(`${path}: ${problem}`);
  }

  warn(path: string, problem: string): void {
    this.warnings.push(`${path}: ${problem}`);
  }

  /**
   * An object, or undefined when absent (an error when required) or invalid.
   * Keys not listed under `shapeKey` in CONFIG_SHAPE are reported; pass null
   * to check keys yourself.
   */
  object(path: string, v: unknown, shapeKey: string | null, required: boolean): Obj | undefined {
    if (v === undefined) {
      if (required) this.error(path, 'required');
      return undefined;
    }
    if (v === null || typeof v !== 'object' || Array.isArray(v)) {
      this.error(path, v === null ? 'not set' : 'must be an object');
      return undefined;
    }
    const o = v as Obj;
    const allowed = shapeKey === null ? undefined : CONFIG_SHAPE[shapeKey];
    if (allowed) {
      for (const k of Object.keys(o)) {
        if (!allowed.includes(k)) this.error(join(path, k), 'unknown key');
      }
    }
    return o;
  }

  number(path: string, v: unknown, rule: NumberRule, required: boolean): number | undefined {
    if (v === undefined) {
      if (required) this.error(path, OWNER_CHOICE);
      return undefined;
    }
    if (v === null) {
      this.error(path, OWNER_CHOICE);
      return undefined;
    }
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      this.error(path, 'must be a finite number');
      return undefined;
    }
    if (rule.integer && !Number.isInteger(v)) {
      this.error(path, 'must be an integer');
      return undefined;
    }
    if (rule.min !== undefined && v < rule.min) {
      this.error(path, `must be ≥ ${rule.min}`);
      return undefined;
    }
    if (rule.above !== undefined && v <= rule.above) {
      this.error(path, `must be > ${rule.above}`);
      return undefined;
    }
    if (rule.max !== undefined && v > rule.max) {
      this.error(path, `must be ≤ ${rule.max}`);
      return undefined;
    }
    return v;
  }

  string(path: string, v: unknown, required: boolean): string | undefined {
    if (v === undefined) {
      if (required) this.error(path, 'required');
      return undefined;
    }
    if (typeof v !== 'string' || v.trim() === '') {
      this.error(path, v === null ? 'not set' : 'must be a non-empty string');
      return undefined;
    }
    return v;
  }

  oneOf<T extends string>(path: string, v: unknown, values: readonly T[], required: boolean): T | undefined {
    const s = this.string(path, v, required);
    if (s === undefined) return undefined;
    if (!(values as readonly string[]).includes(s)) {
      this.error(path, `must be one of ${values.join(', ')}`);
      return undefined;
    }
    return s as T;
  }

  boolean(path: string, v: unknown): boolean | undefined {
    if (v === undefined) return undefined;
    if (typeof v !== 'boolean') {
      this.error(path, v === null ? 'not set' : 'must be true or false');
      return undefined;
    }
    return v;
  }

  day(path: string, v: unknown, required: boolean): string | undefined {
    const s = this.string(path, v, required);
    if (s === undefined) return undefined;
    if (!isDay(s)) {
      this.error(path, 'must be a calendar day, YYYY-MM-DD');
      return undefined;
    }
    return s;
  }

  /** An expiry must not end before the approval day. */
  notBefore(path: string, expires: string | undefined, approvedOn: string | undefined): void {
    if (expires !== undefined && approvedOn !== undefined && expiryEndMs(expires) <= dayStartMs(approvedOn)) {
      this.error(path, `ends before approvedOn (${approvedOn})`);
    }
  }

  expires(path: string, v: unknown): string | undefined {
    const s = this.string(path, v, true);
    if (s === undefined) return undefined;
    if (!isExpires(s)) {
      this.error(path, 'must be YYYY-MM-DD (inclusive, UTC) or an ISO timestamp with a zone (Z or ±hh:mm)');
      return undefined;
    }
    return s;
  }

  array(path: string, v: unknown, required: boolean, nonEmpty: boolean): unknown[] | undefined {
    if (v === undefined) {
      if (required) this.error(path, 'required');
      return undefined;
    }
    if (!Array.isArray(v)) {
      this.error(path, v === null ? 'not set' : 'must be an array');
      return undefined;
    }
    if (nonEmpty && v.length === 0) {
      this.error(path, 'must not be empty');
      return undefined;
    }
    return v;
  }

  strings(path: string, v: unknown, nonEmpty = false): string[] | undefined {
    const arr = this.array(path, v, false, nonEmpty);
    if (!arr) return undefined;
    const out: string[] = [];
    arr.forEach((item, i) => {
      const s = this.string(`${path}[${i}]`, item, true);
      if (s !== undefined) out.push(s);
    });
    return out;
  }
}

/** Collects every error (path: problem); rejects unknown keys and unfilled placeholders. */
export function validateConfig(raw: unknown): ConfigValidation {
  const c = new Checker();
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['config: must be a JSON object'], warnings: [] };
  }
  const root = c.object('', raw, '', true) as Obj;

  if (root['$schema'] !== undefined && typeof root['$schema'] !== 'string') {
    c.error('$schema', 'must be a string');
  }
  if (root['version'] === undefined) c.error('version', 'required');
  else if (root['version'] !== 1) c.error('version', 'must be 1');

  checkGithub(c, root);
  const budget = c.object('budget', root['budget'], 'budget', true);
  const unit = budget ? c.oneOf('budget.unit', budget['unit'], ['usd', 'minutes'], true) : undefined;
  const mode = checkAccounting(c, root, unit);
  if (budget) checkBudget(c, budget, unit, mode);
  checkEstimates(c, root);

  const runaway = c.object('runaway', root['runaway'], 'runaway', false);
  if (runaway) c.number('runaway.maxDaily', runaway['maxDaily'], { min: 0 }, true);

  checkFailures(c, root);
  checkHealth(c, root);
  checkConcurrency(c, root);

  const decision = c.object('decision', root['decision'], 'decision', false);
  if (decision) {
    c.number('decision.ttlSeconds', decision['ttlSeconds'], { integer: true, min: 1, max: 3600 }, false);
    c.number('decision.maxFactsAgeSeconds', decision['maxFactsAgeSeconds'], { min: 1 }, false);
  }

  const allocation = budget && typeof budget['allocation'] === 'number' ? budget['allocation'] : undefined;
  checkExceptions(c, root, allocation);

  if (c.errors.length) return { ok: false, errors: c.errors, warnings: c.warnings };
  return { ok: true, config: raw as Config, warnings: c.warnings };
}

function checkGithub(c: Checker, root: Obj): void {
  const github = c.object('github', root['github'], 'github', true);
  if (!github) return;
  const repo = c.string('github.repository', github['repository'], true);
  if (repo !== undefined && !REPOSITORY_RE.test(repo)) c.error('github.repository', 'must be owner/name');
  const account = c.object('github.account', github['account'], 'github.account', true);
  if (account) {
    c.oneOf('github.account.type', account['type'], ['organization', 'user', 'enterprise'], true);
    const login = c.string('github.account.login', account['login'], true);
    if (login !== undefined && /[\s/]/.test(login)) {
      c.error('github.account.login', 'must be a login, without spaces or /');
    }
  }
  c.string('github.defaultBranch', github['defaultBranch'], false);
}

function checkAccounting(c: Checker, root: Obj, unit: string | undefined): string | undefined {
  const accounting = c.object('accounting', root['accounting'], 'accounting', true);
  if (!accounting) return undefined;
  const mode = c.oneOf('accounting.mode', accounting['mode'], ['billing', 'estimated'], true);
  c.number('accounting.staleAfterHours', accounting['staleAfterHours'], { above: 0 }, true);
  c.day('accounting.availableFrom', accounting['availableFrom'], false);

  const repos = c.strings('accounting.repositories', accounting['repositories'], true);
  repos?.forEach((r, i) => {
    if (r.includes('/')) c.error(`accounting.repositories[${i}]`, 'must be a repository name without the owner');
  });
  if (accounting['repositories'] !== undefined && mode === 'estimated') {
    c.error('accounting.repositories', 'only applies in billing mode (estimated mode reads github.repository only)');
  }

  if (unit === 'minutes') {
    const sku = c.string('accounting.minutesSku', accounting['minutesSku'], true);
    if (sku !== undefined && !SKU_RE.test(sku)) {
      c.error('accounting.minutesSku', 'must be a normalized SKU: lower case, digits and _ (e.g. actions_linux)');
    }
  } else if (unit === 'usd' && accounting['minutesSku'] !== undefined) {
    c.error('accounting.minutesSku', 'only used when budget.unit is minutes');
  }

  const estimated = accounting['estimated'];
  if (mode === 'billing' && estimated !== undefined) {
    c.error('accounting.estimated', 'only allowed when accounting.mode is estimated');
  } else if (mode === 'estimated') {
    const needPrices = unit === 'usd';
    const est = c.object('accounting.estimated', estimated, 'accounting.estimated', needPrices);
    if (est) {
      const prices = est['prices'];
      if (prices === undefined) {
        if (needPrices) c.error('accounting.estimated.prices', 'required in estimated mode with budget.unit usd');
      } else {
        const map = c.object('accounting.estimated.prices', prices, null, true);
        if (map) {
          const entries = Object.entries(map);
          if (entries.length === 0) c.error('accounting.estimated.prices', 'must not be empty');
          for (const [label, price] of entries) {
            if (label.trim() === '') c.error('accounting.estimated.prices', 'keys must be non-empty');
            else c.number(`accounting.estimated.prices.${label}`, price, { min: 0 }, true);
          }
        }
      }
    }
  }
  return mode;
}

function checkBudget(c: Checker, budget: Obj, unit: string | undefined, mode: string | undefined): void {
  const allowance = c.number('budget.allowance', budget['allowance'], { min: 0 }, true);
  const allocation = c.number('budget.allocation', budget['allocation'], { min: 0 }, true);
  if (allowance !== undefined && allocation !== undefined && allocation > allowance) {
    c.warn('budget.allocation', `is above budget.allowance (${allocation} > ${allowance}): reaching it means billed usage`);
  }
  const early = c.object('budget.earlyPause', budget['earlyPause'], 'budget.earlyPause', false);
  if (early) {
    const amount = c.number('budget.earlyPause.amount', early['amount'], { min: 0 }, true);
    c.number('budget.earlyPause.beforeDay', early['beforeDay'], { integer: true, min: 2, max: 28 }, true);
    if (amount !== undefined && allocation !== undefined && amount > allocation) {
      c.error('budget.earlyPause.amount', `must be ≤ budget.allocation (${allocation})`);
    }
  }
  if (mode === 'billing') {
    c.number('budget.maxBilledUsd', budget['maxBilledUsd'], { min: 0 }, true);
  } else if (mode === 'estimated' && budget['maxBilledUsd'] !== undefined) {
    c.error('budget.maxBilledUsd', 'must be omitted in estimated mode, which cannot see billed spend');
  }
  if (unit === 'usd') {
    c.number('budget.pricePerMinute', budget['pricePerMinute'], { above: 0 }, true);
  } else if (unit === 'minutes' && budget['pricePerMinute'] !== undefined) {
    c.error('budget.pricePerMinute', 'only used when budget.unit is usd');
  }
  c.boolean('budget.requireInFlight', budget['requireInFlight']);
}

function checkEstimates(c: Checker, root: Obj): void {
  const estimates = c.object('estimates', root['estimates'], null, false);
  if (!estimates) return;
  for (const [k, v] of Object.entries(estimates)) {
    if (k === 'cancel') c.error(`estimates.${k}`, 'cancel never spends, so it takes no estimate');
    else if (!(SPENDING_INTENTS as readonly string[]).includes(k)) c.error(`estimates.${k}`, 'unknown key');
    else c.number(`estimates.${k}`, v, { min: 0 }, true);
  }
}

function checkFailures(c: Checker, root: Obj): void {
  const failures = c.object('failures', root['failures'], 'failures', false);
  if (!failures) return;
  c.number('failures.windowHours', failures['windowHours'], { above: 0 }, true);
  c.number('failures.maxInWindow', failures['maxInWindow'], { integer: true, min: 0 }, true);
  c.number('failures.maxPerCommit', failures['maxPerCommit'], { integer: true, min: 0 }, true);
  c.number('failures.maxRerunsPerRun', failures['maxRerunsPerRun'], { integer: true, min: 0 }, false);
  const ignore = c.array('failures.ignore', failures['ignore'], false, false);
  const ids = new Set<string>();
  ignore?.forEach((item, i) => {
    const p = `failures.ignore[${i}]`;
    const r = c.object(p, item, 'failures.ignore[]', true);
    if (!r) return;
    const id = c.string(`${p}.id`, r['id'], true);
    if (id !== undefined) {
      if (ids.has(id)) c.error(`${p}.id`, `duplicate id ${id}`);
      ids.add(id);
    }
    c.string(`${p}.workflow`, r['workflow'], true);
    c.string(`${p}.event`, r['event'], false);
    c.string(`${p}.onlyFailedJob`, r['onlyFailedJob'], true);
    c.string(`${p}.annotationPrefix`, r['annotationPrefix'], false);
    const expires = c.expires(`${p}.expires`, r['expires']);
    c.string(`${p}.approvedBy`, r['approvedBy'], true);
    c.notBefore(`${p}.expires`, expires, c.day(`${p}.approvedOn`, r['approvedOn'], true));
    c.string(`${p}.reason`, r['reason'], true);
  });
}

function checkHealth(c: Checker, root: Obj): void {
  const health = c.object('health', root['health'], 'health', false);
  if (!health) return;
  const workflows = c.array('health.workflows', health['workflows'], true, true);
  workflows?.forEach((item, i) => {
    const p = `health.workflows[${i}]`;
    const w = c.object(p, item, 'health.workflows[]', true);
    if (!w) return;
    c.string(`${p}.file`, w['file'], true);
    c.string(`${p}.event`, w['event'], false);
  });
}

function checkConcurrency(c: Checker, root: Obj): void {
  const concurrency = c.object('concurrency', root['concurrency'], 'concurrency', false);
  if (!concurrency) return;
  c.number('concurrency.maxReadyPRs', concurrency['maxReadyPRs'], { integer: true, min: 0 }, true);
  c.boolean('concurrency.excludeBots', concurrency['excludeBots']);
  c.strings('concurrency.excludeAuthors', concurrency['excludeAuthors']);
  c.strings('concurrency.onlyLabels', concurrency['onlyLabels'], true);
  c.strings('concurrency.excludeLabels', concurrency['excludeLabels']);
}

/**
 * Overrides that only make sense together: overriding the first of a pair
 * but not the second would let more usage give a looser decision (at the
 * limit the second still pauses; past it, only the first fires). A period
 * cap above the allocation must name the allocation pair. The cap codes
 * (`budget.cap_reached`, `budget.estimate_exceeds_cap`) are not overridable,
 * so they need no pair.
 */
const PAIRED_OVERRIDES: ReadonlyArray<readonly [ReasonCode, ReasonCode]> = [
  ['budget.allocation_reached', 'budget.estimate_exceeds_allocation'],
];
const BEYOND_ALLOCATION = PAIRED_OVERRIDES[0]!;

function checkExceptions(c: Checker, root: Obj, allocation: number | undefined): void {
  const exceptions = c.array('exceptions', root['exceptions'], false, false);
  if (!exceptions) return;
  const ids = new Set<string>();
  const capPeriods = new Map<string, string>();
  exceptions.forEach((item, i) => {
    const p = `exceptions[${i}]`;
    const e = c.object(p, item, 'exceptions[]', true);
    if (!e) return;
    const id = c.string(`${p}.id`, e['id'], true);
    if (id !== undefined) {
      if (ids.has(id)) c.error(`${p}.id`, `duplicate id ${id}`);
      ids.add(id);
    }
    c.string(`${p}.approvedBy`, e['approvedBy'], true);
    const approvedOn = c.day(`${p}.approvedOn`, e['approvedOn'], true);
    c.string(`${p}.reason`, e['reason'], true);
    c.notBefore(`${p}.expires`, c.expires(`${p}.expires`, e['expires']), approvedOn);

    const intents = c.array(`${p}.intents`, e['intents'], false, true);
    intents?.forEach((v, j) => c.oneOf(`${p}.intents[${j}]`, v, INTENTS, true));

    const named = new Set<string>();
    const overrides = c.array(`${p}.overrides`, e['overrides'], false, true);
    if (overrides) {
      const notOverridable: string[] = [];
      overrides.forEach((v, j) => {
        const s = c.string(`${p}.overrides[${j}]`, v, true);
        if (s === undefined) return;
        if (!Object.hasOwn(REASON_CODES, s)) c.error(`${p}.overrides[${j}]`, `unknown reason code ${s}`);
        else if (!REASON_CODES[s as ReasonCode].overridable) notOverridable.push(s);
        else named.add(s);
      });
      if (notOverridable.length) {
        c.error(`${p}.overrides`, `${notOverridable.join(', ')} cannot be overridden by an exception`);
      }
    }

    let unpaired = false;
    for (const pair of PAIRED_OVERRIDES) {
      const missing = pair.filter((code) => !named.has(code));
      if (missing.length === 1) {
        unpaired = true;
        c.error(`${p}.overrides`, `${pair.join(' and ')} are overridden together: also list ${missing[0]}, or neither`);
      }
    }

    if (e['overrides'] === undefined && e['periodCap'] === undefined) {
      c.error(p, 'needs overrides, periodCap or both');
    }
    const cap = c.object(`${p}.periodCap`, e['periodCap'], 'exceptions[].periodCap', false);
    if (!cap) return;
    const period = c.string(`${p}.periodCap.period`, cap['period'], true);
    const periodOk = period !== undefined && isPeriod(period) ? period : undefined;
    if (period !== undefined && periodOk === undefined) {
      c.error(`${p}.periodCap.period`, 'must be a calendar month, YYYY-MM');
    }
    const amount = c.number(`${p}.periodCap.amount`, cap['amount'], { above: 0 }, true);
    const baseline = c.number(`${p}.periodCap.baseline`, cap['baseline'], { min: 0 }, true);
    if (periodOk !== undefined) {
      const other = capPeriods.get(periodOk);
      if (other !== undefined) c.error(`${p}.periodCap.period`, `${periodOk} already has a period cap in ${other}`);
      else capPeriods.set(periodOk, p);
    }
    if (!unpaired && amount !== undefined && baseline !== undefined && allocation !== undefined && amount + baseline > allocation) {
      const missing = BEYOND_ALLOCATION.filter((code) => !named.has(code));
      if (missing.length) {
        c.error(
          `${p}.periodCap`,
          `amount + baseline (${amount + baseline}) is above budget.allocation (${allocation}): either list ` +
            `${missing.join(' and ')} in overrides to authorize consumption beyond the allocation, or lower the cap`,
        );
      }
    }
  });
}

/**
 * " at line L, column C" for the first JSON syntax error in `text`, found
 * without reading the parser's message (V8 quotes the source in some).
 * A prefix that fails only for ending early is a clean prefix, and once a
 * prefix has a real error every longer one does: binary search finds it.
 */
function jsonErrorAt(text: string): string {
  const failsBeforeEnd = (k: number): boolean => {
    try {
      JSON.parse(text.slice(0, k));
      return false;
    } catch (err) {
      const m = err instanceof Error ? err.message : '';
      if (/Unexpected end of JSON input/.test(m)) return false;
      const at = /\bposition (\d+)/.exec(m);
      return !(at && Number(at[1]) >= k);
    }
  };
  if (!failsBeforeEnd(text.length)) return ` at line ${text.split('\n').length}, column ${text.length - text.lastIndexOf('\n')}`;
  let lo = 0;
  let hi = text.length; // failsBeforeEnd(hi) is true
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (failsBeforeEnd(mid)) hi = mid;
    else lo = mid;
  }
  const before = text.slice(0, hi - 1);
  return ` at line ${before.split('\n').length}, column ${hi - 1 - before.lastIndexOf('\n')}`;
}

/** Parses and validates config text. `source` is filled in with its sha256. */
export function parseConfigText(text: string, source: Omit<ConfigSource, 'sha256'>): LoadedConfig {
  let raw: unknown;
  const body = text.replace(/^\uFEFF/, '');
  try {
    raw = JSON.parse(body);
  } catch {
    // The parser's message can quote the source (a token pasted by mistake), so only a line and column are reported.
    throw new ConfigError(`${source.location}: not valid JSON`, [`config: not valid JSON${jsonErrorAt(body)}`]);
  }
  const result = validateConfig(raw);
  if (!result.ok) {
    const n = result.errors.length;
    throw new ConfigError(`${source.location}: ${n} configuration error${n === 1 ? '' : 's'}`, result.errors);
  }
  return { config: result.config, source: { ...source, sha256: sha256(text) }, warnings: result.warnings };
}

/** Reads a working-tree file. Such a config is never `trusted`: whoever runs the check can edit it. */
export async function loadConfigFile(path: string): Promise<LoadedConfig> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const problem = code === 'ENOENT' ? 'not found' : `cannot be read (${code ?? 'unknown error'})`;
    throw new ConfigError(`${path}: ${problem}`, [`config: ${problem}`]);
  }
  return parseConfigText(text, { kind: 'file', location: path, trusted: false });
}
