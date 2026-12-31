import { describe, expect, it } from 'vitest';
import { FakeTransport, REPO, baseConfig, job, jobs, run, runs, usageItem } from '../../test/fixtures/github/fake.js';
import type { Config } from '../types.js';
import { collectFacts } from './collect.js';

const R = `/repos/${REPO}`;
const dayRuns = (d: string) => `${R}/actions/runs?created=${d}&per_page=100`;
const runJobs = (id: unknown) => `${R}/actions/runs/${id}/jobs?filter=all&per_page=100`;
const recent = (since: string) => `${R}/actions/runs?created=>=${since}&per_page=30`;

function estimatedConfig(over: Partial<Config['budget']> = {}): Config {
  return baseConfig({
    accounting: {
      mode: 'estimated',
      staleAfterHours: 24,
      estimated: { prices: { linux: 0.01, windows: 0.02, 'ubuntu-24.04-arm': 0.005 } },
    },
    budget: { unit: 'usd', allowance: 100, allocation: 80, pricePerMinute: 0.01, ...over },
  });
}

const at = (day: string, startSec: number, durSec: number) => ({
  started_at: new Date(Date.parse(`${day}T10:00:00Z`) + startSec * 1000).toISOString().replace('.000', ''),
  completed_at: new Date(Date.parse(`${day}T10:00:00Z`) + (startSec + durSec) * 1000).toISOString().replace('.000', ''),
});

