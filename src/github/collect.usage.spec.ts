import { describe, expect, it } from 'vitest';
import { FakeTransport, baseConfig, normalize, usageItem } from '../../test/fixtures/github/fake.js';
import type { Config } from '../types.js';
import { normalizeSku, parseUsageItems, usagePath } from './billing.js';
import { evaluate } from '../policy.js';
import { collectFacts } from './collect.js';

const NOW = new Date('2026-03-10T12:00:00Z');
const MARCH = '/organizations/example-org/settings/billing/usage?year=2026&month=3';
const FEB = '/organizations/example-org/settings/billing/usage?year=2026&month=2';

describe('normalizeSku', () => {
  it('lower-cases and joins non-alphanumerics with _', () => {
    expect(normalizeSku('Actions Linux')).toBe('actions_linux');
    expect(normalizeSku('Actions Linux 4-core')).toBe('actions_linux_4_core');
    expect(normalizeSku('  Actions / macOS  ')).toBe('actions_macos');
    expect(normalizeSku('actions_linux_arm')).toBe('actions_linux_arm');
  });
});

describe('usagePath', () => {
  it('has one endpoint per account type and only year and month', () => {
    expect(usagePath('organization', 'example-org', '2026-03')).toBe(MARCH);
    expect(usagePath('user', 'example-user', '2026-12')).toBe('/users/example-user/settings/billing/usage?year=2026&month=12');
    expect(usagePath('enterprise', 'example-ent', '2026-01')).toBe('/enterprises/example-ent/settings/billing/usage?year=2026&month=1');
  });
});

describe('parseUsageItems', () => {
  it('takes the UTC day of the first-usage timestamp and treats an empty repository as none', () => {
    const [a, b] = parseUsageItems(
      { usageItems: [usageItem({ date: '2026-03-10T00:00:33Z' }), usageItem({ date: '2026-03-09T23:59:59Z', repositoryName: '' })] },
      'x',
    );
    expect(a).toMatchObject({ day: '2026-03-10', repository: 'example-app' });
    expect(b).toMatchObject({ day: '2026-03-09', repository: null });
  });

  it('accepts fractional quantities and a missing repositoryName', () => {
    const item = usageItem({ quantity: 12.5 });
    delete item['repositoryName'];
    expect(parseUsageItems({ usageItems: [item] }, 'x')[0]).toMatchObject({ quantity: 12.5, repository: null });
  });

  it.each([
    ['a non-object body', []],
    ['a missing list', {}],
    ['a list that is not a list', { usageItems: 'x' }],
    ['a string quantity', { usageItems: [usageItem({ quantity: '100' })] }],
    ['a missing netAmount', { usageItems: [usageItem({ netAmount: undefined })] }],
    ['a bad date', { usageItems: [usageItem({ date: 'yesterday' })] }],
    ['a date that does not exist', { usageItems: [usageItem({ date: '2026-02-30T00:00:00Z' })] }],
    ['a numeric repositoryName', { usageItems: [usageItem({ repositoryName: 7 })] }],
    ['an empty sku', { usageItems: [usageItem({ sku: '' })] }],
    ['a null item', { usageItems: [null] }],
  ])('rejects %s', (_, body) => {
    expect(() => parseUsageItems(body, 'reading usage')).toThrow(/Unexpected response from GitHub while reading usage/);
  });
});

function billingOnly(over: Partial<Config> = {}): Config {
  return baseConfig(over);
}

