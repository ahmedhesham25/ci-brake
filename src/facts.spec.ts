import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SHA } from '../test/fixtures/github/fake.js';
import { validateFacts } from './facts.js';
import type { Facts } from './types.js';

const schema = JSON.parse(readFileSync(new URL('../schema/facts.v1.json', import.meta.url), 'utf8')) as Schema;

/** Facts that use every field, optional ones included. */
function sample(): Facts {
  return {
    schemaVersion: 1,
    tool: { name: 'ci-brake', version: '0.1.0' },
    collectedAt: '2026-03-10T12:00:00.000Z',
    repository: 'example-org/example-app',
    account: { type: 'organization', login: 'example-org' },
    defaultBranch: 'main',
    usage: {
      source: 'billing',
      period: '2026-03',
      compute: [{ day: '2026-03-09', sku: 'actions_linux', repository: 'example-app', minutes: 100, grossUsd: 0.6, discountUsd: 0.6, netUsd: 0 }],
      otherActionsNetUsd: 0,
      latestComputeDay: '2026-03-09',
      truncated: false,
      unpricedLabels: ['macos-14'],
      prices: { linux: 0.006 },
    },
    activity: { checkedDays: ['2026-03-02'], billableRunDays: ['2026-03-02'], recentBillableRun: true, recentWindowHours: 24 },
    health: {
      branch: 'main',
      sha: SHA,
      workflows: [{ file: 'ci.yml', event: 'push', runs: [{ id: 1, status: 'completed', conclusion: 'success', runAttempt: 1, event: 'push' }] }],
    },
    failures: {
      windowHours: 24,
      since: '2026-03-09T12:00:00.000Z',
      failed: [
        {
          id: 2,
          workflow: '.github/workflows/ci.yml',
          name: 'CI',
          event: 'pull_request',
          headSha: SHA,
          headBranch: 'feature',
          conclusion: 'failure',
          runAttempt: 1,
          createdAt: '2026-03-10T01:00:00Z',
          detail: { failedJobs: [{ name: 'gate', failureAnnotations: ['ready-gate: not ready'] }] },
        },
      ],
      rerun: [{ id: 3, workflow: '.github/workflows/ci.yml', headSha: SHA, runAttempt: 2 }],
      truncated: false,
    },
    pullRequests: {
      open: [{ number: 4, draft: false, author: 'dev-one', authorType: 'User', labels: ['agent'], headRef: 'feature' }],
      truncated: false,
    },
    errors: [{ source: 'billing', kind: 'auth', status: 401, message: 'synthetic' }],
  };
}

// ---------------------------------------------------------------------------
// A small JSON Schema interpreter covering the keywords facts.v1.json uses.
// ---------------------------------------------------------------------------

interface Schema {
  $ref?: string;
  $defs?: Record<string, Schema>;
  type?: string | string[];
  const?: unknown;
  enum?: unknown[];
  pattern?: string;
  minimum?: number;
  required?: string[];
  properties?: Record<string, Schema>;
  items?: Schema;
  anyOf?: Schema[];
  additionalProperties?: Schema;
  [k: string]: unknown;
}

const KNOWN = new Set([
  '$schema', '$id', '$ref', '$defs', 'title', 'description', 'format', 'type', 'const', 'enum',
  'pattern', 'minimum', 'required', 'properties', 'items', 'anyOf', 'additionalProperties',
]);

function resolve(s: Schema): Schema {
  if (!s.$ref) return s;
  const name = s.$ref.replace('#/$defs/', '');
  const target = schema.$defs?.[name];
  if (!target) throw new Error(`unresolved ${s.$ref}`);
  return resolve(target);
}

function typeOk(t: string, v: unknown): boolean {
  switch (t) {
    case 'null': return v === null;
    case 'string': return typeof v === 'string';
    case 'number': return typeof v === 'number' && Number.isFinite(v);
    case 'integer': return typeof v === 'number' && Number.isInteger(v);
    case 'boolean': return typeof v === 'boolean';
    case 'array': return Array.isArray(v);
    case 'object': return v !== null && typeof v === 'object' && !Array.isArray(v);
    default: throw new Error(`unknown type ${t}`);
  }
}

