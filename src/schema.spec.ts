/**
 * The JSON Schemas agree with the code: every key the validator accepts is in
 * schema/config.v1.json and vice versa, the examples validate, and every
 * report evaluate() produces matches schema/report.v1.json.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { schemaShape, validateJson } from '../test/fixtures/json-schema.js';
import { failedRun, pr, rows, scenario, setRows, toEstimated, toUsd } from '../test/fixtures/policy.js';
import { INTENTS, REASON_CODES, SPENDING_INTENTS } from './codes.js';
import { CONFIG_SHAPE, loadConfigFile, validateConfig } from './config.js';
import { evaluate, evaluateAll } from './policy.js';
import type { Report } from './types.js';

const ROOT = join(import.meta.dirname, '..');
const configSchema = JSON.parse(readFileSync(join(ROOT, 'schema/config.v1.json'), 'utf8')) as Record<string, unknown>;
const reportSchema = JSON.parse(readFileSync(join(ROOT, 'schema/report.v1.json'), 'utf8')) as Record<string, unknown>;
const EXAMPLES = join(ROOT, 'examples/config');
const exampleFiles = readdirSync(EXAMPLES).filter((f) => f.endsWith('.json')).sort();

/** The open map of runner prices: any key. */
const OPEN_MAPS = ['accounting.estimated.prices'];

/** Two configs that, together, use every key the format has. */
function maximalConfigs(): Array<Record<string, unknown>> {
  const billing = {
    $schema: '../schema/config.v1.json',
    version: 1,
    github: {
      repository: 'example-org/example-app',
      account: { type: 'organization', login: 'example-org' },
      defaultBranch: 'main',
    },
    accounting: {
      mode: 'billing',
      availableFrom: '2027-01-01',
      staleAfterHours: 48,
      repositories: ['example-app'],
      minutesSku: 'actions_linux',
    },
    budget: {
      unit: 'minutes',
      allowance: 3000,
      allocation: 2000,
      earlyPause: { amount: 1200, beforeDay: 16 },
      maxBilledUsd: 0,
      requireInFlight: true,
    },
    estimates: Object.fromEntries(SPENDING_INTENTS.map((i) => [i, 10])),
    runaway: { maxDaily: 300 },
    failures: {
      windowHours: 24,
      maxInWindow: 5,
      maxPerCommit: 2,
      maxRerunsPerRun: 1,
      ignore: [
        {
          id: 'gate',
          workflow: 'ci.yml',
          event: 'pull_request',
          onlyFailedJob: 'Gate',
          annotationPrefix: 'gate:',
          expires: '2027-03-31',
          approvedBy: 'owner',
          approvedOn: '2027-03-01',
          reason: 'synthetic',
        },
      ],
    },
    health: { workflows: [{ file: 'ci.yml', event: 'push' }] },
    concurrency: {
      maxReadyPRs: 2,
      excludeBots: true,
      excludeAuthors: ['release-helper'],
      onlyLabels: ['agent'],
      excludeLabels: ['no-ci'],
    },
    decision: { ttlSeconds: 300, maxFactsAgeSeconds: 600 },
    exceptions: [
      {
        id: 'ex',
        approvedBy: 'owner',
        approvedOn: '2027-03-01',
        reason: 'synthetic',
        expires: '2027-03-31T12:00:00Z',
        intents: ['merge'],
        overrides: ['main.failed'],
        periodCap: { period: '2027-03', amount: 500, baseline: 0 },
      },
    ],
  };
  const estimatedUsd = {
    version: 1,
    github: billing.github,
    accounting: { mode: 'estimated', staleAfterHours: 48, estimated: { prices: { linux: 0.01, 'example-label': 0.02 } } },
    budget: { unit: 'usd', allowance: 30, allocation: 20, pricePerMinute: 0.01 },
  };
  return [billing, estimatedUsd];
}

