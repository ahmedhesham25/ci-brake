import { describe, expect, it } from 'vitest';
import { FakeTransport, REPO, SHA, SHA_B, baseConfig, job, jobs, pull, run, runs, usageItem } from '../../test/fixtures/github/fake.js';
import type { Config, IgnoreRule } from '../types.js';
import { evaluate } from '../policy.js';
import { VERSION } from '../version.js';
import { collectFacts, ruleCouldMatch } from './collect.js';

const R = `/repos/${REPO}`;
const NOW = new Date('2026-03-10T12:00:00Z');
const MARCH = '/organizations/example-org/settings/billing/usage?year=2026&month=3';
const RECENT = `${R}/actions/runs?created=>=2026-03-09T00:00:00Z&per_page=30`;
const REF = `${R}/git/ref/heads/main`;
const wfRuns = (file: string, sha = SHA) => `${R}/actions/workflows/${file}/runs?branch=main&head_sha=${sha}&per_page=20`;
const FAILURES = `${R}/actions/runs?created=>=2026-03-09T12:00:00Z&per_page=100&status=completed`;
const latestJobs = (id: unknown) => `${R}/actions/runs/${id}/jobs?filter=latest&per_page=100`;
const annotations = (id: unknown) => `${R}/check-runs/${id}/annotations?per_page=100`;
const PULLS = `${R}/pulls?state=open&per_page=100`;

/** Usage on every day, so gap detection has nothing to check. */
function healthyBilling(t: FakeTransport): FakeTransport {
  const items = Array.from({ length: 10 }, (_, i) => usageItem({ date: `2026-03-${String(i + 1).padStart(2, '0')}T00:00:00Z` }));
  return t.json(MARCH, { usageItems: items }).json(RECENT, runs(run()));
}

const rule = (over: Partial<IgnoreRule> = {}): IgnoreRule => ({
  id: 'ready-gate',
  workflow: 'ci.yml',
  event: 'pull_request',
  onlyFailedJob: 'gate',
  expires: '2026-03-31',
  approvedBy: 'owner',
  approvedOn: '2026-03-01',
  reason: 'synthetic',
  ...over,
});

describe('collectFacts: the recent-run window', () => {
  const recentSince = (since: string) => `${R}/actions/runs?created=>=${since}&per_page=30`;
  /** Usage reported through 2026-03-10 only. */
  const through10 = () =>
    Array.from({ length: 10 }, (_, i) =>
      usageItem({ date: `2026-03-${String(i + 1).padStart(2, '0')}T00:00:00Z`, quantity: 10, grossAmount: 0.06, discountAmount: 0.06 }),
    );

  it('always covers yesterday from 00:00 UTC, so a billable run yesterday makes stalled usage stale', async () => {
    const now = new Date('2026-03-12T12:00:00Z');
    // staleAfterHours 24 would start the window at 03-11 12:00 and miss a run at 03-11 08:00.
    const t = new FakeTransport()
      .json(MARCH, { usageItems: through10() })
      .json(recentSince('2026-03-11T00:00:00Z'), runs(run({ created_at: '2026-03-11T08:00:00Z' })));
    const cfg = baseConfig({ estimates: { start: 10 } });
    const facts = await collectFacts(cfg, { transport: t, now });
    expect(t.unmatched).toEqual([]);
    expect(facts.activity).toEqual({ checkedDays: [], billableRunDays: [], recentBillableRun: true, recentWindowHours: 36 });
    const r = evaluate({ facts, config: cfg, request: { intent: 'start' } });
    expect(r.usage?.freshness).toMatchObject({ latestUsageDay: '2026-03-10', status: 'stale' });
    expect(r.decision).toBe('pause');
    expect(r.reasons.map((f) => f.code)).toContain('accounting.stale');
    expect(r.reasons.find((f) => f.code === 'accounting.stale')?.message).toContain('within the last 36 h');
  });

  it('uses staleAfterHours when that reaches further back than yesterday 00:00', async () => {
    const now = new Date('2026-03-12T12:00:00Z');
    const t = new FakeTransport()
      .json(MARCH, { usageItems: through10() })
      .json(recentSince('2026-03-10T12:00:00Z'), runs());
    const cfg = baseConfig({ accounting: { mode: 'billing', staleAfterHours: 48 } });
    const facts = await collectFacts(cfg, { transport: t, now });
    expect(t.unmatched).toEqual([]);
    expect(facts.activity).toMatchObject({ recentBillableRun: false, recentWindowHours: 48 });
  });

  it('starts the window on a whole second, and reports its real length', async () => {
    const now = new Date('2026-03-12T00:30:00.250Z'); // yesterday 00:00 is 24.5 h back; 24 h stale is later
    const t = new FakeTransport()
      .json(MARCH, { usageItems: through10() })
      .json(recentSince('2026-03-11T00:00:00Z'), runs());
    const facts = await collectFacts(baseConfig(), { transport: t, now });
    expect(t.unmatched).toEqual([]);
    expect(facts.activity?.recentWindowHours).toBeCloseTo(24.5 + 0.25 / 3600, 6);
  });
});

