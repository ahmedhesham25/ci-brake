import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { baseConfig } from '../test/fixtures/policy.js';
import { CONFIG_SHAPE, ConfigError, loadConfigFile, parseConfigText, validateConfig } from './config.js';
import { sha256 } from './digest.js';
import type { Config } from './types.js';

type Raw = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** A valid config as plain JSON the test can break. */
function raw(mutate: (c: Raw) => void = () => {}): Raw {
  const c = JSON.parse(JSON.stringify(baseConfig())) as Raw;
  mutate(c);
  return c;
}

function errors(mutate: (c: Raw) => void): string[] {
  const r = validateConfig(raw(mutate));
  return r.ok ? [] : r.errors;
}

function usdEstimated(c: Raw): void {
  c.accounting = { mode: 'estimated', staleAfterHours: 48, estimated: { prices: { linux: 0.01 } } };
  c.budget = { unit: 'usd', allowance: 30, allocation: 20, pricePerMinute: 0.01 };
}

const ex = (over: Raw = {}): Raw => ({
  id: 'ex-1',
  approvedBy: 'owner',
  approvedOn: '2027-03-01',
  reason: 'synthetic',
  expires: '2027-03-31',
  overrides: ['main.failed'],
  ...over,
});

describe('validateConfig: whole files', () => {
  it('accepts the baseline config without warnings', () => {
    const r = validateConfig(raw());
    expect(r).toEqual({ ok: true, config: raw(), warnings: [] });
  });

  it('accepts a minimal config: only the required sections', () => {
    const minimal: Config = {
      version: 1,
      github: { repository: 'example-org/example-app', account: { type: 'organization', login: 'example-org' } },
      accounting: { mode: 'billing', staleAfterHours: 48, minutesSku: 'actions_linux' },
      budget: { unit: 'minutes', allowance: 3000, allocation: 2000, maxBilledUsd: 0 },
    };
    expect(validateConfig(minimal).ok).toBe(true);
  });

  it('accepts an estimated-mode usd config', () => {
    expect(errors(usdEstimated)).toEqual([]);
  });

  it('rejects anything that is not an object', () => {
    for (const v of [null, [], 'x', 1]) expect(validateConfig(v)).toEqual({ ok: false, errors: ['config: must be a JSON object'], warnings: [] });
  });

  it('collects every error at once', () => {
    const errs = errors((c) => {
      c.version = 2;
      c.github.repository = 'no-slash';
      c.budget.allocation = -1;
      c.failures.windowHours = 0;
      c.extra = true;
    });
    expect(errs).toEqual([
      'extra: unknown key',
      'version: must be 1',
      'github.repository: must be owner/name',
      'budget.allocation: must be ≥ 0',
      'failures.windowHours: must be > 0',
    ]);
  });

  it('reports unfilled placeholders as the owner’s choice', () => {
    const errs = errors((c) => {
      c.budget.allowance = null;
      c.budget.allocation = null;
      c.budget.maxBilledUsd = null;
      c.runaway.maxDaily = null;
      c.concurrency.maxReadyPRs = null;
    });
    const choice = "not set — this is the owner's choice (see docs/configuration.md)";
    expect(errs).toEqual([
      `budget.allowance: ${choice}`,
      `budget.allocation: ${choice}`,
      `budget.maxBilledUsd: ${choice}`,
      `runaway.maxDaily: ${choice}`,
      `concurrency.maxReadyPRs: ${choice}`,
    ]);
  });

  it('reports null strings and sections as not set', () => {
    expect(errors((c) => (c.github.repository = null))).toEqual(['github.repository: not set']);
    expect(errors((c) => (c.runaway = null))).toEqual(['runaway: not set']);
  });

  it('requires version, github, accounting and budget', () => {
    const r = validateConfig({});
    expect(r.ok ? [] : r.errors).toEqual(['version: required', 'github: required', 'budget: required', 'accounting: required']);
  });
});