describe('collectFacts: billing usage', () => {
  it('aggregates compute rows by day, SKU and repository; storage is other spend; other products are ignored', async () => {
    const t = new FakeTransport().json(MARCH, {
      usageItems: [
        usageItem({ date: '2026-03-09T00:00:10Z', quantity: 100, grossAmount: 0.6, discountAmount: 0.6, netAmount: 0 }),
        usageItem({ date: '2026-03-09T00:00:10Z', quantity: 50, grossAmount: 0.3, discountAmount: 0.2, netAmount: 0.1 }),
        usageItem({ date: '2026-03-09T00:00:10Z', quantity: 10, repositoryName: 'other-app', grossAmount: 0.06, discountAmount: 0.06, netAmount: 0 }),
        usageItem({ date: '2026-03-10T00:00:33Z', sku: 'Actions Windows', unitType: 'minutes', quantity: 20, grossAmount: 0.2, discountAmount: 0, netAmount: 0.2 }),
        usageItem({ date: '2026-03-10T00:00:00Z', sku: 'Actions storage', unitType: 'GigabyteHours', quantity: 5, grossAmount: 1, discountAmount: 0.5, netAmount: 0.5 }),
        usageItem({ date: '2026-03-10T00:00:00Z', product: 'code_quality', sku: 'Code Quality Licenses', unitType: 'UserMonths', quantity: 1, grossAmount: 10, discountAmount: 0, netAmount: 10, repositoryName: '' }),
      ],
    });
    const f = await collectFacts(billingOnly(), { transport: t, now: NOW });
    expect(f.usage).toEqual({
      source: 'billing',
      period: '2026-03',
      compute: [
        { day: '2026-03-09', sku: 'actions_linux', repository: 'example-app', minutes: 150, grossUsd: 0.9, discountUsd: 0.8, netUsd: 0.1 },
        { day: '2026-03-09', sku: 'actions_linux', repository: 'other-app', minutes: 10, grossUsd: 0.06, discountUsd: 0.06, netUsd: 0 },
        { day: '2026-03-10', sku: 'actions_windows', repository: 'example-app', minutes: 20, grossUsd: 0.2, discountUsd: 0, netUsd: 0.2 },
      ],
      otherActionsNetUsd: 0.5,
      latestComputeDay: '2026-03-10',
      truncated: false,
      unpricedLabels: [],
    });
    expect(t.calls.find((c) => c.path.includes('billing'))?.credential).toBe('billing');
    expect(t.called(FEB)).toBe(false);
    expect(f.errors.filter((e) => e.source === 'billing')).toEqual([]);
  });

  it('uses net as given, never derived (GitHub clamps it at 0)', async () => {
    const t = new FakeTransport().json(MARCH, {
      usageItems: [usageItem({ grossAmount: 0.6, discountAmount: 0.61, netAmount: 0 })],
    });
    const f = await collectFacts(billingOnly(), { transport: t, now: NOW });
    expect(f.usage?.compute[0]).toMatchObject({ grossUsd: 0.6, discountUsd: 0.61, netUsd: 0 });
  });

  it('a newer storage or licence item does not move latestComputeDay', async () => {
    const t = new FakeTransport().json(MARCH, {
      usageItems: [
        usageItem({ date: '2026-03-07T00:00:00Z' }),
        usageItem({ date: '2026-03-10T00:00:00Z', sku: 'Actions storage', unitType: 'GigabyteHours' }),
        usageItem({ date: '2026-03-10T00:00:00Z', product: 'code_quality', sku: 'Code Quality Licenses', unitType: 'UserMonths' }),
      ],
    });
    const f = await collectFacts(billingOnly(), { transport: t, now: NOW });
    expect(f.usage?.latestComputeDay).toBe('2026-03-07');
    expect(f.usage?.compute.map((r) => r.day)).toEqual(['2026-03-07']);
  });

  it('reads the previous period when this one has no compute rows, for the latest day only', async () => {
    const t = new FakeTransport()
      .json(MARCH, { usageItems: [usageItem({ sku: 'Actions storage', unitType: 'GigabyteHours', netAmount: 0.25 })] })
      .json(FEB, { usageItems: [usageItem({ date: '2026-02-27T00:00:00Z' }), usageItem({ date: '2026-02-26T00:00:00Z' })] });
    const f = await collectFacts(billingOnly(), { transport: t, now: NOW });
    expect(f.usage).toMatchObject({ compute: [], latestComputeDay: '2026-02-27', otherActionsNetUsd: 0.25 });
  });

  it('an empty current and previous period has no latest day', async () => {
    const t = new FakeTransport().json(MARCH, { usageItems: [] }).json(FEB, { usageItems: [] });
    const f = await collectFacts(billingOnly(), { transport: t, now: NOW });
    expect(f.usage).toMatchObject({ compute: [], latestComputeDay: null, otherActionsNetUsd: 0 });
  });

  it('on day 1 also reads the previous period and emits its rows for yesterday only', async () => {
    const t = new FakeTransport()
      .json(MARCH, { usageItems: [usageItem({ date: '2026-03-01T00:00:05Z', quantity: 10 })] })
      .json(FEB, {
        usageItems: [
          usageItem({ date: '2026-02-28T00:00:05Z', quantity: 300 }),
          usageItem({ date: '2026-02-27T00:00:05Z', quantity: 200 }),
          usageItem({ date: '2026-02-28T00:00:05Z', sku: 'Actions storage', unitType: 'GigabyteHours', netAmount: 9 }),
        ],
      });
    const f = await collectFacts(billingOnly(), { transport: t, now: new Date('2026-03-01T06:00:00Z') });
    expect(f.usage?.compute.map((r) => [r.day, r.minutes])).toEqual([
      ['2026-02-28', 300],
      ['2026-03-01', 10],
    ]);
    expect(f.usage?.latestComputeDay).toBe('2026-03-01');
    // Storage of the previous period is not this period's spend.
    expect(f.usage?.otherActionsNetUsd).toBe(0);
  });

  it('on day 1 with nothing yet this period, the latest day comes from yesterday', async () => {
    const t = new FakeTransport()
      .json(MARCH, { usageItems: [] })
      .json(FEB, { usageItems: [usageItem({ date: '2026-02-28T00:00:05Z' })] });
    const f = await collectFacts(billingOnly(), { transport: t, now: new Date('2026-03-01T06:00:00Z') });
    expect(f.usage).toMatchObject({ latestComputeDay: '2026-02-28', compute: [{ day: '2026-02-28' }] });
  });

  it('drops compute rows of other periods but keeps rows dated after today, for the policy to refuse', async () => {
    const t = new FakeTransport().json(MARCH, {
      usageItems: [usageItem({ date: '2026-03-09T00:00:00Z' }), usageItem({ date: '2026-03-11T00:00:00Z' }), usageItem({ date: '2026-02-20T00:00:00Z' })],
    });
    const f = await collectFacts(billingOnly(), { transport: t, now: NOW });
    expect(f.usage?.compute.map((r) => r.day)).toEqual(['2026-03-09', '2026-03-11']);
    expect(f.usage?.latestComputeDay).toBe('2026-03-11');
  });

  it('a row for tomorrow (a clock behind GitHub) fails closed: the policy finds it contradictory', async () => {
    const t = new FakeTransport()
      .json(MARCH, {
        usageItems: [
          ...Array.from({ length: 9 }, (_, i) => usageItem({ date: `2026-03-0${i + 1}T00:00:00Z` })),
          usageItem({ date: '2026-03-11T00:00:05Z', quantity: 5000 }),
        ],
      })
      .json(`/repos/example-org/example-app/actions/runs?created=>=2026-03-09T00:00:00Z&per_page=30`, { total_count: 0, workflow_runs: [] });
    const cfg = billingOnly({ estimates: { start: 1 } });
    const facts = await collectFacts(cfg, { transport: t, now: NOW });
    expect(facts.errors).toEqual([]);
    const r = evaluate({ facts, config: cfg, request: { intent: 'start' } }); // now = collectedAt
    expect(r.decision).toBe('pause');
    expect(r.reasons.map((f) => f.code)).toContain('accounting.contradictory');
    expect(r.reasons.find((f) => f.code === 'accounting.contradictory')?.message).toMatch(/2026-03-11.*dated after today/);
  });

  it('refuses an Actions item whose unit is neither minutes nor storage, instead of ignoring it', async () => {
    const t = new FakeTransport().json(MARCH, {
      usageItems: [usageItem(), usageItem({ sku: 'Actions something new', unitType: 'Requests', netAmount: 0 })],
    });
    const f = await collectFacts(billingOnly(), { transport: t, now: NOW });
    expect(f.usage).toBeNull();
    expect(f.errors).toContainEqual(expect.objectContaining({ source: 'billing', kind: 'unsupported' }));
    expect(f.errors.find((e) => e.source === 'billing')?.message).toMatch(/unit type "Requests"/);
  });

  it('a malformed body is an invalid_response billing error and usage is null', async () => {
    const t = new FakeTransport().json(MARCH, { usageItems: [usageItem({ quantity: 'lots' })] });
    const f = await collectFacts(billingOnly(), { transport: t, now: NOW });
    expect(f.usage).toBeNull();
    expect(f.errors).toContainEqual(expect.objectContaining({ source: 'billing', kind: 'invalid_response' }));
    // Gap detection cannot run without usage.
    expect(f.activity).toBeNull();
    expect(f.errors).toContainEqual(expect.objectContaining({ source: 'activity', kind: 'unsupported' }));
  });

  it('a failed previous-period read on day 1 fails the section', async () => {
    const t = new FakeTransport().json(MARCH, { usageItems: [usageItem({ date: '2026-03-01T00:00:00Z' })] }).status(FEB, 503);
    const f = await collectFacts(billingOnly(), { transport: t, now: new Date('2026-03-01T06:00:00Z') });
    expect(f.usage).toBeNull();
    expect(f.errors[0]).toMatchObject({ source: 'billing', status: 503 });
  });

  it.each([
    ['user', 'example-user', '/users/example-user/settings/billing/usage?year=2026&month=3'],
    ['enterprise', 'example-ent', '/enterprises/example-ent/settings/billing/usage?year=2026&month=3'],
    ['organization', 'example-org', MARCH],
  ] as const)('reads %s billing with the billing credential', async (type, login, path) => {
    const t = new FakeTransport().json(path, { usageItems: [usageItem()] });
    const cfg = billingOnly();
    cfg.github.account = { type, login };
    const f = await collectFacts(cfg, { transport: t, now: NOW });
    expect(f.usage?.compute).toHaveLength(1);
    expect(f.account).toEqual({ type, login });
    expect(t.calls.filter((c) => c.path === normalize(path)).map((c) => c.credential)).toEqual(['billing']);
  });

  it('auth failure on billing is an auth error with status', async () => {
    const t = new FakeTransport().status(MARCH, 403, { message: 'Must have admin rights' });
    const f = await collectFacts(billingOnly(), { transport: t, now: NOW });
    expect(f.errors[0]).toMatchObject({ source: 'billing', kind: 'auth', status: 403 });
    expect(f.errors[0]?.message).toContain('Must have admin rights');
  });
});