/** Locations and keys a config actually uses, keyed like CONFIG_SHAPE. */
function usedShape(value: unknown, path = '', out: Record<string, Set<string>> = {}): Record<string, Set<string>> {
  if (Array.isArray(value)) {
    for (const item of value) usedShape(item, `${path}[]`, out);
  } else if (value !== null && typeof value === 'object' && !OPEN_MAPS.includes(path)) {
    const keys = (out[path] ??= new Set());
    for (const [k, v] of Object.entries(value)) {
      keys.add(k);
      usedShape(v, path === '' ? k : `${path}.${k}`, out);
    }
  }
  return out;
}

const sorted = (xs: Iterable<string>) => [...xs].sort();

describe('config schema and validator agree', () => {
  it('declare the same keys at the same locations', () => {
    const fromSchema = schemaShape(configSchema);
    for (const open of OPEN_MAPS) {
      expect(fromSchema[open], open).toEqual([]);
      delete fromSchema[open];
    }
    expect(sorted(Object.keys(fromSchema))).toEqual(sorted(Object.keys(CONFIG_SHAPE)));
    for (const [path, keys] of Object.entries(CONFIG_SHAPE)) {
      expect(sorted(fromSchema[path] ?? []), path || '(root)').toEqual(sorted(keys));
    }
  });

  it('every key in CONFIG_SHAPE is accepted by the validator and the schema', () => {
    const used: Record<string, Set<string>> = {};
    for (const config of maximalConfigs()) {
      const v = validateConfig(config);
      expect(v.ok ? [] : v.errors).toEqual([]);
      expect(validateJson(configSchema, config)).toEqual([]);
      usedShape(config, '', used);
    }
    expect(sorted(Object.keys(used))).toEqual(sorted(Object.keys(CONFIG_SHAPE)));
    for (const [path, keys] of Object.entries(CONFIG_SHAPE)) {
      expect(sorted(used[path] ?? []), path || '(root)').toEqual(sorted(keys));
    }
  });

  it('a key that is not in CONFIG_SHAPE is rejected by both, at every location', () => {
    for (const config of maximalConfigs()) {
      for (const path of Object.keys(usedShape(config))) {
        const copy = JSON.parse(JSON.stringify(config)) as Record<string, unknown>;
        let target: unknown = copy;
        for (const part of path.split('.').filter(Boolean)) {
          const key = part.replace('[]', '');
          target = (target as Record<string, unknown>)[key];
          if (part.endsWith('[]')) target = (target as unknown[])[0];
        }
        (target as Record<string, unknown>)['notAKey'] = 1;
        const v = validateConfig(copy);
        expect(v.ok, path).toBe(false);
        expect(v.ok ? [] : v.errors, path).toContainEqual(expect.stringMatching(/notAKey: unknown key$/));
        expect(validateJson(configSchema, copy).length, path).toBeGreaterThan(0);
      }
    }
  });

  it('enumerate the same intents and overridable codes', () => {
    const defs = configSchema['$defs'] as Record<string, Record<string, unknown>>;
    expect(defs['intent']?.['enum']).toEqual([...INTENTS]);
    const exception = defs['exception']?.['properties'] as Record<string, Record<string, Record<string, unknown>>>;
    const overridable = Object.entries(REASON_CODES)
      .filter(([, info]) => info.overridable)
      .map(([code]) => code);
    expect(exception['overrides']?.['items']?.['enum']).toEqual(overridable);
  });

  it('both reject structurally invalid configs', () => {
    const [base] = maximalConfigs() as [Record<string, any>]; // eslint-disable-line @typescript-eslint/no-explicit-any
    const cases: Array<[string, (c: Record<string, any>) => void]> = [ // eslint-disable-line @typescript-eslint/no-explicit-any
      ['version 2', (c) => (c.version = 2)],
      ['repository', (c) => (c.github.repository = 'nope')],
      ['account type', (c) => (c.github.account.type = 'team')],
      ['mode', (c) => (c.accounting.mode = 'api')],
      ['stale 0', (c) => (c.accounting.staleAfterHours = 0)],
      ['sku format', (c) => (c.accounting.minutesSku = 'Linux')],
      ['sku missing', (c) => delete c.accounting.minutesSku],
      ['estimated in billing', (c) => (c.accounting.estimated = { prices: { linux: 1 } })],
      ['maxBilled missing', (c) => delete c.budget.maxBilledUsd],
      ['price in minutes mode', (c) => (c.budget.pricePerMinute = 0.01)],
      ['allocation null', (c) => (c.budget.allocation = null)],
      ['beforeDay 29', (c) => (c.budget.earlyPause.beforeDay = 29)],
      ['estimate for cancel', (c) => (c.estimates.cancel = 1)],
      ['window 0', (c) => (c.failures.windowHours = 0)],
      ['ignore without reason', (c) => delete c.failures.ignore[0].reason],
      ['expires local time', (c) => (c.exceptions[0].expires = '2027-03-31T12:00:00')],
      ['health empty', (c) => (c.health.workflows = [])],
      ['slots negative', (c) => (c.concurrency.maxReadyPRs = -1)],
      ['ttl 3601', (c) => (c.decision.ttlSeconds = 3601)],
      ['non-overridable', (c) => (c.exceptions[0].overrides = ['accounting.stale'])],
      ['no overrides or cap', (c) => { delete c.exceptions[0].overrides; delete c.exceptions[0].periodCap; }],
      ['cap period', (c) => (c.exceptions[0].periodCap.period = '2027-13')],
    ];
    for (const [name, mutate] of cases) {
      const copy = JSON.parse(JSON.stringify(base)) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      mutate(copy);
      expect(validateConfig(copy).ok, name).toBe(false);
      expect(validateJson(configSchema, copy).length, name).toBeGreaterThan(0);
    }
  });
});