describe('validateConfig: unknown keys', () => {
  it('allows only $schema as an extra top-level key', () => {
    expect(errors((c) => (c.$schema = './node_modules/ci-brake/schema/config.v1.json'))).toEqual([]);
    expect(errors((c) => (c.$schema = 5))).toEqual(['$schema: must be a string']);
    expect(errors((c) => (c.$comment = 'x'))).toEqual(['$comment: unknown key']);
  });

  it('rejects an unknown key at every level that has a fixed shape', () => {
    const where: Array<[string, (c: Raw) => void]> = [
      ['github.x', (c) => (c.github.x = 1)],
      ['github.account.x', (c) => (c.github.account.x = 1)],
      ['accounting.x', (c) => (c.accounting.x = 1)],
      ['budget.x', (c) => (c.budget.x = 1)],
      ['budget.earlyPause.x', (c) => (c.budget.earlyPause.x = 1)],
      ['estimates.x', (c) => (c.estimates.x = 1)],
      ['runaway.x', (c) => (c.runaway.x = 1)],
      ['failures.x', (c) => (c.failures.x = 1)],
      ['failures.ignore[0].x', (c) => (c.failures.ignore = [{ ...ignoreRule(), x: 1 }])],
      ['health.x', (c) => (c.health.x = 1)],
      ['health.workflows[0].x', (c) => (c.health.workflows[0].x = 1)],
      ['concurrency.x', (c) => (c.concurrency.x = 1)],
      ['decision.x', (c) => (c.decision = { x: 1 })],
      ['exceptions[0].x', (c) => (c.exceptions = [ex({ x: 1 })])],
      ['exceptions[0].periodCap.x', (c) => (c.exceptions = [ex({ periodCap: { period: '2027-03', amount: 1, baseline: 0, x: 1 } })])],
    ];
    for (const [path, mutate] of where) expect(errors(mutate), path).toEqual([`${path}: unknown key`]);
  });

  it('rejects unknown keys in accounting.estimated but allows any runner label in prices', () => {
    expect(errors((c) => { usdEstimated(c); c.accounting.estimated.x = 1; })).toEqual(['accounting.estimated.x: unknown key']);
    expect(errors((c) => { usdEstimated(c); c.accounting.estimated.prices['ubuntu-24.04-arm'] = 0.005; })).toEqual([]);
  });

  it('lists every validated location in CONFIG_SHAPE', () => {
    expect(Object.keys(CONFIG_SHAPE).sort()).toEqual(
      [
        '',
        'accounting',
        'accounting.estimated',
        'budget',
        'budget.earlyPause',
        'concurrency',
        'decision',
        'estimates',
        'exceptions[]',
        'exceptions[].periodCap',
        'failures',
        'failures.ignore[]',
        'github',
        'github.account',
        'health',
        'health.workflows[]',
        'runaway',
      ].sort(),
    );
  });
});

describe('validateConfig: github', () => {
  it('checks repository, account and default branch', () => {
    expect(errors((c) => (c.github.repository = 'a/b/c'))).toEqual(['github.repository: must be owner/name']);
    expect(errors((c) => (c.github.account.type = 'team'))).toEqual(['github.account.type: must be one of organization, user, enterprise']);
    expect(errors((c) => (c.github.account.login = ''))).toEqual(['github.account.login: must be a non-empty string']);
    expect(errors((c) => (c.github.account.login = 'a b'))).toEqual(['github.account.login: must be a login, without spaces or /']);
    expect(errors((c) => (c.github.defaultBranch = ''))).toEqual(['github.defaultBranch: must be a non-empty string']);
    expect(errors((c) => delete c.github.defaultBranch)).toEqual([]);
    expect(errors((c) => delete c.github.account)).toEqual(['github.account: required']);
  });
});

