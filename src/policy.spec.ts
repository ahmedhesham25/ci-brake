import { describe, expect, it } from 'vitest';

import {
  NOW,
  SHA_A,
  SHA_B,
  SHA_C,
  failedRun,
  noticeCodes,
  pr,
  reasonCodes,
  row,
  rows,
  run,
  scenario,
  setRows,
  toEstimated,
  toUsd,
  type Scenario,
} from '../test/fixtures/policy.js';
import { APPLICABILITY, INTENTS, REASON_CODES, SPENDING_INTENTS } from './codes.js';
import { evaluate, evaluateAll } from './policy.js';
import type { Exception, Intent, ReasonCode, RuleGroup } from './types.js';

const later = (iso: string, seconds: number) => new Date(Date.parse(iso) + seconds * 1000);

function exception(over: Partial<Exception> = {}): Exception {
  return {
    id: 'ex-1',
    approvedBy: 'owner',
    approvedOn: '2027-03-01',
    reason: 'synthetic test exception',
    expires: '2027-03-31',
    ...over,
  };
}

/** No configured estimates: the caller's estimate is the only one. */
function noEstimates(s: Scenario): Scenario {
  delete s.config.estimates;
  return s;
}

function health(s: Scenario, runs: Array<{ status: string; conclusion: string | null }>): void {
  const h = s.facts.health;
  if (!h) throw new Error('no health');
  h.workflows[0]!.runs = runs.map((r, i) => ({ id: 200 + i, runAttempt: 1, ...r }));
}

describe('baseline', () => {
  it('proceeds inside every limit, with nothing to report', () => {
    const r = run(scenario());
    expect(r.decision).toBe('proceed');
    expect(r.exitCode).toBe(0);
    expect(r.reasons).toEqual([]);
    expect(r.overridden).toEqual([]);
    expect(r.notices).toEqual([]);
  });

  it('dates the decision at collection time and bounds it by the TTL', () => {
    const r = run(scenario());
    expect(r.decidedAt).toBe(NOW);
    expect(r.expiresAt).toBe('2027-03-21T12:05:00.000Z');
    const s = scenario();
    s.config.decision = { ttlSeconds: 60 };
    expect(run(s).expiresAt).toBe('2027-03-21T12:01:00.000Z');
  });

  it('fills the usage view', () => {
    const r = run(scenario());
    expect(r.usage).toMatchObject({
      unit: 'minutes',
      source: 'billing',
      period: '2027-03',
      coverage: { from: '2027-03-01', through: '2027-03-20', complete: true, missingDays: [] },
      observed: 1000,
      periodToDate: 1000,
      today: 0,
      yesterday: 50,
      allowance: 3000,
      allocation: 2000,
      allocationRemaining: 1000,
      reserve: 1000,
      includedUsedUsd: 10,
      billedUsd: 0,
      cap: null,
      freshness: { latestUsageDay: '2027-03-20', ageHours: 36, recentBillableRun: true, status: 'current' },
    });
  });

  it('fills the estimate, health, failures, concurrency and facts views', () => {
    const r = run(scenario(), {}, { factsSha256: 'f'.repeat(64) });
    expect(r.estimate).toEqual({
      unit: 'minutes',
      suppliedMinutes: null,
      configuredMinutes: 100,
      usedMinutes: 100,
      amount: 100,
      inFlightMinutes: null,
      inFlightAmount: null,
    });
    expect(r.health).toEqual({ branch: 'main', sha: SHA_A, state: 'success' });
    expect(r.failures).toEqual({ windowHours: 24, counted: 0, ignored: [], worstCommit: null, maxReruns: 0, truncated: false });
    expect(r.concurrency).toEqual({ measured: 0, supplied: null, used: 0, limit: 2, counted: [] });
    expect(r.facts).toEqual({ collectedAt: NOW, ageSeconds: 0, sha256: 'f'.repeat(64) });
    expect(r.config).toBeNull();
    expect(r.tool.name).toBe('ci-brake');
  });

  it('is deterministic: the same input gives an identical report', () => {
    const s = scenario();
    s.facts.pullRequests!.open = [pr(3), pr(1), pr(2, { draft: true })];
    s.facts.failures!.failed = [failedRun(1), failedRun(2, { headSha: SHA_C })];
    const a = run(s, { intent: 'ready-pr' });
    const b = run(s, { intent: 'ready-pr' });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(JSON.stringify(run(scenario()))).toBe(JSON.stringify(run(scenario())));
  });

  it('rounds report numbers to 6 decimals', () => {
    const s = noEstimates(scenario());
    setRows(s, [row('2027-03-19', 0.1), row('2027-03-20', 0.2)]);
    s.facts.activity!.checkedDays = rows('2027-03-01', '2027-03-18', 0).map((r) => r.day);
    const r = run(s, { estimateMinutes: 0 });
    expect(r.usage?.observed).toBe(0.3);
  });

  it('pause outranks wait', () => {
    const s = scenario();
    s.facts.pullRequests!.open = [pr(1), pr(2)];
    health(s, [{ status: 'completed', conclusion: 'failure' }]);
    const r = run(s);
    expect(r.decision).toBe('pause');
    expect(r.exitCode).toBe(20);
    expect(reasonCodes(r)).toEqual(['main.failed', 'concurrency.slots_full']);
  });
});

describe('budget: allocation, early pause, billed spend, runaway', () => {
  it('pauses once usage reaches the allocation, not one minute before', () => {
    const s = noEstimates(scenario());
    setRows(s, [...rows('2027-03-01', '2027-03-19', 50), row('2027-03-20', 1049)]);
    s.config.runaway = { maxDaily: 2000 };
    expect(run(s, { estimateMinutes: 0 }).decision).toBe('proceed'); // 1,999
    setRows(s, [...rows('2027-03-01', '2027-03-19', 50), row('2027-03-20', 1050)]);
    expect(reasonCodes(run(s, { estimateMinutes: 0 }))).toEqual(['budget.allocation_reached']); // 2,000
  });

  it('pauses when the estimate plus in-flight work exceeds what is left, not when it equals it', () => {
    const s = noEstimates(scenario()); // 1,000 of 2,000 used
    expect(run(s, { estimateMinutes: 1000 }).decision).toBe('proceed');
    expect(reasonCodes(run(s, { estimateMinutes: 1001 }))).toEqual(['budget.estimate_exceeds_allocation']);
    expect(reasonCodes(run(s, { estimateMinutes: 600, inFlightMinutes: 401 }))).toEqual([
      'budget.estimate_exceeds_allocation',
    ]);
    expect(run(s, { estimateMinutes: 600, inFlightMinutes: 400 }).decision).toBe('proceed');
  });

  it('checks the estimate against the allocation even once the allocation is reached (monotonic)', () => {
    // A hand-built config that skips validation and overrides only allocation_reached.
    const at = (minutes: number) => {
      const s = noEstimates(scenario());
      setRows(s, [...rows('2027-03-01', '2027-03-19', 100), row('2027-03-20', minutes - 1900)]);
      s.config.runaway = { maxDaily: 5000 };
      delete s.config.budget.earlyPause;
      s.config.exceptions = [exception({ overrides: ['budget.allocation_reached'] })];
      return run(s, { estimateMinutes: 500 });
    };
    expect(reasonCodes(at(1990))).toEqual(['budget.estimate_exceeds_allocation']);
    const r = at(2000); // 10 minutes more usage must not loosen the decision
    expect(r.decision).toBe('pause');
    expect(reasonCodes(r)).toEqual(['budget.estimate_exceeds_allocation']);
    expect(r.overridden.map((f) => f.code)).toEqual(['budget.allocation_reached']);
    expect(at(2500).decision).toBe('pause');
  });

  it('pauses at the early-pause amount before its day, and not from that day on', () => {
    const early = scenario('2027-03-15T12:00:00.000Z'); // 14 days x 50 = 700
    early.config.budget.earlyPause = { amount: 700, beforeDay: 16 };
    expect(reasonCodes(run(early))).toEqual(['budget.early_pause']);
    early.config.budget.earlyPause = { amount: 701, beforeDay: 16 };
    expect(run(early).decision).toBe('proceed');

    const onTheDay = scenario('2027-03-16T12:00:00.000Z'); // 750
    onTheDay.config.budget.earlyPause = { amount: 700, beforeDay: 16 };
    expect(run(onTheDay).decision).toBe('proceed');
  });

  it('pauses on any billed spend when the limit is 0', () => {
    const s = scenario();
    s.facts.usage!.compute[3] = row('2027-03-04', 50, { discountUsd: 0.49, netUsd: 0.01 });
    const r = run(s);
    expect(reasonCodes(r)).toEqual(['budget.billed_limit']);
    expect(r.usage?.billedUsd).toBe(0.01);
  });

  it('allows billed spend up to the limit and pauses above it', () => {
    const s = scenario();
    s.config.budget.maxBilledUsd = 5;
    s.facts.usage!.otherActionsNetUsd = 5;
    expect(run(s).decision).toBe('proceed');
    s.facts.usage!.otherActionsNetUsd = 5.01;
    expect(reasonCodes(run(s))).toEqual(['budget.billed_limit']);
  });

  it('counts billed spend across every repository: money is account-level', () => {
    const s = scenario();
    s.config.accounting.repositories = ['example-app'];
    s.facts.usage!.compute.push(row('2027-03-05', 100, { repository: 'other-app', discountUsd: 0, netUsd: 1 }));
    const r = run(s);
    expect(reasonCodes(r)).toEqual(['budget.billed_limit']);
    expect(r.usage?.observed).toBe(1000);
  });

  it('pauses when billed spend is unknown', () => {
    const s = scenario();
    s.facts.usage!.compute[0]!.netUsd = null;
    expect(reasonCodes(run(s))).toEqual(['accounting.unavailable']);
    const t = scenario();
    t.facts.usage!.otherActionsNetUsd = null;
    expect(reasonCodes(run(t))).toEqual(['accounting.unavailable']);
    expect(run(t).usage?.billedUsd).toBeNull();
  });

  it('reports included usage as the sum of discounts, or null when one is unknown', () => {
    const s = scenario();
    expect(run(s).usage?.includedUsedUsd).toBe(10);
    s.facts.usage!.compute[0]!.discountUsd = null;
    expect(run(s).usage?.includedUsedUsd).toBeNull();
  });

  it('pauses on a runaway day, today or yesterday, above the limit only', () => {
    const s = scenario();
    setRows(s, [...rows('2027-03-01', '2027-03-19', 50), row('2027-03-20', 300)]);
    expect(run(s).decision).toBe('proceed');
    setRows(s, [...rows('2027-03-01', '2027-03-19', 50), row('2027-03-20', 301)]);
    expect(reasonCodes(run(s))).toEqual(['runaway.daily']);
    setRows(s, [...rows('2027-03-01', '2027-03-19', 50), row('2027-03-20', 301), row('2027-03-21', 301)]);
    const r = run(s);
    expect(reasonCodes(r)).toEqual(['runaway.daily', 'runaway.daily']);
    expect(r.reasons.map((f) => f.data?.['day'])).toEqual(['2027-03-21', '2027-03-20']);
  });

  it('disables the runaway rule when it is not configured, and says so', () => {
    const s = scenario();
    delete s.config.runaway;
    setRows(s, [...rows('2027-03-01', '2027-03-19', 50), row('2027-03-20', 900)]);
    const r = run(s);
    expect(r.decision).toBe('proceed');
    expect(r.rules.runaway).toBe('disabled');
    expect(r.notices).toContainEqual(expect.objectContaining({ code: 'rule.disabled', data: { rule: 'runaway' } }));
  });
});