describe('examples', () => {
  it('has the documented example files', () => {
    expect(exampleFiles).toEqual(['org-minutes.json', 'solo-usd.json']);
  });

  for (const file of exampleFiles) {
    it(`${file} validates against the validator and the schema`, async () => {
      const loaded = await loadConfigFile(join(EXAMPLES, file));
      expect(loaded.warnings).toEqual([]);
      expect(validateJson(configSchema, JSON.parse(readFileSync(join(EXAMPLES, file), 'utf8')))).toEqual([]);
    });
  }

  it('solo-usd is a personal account in estimated usd mode; org-minutes uses billing with a cap and an ignore rule', async () => {
    const solo = (await loadConfigFile(join(EXAMPLES, 'solo-usd.json'))).config;
    expect(solo.github.account.type).toBe('user');
    expect([solo.accounting.mode, solo.budget.unit]).toEqual(['estimated', 'usd']);
    const org = (await loadConfigFile(join(EXAMPLES, 'org-minutes.json'))).config;
    expect(org.github.account.type).toBe('organization');
    expect([org.accounting.mode, org.budget.unit, org.accounting.minutesSku]).toEqual(['billing', 'minutes', 'actions_linux']);
    expect(org.failures?.ignore).toHaveLength(1);
    expect(org.exceptions?.[0]?.periodCap).toBeDefined();
    expect(org.exceptions?.[0]?.overrides?.length).toBeGreaterThan(0);
  });
});