describe('validateConfig: accounting', () => {
  it('checks mode, staleness and availability', () => {
    expect(errors((c) => (c.accounting.mode = 'api'))).toEqual(['accounting.mode: must be one of billing, estimated']);
    expect(errors((c) => (c.accounting.staleAfterHours = 0))).toEqual(['accounting.staleAfterHours: must be > 0']);
    expect(errors((c) => (c.accounting.availableFrom = '2027-02-30'))).toEqual(['accounting.availableFrom: must be a calendar day, YYYY-MM-DD']);
    expect(errors((c) => (c.accounting.availableFrom = '2027-02-28'))).toEqual([]);
  });

  it('checks repository names', () => {
    expect(errors((c) => (c.accounting.repositories = ['example-app']))).toEqual([]);
    expect(errors((c) => (c.accounting.repositories = []))).toEqual(['accounting.repositories: must not be empty']);
    expect(errors((c) => (c.accounting.repositories = ['example-org/example-app']))).toEqual([
      'accounting.repositories[0]: must be a repository name without the owner',
    ]);
    expect(errors((c) => (c.accounting.repositories = ['']))).toEqual(['accounting.repositories[0]: must be a non-empty string']);
    expect(
      errors((c) => {
        usdEstimated(c);
        c.accounting.repositories = ['example-app'];
      }),
    ).toEqual(['accounting.repositories: only applies in billing mode (estimated mode reads github.repository only)']);
  });

  it('requires a normalized minutesSku exactly when the unit is minutes', () => {
    expect(errors((c) => delete c.accounting.minutesSku)).toEqual(['accounting.minutesSku: required']);
    expect(errors((c) => (c.accounting.minutesSku = 'Actions Linux'))).toEqual([
      'accounting.minutesSku: must be a normalized SKU: lower case, digits and _ (e.g. actions_linux)',
    ]);
    expect(
      errors((c) => {
        usdEstimated(c);
        c.accounting.minutesSku = 'actions_linux';
      }),
    ).toEqual(['accounting.minutesSku: only used when budget.unit is minutes']);
  });

  it('requires estimated prices in estimated usd mode and forbids the section in billing mode', () => {
    expect(errors((c) => { usdEstimated(c); delete c.accounting.estimated; })).toEqual(['accounting.estimated: required']);
    expect(errors((c) => { usdEstimated(c); c.accounting.estimated = {}; })).toEqual([
      'accounting.estimated.prices: required in estimated mode with budget.unit usd',
    ]);
    expect(errors((c) => { usdEstimated(c); c.accounting.estimated.prices = {}; })).toEqual(['accounting.estimated.prices: must not be empty']);
    expect(errors((c) => { usdEstimated(c); c.accounting.estimated.prices.linux = -1; })).toEqual(['accounting.estimated.prices.linux: must be ≥ 0']);
    expect(errors((c) => (c.accounting.estimated = { prices: { linux: 0.01 } }))).toEqual([
      'accounting.estimated: only allowed when accounting.mode is estimated',
    ]);
  });

  it('allows estimated minutes mode without prices', () => {
    expect(
      errors((c) => {
        c.accounting.mode = 'estimated';
        delete c.budget.maxBilledUsd;
      }),
    ).toEqual([]);
  });
});

describe('validateConfig: budget', () => {
  it('checks the unit and amounts', () => {
    expect(errors((c) => (c.budget.unit = 'eur'))).toEqual(['budget.unit: must be one of usd, minutes']);
    expect(errors((c) => (c.budget.allowance = -1))).toEqual(['budget.allowance: must be ≥ 0']);
    expect(errors((c) => (c.budget.allocation = Number.POSITIVE_INFINITY))).toEqual(['budget.allocation: must be a finite number']);
    expect(errors((c) => (c.budget.allocation = '2000'))).toEqual(['budget.allocation: must be a finite number']);
  });

  it('warns, without rejecting, when the allocation is above the allowance', () => {
    const r = validateConfig(raw((c) => (c.budget.allocation = 4000)));
    expect(r.ok).toBe(true);
    expect(r.warnings).toEqual([expect.stringMatching(/^budget\.allocation: is above budget\.allowance/)]);
  });

  it('checks the early pause', () => {
    expect(errors((c) => (c.budget.earlyPause.amount = 2001))).toEqual(['budget.earlyPause.amount: must be ≤ budget.allocation (2000)']);
    expect(errors((c) => (c.budget.earlyPause.amount = 2000))).toEqual([]);
    expect(errors((c) => (c.budget.earlyPause.beforeDay = 1))).toEqual(['budget.earlyPause.beforeDay: must be ≥ 2']);
    expect(errors((c) => (c.budget.earlyPause.beforeDay = 29))).toEqual(['budget.earlyPause.beforeDay: must be ≤ 28']);
    expect(errors((c) => (c.budget.earlyPause.beforeDay = 2.5))).toEqual(['budget.earlyPause.beforeDay: must be an integer']);
    expect(errors((c) => (c.budget.earlyPause.beforeDay = 28))).toEqual([]);
  });

  it('requires maxBilledUsd in billing mode and forbids it in estimated mode', () => {
    expect(errors((c) => delete c.budget.maxBilledUsd)).toEqual([
      "budget.maxBilledUsd: not set — this is the owner's choice (see docs/configuration.md)",
    ]);
    expect(errors((c) => (c.budget.maxBilledUsd = -0.01))).toEqual(['budget.maxBilledUsd: must be ≥ 0']);
    expect(errors((c) => { usdEstimated(c); c.budget.maxBilledUsd = 0; })).toEqual([
      'budget.maxBilledUsd: must be omitted in estimated mode, which cannot see billed spend',
    ]);
  });

  it('requires a positive pricePerMinute in usd mode only', () => {
    expect(errors((c) => { usdEstimated(c); delete c.budget.pricePerMinute; })).toEqual([
      "budget.pricePerMinute: not set — this is the owner's choice (see docs/configuration.md)",
    ]);
    expect(errors((c) => { usdEstimated(c); c.budget.pricePerMinute = 0; })).toEqual(['budget.pricePerMinute: must be > 0']);
    expect(errors((c) => (c.budget.pricePerMinute = 0.01))).toEqual(['budget.pricePerMinute: only used when budget.unit is usd']);
  });

  it('checks requireInFlight is a boolean', () => {
    expect(errors((c) => (c.budget.requireInFlight = 'yes'))).toEqual(['budget.requireInFlight: must be true or false']);
    expect(errors((c) => (c.budget.requireInFlight = true))).toEqual([]);
  });
});