describe('coverage: complete and partial periods, owner caps', () => {
  function partial(): Scenario {
    const s = scenario();
    s.config.accounting.availableFrom = '2027-03-10';
    setRows(s, rows('2027-03-10', '2027-03-20', 50)); // 550 observed
    return s;
  }

  it('never presents a partly covered period as its total, and pauses without a cap', () => {
    const r = run(partial());
    expect(reasonCodes(r)).toEqual(['accounting.incomplete']);
    expect(r.usage).toMatchObject({
      coverage: { from: '2027-03-10', complete: false },
      observed: 550,
      periodToDate: null,
      allocationRemaining: null,
    });
  });

  it('starts coverage at the period start when availability predates it', () => {
    const s = scenario();
    s.config.accounting.availableFrom = '2026-11-15';
    const r = run(s);
    expect(r.decision).toBe('proceed');
    expect(r.usage?.coverage).toMatchObject({ from: '2027-03-01', complete: true });
  });

  it('pauses when availableFrom is after today: no usage is trusted yet, so no cap can bind', () => {
    const s = noEstimates(scenario()); // 2027-03-21
    setRows(s, rows('2027-03-01', '2027-03-20', 150)); // 3,000 minutes
    s.config.accounting.availableFrom = '2027-03-28'; // a typo, or set ahead of time
    s.config.runaway = { maxDaily: 1000 };
    delete s.config.budget.earlyPause;
    s.config.exceptions = [exception({ periodCap: { period: '2027-03', amount: 500, baseline: 0 } })];
    const r = run(s, { estimateMinutes: 400 });
    expect(r.decision).toBe('pause');
    const f = r.reasons.find((x) => x.code === 'accounting.unavailable');
    expect(f?.message).toMatch(/trusted only from 2027-03-28/);
    expect(r.usage?.observed).toBeNull();
  });

  it('treats an availability day on the first of the period as complete', () => {
    const s = scenario();
    s.config.accounting.availableFrom = '2027-03-01';
    expect(run(s).usage?.coverage.complete).toBe(true);
  });

  it('runs a partial period against the owner cap: observed less baseline counts', () => {
    const s = noEstimates(partial());
    s.config.exceptions = [exception({ periodCap: { period: '2027-03', amount: 500, baseline: 100 } })];
    const r = run(s, { estimateMinutes: 50 });
    expect(r.decision).toBe('proceed');
    expect(r.usage?.cap).toEqual({ exceptionId: 'ex-1', period: '2027-03', amount: 500, baseline: 100, used: 450, remaining: 50 });
    expect(noticeCodes(r)).toContain('exception.applied');
    expect(r.exceptions).toEqual([{ id: 'ex-1', status: 'active', expires: '2027-03-31', approvedBy: 'owner', applied: [] }]);
  });

  it('pauses when the estimate exceeds what is left of the cap', () => {
    const s = noEstimates(partial());
    s.config.exceptions = [exception({ periodCap: { period: '2027-03', amount: 500, baseline: 100 } })];
    expect(reasonCodes(run(s, { estimateMinutes: 51 }))).toEqual(['budget.estimate_exceeds_cap']);
  });

  it('pauses once the cap is used up', () => {
    const s = noEstimates(partial());
    s.config.exceptions = [exception({ periodCap: { period: '2027-03', amount: 450, baseline: 100 } })];
    expect(reasonCodes(run(s, { estimateMinutes: 0 }))).toEqual(['budget.cap_reached']);
  });

  it('leaves every other rule in force under a cap', () => {
    const s = partial();
    s.config.exceptions = [exception({ periodCap: { period: '2027-03', amount: 1000, baseline: 0 } })];
    health(s, [{ status: 'completed', conclusion: 'failure' }]);
    expect(reasonCodes(run(s))).toEqual(['main.failed']);
  });

  it('applies a cap only to its own period', () => {
    const s = partial();
    s.config.exceptions = [exception({ periodCap: { period: '2027-02', amount: 1000, baseline: 0 } })];
    expect(reasonCodes(run(s))).toEqual(['accounting.incomplete']);
  });

  it('a cap for a later period, approved now, lifts nothing in this period', () => {
    const s = noEstimates(scenario()); // 2027-03-21
    setRows(s, rows('2027-03-01', '2027-03-20', 150)); // 3,000 of a 2,000 allocation
    s.config.runaway = { maxDaily: 1000 };
    delete s.config.budget.earlyPause;
    s.config.exceptions = [
      exception({
        id: 'april-release',
        approvedOn: '2027-03-20',
        expires: '2027-04-30',
        overrides: ['budget.allocation_reached', 'budget.estimate_exceeds_allocation'],
        periodCap: { period: '2027-04', amount: 2500, baseline: 0 },
      }),
    ];
    const r = run(s, { estimateMinutes: 5000 });
    expect(r.decision).toBe('pause');
    expect(reasonCodes(r)).toContain('budget.allocation_reached');
    expect(r.overridden).toEqual([]);
    expect(r.usage?.cap).toBeNull();
    expect(r.exceptions).toEqual([
      { id: 'april-release', status: 'out-of-period', expires: '2027-04-30', approvedBy: 'owner', applied: [] },
    ]);
    expect(noticeCodes(r)).not.toContain('exception.applied');
  });

  it('a cap for this period that expires next period lifts nothing next period', () => {
    const s = noEstimates(scenario('2027-04-21T12:00:00.000Z'));
    setRows(s, rows('2027-04-01', '2027-04-20', 150));
    s.config.runaway = { maxDaily: 1000 };
    delete s.config.budget.earlyPause;
    s.config.exceptions = [
      exception({
        expires: '2027-04-30',
        overrides: ['budget.allocation_reached', 'budget.estimate_exceeds_allocation'],
        periodCap: { period: '2027-03', amount: 2500, baseline: 0 },
      }),
    ];
    const r = run(s, { estimateMinutes: 100000 });
    expect(r.decision).toBe('pause');
    expect(reasonCodes(r)).toContain('budget.allocation_reached');
    expect(r.exceptions[0]?.status).toBe('out-of-period');
  });

  it('an exception without a period cap keeps applying in any period until it expires', () => {
    const s = scenario('2027-04-21T12:00:00.000Z');
    health(s, [{ status: 'completed', conclusion: 'failure' }]);
    s.config.exceptions = [exception({ expires: '2027-04-30', overrides: ['main.failed'] })];
    const r = run(s);
    expect(r.decision).toBe('proceed');
    expect(r.exceptions[0]?.status).toBe('active');
  });

  it('applies a cap only to its intents', () => {
    const s = partial();
    s.config.exceptions = [exception({ intents: ['merge'], periodCap: { period: '2027-03', amount: 1000, baseline: 0 } })];
    expect(reasonCodes(run(s, { intent: 'start' }))).toEqual(['accounting.incomplete']);
    expect(run(s, { intent: 'merge' }).decision).toBe('proceed');
    expect(run(s, { intent: 'start' }).exceptions[0]?.status).toBe('not-applicable');
  });

  it('drops an expired cap: the partial period pauses again', () => {
    const s = partial();
    s.config.exceptions = [exception({ expires: '2027-03-20', periodCap: { period: '2027-03', amount: 1000, baseline: 0 } })];
    const r = run(s);
    expect(reasonCodes(r)).toEqual(['accounting.incomplete']);
    expect(noticeCodes(r)).toContain('exception.expired');
  });

  it('lets observed usage trip the allocation in a partial period (a lower bound), never clear it', () => {
    const s = scenario();
    s.config.accounting.availableFrom = '2027-03-10';
    setRows(s, rows('2027-03-10', '2027-03-20', 200)); // 2,200
    expect(reasonCodes(run(s))).toEqual(['accounting.incomplete', 'budget.allocation_reached']);
  });

  it('does not compare the estimate with the allocation in a partial period: the cap governs', () => {
    const s = noEstimates(partial()); // 550 observed, allocation 2,000
    s.config.exceptions = [exception({ periodCap: { period: '2027-03', amount: 3000, baseline: 0 }, overrides: ['budget.allocation_reached', 'budget.estimate_exceeds_allocation'] })];
    const r = run(s, { estimateMinutes: 1500 });
    expect(r.decision).toBe('proceed');
  });

  it('a cap above the allocation, with the override, authorizes consumption beyond it', () => {
    const s = noEstimates(scenario());
    s.config.accounting.availableFrom = '2027-03-10';
    setRows(s, rows('2027-03-10', '2027-03-20', 200)); // 2,200 > 2,000 allocation
    s.config.exceptions = [
      exception({
        periodCap: { period: '2027-03', amount: 2500, baseline: 0 },
        overrides: ['budget.allocation_reached', 'budget.estimate_exceeds_allocation'],
      }),
    ];
    const r = run(s, { estimateMinutes: 300 });
    expect(r.decision).toBe('proceed');
    expect(r.overridden).toEqual([expect.objectContaining({ code: 'budget.allocation_reached', exceptionId: 'ex-1' })]);
    expect(r.exceptions[0]?.applied).toEqual(['budget.allocation_reached']);
    expect(reasonCodes(run(s, { estimateMinutes: 301 }))).toEqual(['budget.estimate_exceeds_cap']);
  });

  it('a cap also tightens a complete period', () => {
    const s = noEstimates(scenario()); // 1,000 observed
    s.config.exceptions = [exception({ periodCap: { period: '2027-03', amount: 1050, baseline: 0 } })];
    expect(run(s, { estimateMinutes: 50 }).decision).toBe('proceed');
    expect(reasonCodes(run(s, { estimateMinutes: 51 }))).toEqual(['budget.estimate_exceeds_cap']);
  });
});