describe('collectFacts: shape and sections', () => {
  it('fills the envelope; sections not configured are null without errors', async () => {
    const t = healthyBilling(new FakeTransport());
    const f = await collectFacts(baseConfig(), { transport: t, now: NOW });
    expect(f).toMatchObject({
      schemaVersion: 1,
      tool: { name: 'ci-brake', version: VERSION },
      collectedAt: '2026-03-10T12:00:00.000Z',
      repository: REPO,
      account: { type: 'organization', login: 'example-org' },
      defaultBranch: 'main',
      health: null,
      failures: null,
      pullRequests: null,
      errors: [],
    });
    expect(f.activity).toEqual({ checkedDays: [], billableRunDays: [], recentBillableRun: true, recentWindowHours: 36 });
    expect(t.unmatched).toEqual([]);
  });

  it('reads the default branch from the repository when not configured', async () => {
    const t = healthyBilling(new FakeTransport()).json(R, { default_branch: 'trunk' });
    const cfg = baseConfig();
    delete cfg.github.defaultBranch;
    expect((await collectFacts(cfg, { transport: t, now: NOW })).defaultBranch).toBe('trunk');
  });

  it('a repository failure leaves the branch unknown and fails health, while other sections still collect', async () => {
    const t = healthyBilling(new FakeTransport()).status(R, 404).json(PULLS, [pull()]);
    const cfg = baseConfig({ health: { workflows: [{ file: 'ci.yml' }] }, concurrency: { maxReadyPRs: 2 } });
    delete cfg.github.defaultBranch;
    const f = await collectFacts(cfg, { transport: t, now: NOW });
    expect(f.defaultBranch).toBeNull();
    expect(f.health).toBeNull();
    expect(f.usage).not.toBeNull();
    expect(f.pullRequests?.open).toHaveLength(1);
    expect(f.errors.map((e) => [e.source, e.kind])).toEqual([
      ['repository', 'not_found'],
      ['health', 'unsupported'],
    ]);
    expect(f.errors[0]?.message).toContain('not found or not permitted');
  });

  it('each section fails independently', async () => {
    const cfg = baseConfig({
      health: { workflows: [{ file: 'ci.yml' }] },
      failures: { windowHours: 24, maxInWindow: 5, maxPerCommit: 2 },
      concurrency: { maxReadyPRs: 2 },
    });
    const t = new FakeTransport()
      .status(MARCH, 401)
      .json(RECENT, runs())
      .json(REF, { object: { sha: SHA } })
      .json(wfRuns('ci.yml'), runs(run({ event: 'push' })))
      .status(FAILURES, 429)
      .json(PULLS, [pull()]);
    const f = await collectFacts(cfg, { transport: t, now: NOW });
    expect(f.usage).toBeNull();
    expect(f.activity).toBeNull();
    expect(f.failures).toBeNull();
    expect(f.health?.workflows[0]?.runs).toHaveLength(1);
    expect(f.pullRequests?.open).toHaveLength(1);
    expect(f.errors.map((e) => [e.source, e.kind])).toEqual([
      ['billing', 'auth'],
      ['activity', 'unsupported'],
      ['failures', 'rate_limited'],
    ]);
  });
});