describe('validateConfig: estimates, runaway, decision', () => {
  it('accepts estimates for spending intents only', () => {
    expect(errors((c) => (c.estimates.cancel = 1))).toEqual(['estimates.cancel: cancel never spends, so it takes no estimate']);
    expect(errors((c) => (c.estimates.deploy = 1))).toEqual(['estimates.deploy: unknown key']);
    expect(errors((c) => (c.estimates.push = -1))).toEqual(['estimates.push: must be ≥ 0']);
    expect(errors((c) => (c.estimates.push = 0))).toEqual([]);
  });

  it('checks runaway and decision bounds', () => {
    expect(errors((c) => (c.runaway.maxDaily = -1))).toEqual(['runaway.maxDaily: must be ≥ 0']);
    expect(errors((c) => (c.decision = { ttlSeconds: 0 }))).toEqual(['decision.ttlSeconds: must be ≥ 1']);
    expect(errors((c) => (c.decision = { ttlSeconds: 3601 }))).toEqual(['decision.ttlSeconds: must be ≤ 3600']);
    expect(errors((c) => (c.decision = { ttlSeconds: 3600, maxFactsAgeSeconds: 1 }))).toEqual([]);
    expect(errors((c) => (c.decision = { maxFactsAgeSeconds: 0.5 }))).toEqual(['decision.maxFactsAgeSeconds: must be ≥ 1']);
  });
});

function ignoreRule(over: Raw = {}): Raw {
  return {
    id: 'gate',
    workflow: 'ci.yml',
    onlyFailedJob: 'Gate',
    expires: '2027-03-31',
    approvedBy: 'owner',
    approvedOn: '2027-03-01',
    reason: 'synthetic',
    ...over,
  };
}