describe('collectFacts: estimated usage', () => {
  const NOW = new Date('2026-03-02T12:00:00Z');

  it('rebuilds compute rows from jobs: per-job rounding, attempts de-duplicated, free jobs skipped, OS and prices', async () => {
    const r1 = run({ created_at: '2026-03-01T10:00:00Z', run_attempt: 2 });
    const r2 = run({ created_at: '2026-03-02T09:00:00Z' });
    const dependabot = run({ event: 'dynamic', path: 'dynamic/dependabot/dependabot-updates', created_at: '2026-03-02T09:00:00Z' });
    const attempt1 = job({ ...at('2026-03-01', 0, 61) }); // 2 min
    const t = new FakeTransport()
      .json(dayRuns('2026-03-01'), runs(r1))
      .json(dayRuns('2026-03-02'), runs(r2, dependabot))
      .json(
        runJobs(r1['id']),
        jobs(
          attempt1,
          job({ run_attempt: 2, ...at('2026-03-01', 100, 30) }), // 1 min
          job({ run_attempt: 2, ...at('2026-03-01', 200, 30) }), // 1 min: rounding is per job
          attempt1, // listed twice: counted once
          job({ conclusion: 'skipped', ...at('2026-03-01', 0, 600) }),
          job({ started_at: null, completed_at: null, status: 'queued', conclusion: null }),
          job({ labels: ['self-hosted', 'linux'], runner_group_name: 'Default', ...at('2026-03-01', 0, 600) }),
          job({ labels: ['dependabot'], ...at('2026-03-01', 0, 600) }),
        ),
      )
      .json(
        runJobs(r2['id']),
        jobs(
          job({ labels: ['windows-latest'], ...at('2026-03-02', 0, 120) }), // 2 min windows
          job({ labels: ['macos-14'], ...at('2026-03-02', 0, 60) }), // unpriced
          job({ labels: ['ubuntu-24.04-arm'], ...at('2026-03-02', 0, 600) }), // exact label, 10 min
        ),
      )
      .json(recent('2026-03-01T00:00:00Z'), runs(r2));
    const f = await collectFacts(estimatedConfig(), { transport: t, now: NOW });
    expect(f.errors).toEqual([]);
    expect(f.usage).toEqual({
      source: 'estimated',
      period: '2026-03',
      compute: [
        { day: '2026-03-01', sku: 'actions_linux', repository: 'example-app', minutes: 4, grossUsd: 0.04, discountUsd: null, netUsd: null },
        { day: '2026-03-02', sku: 'actions_linux', repository: 'example-app', minutes: 10, grossUsd: 0.05, discountUsd: null, netUsd: null },
        { day: '2026-03-02', sku: 'actions_macos', repository: 'example-app', minutes: 1, grossUsd: null, discountUsd: null, netUsd: null },
        { day: '2026-03-02', sku: 'actions_windows', repository: 'example-app', minutes: 2, grossUsd: 0.04, discountUsd: null, netUsd: null },
      ],
      otherActionsNetUsd: null,
      latestComputeDay: '2026-03-02',
      truncated: false,
      unpricedLabels: ['macos-14'],
      prices: { linux: 0.01, windows: 0.02, 'ubuntu-24.04-arm': 0.005 },
    });
    // Dependabot's update run is free: its jobs are never read.
    expect(t.called(runJobs(dependabot['id']))).toBe(false);
    expect(t.unmatched).toEqual([]);
    expect(f.activity).toEqual({ checkedDays: [], billableRunDays: [], recentBillableRun: true, recentWindowHours: 36 });
  });

  it('prices non-standard runner groups only by exact label', async () => {
    const r = run({ created_at: '2026-03-02T09:00:00Z' });
    const t = new FakeTransport()
      .json(dayRuns('2026-03-01'), runs())
      .json(dayRuns('2026-03-02'), runs(r))
      .json(
        runJobs(r['id']),
        jobs(
          job({ labels: ['big-linux'], runner_group_name: 'larger-runners', ...at('2026-03-02', 0, 60) }),
          job({ labels: ['ubuntu-latest-8-cores'], runner_group_name: 'larger-runners', ...at('2026-03-02', 0, 60) }),
        ),
      )
      .json(recent('2026-03-01T00:00:00Z'), runs());
    const cfg = estimatedConfig();
    cfg.accounting.estimated!.prices['big-linux'] = 0.03;
    const f = await collectFacts(cfg, { transport: t, now: NOW });
    expect(f.usage?.compute).toEqual([
      { day: '2026-03-02', sku: 'actions_linux_nonstandard', repository: 'example-app', minutes: 2, grossUsd: null, discountUsd: null, netUsd: null },
    ]);
    expect(f.usage?.unpricedLabels).toEqual(['ubuntu-latest-8-cores']);
  });

  it('minutes mode needs no prices', async () => {
    const r = run({ created_at: '2026-03-02T09:00:00Z' });
    const t = new FakeTransport()
      .json(dayRuns('2026-03-01'), runs())
      .json(dayRuns('2026-03-02'), runs(r))
      .json(runJobs(r['id']), jobs(job({ labels: ['macos-14'], ...at('2026-03-02', 0, 60) })))
      .json(recent('2026-03-01T00:00:00Z'), runs());
    const cfg = estimatedConfig({ unit: 'minutes', pricePerMinute: undefined });
    delete cfg.budget.pricePerMinute;
    const f = await collectFacts(cfg, { transport: t, now: NOW });
    expect(f.usage?.compute).toEqual([
      { day: '2026-03-02', sku: 'actions_macos', repository: 'example-app', minutes: 1, grossUsd: null, discountUsd: null, netUsd: null },
    ]);
    expect(f.usage?.unpricedLabels).toEqual([]);
  });

  it('marks truncation when a day hits the 10-page run limit', async () => {
    const t = new FakeTransport().json(dayRuns('2026-03-01'), runs()).json(recent('2026-03-01T00:00:00Z'), runs());
    const items: Array<Record<string, unknown>> = [];
    for (let p = 1; p <= 10; p++) {
      const r = run({ created_at: '2026-03-02T09:00:00Z' });
      items.push(r);
      t.json(p === 1 ? dayRuns('2026-03-02') : `${dayRuns('2026-03-02')}&page=${p}`, runs(r), {
        link: `<https://api.github.com${R}/actions/runs?created=2026-03-02&per_page=100&page=${p + 1}>; rel="next"`,
      });
      t.json(runJobs(r['id']), jobs(job({ ...at('2026-03-02', 0, 60) })));
    }
    const f = await collectFacts(estimatedConfig(), { transport: t, now: NOW });
    expect(f.usage?.truncated).toBe(true);
    expect(f.usage?.compute).toEqual([expect.objectContaining({ day: '2026-03-02', minutes: 10 })]);
    expect(t.called(`${dayRuns('2026-03-02')}&page=11`)).toBe(false);
  });

  it('on day 1 also lists yesterday, and keeps jobs started yesterday', async () => {
    const r = run({ created_at: '2026-02-28T23:00:00Z' });
    const t = new FakeTransport()
      .json(dayRuns('2026-02-28'), runs(r))
      .json(dayRuns('2026-03-01'), runs())
      .json(
        runJobs(r['id']),
        jobs(
          job({ started_at: '2026-02-28T23:50:00Z', completed_at: '2026-02-28T23:55:00Z' }),
          job({ started_at: '2026-03-01T00:01:00Z', completed_at: '2026-03-01T00:03:00Z' }),
        ),
      )
      .json(recent('2026-02-28T00:00:00Z'), runs());
    const f = await collectFacts(estimatedConfig(), { transport: t, now: new Date('2026-03-01T06:00:00Z') });
    expect(f.usage?.compute.map((c) => [c.day, c.minutes])).toEqual([
      ['2026-02-28', 5],
      ['2026-03-01', 2],
    ]);
    expect(f.usage?.latestComputeDay).toBe('2026-03-01');
  });

  it('keeps a job started after today (a clock behind GitHub) for the policy to refuse', async () => {
    const r = run({ created_at: '2026-03-02T11:00:00Z' });
    const t = new FakeTransport()
      .json(dayRuns('2026-03-01'), runs())
      .json(dayRuns('2026-03-02'), runs(r))
      .json(runJobs(r['id']), jobs(job({ started_at: '2026-03-03T00:00:10Z', completed_at: '2026-03-03T00:05:00Z' })))
      .json(recent('2026-03-01T00:00:00Z'), runs());
    const f = await collectFacts(estimatedConfig(), { transport: t, now: NOW });
    expect(f.usage?.compute.map((c) => [c.day, c.minutes])).toEqual([['2026-03-03', 5]]);
    expect(f.usage?.latestComputeDay).toBe('2026-03-03');
  });

  it('does not count jobs started before the period on a later day', async () => {
    const r = run({ created_at: '2026-03-01T00:10:00Z' });
    const t = new FakeTransport()
      .json(dayRuns('2026-03-01'), runs(r))
      .json(dayRuns('2026-03-02'), runs())
      .json(runJobs(r['id']), jobs(job({ started_at: '2026-02-28T23:59:00Z', completed_at: '2026-03-01T00:20:00Z' })))
      .json(recent('2026-03-01T00:00:00Z'), runs());
    const f = await collectFacts(estimatedConfig(), { transport: t, now: NOW });
    expect(f.usage?.compute).toEqual([]);
    expect(f.usage?.latestComputeDay).toBeNull();
  });

  it('a failed jobs read fails the estimate section; others still collect', async () => {
    const r = run({ created_at: '2026-03-02T09:00:00Z' });
    const t = new FakeTransport()
      .json(dayRuns('2026-03-01'), runs())
      .json(dayRuns('2026-03-02'), runs(r))
      .status(runJobs(r['id']), 500)
      .json(recent('2026-03-01T00:00:00Z'), runs());
    const f = await collectFacts(estimatedConfig(), { transport: t, now: NOW });
    expect(f.usage).toBeNull();
    expect(f.errors).toEqual([expect.objectContaining({ source: 'estimate', status: 500 })]);
    expect(f.activity).not.toBeNull();
  });

  it('never reads billing in estimated mode and keeps 4 requests in flight at most', async () => {
    const t = new FakeTransport().json(recent('2026-03-09T00:00:00Z'), runs());
    for (let d = 1; d <= 10; d++) {
      const day = `2026-03-${String(d).padStart(2, '0')}`;
      const rs = [run({ created_at: `${day}T09:00:00Z` }), run({ created_at: `${day}T10:00:00Z` })];
      t.json(dayRuns(day), runs(...rs));
      for (const r of rs) t.json(runJobs(r['id']), jobs(job({ ...at(day, 0, 60) })));
    }
    const f = await collectFacts(estimatedConfig(), { transport: t, now: new Date('2026-03-10T12:00:00Z') });
    expect(f.usage?.compute).toHaveLength(10);
    expect(t.calls.some((c) => c.path.includes('billing'))).toBe(false);
    expect(t.maxInFlight).toBeLessThanOrEqual(4);
  });
});