describe('period boundaries', () => {
  it('starts a new period on day 1 with only the previous period rows: they count for runaway only', () => {
    const s = scenario('2027-04-01T06:00:00.000Z');
    setRows(s, [row('2027-03-31', 300)]);
    let r = run(s);
    expect(r.decision).toBe('proceed');
    expect(r.usage).toMatchObject({ period: '2027-04', observed: 0, periodToDate: 0, today: 0, yesterday: 300 });
    expect(r.usage?.freshness).toMatchObject({ latestUsageDay: '2027-03-31', ageHours: 30, status: 'current' });

    setRows(s, [row('2027-03-31', 301)]);
    r = run(s);
    expect(reasonCodes(r)).toEqual(['runaway.daily']);
  });

  it('never counts the previous period toward the new allocation', () => {
    const s = scenario('2027-04-01T06:00:00.000Z');
    delete s.config.runaway;
    setRows(s, [row('2027-03-31', 5000)]);
    const r = run(s);
    expect(r.decision).toBe('proceed');
    expect(r.usage?.observed).toBe(0);
  });

  it('crosses the year: 1 January reads 31 December as yesterday', () => {
    const s = scenario('2027-01-01T03:00:00.000Z');
    setRows(s, [row('2026-12-31', 120)]);
    const r = run(s);
    expect(r.decision).toBe('proceed');
    expect(r.usage).toMatchObject({ period: '2027-01', yesterday: 120, observed: 0 });
  });

  it('handles 29 February in a leap year', () => {
    const s = scenario('2028-02-29T12:00:00.000Z'); // 28 days x 50 = 1,400
    expect(run(s).usage?.observed).toBe(1400);
    expect(run(s).decision).toBe('proceed');
    const next = scenario('2028-03-01T06:00:00.000Z');
    setRows(next, [row('2028-02-29', 50)]);
    expect(run(next).decision).toBe('proceed');
    expect(run(next).usage?.yesterday).toBe(50);
  });

  it('handles the last day of the period', () => {
    const s = scenario('2027-03-31T23:00:00.000Z'); // 30 x 50 = 1,500
    const r = run(s);
    expect(r.decision).toBe('proceed');
    expect(r.usage?.observed).toBe(1500);
    expect(r.usage?.allocationRemaining).toBe(500);
  });

  it('treats a previous-period row after day 1 as contradictory', () => {
    const s = scenario('2027-04-02T06:00:00.000Z');
    setRows(s, [row('2027-03-31', 50), row('2027-04-01', 50)]);
    expect(reasonCodes(run(s))).toEqual(['accounting.contradictory']);
  });

  it('pauses on facts collected for a different period than now', () => {
    const s = scenario('2027-03-31T23:59:00.000Z');
    const r = run(s, {}, { now: new Date('2027-04-01T00:01:00.000Z') });
    expect(reasonCodes(r)).toEqual(['facts.invalid']);
  });
});

describe('freshness', () => {
  it('is current when the newest reported day is yesterday', () => {
    expect(run(scenario()).usage?.freshness.status).toBe('current');
  });

  it('is current at exactly the stale limit, and stale one moment past it', () => {
    const s = scenario('2027-03-21T00:00:00.000Z');
    setRows(s, rows('2027-03-01', '2027-03-19', 50)); // newest day began 48 h ago
    expect(run(s).usage?.freshness.status).toBe('current');
    const r = run(s, {}, { now: later('2027-03-21T00:00:00.000Z', 1) });
    expect(reasonCodes(r)).toEqual(['accounting.stale']);
    expect(r.usage?.freshness.status).toBe('stale');
  });

  it('pauses on stale usage while billable runs happen', () => {
    const s = scenario();
    setRows(s, rows('2027-03-01', '2027-03-19', 50)); // 60 h
    const r = run(s);
    expect(reasonCodes(r)).toEqual(['accounting.stale']);
    expect(r.reasons[0]?.message).toContain('through 2027-03-19');
  });

  it('does not call a quiet period stale', () => {
    const s = scenario();
    setRows(s, rows('2027-03-01', '2027-03-19', 50));
    s.facts.activity!.recentBillableRun = false;
    const r = run(s);
    expect(r.decision).toBe('proceed');
    expect(r.usage?.freshness.status).toBe('quiet');
  });

  it('says no usage is reported yet when nothing billable ran, and pauses when something did', () => {
    const s = scenario('2027-03-02T12:00:00.000Z');
    setRows(s, []);
    s.facts.activity!.recentBillableRun = false;
    let r = run(s);
    expect(r.decision).toBe('proceed');
    expect(noticeCodes(r)).toEqual(['accounting.no_usage_yet']);
    expect(r.usage?.freshness.status).toBe('quiet');

    s.facts.activity!.recentBillableRun = true;
    r = run(s);
    expect(reasonCodes(r)).toEqual(['accounting.stale']);
  });

  it('is unknown when activity could not be read (the collector error pauses)', () => {
    const s = scenario();
    setRows(s, rows('2027-03-01', '2027-03-19', 50));
    s.facts.activity = null;
    s.facts.errors = [{ source: 'activity', kind: 'network', message: 'synthetic network failure' }];
    const r = run(s);
    expect(reasonCodes(r)).toEqual(['collect.failed']);
    expect(r.usage?.freshness).toMatchObject({ status: 'unknown', recentBillableRun: null });
  });

  it('treats an activity section missing without an error as invalid facts', () => {
    const s = scenario();
    s.facts.activity = null;
    expect(reasonCodes(run(s))).toEqual(['facts.invalid']);
  });
});

describe('missing and unchecked days', () => {
  it('pauses on a covered day with billable runs but no usage', () => {
    const s = scenario();
    s.facts.usage!.compute = s.facts.usage!.compute.filter((r) => r.day !== '2027-03-10');
    s.facts.activity!.checkedDays = ['2027-03-10'];
    s.facts.activity!.billableRunDays = ['2027-03-10'];
    const r = run(s);
    expect(reasonCodes(r)).toEqual(['accounting.missing_days']);
    expect(r.reasons[0]?.data).toEqual({ missing: ['2027-03-10'], unchecked: [] });
    expect(r.usage?.coverage.missingDays).toEqual(['2027-03-10']);
  });

  it('accepts a checked day with no usage and no billable runs as quiet', () => {
    const s = scenario();
    s.facts.usage!.compute = s.facts.usage!.compute.filter((r) => r.day !== '2027-03-10');
    s.facts.activity!.checkedDays = ['2027-03-10'];
    expect(run(s).decision).toBe('proceed');
  });

  it('pauses on a day with no usage that was never checked, and says it was unchecked', () => {
    const s = scenario();
    s.facts.usage!.compute = s.facts.usage!.compute.filter((r) => r.day !== '2027-03-10');
    const r = run(s);
    expect(reasonCodes(r)).toEqual(['accounting.missing_days']);
    expect(r.reasons[0]?.data).toEqual({ missing: [], unchecked: ['2027-03-10'] });
  });

  it('looks for holes only up to the day before yesterday', () => {
    const s = scenario();
    s.config.accounting.staleAfterHours = 72;
    s.facts.activity!.recentWindowHours = 72;
    setRows(s, rows('2027-03-01', '2027-03-19', 50)); // yesterday has no row
    expect(run(s).decision).toBe('proceed');
    setRows(s, [...rows('2027-03-01', '2027-03-18', 50), row('2027-03-20', 50)]); // the day before yesterday has none
    expect(reasonCodes(run(s))).toEqual(['accounting.missing_days']);
  });

  it('counts holes only from the availability day', () => {
    const s = scenario();
    s.config.accounting.availableFrom = '2027-03-10';
    s.config.exceptions = [exception({ periodCap: { period: '2027-03', amount: 1000, baseline: 0 } })];
    setRows(s, rows('2027-03-10', '2027-03-20', 50));
    expect(run(s).decision).toBe('proceed');
  });
});

describe('missing usage and collector errors', () => {
  it('pauses with accounting.unavailable when usage is missing without an error', () => {
    const s = scenario();
    s.facts.usage = null;
    const r = run(s);
    expect(reasonCodes(r)).toEqual(['accounting.unavailable']);
    expect(r.usage).toBeNull();
  });

  it('reports a failed billing read once, as collect.failed', () => {
    const s = scenario();
    s.facts.usage = null;
    s.facts.errors = [{ source: 'billing', kind: 'rate_limited', status: 429, message: 'synthetic rate limit' }];
    const r = run(s);
    expect(reasonCodes(r)).toEqual(['collect.failed']);
    expect(r.reasons[0]?.data).toEqual({ source: 'billing', kind: 'rate_limited', status: 429 });
  });

  it('reports a credential that cannot read billing as auth.insufficient', () => {
    const s = scenario();
    s.facts.usage = null;
    s.facts.errors = [{ source: 'billing', kind: 'auth', status: 403, message: 'synthetic forbidden' }];
    expect(reasonCodes(run(s))).toEqual(['auth.insufficient']);
  });

  it('pauses every spending intent on a collector error, but never cancel', () => {
    const s = scenario();
    s.facts.pullRequests = null;
    s.facts.errors = [{ source: 'pullRequests', kind: 'network', message: 'synthetic network failure' }];
    const all = evaluateAll({ facts: s.facts, config: s.config });
    for (const intent of SPENDING_INTENTS) expect(all[intent].decision, intent).toBe('pause');
    expect(all.cancel.decision).toBe('proceed');
  });

  it('treats a repository error as covering every section', () => {
    const s = scenario();
    s.facts.usage = null;
    s.facts.activity = null;
    s.facts.health = null;
    s.facts.failures = null;
    s.facts.pullRequests = null;
    s.facts.errors = [{ source: 'repository', kind: 'not_found', status: 404, message: 'synthetic not found' }];
    expect(reasonCodes(run(s))).toEqual(['collect.failed']);
  });
});