describe('validateConfig: failures, health, concurrency', () => {
  it('checks failure limits', () => {
    expect(errors((c) => (c.failures.maxInWindow = 1.5))).toEqual(['failures.maxInWindow: must be an integer']);
    expect(errors((c) => (c.failures.maxPerCommit = -1))).toEqual(['failures.maxPerCommit: must be ≥ 0']);
    expect(errors((c) => (c.failures.maxRerunsPerRun = 0))).toEqual([]);
    expect(errors((c) => delete c.failures.maxRerunsPerRun)).toEqual([]);
  });

  it('checks ignore rules', () => {
    expect(errors((c) => (c.failures.ignore = [ignoreRule({ event: 'pull_request', annotationPrefix: 'gate:' })]))).toEqual([]);
    expect(errors((c) => (c.failures.ignore = [ignoreRule(), ignoreRule()]))).toEqual(['failures.ignore[1].id: duplicate id gate']);
    expect(errors((c) => (c.failures.ignore = [{ id: 'x' }]))).toEqual([
      'failures.ignore[0].workflow: required',
      'failures.ignore[0].onlyFailedJob: required',
      'failures.ignore[0].expires: required',
      'failures.ignore[0].approvedBy: required',
      'failures.ignore[0].approvedOn: required',
      'failures.ignore[0].reason: required',
    ]);
    expect(errors((c) => (c.failures.ignore = [ignoreRule({ approvedOn: '03/01/2027' })]))).toEqual([
      'failures.ignore[0].approvedOn: must be a calendar day, YYYY-MM-DD',
    ]);
  });

  it('accepts an expiry day or a zoned timestamp, never a local time or an impossible date', () => {
    for (const ok of ['2027-03-31', '2027-03-31T18:00:00Z', '2027-03-31T18:00Z', '2027-03-31T18:00:00.5+02:00']) {
      expect(errors((c) => (c.failures.ignore = [ignoreRule({ expires: ok })])), ok).toEqual([]);
    }
    for (const bad of ['2027-03-32', '2027-03-31T18:00:00', 'tomorrow', '2027-3-31', '2027-02-30T00:00Z', '2027-02-29T12:00:00Z', '2027-04-31T00:00:00+02:00']) {
      expect(errors((c) => (c.failures.ignore = [ignoreRule({ expires: bad })])), bad).toEqual([
        'failures.ignore[0].expires: must be YYYY-MM-DD (inclusive, UTC) or an ISO timestamp with a zone (Z or ±hh:mm)',
      ]);
    }
  });

  it('checks health workflows', () => {
    expect(errors((c) => (c.health.workflows = []))).toEqual(['health.workflows: must not be empty']);
    expect(errors((c) => (c.health = {}))).toEqual(['health.workflows: required']);
    expect(errors((c) => (c.health.workflows = [{ event: 'push' }]))).toEqual(['health.workflows[0].file: required']);
    expect(errors((c) => (c.health.workflows = [{ file: 'ci.yml', event: '' }]))).toEqual([
      'health.workflows[0].event: must be a non-empty string',
    ]);
  });

  it('checks concurrency', () => {
    expect(errors((c) => (c.concurrency.maxReadyPRs = -1))).toEqual(['concurrency.maxReadyPRs: must be ≥ 0']);
    expect(errors((c) => (c.concurrency.maxReadyPRs = 0))).toEqual([]);
    expect(errors((c) => (c.concurrency.excludeBots = 'yes'))).toEqual(['concurrency.excludeBots: must be true or false']);
    expect(errors((c) => (c.concurrency.excludeAuthors = [1]))).toEqual(['concurrency.excludeAuthors[0]: must be a non-empty string']);
    expect(errors((c) => (c.concurrency.excludeLabels = 'no-ci'))).toEqual(['concurrency.excludeLabels: must be an array']);
    expect(errors((c) => (c.concurrency.onlyLabels = []))).toEqual(['concurrency.onlyLabels: must not be empty']);
  });
});