describe('collectFacts: health', () => {
  const cfg = (): Config =>
    baseConfig({ health: { workflows: [{ file: '.github/workflows/ci.yml', event: 'push' }, { file: 'deploy.yml' }] } });

  it('reads the tip SHA and each workflow’s runs for it, with each run’s event', async () => {
    const t = healthyBilling(new FakeTransport())
      .json(REF, { ref: 'refs/heads/main', object: { sha: SHA, type: 'commit' } })
      .json(
        wfRuns('ci.yml'),
        runs(
          run({ id: 1, event: 'push', status: 'completed', conclusion: 'failure', run_attempt: 2 }),
          run({ id: 2, event: 'workflow_dispatch', status: 'in_progress', conclusion: null }),
          run({ id: 3, head_sha: SHA_B }),
        ),
      )
      .json(wfRuns('deploy.yml'), runs());
    const f = await collectFacts(cfg(), { transport: t, now: NOW });
    expect(f.health).toEqual({
      branch: 'main',
      sha: SHA,
      workflows: [
        {
          file: '.github/workflows/ci.yml',
          event: 'push',
          runs: [
            { id: 1, status: 'completed', conclusion: 'failure', runAttempt: 2, event: 'push' },
            { id: 2, status: 'in_progress', conclusion: null, runAttempt: 1, event: 'workflow_dispatch' },
          ],
        },
        { file: 'deploy.yml', event: null, runs: [] },
      ],
    });
  });

  it('a failed SHA lookup is a health error', async () => {
    const t = healthyBilling(new FakeTransport()).status(REF, 404);
    const f = await collectFacts(cfg(), { transport: t, now: NOW });
    expect(f.health).toBeNull();
    expect(f.errors).toEqual([expect.objectContaining({ source: 'health', kind: 'not_found', status: 404 })]);
    expect(t.count(`${R}/actions/workflows`)).toBe(0);
  });

  it('a malformed ref body or a missing workflow is a health error', async () => {
    const t = healthyBilling(new FakeTransport()).json(REF, { object: { sha: 'nope' } });
    expect((await collectFacts(cfg(), { transport: t, now: NOW })).errors[0]).toMatchObject({ source: 'health', kind: 'invalid_response' });
    const t2 = healthyBilling(new FakeTransport()).json(REF, { object: { sha: SHA } }).json(wfRuns('ci.yml'), runs()).status(wfRuns('deploy.yml'), 404);
    const f2 = await collectFacts(cfg(), { transport: t2, now: NOW });
    expect(f2.health).toBeNull();
    expect(f2.errors[0]?.message).toContain('deploy.yml');
  });
});

describe('collectFacts: failures', () => {
  const cfg = (ignore?: IgnoreRule[]): Config =>
    baseConfig({ failures: { windowHours: 24, maxInWindow: 5, maxPerCommit: 2, ...(ignore ? { ignore } : {}) } });

  it('lists completed runs once and classifies failures and re-runs client-side', async () => {
    const t = healthyBilling(new FakeTransport()).json(
      FAILURES,
      runs(
        run({ id: 1, conclusion: 'failure', created_at: '2026-03-10T01:00:00Z' }),
        run({ id: 2, conclusion: 'timed_out', created_at: '2026-03-10T02:00:00Z' }),
        run({ id: 3, conclusion: 'startup_failure', created_at: '2026-03-10T03:00:00Z' }),
        run({ id: 4, conclusion: 'cancelled', created_at: '2026-03-10T04:00:00Z' }),
        run({ id: 5, conclusion: 'success', run_attempt: 3, created_at: '2026-03-10T05:00:00Z' }),
        run({ id: 6, conclusion: 'failure', created_at: '2026-03-09T11:00:00Z' }), // before the window
      ),
    );
    const f = await collectFacts(cfg(), { transport: t, now: NOW });
    expect(f.failures?.failed.map((r) => [r.id, r.conclusion])).toEqual([
      [1, 'failure'],
      [2, 'timed_out'],
      [3, 'startup_failure'],
    ]);
    expect(f.failures?.failed[0]).toEqual({
      id: 1,
      workflow: '.github/workflows/ci.yml',
      name: 'CI',
      event: 'pull_request',
      headSha: SHA,
      headBranch: 'feature',
      conclusion: 'failure',
      runAttempt: 1,
      createdAt: '2026-03-10T01:00:00Z',
    });
    expect(f.failures?.rerun).toEqual([{ id: 5, workflow: '.github/workflows/ci.yml', headSha: SHA, runAttempt: 3 }]);
    expect(f.failures).toMatchObject({ windowHours: 24, since: '2026-03-09T12:00:00.000Z', truncated: false });
    expect(t.count(`${R}/actions/runs?`)).toBe(2); // the window listing and the recent-run check
  });

  it('marks truncation at 10 pages', async () => {
    const t = healthyBilling(new FakeTransport());
    for (let p = 1; p <= 10; p++) {
      t.json(p === 1 ? FAILURES : `${FAILURES}&page=${p}`, runs(run({ created_at: '2026-03-10T01:00:00Z' })), {
        link: `<https://api.github.com${FAILURES}&page=${p + 1}>; rel="next"`,
      });
    }
    const f = await collectFacts(cfg(), { transport: t, now: NOW });
    expect(f.failures?.truncated).toBe(true);
  });

  it('reads detail only for runs an active ignore rule could match', async () => {
    const candidate = run({ id: 10, conclusion: 'failure', created_at: '2026-03-10T01:00:00Z' });
    const otherWorkflow = run({ id: 11, conclusion: 'failure', path: '.github/workflows/lint.yml', created_at: '2026-03-10T01:00:00Z' });
    const otherEvent = run({ id: 12, conclusion: 'failure', event: 'push', created_at: '2026-03-10T01:00:00Z' });
    const gate = job({ id: 100, name: 'gate', conclusion: 'failure' });
    const t = healthyBilling(new FakeTransport())
      .json(FAILURES, runs(candidate, otherWorkflow, otherEvent))
      .json(latestJobs(10), jobs(job({ id: 99, name: 'build', conclusion: 'success' }), gate, job({ id: 101, name: 'e2e', conclusion: 'cancelled' })))
      .json(annotations(100), [
        { annotation_level: 'failure', message: 'ready-gate: not ready' },
        { annotation_level: 'warning', message: 'ignored' },
      ])
      .json(annotations(101), []);
    const f = await collectFacts(cfg([rule(), rule({ id: 'expired', workflow: 'lint.yml', expires: '2026-03-09' })]), {
      transport: t,
      now: NOW,
    });
    const byId = new Map(f.failures?.failed.map((r) => [r.id, r]));
    expect(byId.get(10)?.detail).toEqual({
      failedJobs: [
        { name: 'gate', failureAnnotations: ['ready-gate: not ready'] },
        { name: 'e2e', failureAnnotations: [] },
      ],
    });
    expect(byId.get(11)).not.toHaveProperty('detail');
    expect(byId.get(12)).not.toHaveProperty('detail');
    expect(t.called(latestJobs(11))).toBe(false);
    expect(t.called(latestJobs(12))).toBe(false);
  });

  it('unreadable detail (annotations 403) leaves detail absent without an error', async () => {
    const candidate = run({ id: 20, conclusion: 'failure', created_at: '2026-03-10T01:00:00Z' });
    const t = healthyBilling(new FakeTransport())
      .json(FAILURES, runs(candidate))
      .json(latestJobs(20), jobs(job({ id: 200, name: 'gate', conclusion: 'failure' })))
      .status(annotations(200), 403, { message: 'Resource not accessible by personal access token' });
    const f = await collectFacts(cfg([rule()]), { transport: t, now: NOW });
    expect(f.failures?.failed[0]).not.toHaveProperty('detail');
    expect(f.errors).toEqual([]);
  });

  it('ruleCouldMatch compares paths, basenames and events', () => {
    const r = { path: '.github/workflows/ci.yml', event: 'pull_request' };
    expect(ruleCouldMatch(rule(), r)).toBe(true);
    expect(ruleCouldMatch(rule({ workflow: '.github/workflows/ci.yml' }), r)).toBe(true);
    expect(ruleCouldMatch(rule({ workflow: 'other/ci.yml' }), r)).toBe(false);
    expect(ruleCouldMatch(rule({ event: 'push' }), r)).toBe(false);
    const noEvent = rule();
    delete noEvent.event;
    expect(ruleCouldMatch(noEvent, { ...r, event: 'push' })).toBe(true);
    expect(ruleCouldMatch(rule(), { ...r, path: '.github/workflows/ci.yml@refs/heads/main' })).toBe(true);
  });
});