describe('contradictory usage', () => {
  const contradictory = (mutate: (s: Scenario) => void) => {
    const s = scenario();
    mutate(s);
    return reasonCodes(run(s));
  };

  it('flags negative or non-finite numbers', () => {
    // A negative row also leaves its day without usage, so a hole is reported too.
    expect(contradictory((s) => (s.facts.usage!.compute[0]!.minutes = -5))).toContain('accounting.contradictory');
    expect(contradictory((s) => (s.facts.usage!.compute[0]!.grossUsd = Number.NaN))).toEqual(['accounting.contradictory']);
    expect(contradictory((s) => (s.facts.usage!.otherActionsNetUsd = -1))).toEqual(['accounting.contradictory']);
  });

  it('accepts a discount above gross with net clamped at 0 (GitHub clamps net)', () => {
    expect(
      contradictory((s) => (s.facts.usage!.compute[0] = row('2027-03-01', 50, { grossUsd: 0.5, discountUsd: 0.5004, netUsd: 0 }))),
    ).toEqual([]);
  });

  it('flags net above gross', () => {
    expect(
      contradictory((s) => (s.facts.usage!.compute[0] = row('2027-03-01', 50, { grossUsd: 0.5, discountUsd: 0, netUsd: 0.6 }))),
    ).toEqual(['accounting.contradictory']);
  });

  it('flags net that is not gross minus discount', () => {
    expect(
      contradictory((s) => (s.facts.usage!.compute[0] = row('2027-03-01', 50, { grossUsd: 0.5, discountUsd: 0.2, netUsd: 0.1 }))),
    ).toEqual(['accounting.contradictory']);
    // Within a cent is rounding, not a contradiction.
    expect(
      contradictory((s) => (s.facts.usage!.compute[0] = row('2027-03-01', 50, { grossUsd: 0.5, discountUsd: 0.5, netUsd: 0.005 }))),
    ).toEqual(['budget.billed_limit']);
  });

  it('flags rows dated after today or outside the period', () => {
    expect(contradictory((s) => s.facts.usage!.compute.push(row('2027-03-22', 1)))).toContain('accounting.contradictory');
    expect(contradictory((s) => s.facts.usage!.compute.push(row('2027-02-27', 1)))).toEqual(['accounting.contradictory']);
  });

  it('flags a newest day older than the rows it summarizes', () => {
    expect(contradictory((s) => (s.facts.usage!.latestComputeDay = '2027-03-15'))).toEqual([
      'accounting.contradictory',
      'accounting.stale',
    ]);
    expect(contradictory((s) => (s.facts.usage!.latestComputeDay = '2027-03-25'))).toEqual(['accounting.contradictory']);
  });

  it('leaves totals unknown when the data is contradictory', () => {
    const s = scenario();
    s.facts.usage!.compute[0]!.minutes = -5;
    expect(run(s).usage).toMatchObject({ observed: null, periodToDate: null, billedUsd: null });
  });
});

describe('minutes mode and SKUs', () => {
  it('totals only the configured SKU', () => {
    const s = scenario();
    s.facts.usage!.compute.push(row('2027-03-05', 0, { sku: 'actions_windows', grossUsd: 0, discountUsd: 0 }));
    expect(run(s).usage?.observed).toBe(1000);
  });

  it('cannot total minutes when another SKU has minutes', () => {
    const s = scenario();
    s.facts.usage!.compute.push(row('2027-03-05', 10, { sku: 'actions_macos' }));
    const r = run(s);
    expect(reasonCodes(r)).toEqual(['accounting.unsupported']);
    expect(r.usage).toMatchObject({ observed: null, periodToDate: null, today: null, yesterday: null });
  });

  it('counts only listed repositories toward the budget', () => {
    const s = scenario();
    s.config.accounting.repositories = ['example-app'];
    s.facts.usage!.compute.push(row('2027-03-05', 5000, { repository: 'other-app' }));
    s.facts.usage!.compute.push(row('2027-03-06', 10, { repository: 'other-app', sku: 'actions_macos' }));
    const r = run(s);
    expect(r.decision).toBe('proceed');
    expect(r.usage?.observed).toBe(1000);
  });

  it('cannot apply a repository filter to rows without a repository', () => {
    const s = scenario();
    s.config.accounting.repositories = ['example-app'];
    s.facts.usage!.compute.push(row('2027-03-05', 10, { repository: null }));
    expect(reasonCodes(run(s))).toEqual(['accounting.unsupported']);
  });

  it('treats an empty-string repository as no repository (hand-written facts)', () => {
    const s = scenario();
    s.config.accounting.repositories = ['example-app'];
    s.facts.usage!.compute.push(row('2027-03-20', 5000, { repository: '' }));
    const r = run(s);
    expect(reasonCodes(r)).toEqual(['accounting.unsupported']);
    expect(r.reasons[0]?.message).toMatch(/1 usage row\(s\) carry no repository/);
  });

  it('accepts rows without a repository when no filter is set', () => {
    const s = scenario();
    s.facts.usage!.compute[0]!.repository = null;
    expect(run(s).decision).toBe('proceed');
  });
});

describe('usd mode', () => {
  it('totals gross USD and converts minute estimates at the configured price', () => {
    const s = noEstimates(scenario());
    toUsd(s);
    let r = run(s, { estimateMinutes: 1000 }); // $10 of $10 left
    expect(r.decision).toBe('proceed');
    expect(r.usage).toMatchObject({ unit: 'usd', observed: 10, allocationRemaining: 10, reserve: 10 });
    expect(r.estimate).toMatchObject({ unit: 'usd', usedMinutes: 1000, amount: 10 });
    r = run(s, { estimateMinutes: 1001 });
    expect(reasonCodes(r)).toEqual(['budget.estimate_exceeds_allocation']);
    expect(r.reasons[0]?.message).toContain('$10.01');
  });

  it('counts every SKU in usd mode', () => {
    const s = scenario();
    toUsd(s);
    s.facts.usage!.compute.push(row('2027-03-05', 10, { sku: 'actions_macos', grossUsd: 0.8, discountUsd: 0.8 }));
    expect(run(s).usage?.observed).toBe(10.8);
  });

  it('cannot total a row without a USD amount', () => {
    const s = scenario();
    toUsd(s);
    s.facts.usage!.compute[0]!.grossUsd = null;
    const r = run(s);
    expect(reasonCodes(r)).toEqual(['accounting.unsupported']);
    expect(r.usage?.observed).toBeNull();
  });

  describe('rounds to 6 decimals before every threshold comparison', () => {
    const usd = (day: string, amount: number, sku = 'actions_linux') =>
      row(day, amount * 100, { sku, grossUsd: amount, discountUsd: amount, netUsd: 0 });
    function cents(): Scenario {
      const s = noEstimates(scenario());
      toUsd(s);
      s.config.runaway = { maxDaily: 5 };
      delete s.config.budget.earlyPause;
      // 0.3 + 0.6 + 0.1 sums to 0.9999999999999999 in floating point.
      setRows(s, [usd('2027-03-18', 0.3), usd('2027-03-19', 0.6), usd('2027-03-20', 0.1)]);
      s.facts.activity!.checkedDays = rows('2027-03-01', '2027-03-17', 1).map((x) => x.day);
      return s;
    }

    it('allocation: a total of exactly $1 is at the $1 allocation', () => {
      const s = cents();
      s.config.budget.allocation = 1;
      const r = run(s, { estimateMinutes: 0 });
      expect(r.usage?.observed).toBe(1);
      expect(reasonCodes(r)).toEqual(['budget.allocation_reached']);
    });

    it('early pause and cap: exactly $1 reaches a $1 amount', () => {
      const early = cents();
      early.config.budget.earlyPause = { amount: 1, beforeDay: 28 };
      expect(reasonCodes(run(early, { estimateMinutes: 0 }))).toEqual(['budget.early_pause']);
      const capped = cents();
      capped.config.exceptions = [exception({ periodCap: { period: '2027-03', amount: 1, baseline: 0 } })];
      const r = run(capped, { estimateMinutes: 0 });
      expect(reasonCodes(r)).toEqual(['budget.cap_reached']);
      expect(r.usage?.cap).toMatchObject({ used: 1, remaining: 0 });
    });

    it('runaway: $0.10 + $0.20 on one day is not above a $0.30 limit', () => {
      const s = noEstimates(scenario());
      toUsd(s);
      s.config.runaway = { maxDaily: 0.3 };
      setRows(s, [...rows('2027-03-01', '2027-03-19', 50), usd('2027-03-20', 0.1), usd('2027-03-20', 0.2, 'actions_windows')]);
      const r = run(s, { estimateMinutes: 0 });
      expect(reasonCodes(r)).not.toContain('runaway.daily');
      expect(r.usage?.yesterday).toBe(0.3);
    });

    it('estimate: $0.10 + $0.20 in flight fits the $0.30 left exactly', () => {
      const s = noEstimates(scenario());
      toUsd(s);
      s.config.budget.allocation = 0.5;
      delete s.config.budget.earlyPause;
      setRows(s, [usd('2027-03-20', 0.2)]);
      s.facts.activity!.checkedDays = rows('2027-03-01', '2027-03-19', 1).map((x) => x.day);
      expect(run(s, { estimateMinutes: 10, inFlightMinutes: 20 }).decision).toBe('proceed'); // 0.30000000000000004 > 0.3 unrounded
      expect(reasonCodes(run(s, { estimateMinutes: 10, inFlightMinutes: 21 }))).toEqual(['budget.estimate_exceeds_allocation']);
    });
  });

  it('cannot total jobs on unpriced runner labels', () => {
    const s = scenario();
    toUsd(s);
    toEstimated(s);
    s.facts.usage!.unpricedLabels = ['gpu-large'];
    expect(reasonCodes(run(s))).toEqual(['accounting.unsupported']);
  });
});