function schemaValid(s0: Schema, v: unknown): boolean {
  const s = resolve(s0);
  for (const k of Object.keys(s)) if (!KNOWN.has(k)) throw new Error(`unsupported keyword ${k}`);
  if (s.anyOf && !s.anyOf.some((x) => schemaValid(x, v))) return false;
  if (s.type !== undefined && ![s.type].flat().some((t) => typeOk(t, v))) return false;
  if ('const' in s && v !== s.const) return false;
  if (s.enum && !s.enum.includes(v)) return false;
  if (typeof v === 'string' && s.pattern && !new RegExp(s.pattern).test(v)) return false;
  if (typeof v === 'number' && s.minimum !== undefined && v < s.minimum) return false;
  if (typeOk('object', v)) {
    const o = v as Record<string, unknown>;
    if (s.required?.some((k) => !(k in o))) return false;
    for (const [k, sub] of Object.entries(s.properties ?? {})) if (k in o && !schemaValid(sub, o[k])) return false;
    if (s.additionalProperties) {
      for (const [k, x] of Object.entries(o)) if (!(k in (s.properties ?? {})) && !schemaValid(s.additionalProperties, x)) return false;
    }
  }
  if (Array.isArray(v) && s.items && !v.every((x) => schemaValid(s.items!, x))) return false;
  return true;
}

type Path = Array<string | number>;

function paths(v: unknown, at: Path = []): Path[] {
  const out: Path[] = [at];
  if (Array.isArray(v)) v.forEach((x, i) => out.push(...paths(x, [...at, i])));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) out.push(...paths(x, [...at, k]));
  return out;
}

function setAt(root: unknown, path: Path, value: unknown, remove = false): unknown {
  const copy = structuredClone(root);
  if (path.length === 0) return value;
  let cur = copy as Record<string | number, unknown>;
  for (const k of path.slice(0, -1)) cur = cur[k] as Record<string | number, unknown>;
  const last = path[path.length - 1]!;
  if (remove) delete cur[last];
  else cur[last] = value;
  return copy;
}

/** Every property name the schema defines, as `def.prop` (root is `facts`). */
function schemaProps(): Set<string> {
  const out = new Set<string>();
  const walk = (s: Schema, owner: string) => {
    for (const [k, sub] of Object.entries(s.properties ?? {})) {
      out.add(`${owner}.${k}`);
      const r = sub.$ref ? sub.$ref.replace('#/$defs/', '') : null;
      if (!r) walk(sub, `${owner}.${k}`);
      if (sub.items && !sub.items.$ref) walk(sub.items, `${owner}.${k}[]`);
    }
  };
  walk(schema, 'facts');
  for (const [name, def] of Object.entries(schema.$defs ?? {})) walk(def, `#${name}`);
  return out;
}

const WRONG: unknown[] = ['x', '2026-03-10', '2026-03', 1, 1.5, -1, 0, true, null, [], {}, 'ci-brake', 'organization', 'example-org/example-app'];

