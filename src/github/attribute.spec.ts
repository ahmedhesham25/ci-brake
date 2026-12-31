import { describe, expect, it } from 'vitest';
import { FakeTransport, REPO, baseConfig, job, jobs, pull, run, runs } from '../../test/fixtures/github/fake.js';
import { attribute } from './attribute.js';

const R = `/repos/${REPO}`;
const NOW = new Date('2026-03-10T12:00:00Z');
const LIST = `${R}/actions/runs?created=>=2026-03-10T06:00:00Z&per_page=100&status=completed`;
const runJobs = (id: unknown) => `${R}/actions/runs/${id}/jobs?filter=all&per_page=100`;
const PULLS = `${R}/pulls?direction=desc&per_page=100&sort=updated&state=all`;

const mins = (m: number) => ({ started_at: '2026-03-10T10:00:00Z', completed_at: new Date(Date.parse('2026-03-10T10:00:00Z') + m * 60_000 - 1000).toISOString() });

describe('attribute', () => {
  it('sums job minutes by workflow and by PR key', async () => {
    const linked = run({ name: 'CI', pull_requests: [{ number: 7, base: { repo: { url: `https://api.github.com/repos/${REPO}` } } }] });
    // A fork PR linked to the same commit must not be taken for this repository's PR.
    const forkLinked = run({
      name: 'CI',
      head_branch: 'topic',
      pull_requests: [{ number: 99, base: { repo: { url: 'https://api.github.com/repos/someone/fork' } } }],
    });
    const byBranch = run({ name: 'CI', head_branch: 'topic' });
    const push = run({ name: 'Deploy', event: 'push', head_branch: 'main' });
    const sched = run({ name: 'Nightly', event: 'schedule', head_branch: 'main' });
    const dependabot = run({ event: 'dynamic', path: 'dynamic/dependabot/dependabot-updates' });
    const t = new FakeTransport()
      .json(LIST, runs(linked, forkLinked, byBranch, push, sched, dependabot))
      .json(runJobs(linked['id']), jobs(job(mins(3)), job({ run_attempt: 2, ...mins(2) })))
      .json(runJobs(forkLinked['id']), jobs(job(mins(1))))
      .json(runJobs(byBranch['id']), jobs(job(mins(4)), job({ labels: ['self-hosted'], ...mins(50) })))
      .json(runJobs(push['id']), jobs(job(mins(5))))
      .json(runJobs(sched['id']), jobs(job(mins(6)), job({ conclusion: 'skipped', ...mins(9) })))
      .json(PULLS, [pull({ number: 8, head: { ref: 'topic', repo: { full_name: REPO } } }), pull({ number: 9, head: { ref: 'main', repo: { full_name: 'someone/fork' } } })]);
    const a = await attribute(baseConfig(), { transport: t, hours: 6, now: NOW });
    expect(a).toEqual({
      approximate: true,
      windowHours: 6,
      runs: 5,
      minutesByWorkflow: { CI: 10, Deploy: 5, Nightly: 6 },
      minutesByPullRequest: { '#7': 5, '#8': 5, 'push:main': 5, 'unattributed:schedule': 6 },
      truncated: false,
      unreadRuns: 0,
    });
    expect(t.called(runJobs(dependabot['id']))).toBe(false);
  });

  it('workflow names like __proto__ and constructor are ordinary keys', async () => {
    const a1 = run({ name: '__proto__', event: 'push', head_branch: 'main' });
    const a2 = run({ name: 'constructor', event: 'push', head_branch: 'main' });
    const a3 = run({ name: 'toString', event: 'push', head_branch: 'main' });
    const t = new FakeTransport()
      .json(LIST, runs(a1, a2, a3))
      .json(runJobs(a1['id']), jobs(job(mins(1))))
      .json(runJobs(a2['id']), jobs(job(mins(2))))
      .json(runJobs(a3['id']), jobs(job(mins(3))));
    const a = await attribute(baseConfig(), { transport: t, hours: 6, now: NOW });
    expect(JSON.parse(JSON.stringify(a.minutesByWorkflow))).toEqual(JSON.parse('{"__proto__":1,"constructor":2,"toString":3}'));
    expect(Object.keys(a.minutesByWorkflow).sort()).toEqual(['__proto__', 'constructor', 'toString']);
  });

  it('flags truncation and unreadable runs, and skips the PR list when every run is linked', async () => {
    const ok = run({ pull_requests: [{ number: 1, base: { repo: { url: `https://api.github.com/repos/${REPO}` } } }] });
    const bad = run({ pull_requests: [{ number: 2, base: { repo: { url: `https://api.github.com/repos/${REPO}` } } }] });
    const t = new FakeTransport()
      .json(LIST, runs(ok, bad))
      .json(runJobs(ok['id']), jobs(job(mins(2))))
      .status(runJobs(bad['id']), 500);
    const a = await attribute(baseConfig(), { transport: t, hours: 6, now: NOW });
    expect(a).toMatchObject({ runs: 2, minutesByPullRequest: { '#1': 2 }, truncated: true, unreadRuns: 1 });
    expect(t.count(`${R}/pulls`)).toBe(0);
  });

  it('throws a safe error when the run listing fails', async () => {
    const t = new FakeTransport().status(LIST, 401);
    await expect(attribute(baseConfig(), { transport: t, hours: 6, now: NOW })).rejects.toMatchObject({ kind: 'auth' });
  });
});