describe('estimated mode', () => {
  it('proceeds with notices that usage is estimated and billed spend cannot be checked', () => {
    const s = scenario();
    toEstimated(s);
    const r = run(s);
    expect(r.decision).toBe('proceed');
    expect(noticeCodes(r)).toEqual(['accounting.estimated', 'rule.unavailable']);
    expect(r.notices[1]?.data).toEqual({ rule: 'budget.billed_limit' });
    expect(r.usage).toMatchObject({ source: 'estimated', billedUsd: null, includedUsedUsd: null, observed: 1000 });
  });

  it('looks for no holes and never calls usage stale', () => {
    const s = scenario();
    toEstimated(s);
    setRows(s, rows('2027-03-01', '2027-03-05', 50));
    s.facts.activity = null;
    const r = run(s);
    expect(r.decision).toBe('proceed');
    expect(r.usage?.coverage.missingDays).toEqual([]);
    expect(r.usage?.freshness.status).toBe('quiet');
  });

  it('pauses on a truncated run listing: usage is only a lower bound', () => {
    const s = scenario();
    toEstimated(s);
    s.facts.usage!.truncated = true;
    expect(reasonCodes(run(s))).toEqual(['collect.truncated']);
  });

  it('binds the facts to the prices they were estimated with', () => {
    const s = scenario();
    toUsd(s);
    toEstimated(s);
    delete s.config.accounting.minutesSku;
    s.config.accounting.estimated = { prices: { linux: 0.01, 'gpu-large': 0.5 } };
    s.facts.usage!.prices = { 'gpu-large': 0.5, linux: 0.01 }; // key order does not matter
    expect(run(s).decision).toBe('proceed');

    s.facts.usage!.prices = { linux: 0.001, 'gpu-large': 0.5 }; // priced at a tenth: totals 10x too low
    let r = run(s);
    expect(reasonCodes(r)).toEqual(['facts.invalid']);
    expect(r.reasons[0]?.message).toMatch(/prices/);
    expect(r.usage).toBeNull();

    s.facts.usage!.prices = { linux: 0.01 }; // a price missing
    expect(reasonCodes(run(s))).toEqual(['facts.invalid']);

    delete s.facts.usage!.prices; // older, hand-written facts: the prices are unknown
    r = run(s);
    expect(reasonCodes(r)).toEqual(['facts.invalid']);
    expect(r.reasons[0]?.message).toMatch(/does not record the prices/);
  });

  it('ignores recorded prices in billing mode', () => {
    const s = scenario();
    s.facts.usage!.prices = { linux: 123 };
    expect(run(s).decision).toBe('proceed');
  });

  it('pauses on facts collected in the other mode', () => {
    const s = scenario();
    s.facts.usage!.source = 'estimated';
    expect(reasonCodes(run(s))).toEqual(['facts.invalid']);
  });

  it('flags billing on user and enterprise accounts as experimental, not organizations or estimated mode', () => {
    const user = scenario();
    user.config.github.account = { type: 'user', login: 'example-user' };
    user.facts.account = { type: 'user', login: 'example-user' };
    expect(noticeCodes(run(user))).toEqual(['accounting.experimental']);
    expect(run(user).decision).toBe('proceed');

    const enterprise = scenario();
    enterprise.config.github.account = { type: 'enterprise', login: 'example-ent' };
    enterprise.facts.account = { type: 'enterprise', login: 'example-ent' };
    expect(noticeCodes(run(enterprise))).toEqual(['accounting.experimental']);

    expect(noticeCodes(run(scenario()))).not.toContain('accounting.experimental');
    const estimated = scenario();
    toEstimated(estimated);
    estimated.config.github.account = { type: 'user', login: 'example-user' };
    estimated.facts.account = { type: 'user', login: 'example-user' };
    expect(noticeCodes(run(estimated))).not.toContain('accounting.experimental');
  });
});

describe('estimates', () => {
  it('pauses a spending intent without any estimate', () => {
    const s = noEstimates(scenario());
    const r = run(s);
    expect(reasonCodes(r)).toEqual(['estimate.missing']);
    expect(r.estimate.usedMinutes).toBeNull();
  });

  it('treats an explicit 0 as an estimate, unlike a missing one', () => {
    const s = noEstimates(scenario());
    const r = run(s, { estimateMinutes: 0 });
    expect(r.decision).toBe('proceed');
    expect(r.estimate).toMatchObject({ suppliedMinutes: 0, usedMinutes: 0, amount: 0 });
  });

  it('uses the configured estimate as a floor the caller cannot lower', () => {
    const r = run(scenario(), { estimateMinutes: 10 });
    expect(r.estimate).toMatchObject({ suppliedMinutes: 10, configuredMinutes: 100, usedMinutes: 100 });
  });

  it('lets the caller raise the configured estimate', () => {
    const r = run(scenario(), { estimateMinutes: 1001 });
    expect(r.estimate.usedMinutes).toBe(1001);
    expect(reasonCodes(r)).toEqual(['budget.estimate_exceeds_allocation']);
  });

  it('treats a negative or non-finite estimate as missing', () => {
    expect(reasonCodes(run(scenario(), { estimateMinutes: -1 }))).toEqual(['estimate.missing']);
    expect(reasonCodes(run(scenario(), { estimateMinutes: Number.NaN }))).toEqual(['estimate.missing']);
    expect(reasonCodes(run(scenario(), { inFlightMinutes: -1 }))).toEqual(['estimate.in_flight_missing']);
  });

  it('pauses without an in-flight estimate when the policy requires one', () => {
    const s = scenario();
    s.config.budget.requireInFlight = true;
    expect(reasonCodes(run(s))).toEqual(['estimate.in_flight_missing']);
    expect(run(s, { inFlightMinutes: 0 }).decision).toBe('proceed');
  });

  it('notes an assumed-zero in-flight estimate only while PRs are open, drafts included', () => {
    const s = scenario();
    expect(noticeCodes(run(s))).toEqual([]);
    s.facts.pullRequests!.open = [pr(7, { draft: true })];
    const r = run(s);
    expect(r.decision).toBe('proceed');
    expect(noticeCodes(r)).toEqual(['estimate.in_flight_assumed_zero']);
    expect(noticeCodes(run(s, { inFlightMinutes: 30 }))).toEqual([]);
  });

  it('applies the estimate rule to every spending intent and not to cancel', () => {
    const s = noEstimates(scenario());
    const all = evaluateAll({ facts: s.facts, config: s.config });
    for (const intent of SPENDING_INTENTS) expect(reasonCodes(all[intent]), intent).toEqual(['estimate.missing']);
    expect(all.cancel.decision).toBe('proceed');
  });
});

describe('concurrency', () => {
  it('waits when one more ready PR would exceed the largest allowed number', () => {
    const s = scenario();
    s.facts.pullRequests!.open = [pr(1)];
    expect(run(s).decision).toBe('proceed');
    s.facts.pullRequests!.open = [pr(1), pr(2)];
    const r = run(s);
    expect(r.decision).toBe('wait');
    expect(r.exitCode).toBe(10);
    expect(reasonCodes(r)).toEqual(['concurrency.slots_full']);
    expect(r.concurrency).toEqual({ measured: 2, supplied: null, used: 2, limit: 2, counted: [1, 2] });
  });

  it('pauses on an invalid caller PR count, as on an invalid estimate, instead of dropping it', () => {
    const s = scenario();
    for (const bad of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      const r = run(s, { intent: 'open-pr', prsInFlight: bad });
      expect(r.decision, String(bad)).toBe('pause');
      expect(r.reasons).toEqual([
        expect.objectContaining({ code: 'estimate.missing', data: { field: 'prsInFlight', supplied: String(bad) } }),
      ]);
      expect(r.reasons[0]?.message).toMatch(/PR count/);
      expect(r.concurrency?.supplied).toBeNull();
    }
    expect(run(s, { intent: 'open-pr', prsInFlight: 0 }).decision).toBe('proceed');
    expect(run(s, { intent: 'open-pr', prsInFlight: null }).decision).toBe('proceed');
  });

  it('counts ready PRs only, after the configured exclusions', () => {
    const s = scenario();
    s.config.concurrency = { maxReadyPRs: 2, excludeBots: true, excludeAuthors: ['Release-Helper'], excludeLabels: ['no-ci'] };
    s.facts.pullRequests!.open = [
      pr(1),
      pr(2, { draft: true }),
      pr(3, { author: 'example-bot[bot]', authorType: 'Bot' }),
      pr(4, { author: 'release-helper' }),
      pr(5, { labels: ['No-CI'] }),
    ];
    const r = run(s);
    expect(r.concurrency?.counted).toEqual([1]);
    expect(r.decision).toBe('proceed');
  });

  it('counts bots unless they are excluded', () => {
    const s = scenario();
    s.config.concurrency = { maxReadyPRs: 2 };
    s.facts.pullRequests!.open = [pr(1), pr(2, { authorType: 'Bot' })];
    expect(reasonCodes(run(s))).toEqual(['concurrency.slots_full']);
  });

  it('counts only labelled PRs when onlyLabels is set', () => {
    const s = scenario();
    s.config.concurrency = { maxReadyPRs: 1, onlyLabels: ['agent'] };
    s.facts.pullRequests!.open = [pr(1), pr(2)];
    expect(run(s).decision).toBe('proceed');
    s.facts.pullRequests!.open = [pr(1), pr(2, { labels: ['agent'] })];
    expect(run(s).concurrency?.counted).toEqual([2]);
    expect(run(s).decision).toBe('wait');
  });

  it('lets a caller raise the PR count, never lower it', () => {
    const s = scenario();
    s.facts.pullRequests!.open = [pr(1), pr(2)];
    let r = run(s, { prsInFlight: 0 });
    expect(r.concurrency).toMatchObject({ measured: 2, supplied: 0, used: 2 });
    expect(r.decision).toBe('wait');

    s.facts.pullRequests!.open = [];
    r = run(s, { prsInFlight: 2 });
    expect(r.concurrency).toMatchObject({ measured: 0, supplied: 2, used: 2 });
    expect(r.decision).toBe('wait');
  });

  it('pauses on a truncated PR listing', () => {
    const s = scenario();
    s.facts.pullRequests!.truncated = true;
    expect(reasonCodes(run(s))).toEqual(['collect.truncated']);
  });

  it('treats a missing PR section without an error as invalid facts', () => {
    const s = scenario();
    s.facts.pullRequests = null;
    expect(reasonCodes(run(s))).toEqual(['facts.invalid']);
  });
});

