import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DoctorCheck } from '../../src/cli/doctor.js';
import type { ProbeResult } from '../../src/github/probe.js';
import { NOW } from '../fixtures/policy.js';
import { SOON, cli, workdir, type Workdir } from './helpers.js';

let w: Workdir;
afterEach(() => w?.cleanup());

interface Body {
  ok: boolean;
  errorCount: number;
  errors: string[];
  checks: DoctorCheck[];
}

async function doctor(args: string[], opts: Partial<Parameters<typeof cli>[1]> = {}) {
  const o = await cli(['doctor', '--config', w.configPath, '--json', ...args], { cwd: w.dir, now: SOON, ...opts });
  return { ...o, body: JSON.parse(o.stdout) as Body };
}

const probeOk = (name: string): ProbeResult => ({ name, purpose: `Reading ${name}`, credential: 'repo', ok: true, status: 200, hint: null, tokenScopes: null });

describe('doctor', () => {
  it('works offline: probes skipped, the in-process deny self-test passes, exit 0', async () => {
    w = workdir();
    const probe = vi.fn();
    const o = await doctor(['--offline'], { deps: { probe } });
    expect(o.code).toBe(0);
    expect(o.body.ok).toBe(true);
    expect(probe).not.toHaveBeenCalled();
    expect(o.body.checks).toContainEqual({ area: 'probes', level: 'skipped', message: 'GitHub permission probes skipped (--offline)' });
    const selftests = o.body.checks.filter((c) => c.message.includes('in-process'));
    expect(selftests.map((c) => c.level)).toEqual(['ok', 'ok']);
    expect(o.body.checks.find((c) => c.area === 'node')?.level).toBe('ok');
  });

  it('without a token, probes are skipped (offline by circumstance)', async () => {
    w = workdir();
    const o = await doctor([]);
    expect(o.code).toBe(0);
    expect(o.body.checks).toContainEqual(expect.objectContaining({ area: 'probes', level: 'skipped' }));
    expect(o.body.checks).toContainEqual(expect.objectContaining({ area: 'tokens', level: 'warn' }));
  });

  it('names token sources, never their values; probe failures are errors (78)', async () => {
    w = workdir();
    const TOKEN = 'synthetic-repo-token-1234';
    const BILLING = 'synthetic-billing-token-5678';
    const probe = vi.fn(async () => [
      probeOk('repository'),
      { ...probeOk('billing-usage'), ok: false, status: 403, hint: `needs a billing manager (${TOKEN})` },
    ]);
    const o = await doctor([], { env: { GH_TOKEN: TOKEN, CI_BRAKE_BILLING_TOKEN: BILLING }, deps: { probe } });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(o.code).toBe(78);
    expect(o.body.ok).toBe(false);
    const tokens = o.body.checks.filter((c) => c.area === 'tokens').map((c) => c.message);
    expect(tokens).toEqual(['repository token from GH_TOKEN', 'billing token from CI_BRAKE_BILLING_TOKEN']);
    expect(o.stdout).not.toContain(TOKEN);
    expect(o.stdout).not.toContain(BILLING);
    expect(o.stdout).toContain('***');
  });

  it('an invalid policy is an error (78), and probes are skipped', async () => {
    w = workdir();
    w.configPath = w.write('bad.json', { version: 1, github: {} });
    const o = await doctor(['--offline']);
    expect(o.code).toBe(78);
    expect(o.body.checks.filter((c) => c.area === 'config' && c.level === 'error').length).toBeGreaterThan(1);
  });

  it('--offline with --config-from default-branch is a usage error (64), and reads nothing', async () => {
    w = workdir();
    const get = vi.fn();
    const o = await cli(['doctor', '--offline', '--config-from', 'default-branch', '--repository', 'example-org/example-app'], {
      cwd: w.dir,
      deps: { transport: { get } },
    });
    expect(o.code).toBe(64);
    expect(get).not.toHaveBeenCalled();
  });

  it('reports facts age: fresh ok, old a warning, unreadable an error', async () => {
    w = workdir();
    const fresh = await doctor(['--offline', '--facts', w.factsPath]);
    expect(fresh.body.checks.find((c) => c.area === 'facts')?.level).toBe('ok');
    const old = await doctor(['--offline', '--facts', w.factsPath], { now: new Date(Date.parse(NOW) + 7_200_000).toISOString() });
    expect(old.code).toBe(0);
    expect(old.body.checks.find((c) => c.area === 'facts')).toMatchObject({ level: 'warn', message: expect.stringContaining('7200 s old') });
    const bad = await doctor(['--offline', '--facts', join(w.dir, 'absent.json')]);
    expect(bad.code).toBe(78);
  });

  it('facts that check would refuse are errors: dated in the future, another period, another repository', async () => {
    w = workdir();
    const future = await doctor(['--offline', '--facts', w.factsPath], { now: new Date(Date.parse(NOW) - 3_600_000).toISOString() });
    expect(future.code).toBe(78);
    expect(future.body.checks).toContainEqual(expect.objectContaining({ area: 'facts', level: 'error', message: expect.stringContaining('3600 s in the future') }));
    expect(future.body.checks.some((c) => c.area === 'facts' && c.level === 'ok')).toBe(false);

    // Next month, but still fresh for the age check: the usage period is wrong.
    w.cleanup();
    w = workdir((sc) => {
      sc.facts.usage!.period = '2026-02';
    });
    const period = await doctor(['--offline', '--facts', w.factsPath]);
    expect(period.code).toBe(78);
    expect(period.body.checks).toContainEqual(expect.objectContaining({ area: 'facts', level: 'error', message: expect.stringContaining('period 2026-02') }));

    w.cleanup();
    w = workdir((sc) => {
      sc.facts.repository = 'example-org/other-app';
    });
    const repo = await doctor(['--offline', '--facts', w.factsPath]);
    expect(repo.code).toBe(78);
    expect(repo.body.checks).toContainEqual(expect.objectContaining({ area: 'facts', level: 'error', message: expect.stringContaining('describes example-org/other-app') }));
  });

  it('runs each configured hook command once, unless --offline or --no-selftest', async () => {
    w = workdir();
    mkdirSync(join(w.dir, '.claude'));
    writeFileSync(
      join(w.dir, '.claude/settings.json'),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'npx --no ci-brake hook claude-code', timeout: 30, onFailure: 'block' }] }] } }),
    );
    const selfTestHook = vi.fn(async () => ({ agent: 'claude-code' as const, command: 'x', pass: false, exitCode: 0, denyJson: false, stderrNonEmpty: false, reason: null, problem: 'exit code 0' }));
    const failing = await doctor([], { deps: { selfTestHook } });
    expect(selfTestHook).toHaveBeenCalledTimes(1);
    expect(failing.code).toBe(78);
    expect(failing.body.checks).toContainEqual(expect.objectContaining({ area: 'hooks', level: 'error', message: expect.stringContaining('exit code 0') }));
    expect(failing.body.checks).toContainEqual(expect.objectContaining({ area: 'hooks', level: 'ok', message: expect.stringContaining('1 ci-brake hook entry') }));

    selfTestHook.mockClear();
    const skipped = await doctor(['--no-selftest'], { deps: { selfTestHook } });
    expect(selfTestHook).not.toHaveBeenCalled();
    expect(skipped.code).toBe(0);
  });

  it('human output is plain text with a summary line', async () => {
    w = workdir();
    const o = await cli(['doctor', '--config', w.configPath, '--offline'], { cwd: w.dir });
    expect(o.code).toBe(0);
    expect(o.stdout).toMatch(/^ci-brake doctor \d+\.\d+\.\d+$/m);
    expect(o.stdout).toContain('[skip]  probes:');
    expect(o.stdout).toMatch(/no errors, \d+ warning\(s\)\n$/);
  });

  it('an old Node is an error', async () => {
    w = workdir();
    const o = await doctor(['--offline'], { deps: { nodeVersion: '20.11.0' } });
    expect(o.code).toBe(78);
  });
});