describe('validateConfig: exceptions', () => {
  it('accepts a complete exception', () => {
    expect(errors((c) => (c.exceptions = [ex({ intents: ['merge'], periodCap: { period: '2027-03', amount: 500, baseline: 0 } })]))).toEqual([]);
  });

  it('requires attribution, a reason and a valid expiry', () => {
    expect(errors((c) => (c.exceptions = [{ id: 'e', overrides: ['main.failed'] }]))).toEqual([
      'exceptions[0].approvedBy: required',
      'exceptions[0].approvedOn: required',
      'exceptions[0].reason: required',
      'exceptions[0].expires: required',
    ]);
    expect(errors((c) => (c.exceptions = [ex({ reason: '  ' })]))).toEqual(['exceptions[0].reason: must be a non-empty string']);
    expect(errors((c) => (c.exceptions = [ex({ approvedOn: '2027-02-29' })]))).toEqual([
      'exceptions[0].approvedOn: must be a calendar day, YYYY-MM-DD',
    ]);
    expect(errors((c) => (c.exceptions = [ex({ expires: 'next week' })]))).toEqual([
      'exceptions[0].expires: must be YYYY-MM-DD (inclusive, UTC) or an ISO timestamp with a zone (Z or ±hh:mm)',
    ]);
  });

  it('refuses an expiry that ends before the approval day', () => {
    expect(errors((c) => (c.exceptions = [ex({ approvedOn: '2027-03-01', expires: '2027-02-28' })]))).toEqual([
      'exceptions[0].expires: ends before approvedOn (2027-03-01)',
    ]);
    expect(errors((c) => (c.exceptions = [ex({ approvedOn: '2027-03-01', expires: '2027-03-01' })]))).toEqual([]);
    expect(errors((c) => (c.failures.ignore = [ignoreRule({ approvedOn: '2027-03-01', expires: '2027-02-28T23:00:00Z' })]))).toEqual([
      'failures.ignore[0].expires: ends before approvedOn (2027-03-01)',
    ]);
  });

  it('requires unique ids', () => {
    expect(errors((c) => (c.exceptions = [ex(), ex()]))).toEqual(['exceptions[1].id: duplicate id ex-1']);
  });

  it('checks intents', () => {
    expect(errors((c) => (c.exceptions = [ex({ intents: ['deploy'] })]))).toEqual([
      'exceptions[0].intents[0]: must be one of start, open-pr, open-draft-pr, ready-pr, push, dispatch, rerun, merge, release, recover, cancel',
    ]);
    expect(errors((c) => (c.exceptions = [ex({ intents: [] })]))).toEqual(['exceptions[0].intents: must not be empty']);
  });

  it('accepts only overridable codes, and names the ones that are not', () => {
    expect(errors((c) => (c.exceptions = [ex({ overrides: ['main.failed', 'budget.made_up'] })]))).toEqual([
      'exceptions[0].overrides[1]: unknown reason code budget.made_up',
    ]);
    expect(
      errors((c) => (c.exceptions = [ex({ overrides: ['main.failed', 'accounting.stale', 'budget.billed_limit'] })])),
    ).toEqual(['exceptions[0].overrides: accounting.stale, budget.billed_limit cannot be overridden by an exception']);
    // Unreadable or unusable data is never the owner's to wave through, for recover either.
    expect(
      errors((c) => (c.exceptions = [ex({ intents: ['recover'], overrides: ['collect.failed', 'auth.insufficient', 'facts.stale', 'facts.invalid'] })])),
    ).toEqual(['exceptions[0].overrides: collect.failed, auth.insufficient, facts.stale, facts.invalid cannot be overridden by an exception']);
  });

  it('needs overrides, a period cap or both', () => {
    expect(errors((c) => (c.exceptions = [ex({ overrides: undefined })]))).toEqual(['exceptions[0]: needs overrides, periodCap or both']);
    expect(errors((c) => (c.exceptions = [ex({ overrides: [] })]))).toEqual(['exceptions[0].overrides: must not be empty']);
  });

  it('checks the period cap', () => {
    const cap = (periodCap: Raw) => errors((c) => (c.exceptions = [ex({ periodCap })]));
    expect(cap({ period: '2027-13', amount: 1, baseline: 0 })).toEqual(['exceptions[0].periodCap.period: must be a calendar month, YYYY-MM']);
    expect(cap({ period: '2027-03', amount: 0, baseline: 0 })).toEqual(['exceptions[0].periodCap.amount: must be > 0']);
    expect(cap({ period: '2027-03', amount: 1, baseline: -1 })).toEqual(['exceptions[0].periodCap.baseline: must be ≥ 0']);
    expect(cap({ period: '2027-03', amount: null, baseline: 0 })).toEqual([
      "exceptions[0].periodCap.amount: not set — this is the owner's choice (see docs/configuration.md)",
    ]);
  });

  it('rejects a cap above the allocation unless the exception authorizes going beyond it', () => {
    const over = { period: '2027-03', amount: 1800, baseline: 300 }; // 2,100 > 2,000
    expect(errors((c) => (c.exceptions = [ex({ periodCap: over })]))).toEqual([
      'exceptions[0].periodCap: amount + baseline (2100) is above budget.allocation (2000): either list budget.allocation_reached and budget.estimate_exceeds_allocation in overrides to authorize consumption beyond the allocation, or lower the cap',
    ]);
    expect(errors((c) => (c.exceptions = [ex({ periodCap: over, overrides: ['budget.allocation_reached'] })]))).toEqual([
      'exceptions[0].overrides: budget.allocation_reached and budget.estimate_exceeds_allocation are overridden together: also list budget.estimate_exceeds_allocation, or neither',
    ]);
    expect(
      errors(
        (c) =>
          (c.exceptions = [ex({ periodCap: over, overrides: ['budget.allocation_reached', 'budget.estimate_exceeds_allocation'] })]),
      ),
    ).toEqual([]);
    expect(errors((c) => (c.exceptions = [ex({ periodCap: { period: '2027-03', amount: 1700, baseline: 300 } })]))).toEqual([]);
  });

  it('requires the two allocation overrides together, with or without a cap', () => {
    // Overriding only allocation_reached would let more usage give a looser decision.
    expect(errors((c) => (c.exceptions = [ex({ overrides: ['budget.allocation_reached'] })]))).toEqual([
      'exceptions[0].overrides: budget.allocation_reached and budget.estimate_exceeds_allocation are overridden together: also list budget.estimate_exceeds_allocation, or neither',
    ]);
    expect(errors((c) => (c.exceptions = [ex({ overrides: ['main.failed', 'budget.estimate_exceeds_allocation'] })]))).toEqual([
      'exceptions[0].overrides: budget.allocation_reached and budget.estimate_exceeds_allocation are overridden together: also list budget.allocation_reached, or neither',
    ]);
    expect(
      errors((c) => (c.exceptions = [ex({ overrides: ['budget.estimate_exceeds_allocation', 'budget.allocation_reached'] })])),
    ).toEqual([]);
  });

  it('allows one period cap per period', () => {
    const cap = { period: '2027-03', amount: 100, baseline: 0 };
    expect(errors((c) => (c.exceptions = [ex({ periodCap: cap }), ex({ id: 'ex-2', periodCap: cap })]))).toEqual([
      'exceptions[1].periodCap.period: 2027-03 already has a period cap in exceptions[0]',
    ]);
    expect(errors((c) => (c.exceptions = [ex({ periodCap: cap }), ex({ id: 'ex-2', periodCap: { ...cap, period: '2027-04' } })]))).toEqual([]);
  });
});