describe('failures', () => {
  const shas = (n: number) => Array.from({ length: n }, (_, i) => '0123456789abcdef'[i]!.repeat(40));

  it('pauses on more failed runs in the window than allowed', () => {
    const s = scenario();
    s.facts.failures!.failed = shas(5).map((sha, i) => failedRun(i + 1, { headSha: sha }));
    expect(run(s).decision).toBe('proceed');
    s.facts.failures!.failed = shas(6).map((sha, i) => failedRun(i + 1, { headSha: sha }));
    const r = run(s);
    expect(reasonCodes(r)).toEqual(['failures.window']);
    expect(r.failures?.counted).toBe(6);
  });

  it('pauses on more failed runs on one commit than allowed, once per commit', () => {
    const s = scenario();
    s.facts.failures!.failed = [failedRun(1), failedRun(2)];
    expect(run(s).decision).toBe('proceed');
    s.facts.failures!.failed = [failedRun(1), failedRun(2), failedRun(3), ...[4, 5, 6].map((id) => failedRun(id, { headSha: SHA_C }))];
    const r = run(s);
    expect(reasonCodes(r)).toEqual(['failures.window', 'failures.per_commit', 'failures.per_commit']);
    expect(r.reasons[1]?.message).toContain(SHA_B.slice(0, 7));
    expect(r.failures?.worstCommit).toEqual({ sha: SHA_B, count: 3 });
  });

  it('pauses on a run re-run more often than allowed', () => {
    const s = scenario();
    s.facts.failures!.rerun = [{ id: 9, workflow: '.github/workflows/ci.yml', headSha: SHA_B, runAttempt: 2 }];
    expect(run(s).decision).toBe('proceed');
    s.facts.failures!.rerun = [{ id: 9, workflow: '.github/workflows/ci.yml', headSha: SHA_B, runAttempt: 3 }];
    const r = run(s);
    expect(reasonCodes(r)).toEqual(['failures.reruns']);
    expect(r.failures?.maxReruns).toBe(2);
  });

  it('does not limit re-runs when maxRerunsPerRun is not set', () => {
    const s = scenario();
    delete s.config.failures!.maxRerunsPerRun;
    s.facts.failures!.rerun = [{ id: 9, workflow: '.github/workflows/ci.yml', headSha: SHA_B, runAttempt: 5 }];
    expect(run(s).decision).toBe('proceed');
  });

  it('pauses on a truncated failure listing', () => {
    const s = scenario();
    s.facts.failures!.truncated = true;
    expect(reasonCodes(run(s))).toEqual(['collect.truncated']);
  });

  it('pauses on facts collected over a different window than the policy', () => {
    const s = scenario();
    s.facts.failures!.windowHours = 12;
    expect(reasonCodes(run(s))).toEqual(['facts.invalid']);
  });

  it('treats a missing failures section without an error as invalid facts', () => {
    const s = scenario();
    s.facts.failures = null;
    expect(reasonCodes(run(s))).toEqual(['facts.invalid']);
  });
});

describe('failure ignore rules', () => {
  const gateRun = (id: number, annotations = ['ready-gate: deferred', 'Process completed with exit code 1.']) =>
    failedRun(id, { detail: { failedJobs: [{ name: 'Gate', failureAnnotations: annotations }] } });

  function withRule(over: Partial<NonNullable<NonNullable<Scenario['config']['failures']>['ignore']>[number]> = {}): Scenario {
    const s = scenario();
    s.config.failures!.maxInWindow = 0;
    s.config.failures!.ignore = [
      {
        id: 'ready-gate',
        workflow: 'ci.yml',
        event: 'pull_request',
        onlyFailedJob: 'Gate',
        annotationPrefix: 'ready-gate:',
        expires: '2027-03-31',
        approvedBy: 'owner',
        approvedOn: '2027-03-01',
        reason: 'synthetic: the gate fails by design on drafts',
        ...over,
      },
    ];
    return s;
  }

  it('matches a run path carrying an @ref suffix, by basename or by path, as the collector does', () => {
    for (const workflow of ['ci.yml', '.github/workflows/ci.yml']) {
      const s = withRule({ workflow });
      s.facts.failures!.failed = [{ ...gateRun(1), workflow: '.github/workflows/ci.yml@refs/heads/main' }];
      const r = run(s);
      expect(r.failures?.ignored, workflow).toEqual([{ runId: 1, ruleId: 'ready-gate' }]);
      expect(r.decision, workflow).toBe('proceed');
    }
  });

  it('leaves a matching run out of the counts and says so', () => {
    const s = withRule();
    s.facts.failures!.failed = [gateRun(1)];
    const r = run(s);
    expect(r.decision).toBe('proceed');
    expect(r.failures).toMatchObject({ counted: 0, ignored: [{ runId: 1, ruleId: 'ready-gate' }] });
    expect(r.notices).toContainEqual(expect.objectContaining({ code: 'failures.ignored', data: { count: 1, ruleIds: ['ready-gate'] } }));
  });

  it('matches a rule given as a workflow path', () => {
    const s = withRule({ workflow: '.github/workflows/ci.yml' });
    s.facts.failures!.failed = [gateRun(1)];
    expect(run(s).decision).toBe('proceed');
  });

  it('counts a run without job detail', () => {
    const s = withRule();
    s.facts.failures!.failed = [failedRun(1)];
    expect(reasonCodes(run(s))).toEqual(['failures.window']);
  });

  it('counts a run with two failed jobs', () => {
    const s = withRule();
    s.facts.failures!.failed = [
      failedRun(1, {
        detail: {
          failedJobs: [
            { name: 'Gate', failureAnnotations: ['ready-gate: deferred'] },
            { name: 'Test', failureAnnotations: ['assertion failed'] },
          ],
        },
      }),
    ];
    expect(reasonCodes(run(s))).toEqual(['failures.window']);
  });

  it('counts a run whose gate reports another error', () => {
    const s = withRule();
    s.facts.failures!.failed = [gateRun(1, ['ready-gate: deferred', 'lint failed'])];
    expect(reasonCodes(run(s))).toEqual(['failures.window']);
  });

  it('counts a run with only the generic exit-code annotation', () => {
    const s = withRule();
    s.facts.failures!.failed = [gateRun(1, ['Process completed with exit code 1.'])];
    expect(reasonCodes(run(s))).toEqual(['failures.window']);
  });

  it('counts a run on another job, workflow or event', () => {
    for (const over of [
      { detail: { failedJobs: [{ name: 'Test', failureAnnotations: ['ready-gate: x'] }] } },
      { workflow: '.github/workflows/release.yml' },
      { event: 'push' },
    ]) {
      const s = withRule();
      s.facts.failures!.failed = [{ ...gateRun(1), ...over }];
      expect(reasonCodes(run(s))).toEqual(['failures.window']);
    }
  });

  it('matches any event when the rule names none, and any annotation when it sets no prefix', () => {
    const s = withRule({ event: undefined, annotationPrefix: undefined });
    delete s.config.failures!.ignore![0]!.event;
    delete s.config.failures!.ignore![0]!.annotationPrefix;
    s.facts.failures!.failed = [{ ...gateRun(1, ['anything']), event: 'push' }];
    expect(run(s).decision).toBe('proceed');
  });

  it('covers its whole expiry day, then expires with a notice and no effect', () => {
    const today = withRule({ expires: '2027-03-21' });
    today.facts.failures!.failed = [gateRun(1)];
    expect(run(today).decision).toBe('proceed');

    const expired = withRule({ expires: '2027-03-20' });
    expired.facts.failures!.failed = [gateRun(1)];
    const r = run(expired);
    expect(reasonCodes(r)).toEqual(['failures.window']);
    expect(noticeCodes(r)).toContain('ignore_rule.expired');
  });
});