describe('collectFacts: billing-mode activity (gap detection)', () => {
  const NOW = new Date('2026-03-06T12:00:00Z');
  const MARCH = '/organizations/example-org/settings/billing/usage?year=2026&month=3';
  const completedOn = (d: string) => `${R}/actions/runs?created=${d}&per_page=100&status=completed`;

  function setup() {
    return new FakeTransport()
      .json(MARCH, { usageItems: [usageItem({ date: '2026-03-01T00:00:00Z' }), usageItem({ date: '2026-03-03T00:00:00Z' })] })
      .json(recent('2026-03-05T00:00:00Z'), runs());
  }

  it('checks covered days without usage up to the day before yesterday', async () => {
    const dyn = run({ event: 'dynamic', path: 'dynamic/dependabot/dependabot-updates' });
    const skipped = run({ conclusion: 'skipped' });
    const t = setup().json(completedOn('2026-03-02'), runs(dyn)).json(completedOn('2026-03-04'), runs(skipped));
    const f = await collectFacts(baseConfig(), { transport: t, now: NOW });
    expect(f.activity).toEqual({ checkedDays: ['2026-03-02', '2026-03-04'], billableRunDays: [], recentBillableRun: false, recentWindowHours: 36 });
    // Days with usage, yesterday and today are not checked; no job reads were needed.
    expect(t.calls.filter((c) => c.path.includes('status=completed')).map((c) => c.path.match(/created=([\d-]+)/)?.[1])).toEqual([
      '2026-03-02',
      '2026-03-04',
    ]);
    expect(t.count(`${R}/actions/runs/`)).toBe(0);
  });

  it('a day with a hosted job that ran is billable; self-hosted-only runs are not', async () => {
    const billable = run();
    const selfHosted = run();
    const t = setup()
      .json(completedOn('2026-03-02'), runs(selfHosted))
      .json(runJobs(selfHosted['id']), jobs(job({ labels: ['self-hosted', 'linux'], runner_group_name: 'Default' })))
      .json(completedOn('2026-03-04'), runs(run({ event: 'dynamic', path: 'dynamic/dependabot/dependabot-updates' }), billable, run()))
      .json(runJobs(billable['id']), jobs(job({ conclusion: 'skipped' }), job()));
    const f = await collectFacts(baseConfig(), { transport: t, now: NOW });
    expect(f.activity?.billableRunDays).toEqual(['2026-03-04']);
    // Stops at the first billable run.
    expect(t.unmatched).toEqual([]);
  });

  it('Copilot agent runs (dynamic, not Dependabot) count as billable', async () => {
    const copilot = run({ event: 'dynamic', path: 'dynamic/copilot-swe-agent/copilot' });
    const t = setup()
      .json(completedOn('2026-03-02'), runs(copilot))
      .json(runJobs(copilot['id']), jobs(job({ labels: ['ubuntu-cca-0000'] })))
      .json(completedOn('2026-03-04'), runs());
    const f = await collectFacts(baseConfig(), { transport: t, now: NOW });
    expect(f.activity?.billableRunDays).toEqual(['2026-03-02']);
  });

  it('an unreadable jobs list counts the day as billable (a gap is never hidden)', async () => {
    const r = run();
    const t = setup().json(completedOn('2026-03-02'), runs(r)).status(runJobs(r['id']), 403).json(completedOn('2026-03-04'), runs());
    const f = await collectFacts(baseConfig(), { transport: t, now: NOW });
    expect(f.activity?.billableRunDays).toEqual(['2026-03-02']);
    expect(f.errors).toEqual([]);
  });

  it('a truncated jobs list counts the day as billable, even when every job read was free', async () => {
    const r = run();
    const t = setup().json(completedOn('2026-03-02'), runs(r)).json(completedOn('2026-03-04'), runs());
    const selfHosted = () => job({ labels: ['self-hosted', 'linux'], runner_group_name: 'Default' });
    for (let p = 1; p <= 10; p++) {
      t.json(p === 1 ? runJobs(r['id']) : `${runJobs(r['id'])}&page=${p}`, jobs(...Array.from({ length: 100 }, selfHosted)));
    }
    const f = await collectFacts(baseConfig(), { transport: t, now: NOW });
    expect(t.unmatched).toEqual([]);
    expect(f.activity?.billableRunDays).toEqual(['2026-03-02']);
  });

  it('a day whose only usage is another repository or zero minutes is still checked (matches the policy)', async () => {
    const t = new FakeTransport()
      .json(MARCH, {
        usageItems: [
          usageItem({ date: '2026-03-01T00:00:00Z' }),
          usageItem({ date: '2026-03-02T00:00:00Z', repositoryName: 'other-app' }),
          usageItem({ date: '2026-03-03T00:00:00Z' }),
          usageItem({ date: '2026-03-04T00:00:00Z', quantity: 0, grossAmount: 0, discountAmount: 0 }),
        ],
      })
      .json(recent('2026-03-05T00:00:00Z'), runs())
      .json(completedOn('2026-03-02'), runs())
      .json(completedOn('2026-03-04'), runs());
    const cfg = baseConfig();
    cfg.accounting.repositories = ['example-app'];
    const f = await collectFacts(cfg, { transport: t, now: NOW });
    expect(f.activity?.checkedDays).toEqual(['2026-03-02', '2026-03-04']);
    expect(t.unmatched).toEqual([]);
  });

  it('starts at availableFrom', async () => {
    const t = setup().json(completedOn('2026-03-04'), runs());
    const cfg = baseConfig();
    cfg.accounting.availableFrom = '2026-03-04';
    const f = await collectFacts(cfg, { transport: t, now: NOW });
    expect(f.activity?.checkedDays).toEqual(['2026-03-04']);
  });

  it('a failed day listing fails the activity section only', async () => {
    const t = setup().status(completedOn('2026-03-02'), 500).json(completedOn('2026-03-04'), runs());
    const f = await collectFacts(baseConfig(), { transport: t, now: NOW });
    expect(f.activity).toBeNull();
    expect(f.usage).not.toBeNull();
    expect(f.errors).toEqual([expect.objectContaining({ source: 'activity', kind: 'invalid_response' })]);
  });

  it.each([
    ['no runs', [], false],
    ['only Dependabot update runs', [run({ event: 'dynamic', path: 'dynamic/dependabot/update-graph' })], false],
    ['a push run', [run({ event: 'push' })], true],
    ['a full page of Dependabot runs', Array.from({ length: 30 }, () => run({ event: 'dynamic', path: 'dynamic/dependabot/x' })), true],
  ])('recentBillableRun with %s is %s', async (_, items, expected) => {
    const t = new FakeTransport()
      .json(MARCH, { usageItems: [usageItem({ date: '2026-03-01T00:00:00Z' })] })
      .json(recent('2026-03-05T00:00:00Z'), runs(...items));
    for (const d of ['2026-03-02', '2026-03-03', '2026-03-04']) t.json(completedOn(d), runs());
    const f = await collectFacts(baseConfig(), { transport: t, now: NOW });
    expect(f.activity?.recentBillableRun).toBe(expected);
  });
});