describe('report schema', () => {
  const reports = (): Report[] => {
    const out: Report[] = [];
    const s = scenario();
    out.push(...Object.values(evaluateAll({ facts: s.facts, config: s.config })));

    const busy = scenario();
    busy.facts.pullRequests!.open = [pr(1), pr(2), pr(3, { draft: true })];
    busy.facts.failures!.failed = [failedRun(1), failedRun(2), failedRun(3)];
    busy.config.exceptions = [
      { id: 'ex', approvedBy: 'owner', approvedOn: '2027-03-01', reason: 'synthetic', expires: '2027-03-31', overrides: ['failures.per_commit'] },
      { id: 'old', approvedBy: 'owner', approvedOn: '2027-02-01', reason: 'synthetic', expires: '2027-02-28', overrides: ['main.failed'] },
      { id: 'april', approvedBy: 'owner', approvedOn: '2027-03-20', reason: 'synthetic', expires: '2027-04-30', overrides: ['budget.early_pause'], periodCap: { period: '2027-04', amount: 100, baseline: 0 } },
    ];
    out.push(
      ...Object.values(
        evaluateAll({
          facts: busy.facts,
          config: busy.config,
          factsSha256: 'f'.repeat(64),
          configSource: { kind: 'default-branch', location: 'example-org/example-app:.github/ci-brake.json', ref: `main@${'a'.repeat(40)}`, sha256: 'e'.repeat(64), trusted: true },
        }),
      ),
    );

    const partial = scenario();
    partial.config.accounting.availableFrom = '2027-03-10';
    partial.config.exceptions = [
      { id: 'cap', approvedBy: 'owner', approvedOn: '2027-03-10', reason: 'synthetic', expires: '2027-03-31', periodCap: { period: '2027-03', amount: 900, baseline: 0 } },
    ];
    setRows(partial, rows('2027-03-10', '2027-03-20', 50));
    out.push(evaluate({ facts: partial.facts, config: partial.config, request: { intent: 'start', estimateMinutes: 20, inFlightMinutes: 10, prsInFlight: 1 } }));

    const usd = scenario();
    toUsd(usd);
    toEstimated(usd);
    usd.config.accounting.estimated = { prices: { linux: 0.01 } };
    delete usd.config.accounting.minutesSku;
    out.push(evaluate({ facts: usd.facts, config: usd.config, request: { intent: 'push' } }));

    const broken = scenario();
    broken.facts.usage = null;
    broken.facts.health = null;
    broken.facts.errors = [
      { source: 'billing', kind: 'auth', status: 403, message: 'synthetic' },
      { source: 'health', kind: 'network', message: 'synthetic' },
    ];
    out.push(evaluate({ facts: broken.facts, config: broken.config, request: { intent: 'merge' } }));
    return out;
  };

  it('every report evaluate() produces validates', () => {
    for (const r of reports()) expect(validateJson(reportSchema, JSON.parse(JSON.stringify(r))), `${r.intent} ${r.decision}`).toEqual([]);
  });

  it('rejects a malformed report (the checker is not vacuous)', () => {
    const [r] = reports() as [Report];
    const bad = JSON.parse(JSON.stringify(r)) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    bad.decision = 'go';
    bad.reasons = [{ code: 'budget.made_up', severity: 'pause', message: 'x' }];
    delete bad.usage.freshness;
    expect(validateJson(reportSchema, bad)).toEqual([
      '$.decision: not in enum ("go")',
      '$.reasons[0].code: not in enum ("budget.made_up")',
      '$.usage: matches no anyOf branch',
    ]);
  });

  it('declares every top-level report field as required, except the additive optional ones', () => {
    const [r] = reports() as [Report];
    const OPTIONAL = ['evaluation']; // added in 0.1.0 after the schema; optional so older reports stay valid
    expect(sorted([...(reportSchema['required'] as string[]), ...OPTIONAL])).toEqual(sorted(Object.keys(r)));
    expect(Object.keys(reportSchema['properties'] as object)).toEqual(expect.arrayContaining(OPTIONAL));
  });

  it('marks how a report was made: live with now, replay without, demo in the demos', () => {
    const s = scenario();
    expect(evaluate({ facts: s.facts, config: s.config, request: { intent: 'merge' }, now: new Date(s.facts.collectedAt) }).evaluation).toEqual({ mode: 'live' });
    expect(evaluate({ facts: s.facts, config: s.config, request: { intent: 'merge' } }).evaluation).toEqual({ mode: 'replay' });
  });

  it('enumerates exactly the rule statuses evaluate() sets', () => {
    const rules = (reportSchema['properties'] as Record<string, Record<string, Record<string, unknown>>>)['rules'];
    expect(rules?.['additionalProperties']?.['enum']).toEqual(['applied', 'not-applicable', 'disabled']);
    const s = scenario();
    delete s.config.runaway;
    const seen = new Set([...reports(), evaluate({ facts: s.facts, config: s.config, request: { intent: 'push' } })].flatMap((r) => Object.values(r.rules)));
    expect([...seen].sort()).toEqual(['applied', 'disabled', 'not-applicable']);
  });

  it('enumerates every reason code', () => {
    const finding = (reportSchema['$defs'] as Record<string, Record<string, Record<string, Record<string, unknown>>>>)['finding'];
    expect(finding?.['properties']?.['code']?.['enum']).toEqual(Object.keys(REASON_CODES));
  });
});