describe('collectFacts: pull requests', () => {
  const cfg = () => baseConfig({ concurrency: { maxReadyPRs: 2 } });

  it('reads open PRs with their fields across pages', async () => {
    const t = healthyBilling(new FakeTransport())
      .json(PULLS, [pull({ number: 1, labels: [{ name: 'agent' }, { name: 'ci' }] })], {
        link: `<https://api.github.com${R}/pulls?state=open&per_page=100&page=2>; rel="next"`,
      })
      .json(`${PULLS}&page=2`, [pull({ number: 2, draft: true, user: { login: 'helper[bot]', type: 'Bot' }, head: { ref: 'bot/update' } })]);
    const f = await collectFacts(cfg(), { transport: t, now: NOW });
    expect(f.pullRequests).toEqual({
      open: [
        { number: 1, draft: false, author: 'dev-one', authorType: 'User', labels: ['agent', 'ci'], headRef: 'feature' },
        { number: 2, draft: true, author: 'helper[bot]', authorType: 'Bot', labels: [], headRef: 'bot/update' },
      ],
      truncated: false,
    });
  });

  it('marks truncation at 10 pages and rejects malformed PRs', async () => {
    const t = healthyBilling(new FakeTransport());
    for (let p = 1; p <= 10; p++) {
      t.json(p === 1 ? PULLS : `${PULLS}&page=${p}`, [pull({ number: p })], {
        link: `<https://api.github.com${PULLS}&page=${p + 1}>; rel="next"`,
      });
    }
    expect((await collectFacts(cfg(), { transport: t, now: NOW })).pullRequests?.truncated).toBe(true);

    const bad = healthyBilling(new FakeTransport()).json(PULLS, [{ number: 1 }]);
    const f = await collectFacts(cfg(), { transport: bad, now: NOW });
    expect(f.pullRequests).toBeNull();
    expect(f.errors[0]).toMatchObject({ source: 'pullRequests', kind: 'invalid_response' });
  });
});