describe('default branch health', () => {
  it('checks the health branch against the configured branch, or else the facts\' default branch', () => {
    const s = scenario();
    s.facts.health!.branch = 'develop';
    expect(reasonCodes(run(s))).toEqual(['facts.invalid']); // configured: main

    delete s.config.github.defaultBranch;
    expect(reasonCodes(run(s))).toEqual(['facts.invalid']); // facts.defaultBranch: main
    s.facts.defaultBranch = 'develop';
    expect(run(s).decision).toBe('proceed');
    s.facts.defaultBranch = null; // health with no default branch to check it against
    expect(reasonCodes(run(s))).toEqual(['facts.invalid']);
  });

  it('pauses new work on a failed tip, but not pushes, re-runs, dispatches or recovery', () => {
    const s = scenario();
    health(s, [{ status: 'completed', conclusion: 'failure' }]);
    const all = evaluateAll({ facts: s.facts, config: s.config });
    for (const intent of ['start', 'open-pr', 'open-draft-pr', 'ready-pr', 'merge', 'release'] as Intent[]) {
      expect(reasonCodes(all[intent]), intent).toEqual(['main.failed']);
    }
    for (const intent of ['push', 'rerun', 'dispatch', 'recover', 'cancel'] as Intent[]) {
      expect(all[intent].decision, intent).toBe('proceed');
    }
    expect(all.start.health).toEqual({ branch: 'main', sha: SHA_A, state: 'failure' });
  });

  it('waits for a running tip on merge, but pushes and draft PRs proceed', () => {
    const s = scenario();
    health(s, [{ status: 'in_progress', conclusion: null }]);
    expect(run(s, { intent: 'merge' }).decision).toBe('wait');
    expect(reasonCodes(run(s, { intent: 'merge' }))).toEqual(['main.in_progress']);
    expect(run(s, { intent: 'push' }).decision).toBe('proceed');
    expect(run(s, { intent: 'open-draft-pr' }).decision).toBe('proceed');
  });

  it('pauses on an unvalidated tip', () => {
    const s = scenario();
    health(s, []);
    expect(reasonCodes(run(s))).toEqual(['main.unvalidated']);
  });

  it('counts a tip as green when any run of the workflow succeeded', () => {
    const s = scenario();
    health(s, [
      { status: 'completed', conclusion: 'success' },
      { status: 'completed', conclusion: 'failure' },
    ]);
    expect(run(s).health?.state).toBe('success');
  });

  it('counts only runs for the configured event', () => {
    const s = scenario();
    s.config.health = { workflows: [{ file: s.config.health!.workflows[0]!.file, event: 'push' }] };
    s.facts.health!.workflows[0]!.event = 'push';
    s.facts.health!.workflows[0]!.runs = [
      { id: 300, runAttempt: 1, status: 'completed', conclusion: 'success', event: 'workflow_dispatch' },
      { id: 301, runAttempt: 1, status: 'completed', conclusion: 'failure', event: 'push' },
    ];
    expect(reasonCodes(run(s))).toEqual(['main.failed']);
    s.facts.health!.workflows[0]!.runs = [{ id: 302, runAttempt: 1, status: 'completed', conclusion: 'success', event: 'schedule' }];
    expect(reasonCodes(run(s))).toEqual(['main.unvalidated']);
  });

  it('ranks failure over unvalidated over running across workflows', () => {
    const s = scenario();
    s.config.health = { workflows: [{ file: 'ci.yml' }, { file: 'lint.yml' }] };
    s.facts.health!.workflows = [
      { file: '.github/workflows/ci.yml', event: null, runs: [{ id: 1, status: 'queued', conclusion: null, runAttempt: 1 }] },
      { file: '.github/workflows/lint.yml', event: null, runs: [{ id: 2, status: 'completed', conclusion: 'cancelled', runAttempt: 1 }] },
    ];
    expect(reasonCodes(run(s))).toEqual(['main.failed']);
    s.facts.health!.workflows[1]!.runs = [];
    expect(reasonCodes(run(s))).toEqual(['main.unvalidated']);
  });

  it('selects the workflow entry for the configured event', () => {
    const s = scenario();
    s.config.health = { workflows: [{ file: 'ci.yml', event: 'push' }] };
    s.facts.health!.workflows = [
      { file: '.github/workflows/ci.yml', event: 'pull_request', runs: [{ id: 1, status: 'completed', conclusion: 'failure', runAttempt: 1 }] },
      { file: '.github/workflows/ci.yml', event: 'push', runs: [{ id: 2, status: 'completed', conclusion: 'success', runAttempt: 1 }] },
    ];
    expect(run(s).decision).toBe('proceed');
  });

  it('pauses when a configured workflow is missing from the facts', () => {
    const s = scenario();
    s.config.health = { workflows: [{ file: 'deploy.yml' }] };
    expect(reasonCodes(run(s))).toEqual(['main.unknown']);
  });

  it('pauses with main.unknown when health was not collected and no error says why', () => {
    const s = scenario();
    s.facts.health = null;
    expect(reasonCodes(run(s))).toEqual(['main.unknown']);
  });

  it('reports a failed health read once', () => {
    const s = scenario();
    s.facts.health = null;
    s.facts.errors = [{ source: 'health', kind: 'network', message: 'synthetic network failure' }];
    expect(reasonCodes(run(s))).toEqual(['collect.failed']);
  });

  it('pauses on health read for a different branch than configured', () => {
    const s = scenario();
    s.facts.health!.branch = 'develop';
    expect(reasonCodes(run(s))).toEqual(['facts.invalid']);
  });
});

describe('owner exceptions', () => {
  function redTip(): Scenario {
    const s = scenario();
    health(s, [{ status: 'completed', conclusion: 'failure' }]);
    return s;
  }

  it('moves an overridden code to overridden, visibly, with a notice', () => {
    const s = redTip();
    s.config.exceptions = [exception({ overrides: ['main.failed'] })];
    const r = run(s);
    expect(r.decision).toBe('proceed');
    expect(r.reasons).toEqual([]);
    expect(r.overridden).toEqual([expect.objectContaining({ code: 'main.failed', exceptionId: 'ex-1' })]);
    expect(r.notices).toContainEqual(
      expect.objectContaining({ code: 'exception.applied', data: { exceptionId: 'ex-1', overrides: ['main.failed'], periodCap: null } }),
    );
    expect(r.exceptions).toEqual([{ id: 'ex-1', status: 'active', expires: '2027-03-31', approvedBy: 'owner', applied: ['main.failed'] }]);
  });

  it('overrides only the codes it names', () => {
    const s = redTip();
    s.facts.pullRequests!.open = [pr(1), pr(2)];
    s.config.exceptions = [exception({ overrides: ['main.failed'] })];
    expect(reasonCodes(run(s))).toEqual(['concurrency.slots_full']);
  });

  it('covers its whole expiry day (inclusive, UTC) and expires at the next midnight', () => {
    const last = redTip();
    last.facts.collectedAt = '2027-03-21T23:59:59.999Z';
    last.config.exceptions = [exception({ expires: '2027-03-21', overrides: ['main.failed'] })];
    expect(run(last).decision).toBe('proceed');

    const r = run(last, {}, { now: new Date('2027-03-22T00:00:00.000Z') });
    expect(reasonCodes(r)).toContain('main.failed');
    expect(noticeCodes(r)).toContain('exception.expired');
    expect(r.exceptions[0]?.status).toBe('expired');
  });

  it('expires exactly at an ISO timestamp', () => {
    const s = redTip();
    s.config.exceptions = [exception({ expires: '2027-03-21T12:00:00Z', overrides: ['main.failed'] })];
    expect(run(s).decision).toBe('pause'); // now == expiry
    expect(run(s, {}, { now: new Date(Date.parse(NOW) - 1) }).decision).toBe('proceed');
  });

  it('treats an impossible expiry timestamp as expired, never rolled over into the next month', () => {
    const s = redTip();
    s.facts.collectedAt = '2027-03-01T12:00:00.000Z';
    s.facts.failures!.since = '2027-02-28T12:00:00.000Z';
    s.facts.usage!.compute = [];
    s.facts.usage!.latestComputeDay = null;
    s.facts.usage!.period = '2027-03';
    s.config.exceptions = [exception({ approvedOn: '2027-02-01', expires: '2027-02-30T00:00Z', overrides: ['main.failed'] })];
    const r = run(s); // Date.parse would read it as 2 March 00:00, still in force on 1 March
    expect(r.exceptions[0]?.status).toBe('expired');
    expect(reasonCodes(r)).toContain('main.failed');
  });

  it('overrides a code only for its intents', () => {
    const s = redTip();
    s.config.exceptions = [exception({ intents: ['release'], overrides: ['main.failed'] })];
    expect(run(s, { intent: 'release' }).decision).toBe('proceed');
    const start = run(s, { intent: 'start' });
    expect(reasonCodes(start)).toEqual(['main.failed']);
    expect(start.exceptions[0]?.status).toBe('not-applicable');
    expect(noticeCodes(start)).not.toContain('exception.applied');
  });

  it('never overrides a non-overridable code, even if a config names one', () => {
    const s = scenario();
    setRows(s, rows('2027-03-01', '2027-03-19', 50));
    s.config.exceptions = [exception({ overrides: ['accounting.stale'] })];
    expect(reasonCodes(run(s))).toEqual(['accounting.stale']);
  });

  it('credits the first matching exception', () => {
    const s = redTip();
    s.config.exceptions = [exception({ id: 'first', overrides: ['main.failed'] }), exception({ id: 'second', overrides: ['main.failed'] })];
    const r = run(s);
    expect(r.overridden[0]?.exceptionId).toBe('first');
    expect(r.exceptions.map((e) => e.applied)).toEqual([['main.failed'], []]);
  });

  it('overrides concurrency for a ready PR the owner allowed', () => {
    const s = scenario();
    s.facts.pullRequests!.open = [pr(1), pr(2)];
    s.config.exceptions = [exception({ intents: ['ready-pr'], overrides: ['concurrency.slots_full'] })];
    expect(run(s, { intent: 'ready-pr' }).decision).toBe('proceed');
    expect(run(s, { intent: 'open-pr' }).decision).toBe('wait');
  });
});