describe('parseConfigText and loadConfigFile', () => {
  const source = { kind: 'inline' as const, location: 'inline', trusted: false };

  it('returns the config, warnings and a source carrying the sha256 of the raw text', () => {
    const text = JSON.stringify(raw((c) => (c.budget.allocation = 3500)), null, 2);
    const loaded = parseConfigText(text, source);
    expect(loaded.config.budget.allocation).toBe(3500);
    expect(loaded.warnings).toHaveLength(1);
    expect(loaded.source).toEqual({ ...source, sha256: sha256(text) });
  });

  it('accepts a byte-order mark', () => {
    expect(parseConfigText(`\uFEFF${JSON.stringify(raw())}`, source).config.version).toBe(1);
  });

  it('throws ConfigError for invalid JSON', () => {
    expect(() => parseConfigText('{ "version": 1,', source)).toThrow(ConfigError);
    try {
      parseConfigText('{', source);
    } catch (e) {
      expect((e as ConfigError).errors[0]).toMatch(/^config: not valid JSON/);
    }
  });

  it.each([
    ['{\n  "github": { "owner": ghp_SYNTHETICCONFIG000000000000000000000 }\n}', ' at line 2, column 24'],
    ['{\n  "version": 1,\n  "token": "ghp_SYNTHETICCONFIG000000000000000000000" x\n}', ' at line 3, column 55'],
    ['{ "note": "ghp_SYNTHETICCONFIG000000000000000000000",', ' at line 1, column 54'],
  ])('a JSON error gives only a line and column, never the source text (%#)', (text, at) => {
    const e = (() => {
      try {
        parseConfigText(text, source);
      } catch (err) {
        return err as ConfigError;
      }
      throw new Error('expected a ConfigError');
    })();
    expect(e).toBeInstanceOf(ConfigError);
    expect([e.message, ...e.errors].join('\n')).not.toContain('SYNTHETIC');
    expect(e.errors).toEqual([`config: not valid JSON${at}`]);
  });

  it('throws ConfigError carrying every validation error', () => {
    try {
      parseConfigText(JSON.stringify(raw((c) => { c.version = 2; c.budget.allocation = null; })), source);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as ConfigError).message).toBe('inline: 2 configuration errors');
      expect((e as ConfigError).errors).toHaveLength(2);
    }
  });

  it('loads a working-tree file as an untrusted file source', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-brake-config-'));
    const path = join(dir, 'ci-brake.json');
    const text = JSON.stringify(raw());
    writeFileSync(path, text);
    const loaded = await loadConfigFile(path);
    expect(loaded.source).toEqual({ kind: 'file', location: path, trusted: false, sha256: sha256(text) });
  });

  it('throws ConfigError for a missing file', async () => {
    await expect(loadConfigFile(join(tmpdir(), 'ci-brake-does-not-exist.json'))).rejects.toThrow(/not found/);
    await expect(loadConfigFile(join(tmpdir(), 'ci-brake-does-not-exist.json'))).rejects.toBeInstanceOf(ConfigError);
  });
});