describe('validateFacts', () => {
  it('accepts complete facts and minimal facts with every section null', () => {
    expect(validateFacts(sample())).toEqual({ ok: true, facts: sample() });
    const min = { ...sample(), defaultBranch: null, usage: null, activity: null, health: null, failures: null, pullRequests: null, errors: [] };
    expect(validateFacts(min).ok).toBe(true);
  });

  it('allows unknown keys (additive changes keep the version)', () => {
    expect(validateFacts({ ...sample(), later: { x: 1 } }).ok).toBe(true);
  });

  it('reports every problem with its path', () => {
    const bad = structuredClone(sample()) as unknown as Record<string, any>;
    bad.collectedAt = 'yesterday';
    bad.usage.compute[0].minutes = -5;
    bad.usage.latestComputeDay = '2026-02-30';
    delete bad.pullRequests.open[0].headRef;
    bad.errors[0].kind = 'oops';
    const r = validateFacts(bad);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.errors).toEqual([
      'facts.collectedAt: expected a UTC ISO timestamp, got "yesterday"',
      'facts.usage.compute[0].minutes: expected a number >= 0',
      'facts.usage.latestComputeDay: expected a UTC day (YYYY-MM-DD), got "2026-02-30"',
      'facts.pullRequests.open[0].headRef: required',
      'facts.errors[0].kind: expected one of "auth", "not_found", "rate_limited", "network", "invalid_response", "unsupported"',
    ]);
  });

  it('rejects timestamps whose date does not exist instead of rolling them over', () => {
    for (const bad of ['2027-02-30T00:00:00Z', '2026-02-29T12:00:00.000Z', '2026-04-31T00:00:00Z']) {
      const f = structuredClone(sample()) as unknown as Record<string, any>;
      f.collectedAt = bad;
      f.failures.since = bad;
      f.failures.failed[0].createdAt = bad;
      const r = validateFacts(f);
      expect(!r.ok && r.errors, bad).toEqual([
        `facts.collectedAt: expected a UTC ISO timestamp, got "${bad}"`,
        `facts.failures.since: expected a UTC ISO timestamp, got "${bad}"`,
        `facts.failures.failed[0].createdAt: expected a UTC ISO timestamp, got "${bad}"`,
      ]);
    }
    const leap = { ...sample(), collectedAt: '2028-02-29T12:00:00Z' };
    expect(validateFacts(leap).ok).toBe(true);
  });

  it('accepts usage.prices as an optional map of runner key to price >= 0', () => {
    const without = structuredClone(sample());
    delete without.usage!.prices;
    expect(validateFacts(without).ok).toBe(true);
    const withEmpty = structuredClone(sample());
    withEmpty.usage!.prices = {};
    expect(validateFacts(withEmpty).ok).toBe(true);
    const bad = structuredClone(sample()) as unknown as Record<string, any>;
    bad.usage.prices = { linux: -1, macos: '0.06' };
    const r = validateFacts(bad);
    expect(!r.ok && r.errors).toEqual([
      'facts.usage.prices.linux: expected a number >= 0',
      'facts.usage.prices.macos: expected a number, got string',
    ]);
    bad.usage.prices = [0.006];
    expect(validateFacts(bad).ok).toBe(false);
  });

  it('refuses other schema versions up front', () => {
    expect(validateFacts({ ...sample(), schemaVersion: 2 })).toEqual({
      ok: false,
      errors: ['facts.schemaVersion: this tool reads facts version 1, got 2'],
    });
    expect(validateFacts(null).ok).toBe(false);
    expect(validateFacts([]).ok).toBe(false);
  });
});

describe('schema/facts.v1.json agrees with validateFacts', () => {
  it('the sample is valid for both, and uses every property the schema defines', () => {
    expect(schemaValid(schema, sample())).toBe(true);
    // Every schema property appears in the sample (so the mutations below reach it)...
    // The keys of open maps (usage.prices) are data, not schema properties.
    const sampleKeys = new Set(
      paths(sample())
        .map((p) => p.filter((k) => typeof k === 'string').join('.'))
        .filter((k) => k !== '' && !k.startsWith('usage.prices.')),
    );
    const leafNames = [...schemaProps()].map((p) => p.split('.').pop()!);
    for (const name of leafNames) expect([...sampleKeys].some((k) => k.split('.').pop() === name), name).toBe(true);
    // ...and every sample key is defined by the schema.
    for (const k of sampleKeys) expect(leafNames, k).toContain(k.split('.').pop());
  });

  it('accept and reject the same mutated documents', () => {
    const base = sample();
    let checked = 0;
    for (const p of paths(base)) {
      const candidates: unknown[] = WRONG.map((w) => setAt(base, p, w));
      if (p.length > 0 && typeof p[p.length - 1] === 'string') candidates.push(setAt(base, p, undefined, true));
      for (const doc of candidates) {
        const a = validateFacts(doc).ok;
        const b = schemaValid(schema, doc);
        if (a !== b) throw new Error(`disagree at ${p.join('.')}: validateFacts=${a} schema=${b}`);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(1000);
  });
});