describe('action-aware decisions (no deadlocks)', () => {
  it('slots full: merge proceeds (it frees a slot) while ready-pr waits', () => {
    const s = scenario();
    s.facts.pullRequests!.open = [pr(1), pr(2)];
    expect(run(s, { intent: 'merge' }).decision).toBe('proceed');
    expect(run(s, { intent: 'ready-pr' }).decision).toBe('wait');
    expect(run(s, { intent: 'push' }).decision).toBe('proceed');
  });

  it('main failed: start pauses, recover and push proceed', () => {
    const s = scenario();
    health(s, [{ status: 'completed', conclusion: 'failure' }]);
    expect(run(s, { intent: 'start' }).decision).toBe('pause');
    expect(run(s, { intent: 'recover' }).decision).toBe('proceed');
    expect(run(s, { intent: 'push' }).decision).toBe('proceed');
  });

  it('budget exhausted: every spending intent pauses, cancel proceeds and says why', () => {
    const s = scenario();
    setRows(s, rows('2027-03-01', '2027-03-20', 100)); // 2,000
    const all = evaluateAll({ facts: s.facts, config: s.config });
    for (const intent of SPENDING_INTENTS) expect(reasonCodes(all[intent]), intent).toContain('budget.allocation_reached');
    const cancel = all.cancel;
    expect(cancel.decision).toBe('proceed');
    expect(cancel.reasons).toEqual([]);
    expect(noticeCodes(cancel)).toEqual(['intent.never_blocked']);
    expect(Object.values(cancel.rules).every((v) => v === 'not-applicable')).toBe(true);
    expect(cancel.usage?.observed).toBe(2000);
  });

  describe.each<[ReasonCode, (s: Scenario) => Date | undefined]>([
    [
      'collect.failed',
      (s) => {
        s.facts.usage = null;
        s.facts.errors = [{ source: 'billing', kind: 'network', message: 'synthetic network failure' }];
        return undefined;
      },
    ],
    [
      'auth.insufficient',
      (s) => {
        s.facts.usage = null;
        s.facts.errors = [{ source: 'billing', kind: 'auth', status: 403, message: 'synthetic forbidden' }];
        return undefined;
      },
    ],
    ['facts.stale', () => later(NOW, 601)],
    [
      'facts.invalid',
      (s) => {
        s.facts.repository = 'example-org/another-app';
        return undefined;
      },
    ],
  ])('%s: every spending intent pauses, recover included, and cancel proceeds', (code, make) => {
    /**
     * An active exception for every intent that overrides every overridable
     * code and also names this one (the validator refuses that, but a library
     * caller can pass such a config straight to evaluate).
     */
    const everything = (): Exception =>
      exception({
        intents: [...INTENTS],
        overrides: [...(Object.keys(REASON_CODES) as ReasonCode[]).filter((c) => REASON_CODES[c].overridable), code],
      });

    it.each([
      ['a green default branch', (_s: Scenario) => {}],
      ['a red default branch', (s: Scenario) => health(s, [{ status: 'completed', conclusion: 'failure' }])],
      ['an exception overriding everything overridable', (s: Scenario) => (s.config.exceptions = [everything()])],
    ])('%s', (_label, extra) => {
      expect(REASON_CODES[code].overridable).toBe(false);
      const s = scenario();
      const now = make(s);
      extra(s);
      const all = evaluateAll({ facts: s.facts, config: s.config, ...(now ? { now } : {}) });
      for (const intent of SPENDING_INTENTS) {
        expect(all[intent].decision, intent).toBe('pause');
        expect(reasonCodes(all[intent]), intent).toContain(code);
      }
      expect(all.recover.decision).toBe('pause');
      expect(all.cancel.decision).toBe('proceed');
      expect(all.cancel.reasons).toEqual([]);
      expect(noticeCodes(all.cancel)).toContain('intent.never_blocked');
    });
  });

  it('main in progress: push proceeds, merge waits', () => {
    const s = scenario();
    health(s, [{ status: 'in_progress', conclusion: null }]);
    expect(run(s, { intent: 'push' }).decision).toBe('proceed');
    expect(run(s, { intent: 'merge' }).decision).toBe('wait');
  });
});

describe('facts integrity', () => {
  it('pauses on facts older than the maximum age, not at it', () => {
    const s = scenario();
    expect(run(s, {}, { now: later(NOW, 600) }).decision).toBe('proceed');
    const r = run(s, {}, { now: later(NOW, 601) });
    expect(reasonCodes(r)).toEqual(['facts.stale']);
    expect(r.facts.ageSeconds).toBe(601);
    s.config.decision = { maxFactsAgeSeconds: 900 };
    expect(run(s, {}, { now: later(NOW, 601) }).decision).toBe('proceed');
  });

  it('accepts facts up to a minute in the future and rejects later ones', () => {
    const s = scenario();
    expect(run(s, {}, { now: later(NOW, -60) }).decision).toBe('proceed');
    expect(reasonCodes(run(s, {}, { now: later(NOW, -61) }))).toEqual(['facts.invalid']);
  });

  it('pauses on facts for another repository, ignoring case', () => {
    const s = scenario();
    s.facts.repository = 'Example-Org/Example-App';
    expect(run(s).decision).toBe('proceed');
    s.facts.repository = 'example-org/other-app';
    expect(reasonCodes(run(s))).toEqual(['facts.invalid']);
  });

  it('pauses on facts for another billing account', () => {
    const s = scenario();
    s.facts.account = { type: 'organization', login: 'other-org' };
    expect(reasonCodes(run(s))).toEqual(['facts.invalid']);
  });

  it('pauses on an unsupported facts schema version', () => {
    const s = scenario();
    (s.facts as { schemaVersion: number }).schemaVersion = 2;
    expect(reasonCodes(run(s))).toEqual(['facts.invalid']);
  });

  it('refuses an activity window shorter than the policy needs, like a different failure window', () => {
    const s = scenario(); // staleAfterHours 48
    setRows(s, rows('2027-03-01', '2027-03-17', 50)); // newest day 108 h old
    s.facts.activity = { checkedDays: ['2027-03-18', '2027-03-19'], billableRunDays: [], recentBillableRun: false, recentWindowHours: 1 };
    const r = run(s);
    expect(r.decision).toBe('pause');
    expect(r.reasons).toContainEqual(
      expect.objectContaining({ code: 'facts.invalid', data: { recentWindowHours: 1, requiredHours: 48 } }),
    );
  });

  it('needs the activity window to reach 00:00 UTC yesterday when staleAfterHours does not', () => {
    const s = scenario(); // collected 2027-03-21 12:00: yesterday began 36 h earlier
    s.config.accounting.staleAfterHours = 24;
    s.facts.activity!.recentBillableRun = false; // so usage through yesterday is quiet, not stale
    s.facts.activity!.recentWindowHours = 24;
    expect(reasonCodes(run(s))).toContain('facts.invalid');
    s.facts.activity!.recentWindowHours = 36 - 4 / 3600; // within a few seconds
    expect(run(s).decision).toBe('proceed');
    s.facts.activity!.recentWindowHours = 36 - 10 / 3600;
    expect(reasonCodes(run(s))).toContain('facts.invalid');
    s.facts.activity!.recentWindowHours = 100; // a longer window only sees more
    expect(run(s).decision).toBe('proceed');
  });

  it('produces an already-expired pause when no evaluation time can be established', () => {
    const s = scenario();
    s.facts.collectedAt = 'not a time';
    const r = run(s);
    expect(r.decision).toBe('pause');
    expect(reasonCodes(r)).toContain('facts.invalid');
    expect(Date.parse(r.expiresAt)).toBeLessThan(Date.parse(NOW));
  });
});

describe('notices and rule statuses', () => {
  it('notes an untrusted configuration source', () => {
    const source = { kind: 'file' as const, location: '.github/ci-brake.json', sha256: 'e'.repeat(64), trusted: false };
    const r = run(scenario(), {}, { configSource: source });
    expect(noticeCodes(r)).toEqual(['config.untrusted']);
    expect(r.config).toEqual(source);
    expect(noticeCodes(run(scenario(), {}, { configSource: { ...source, kind: 'default-branch', trusted: true } }))).toEqual([]);
    expect(noticeCodes(run(scenario(), { intent: 'cancel' }, { configSource: source }))).toEqual([
      'intent.never_blocked',
      'config.untrusted',
    ]);
  });

  it('marks each rule group applied or not-applicable per the APPLICABILITY table', () => {
    const groups: RuleGroup[] = ['accounting', 'budget', 'runaway', 'failures', 'health', 'concurrency', 'estimate'];
    for (const intent of INTENTS) {
      const r = run(scenario(), { intent });
      const expected = Object.fromEntries(
        groups.map((g) => [g, APPLICABILITY[g].includes(intent) ? 'applied' : 'not-applicable']),
      );
      expect(r.rules, intent).toEqual(expected);
    }
  });

  it('notes disabled rules only for groups that apply to the intent', () => {
    const s = scenario();
    delete s.config.runaway;
    delete s.config.failures;
    delete s.config.health;
    delete s.config.concurrency;
    const start = run(s, { intent: 'start' });
    expect(start.rules).toMatchObject({ runaway: 'disabled', failures: 'disabled', health: 'disabled', concurrency: 'disabled' });
    expect(start.notices.filter((n) => n.code === 'rule.disabled').map((n) => n.data?.['rule'])).toEqual([
      'runaway',
      'failures',
      'health',
      'concurrency',
    ]);
    const push = run(s, { intent: 'push' });
    expect(push.rules).toMatchObject({ health: 'not-applicable', concurrency: 'not-applicable' });
    expect(push.notices.filter((n) => n.code === 'rule.disabled').map((n) => n.data?.['rule'])).toEqual(['runaway', 'failures']);
    expect(start.failures).toBeNull();
    expect(start.health).toBeNull();
    expect(start.concurrency).toBeNull();
  });
});

describe('evaluate: library misuse', () => {
  it('throws a TypeError for an intent outside INTENTS instead of dropping every finding', () => {
    const s = scenario();
    setRows(s, rows('2027-03-01', '2027-03-20', 500)); // far above the allocation
    s.facts.errors.push({ source: 'billing', kind: 'network', message: 'synthetic' });
    expect(() => run(s, { intent: 'deploy' as unknown as Intent })).toThrow(TypeError);
    expect(() => run(s, { intent: 'deploy' as unknown as Intent })).toThrow(/unknown intent "deploy"/);
  });
});

describe('evaluateAll', () => {
  it('returns one report per intent over the same facts', () => {
    const s = scenario();
    s.facts.pullRequests!.open = [pr(1), pr(2)];
    const all = evaluateAll({ facts: s.facts, config: s.config, request: { estimateMinutes: 10 } });
    expect(Object.keys(all)).toEqual([...INTENTS]);
    for (const intent of INTENTS) {
      expect(all[intent].intent).toBe(intent);
      expect(all[intent]).toEqual(evaluate({ facts: s.facts, config: s.config, request: { intent, estimateMinutes: 10 } }));
    }
    const waiting = INTENTS.filter((i) => all[i].decision === 'wait');
    expect(waiting).toEqual(['start', 'open-pr', 'ready-pr']);
  });
});
