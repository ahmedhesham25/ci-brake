import { describe, expect, it } from 'vitest';
import { FakeTransport, REPO, SHA, baseConfig, job, jobs, run, runs } from '../../test/fixtures/github/fake.js';
import type { Config } from '../types.js';
import { NetworkError } from './http.js';
import { HINTS, probe, writeScopes } from './probe.js';

const R = `/repos/${REPO}`;
const NOW = new Date('2026-03-10T12:00:00Z');
const MARCH = '/organizations/example-org/settings/billing/usage?year=2026&month=3';
const scopes = (s: string) => ({ 'x-oauth-scopes': s });

function full(): Config {
  return baseConfig({
    health: { workflows: [{ file: '.github/workflows/ci.yml' }] },
    failures: {
      windowHours: 24,
      maxInWindow: 5,
      maxPerCommit: 2,
      ignore: [
        { id: 'g', workflow: 'ci.yml', onlyFailedJob: 'gate', expires: '2026-03-31', approvedBy: 'o', approvedOn: '2026-03-01', reason: 'r' },
      ],
    },
    concurrency: { maxReadyPRs: 2 },
  });
}

function allOk(): FakeTransport {
  return new FakeTransport()
    .json(MARCH, { usageItems: [] }, scopes('read:org'))
    .json(R, { default_branch: 'main' }, scopes('read:org'))
    .json(`${R}/actions/runs?per_page=1`, runs(run({ id: 7 })))
    .json(`${R}/actions/runs/7/jobs?per_page=1`, jobs(job({ id: 70 })))
    .json(`${R}/check-runs/70/annotations?per_page=1`, [])
    .json(`${R}/git/ref/heads/main`, { object: { sha: SHA } })
    .json(`${R}/actions/workflows/ci.yml`, { id: 1, path: '.github/workflows/ci.yml' })
    .json(`${R}/pulls?state=open&per_page=1`, []);
}

describe('probe', () => {
  it('probes every endpoint the configuration needs, with the right credential', async () => {
    const t = allOk();
    const out = await probe(full(), t, { now: NOW });
    expect(out.map((p) => [p.name, p.credential, p.ok, p.hint])).toEqual([
      ['billing-usage', 'billing', true, null],
      ['repository', 'repo', true, null],
      ['runs', 'repo', true, null],
      ['jobs', 'repo', true, null],
      ['annotations', 'repo', true, null],
      ['branch-ref', 'repo', true, null],
      ['workflow:ci.yml', 'repo', true, null],
      ['pulls', 'repo', true, null],
    ]);
    expect(out[0]?.tokenScopes).toEqual(['read:org']);
    expect(out[2]?.tokenScopes).toBeNull();
    expect(t.unmatched).toEqual([]);
  });

  it('a minimal estimated configuration probes no billing endpoint', async () => {
    const cfg = baseConfig({ accounting: { mode: 'estimated', staleAfterHours: 24, estimated: { prices: { linux: 0.01 } } } });
    const out = await probe(cfg, allOk(), { now: NOW });
    expect(out.map((p) => p.name)).toEqual(['repository', 'runs', 'jobs']);
  });

  it.each([
    ['organization', 'organization owner or billing manager'],
    ['user', '`user` scope'],
    ['enterprise', 'manage_billing:enterprise'],
  ] as const)('explains %s billing failures and the scopes GitHub accepts', async (type, text) => {
    const cfg = baseConfig();
    cfg.github.account = { type, login: 'example-acct' };
    const path = `/${type === 'organization' ? 'organizations' : type === 'user' ? 'users' : 'enterprises'}/example-acct/settings/billing/usage?year=2026&month=3`;
    const t = allOk().status(path, 404, { message: 'Not Found' }, { 'x-accepted-oauth-scopes': 'admin:org, repo' });
    const [billing] = await probe(cfg, t, { now: NOW });
    expect(billing).toMatchObject({ name: 'billing-usage', ok: false, status: 404 });
    expect(billing?.hint).toContain(text);
    expect(billing?.hint).toContain('not found or not permitted');
    expect(billing?.hint).toContain('GitHub accepts these classic-token scopes here: admin:org, repo.');
  });

  it('says GITHUB_TOKEN cannot read billing when that is the billing token', async () => {
    const t = allOk().status(MARCH, 403, { message: 'Resource not accessible by integration' });
    const [billing] = await probe(baseConfig(), t, {
      now: NOW,
      tokens: { repo: { token: 'x', source: 'GITHUB_TOKEN' }, billing: { token: 'x', source: 'GITHUB_TOKEN' } },
    });
    expect(billing?.hint).toContain(HINTS.githubToken);
    expect(billing?.hint).not.toContain('"x"');
  });

  it('marks user and enterprise billing experimental even when the read works', async () => {
    const cfg = baseConfig();
    cfg.github.account = { type: 'user', login: 'example-user' };
    const t = allOk().json('/users/example-user/settings/billing/usage?year=2026&month=3', { usageItems: [] });
    const [billing] = await probe(cfg, t, { now: NOW });
    expect(billing?.ok).toBe(true);
    expect(billing?.hint).toContain('Experimental');
  });

  it('warns about write scopes', async () => {
    const t = allOk().json(R, { default_branch: 'main' }, scopes('repo, workflow, read:org'));
    const out = await probe(full(), t, { now: NOW });
    const repo = out.find((p) => p.name === 'repository');
    expect(repo?.ok).toBe(true);
    expect(repo?.tokenScopes).toEqual(['repo', 'workflow', 'read:org']);
    expect(repo?.hint).toContain('write scopes (repo, workflow)');
    expect(writeScopes(['read:org', 'admin:org', 'write:packages', 'delete_repo', 'gist', 'user'])).toEqual([
      'admin:org',
      'write:packages',
      'delete_repo',
    ]);
  });

  it('explains an annotations 403 (fine-grained tokens cannot grant Checks: read)', async () => {
    const t = allOk().status(`${R}/check-runs/70/annotations?per_page=1`, 403, { message: 'Resource not accessible by personal access token' });
    const out = await probe(full(), t, { now: NOW });
    const a = out.find((p) => p.name === 'annotations');
    expect(a).toMatchObject({ ok: false, status: 403 });
    expect(a?.hint).toContain('Checks: read');
    expect(a?.hint).toContain('failed runs keep counting');
  });

  it('without any run, jobs and annotations cannot be probed and say so', async () => {
    const t = allOk().json(`${R}/actions/runs?per_page=1`, runs());
    const out = await probe(full(), t, { now: NOW });
    expect(out.find((p) => p.name === 'jobs')).toMatchObject({ ok: true, status: null, hint: HINTS.noRun });
    expect(out.find((p) => p.name === 'annotations')?.hint).toContain(HINTS.noRun);
  });

  it('reports network failures without throwing', async () => {
    const t = allOk().on(`${R}/pulls?state=open&per_page=1`, () => {
      throw new NetworkError('GET /x: ECONNRESET');
    });
    const out = await probe(full(), t, { now: NOW });
    expect(out.find((p) => p.name === 'pulls')).toMatchObject({ ok: false, status: null });
    expect(out.find((p) => p.name === 'pulls')?.hint).toContain('ECONNRESET');
  });

  it('a missing workflow file gets a specific hint', async () => {
    const t = allOk().status(`${R}/actions/workflows/ci.yml`, 404);
    const out = await probe(full(), t, { now: NOW });
    expect(out.find((p) => p.name === 'workflow:ci.yml')?.hint).toContain('workflow file name is wrong');
  });
});
