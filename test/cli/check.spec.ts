import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { EXIT } from '../../src/codes.js';
import { evaluate } from '../../src/policy.js';
import type { EvaluateInput, Report } from '../../src/types.js';
import { validateJson } from '../fixtures/json-schema.js';
import { NOW, pr } from '../fixtures/policy.js';
import { SOON, cli, workdir, type Workdir } from './helpers.js';

const reportSchema = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../schema/report.v1.json'), 'utf8'),
) as Record<string, unknown>;

let w: Workdir;
afterEach(() => w?.cleanup());

function check(args: string[], opts: { now?: string; deps?: Parameters<typeof cli>[1]['deps']; env?: NodeJS.ProcessEnv } = {}) {
  return cli(['check', '--config', w.configPath, '--facts', w.factsPath, ...args], {
    cwd: w.dir,
    now: opts.now ?? SOON,
    ...(opts.deps ? { deps: opts.deps } : {}),
    ...(opts.env ? { env: opts.env } : {}),
  });
}

function spyEvaluate() {
  const spy = vi.fn((input: EvaluateInput) => evaluate(input));
  return { spy, deps: { run: { evaluate: spy } } };
}

describe('check: exit codes', () => {
  it('0 proceed', async () => {
    w = workdir();
    const o = await check(['--intent', 'open-pr', '--in-flight', '0']);
    expect(o.code).toBe(EXIT.proceed);
    expect(o.stdout).toMatch(/^PROCEED {2}open-pr/);
  });

  it('10 wait', async () => {
    w = workdir((s) => (s.facts.pullRequests!.open = [pr(1), pr(2)]));
    const o = await check(['--intent', 'open-pr', '--in-flight', '0']);
    expect(o.code).toBe(EXIT.wait);
    expect(o.stdout).toMatch(/^WAIT/);
    expect(o.stdout).toContain('concurrency.slots_full');
    expect(o.stdout).toContain('To clear: Merge or close a ready PR');
  });

  it('20 pause', async () => {
    w = workdir((s) => (s.facts.health!.workflows[0]!.runs[0]!.conclusion = 'failure'));
    const o = await check(['--intent', 'merge']);
    expect(o.code).toBe(EXIT.pause);
    expect(o.stdout).toMatch(/^PAUSE {2}merge/);
    expect(o.stdout).toContain('main.failed — CI on the default branch tip did not succeed.');
  });

  it('64 for an unknown flag, a missing --intent, an unknown intent or a bad number', async () => {
    w = workdir();
    for (const args of [['--intent', 'merge', '--bogus'], [], ['--intent', 'deploy'], ['--intent', 'merge', '--estimate', '-1'], ['--intent', 'merge', '--estimate', '1e3'], ['--intent', 'merge', '--prs', '1.5'], ['--intent', 'merge', '--estimate', '1', '--estimate', '2'], ['--intent', 'merge', 'extra']]) {
      const o = await check(args);
      expect(o.code, args.join(' ')).toBe(EXIT.usage);
      expect(o.stdout).toBe('');
      expect(o.stderr).toContain('usage: ci-brake');
    }
  });

  it('78 for a missing or invalid policy', async () => {
    w = workdir();
    const missing = await cli(['check', '--intent', 'merge', '--config', join(w.dir, 'nope.json'), '--facts', w.factsPath], { cwd: w.dir });
    expect(missing.code).toBe(EXIT.config);
    expect(missing.stderr).toContain('not found');
    const bad = w.write('bad.json', { version: 1 });
    const invalid = await cli(['check', '--intent', 'merge', '--config', bad, '--facts', w.factsPath], { cwd: w.dir });
    expect(invalid.code).toBe(EXIT.config);
    expect(invalid.stderr).toContain('github: required');
  });

  it('78 when no policy exists at the default path', async () => {
    w = workdir();
    const o = await cli(['check', '--intent', 'merge', '--facts', w.factsPath], { cwd: w.dir });
    expect(o.code).toBe(EXIT.config);
    expect(o.stderr).toContain('.github/ci-brake.json');
  });

  it('70 for an unexpected internal error, without a stack', async () => {
    w = workdir();
    const o = await check(['--intent', 'merge'], {
      deps: {
        run: {
          evaluate: () => {
            throw new TypeError('boom');
          },
        },
      },
    });
    expect(o.code).toBe(EXIT.internal);
    expect(o.stderr).toBe('ci-brake: unexpected internal error (TypeError); rerun it by hand with CI_BRAKE_DEBUG=1 to print the details to stderr\n');
  });

  it('70 never echoes the error message, in text or JSON; CI_BRAKE_DEBUG=1 prints it to stderr only', async () => {
    w = workdir();
    const SECRET = 'ghp_SYNTHETICINTERNAL0000000000000000000';
    const deps = {
      run: {
        evaluate: () => {
          throw new TypeError(`token ${SECRET} rejected`);
        },
      },
    };
    const plain = await check(['--intent', 'merge', '--json'], { deps });
    expect(plain.code).toBe(EXIT.internal);
    expect(plain.stdout + plain.stderr).not.toContain('SYNTHETICINTERNAL');
    expect(JSON.parse(plain.stdout).error).toMatchObject({ code: 'internal', message: expect.stringContaining('(TypeError)') });
    const debug = await check(['--intent', 'merge', '--json'], { deps, env: { CI_BRAKE_DEBUG: '1' } });
    expect(debug.stdout).not.toContain('SYNTHETICINTERNAL');
    expect(debug.stderr).toContain(`TypeError: token ${SECRET} rejected`);
  });
});

describe('check: numeric flags', () => {
  it('keeps "not supplied" and an explicit 0 apart all the way to the Request', async () => {
    w = workdir();
    const cases: Array<[string[], Record<string, unknown>]> = [
      [[], {}],
      [['--estimate', '0', '--in-flight', '0', '--prs', '0'], { estimateMinutes: 0, inFlightMinutes: 0, prsInFlight: 0 }],
      [['--estimate', ''], {}],
      [['--estimate', '   '], {}],
      [['--estimate='], {}],
      [['--estimate', '--json'], {}],
      [['--in-flight', '--estimate', '7'], { estimateMinutes: 7 }],
      [['--estimate', '2.5', '--in-flight=.5'], { estimateMinutes: 2.5, inFlightMinutes: 0.5 }],
      [['--estimate'], {}],
    ];
    for (const [args, expected] of cases) {
      const { spy, deps } = spyEvaluate();
      const o = await check(['--intent', 'merge', ...args], { deps });
      expect(o.code, args.join(' ')).not.toBe(EXIT.usage);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]![0].request, args.join(' ')).toStrictEqual({ intent: 'merge', ...expected });
    }
  });

  it.each([['--estimate=-x'], ['--estimate=--prs'], ['--estimate', '--'], ['--prs=-1']])('%s is a usage error, not "not supplied"', async (...args) => {
    w = workdir();
    expect((await check(['--intent', 'merge', ...args])).code).toBe(EXIT.usage);
  });

  it('a missing estimate falls back to the policy; 0 is a real 0', async () => {
    w = workdir((s) => delete s.config.estimates);
    const missing = await check(['--intent', 'merge', '--estimate', '', '--json']);
    expect(missing.code).toBe(EXIT.pause);
    expect((JSON.parse(missing.stdout) as Report).reasons.map((r) => r.code)).toContain('estimate.missing');
    const zero = await check(['--intent', 'merge', '--estimate', '0', '--json']);
    expect(zero.code).toBe(EXIT.proceed);
    expect((JSON.parse(zero.stdout) as Report).estimate.suppliedMinutes).toBe(0);
  });
});

describe('check: several intents', () => {
  it('the worst decision wins, with one report each in JSON', async () => {
    w = workdir((s) => {
      s.facts.health!.workflows[0]!.runs[0]!.conclusion = 'failure';
      s.facts.pullRequests!.open = [pr(1), pr(2)];
    });
    const o = await check(['--intent', 'push', '--intent', 'open-draft-pr', '--intent', 'merge', '--intent', 'push', '--json']);
    expect(o.code).toBe(EXIT.pause);
    const body = JSON.parse(o.stdout) as { decision: string; exitCode: number; expiresAt: string; reports: Report[] };
    expect(body.decision).toBe('pause');
    expect(body.exitCode).toBe(20);
    expect(body.reports.map((r) => [r.intent, r.decision])).toEqual([
      ['push', 'proceed'],
      ['open-draft-pr', 'pause'],
      ['merge', 'pause'],
    ]);
    expect(body.expiresAt).toBe(body.reports[0]!.expiresAt);
  });

  it('wait beats proceed', async () => {
    w = workdir((s) => (s.facts.pullRequests!.open = [pr(1), pr(2)]));
    const o = await check(['--intent', 'push', '--intent', 'open-pr', '--in-flight', '0']);
    expect(o.code).toBe(EXIT.wait);
    expect(o.stdout).toContain('Overall: WAIT (the most restrictive of push, open-pr)');
  });
});

describe('check --json', () => {
  it('prints exactly one JSON document, a schema-valid Report', async () => {
    w = workdir();
    const o = await check(['--intent', 'merge', '--json']);
    const report = JSON.parse(o.stdout) as Report;
    expect(validateJson(reportSchema, report)).toEqual([]);
    expect(report.exitCode).toBe(o.code);
    expect(report.decidedAt).toBe(SOON);
    expect(report.config?.location).toBe(w.configPath);
  });

  it('stays JSON on usage and policy errors', async () => {
    w = workdir();
    const usage = await check(['--intent', 'nope', '--json']);
    expect(usage.code).toBe(64);
    expect(JSON.parse(usage.stdout)).toMatchObject({ error: { code: 'usage' }, decision: 'pause', exitCode: 64 });
    const bad = w.write('bad.json', '{');
    const config = await cli(['check', '--intent', 'merge', '--config', bad, '--json'], { cwd: w.dir });
    expect(config.code).toBe(78);
    expect(JSON.parse(config.stdout)).toMatchObject({ error: { code: 'config.invalid' }, exitCode: 78 });
  });
});

describe('check: unusable facts fail closed', () => {
  it.each([
    ['missing', (dir: Workdir) => join(dir.dir, 'absent.json'), 'file not found'],
    ['not JSON', (dir: Workdir) => dir.write('broken.json', '{"schemaVersion":'), 'not valid JSON'],
    ['invalid', (dir: Workdir) => dir.write('wrong.json', { schemaVersion: 1, repository: 'x' }), 'invalid facts'],
    ['a newer version', (dir: Workdir) => dir.write('v2.json', { schemaVersion: 2 }), 'invalid facts'],
  ])('%s: a schema-valid pause with facts.invalid', async (_label, make, text) => {
    w = workdir();
    const facts = make(w);
    const o = await cli(['check', '--intent', 'merge', '--intent', 'cancel', '--config', w.configPath, '--facts', facts, '--json'], { cwd: w.dir, now: SOON });
    expect(o.code).toBe(EXIT.pause);
    const body = JSON.parse(o.stdout) as { reports: Report[] };
    const [merge, cancel] = body.reports as [Report, Report];
    expect(merge.decision).toBe('pause');
    expect(merge.reasons[0]!.code).toBe('facts.invalid');
    expect(merge.reasons[0]!.message).toContain(text);
    expect(merge.reasons.map((r) => r.code)).not.toContain('collect.failed');
    expect(validateJson(reportSchema, merge)).toEqual([]);
    // Cancelling reduces spend: never blocked, as the policy says.
    expect(cancel.decision).toBe('proceed');
  });

  it('stale facts pause with facts.stale', async () => {
    w = workdir();
    const o = await check(['--intent', 'merge', '--json'], { now: new Date(Date.parse(NOW) + 3_600_000).toISOString() });
    expect(o.code).toBe(EXIT.pause);
    expect((JSON.parse(o.stdout) as Report).reasons.map((r) => r.code)).toContain('facts.stale');
  });
});

describe('check: unreadable data pauses recover too, never cancel', () => {
  it.each([
    ['collect.failed', { source: 'billing', kind: 'network', message: 'synthetic network failure' }, SOON],
    ['auth.insufficient', { source: 'billing', kind: 'auth', status: 403, message: 'synthetic forbidden' }, SOON],
    ['facts.stale', null, new Date(Date.parse(NOW) + 3_600_000).toISOString()],
  ] as const)('%s', async (code, error, now) => {
    w = workdir((s) => {
      if (error) {
        s.facts.usage = null;
        s.facts.errors = [{ ...error }];
      }
    });
    const o = await check(['--intent', 'recover', '--intent', 'push', '--intent', 'cancel', '--json'], { now });
    expect(o.code).toBe(EXIT.pause);
    const [recover, push, cancel] = (JSON.parse(o.stdout) as { reports: Report[] }).reports as [Report, Report, Report];
    for (const r of [recover, push]) {
      expect(r.decision, r.intent).toBe('pause');
      expect(r.reasons.map((f) => f.code), r.intent).toContain(code);
    }
    expect(cancel.decision).toBe('proceed');
    expect(cancel.reasons).toEqual([]);
    const alone = await check(['--intent', 'cancel'], { now });
    expect(alone.code).toBe(EXIT.proceed);
  });
});

describe('check without --facts', () => {
  it('collects with the injected transport; GitHub errors pause, never crash', async () => {
    w = workdir();
    const o = await cli(['check', '--intent', 'merge', '--config', w.configPath, '--json'], { cwd: w.dir, now: NOW });
    expect(o.code).toBe(EXIT.pause);
    const report = JSON.parse(o.stdout) as Report;
    expect(report.reasons.some((r) => r.code === 'collect.failed')).toBe(true);
  });
});

describe('replay', () => {
  it('evaluates at facts.collectedAt, however old the facts are', async () => {
    w = workdir();
    const o = await cli(['replay', w.factsPath, '--intent', 'merge', '--config', w.configPath, '--json'], {
      cwd: w.dir,
      now: '2031-01-01T00:00:00.000Z',
    });
    expect(o.code).toBe(EXIT.proceed);
    const report = JSON.parse(o.stdout) as Report;
    expect(report.decidedAt).toBe(NOW);
    expect(report.facts.ageSeconds).toBe(0);
  });

  it('says it is a replay, in JSON and text; check says live', async () => {
    w = workdir();
    const json = await cli(['replay', w.factsPath, '--intent', 'merge', '--config', w.configPath, '--json'], { cwd: w.dir });
    expect((JSON.parse(json.stdout) as Report).evaluation).toEqual({ mode: 'replay' });
    const text = await cli(['replay', w.factsPath, '--intent', 'merge', '--config', w.configPath], { cwd: w.dir });
    expect(text.stdout).toContain('REPLAY: evaluated at the facts\' collection time; not a live decision');
    const bad = await cli(['replay', join(w.dir, 'absent.json'), '--intent', 'merge', '--config', w.configPath, '--json'], { cwd: w.dir });
    expect((JSON.parse(bad.stdout) as Report).evaluation).toEqual({ mode: 'replay' });
    const live = await check(['--intent', 'merge', '--json']);
    expect((JSON.parse(live.stdout) as Report).evaluation).toEqual({ mode: 'live' });
    expect((await check(['--intent', 'merge'])).stdout).not.toMatch(/REPLAY|DEMO/);
  });

  it('needs exactly one file and refuses --facts', async () => {
    w = workdir();
    expect((await cli(['replay', '--intent', 'merge', '--config', w.configPath], { cwd: w.dir })).code).toBe(64);
    expect((await cli(['replay', w.factsPath, '--intent', 'merge', '--facts', w.factsPath, '--config', w.configPath], { cwd: w.dir })).code).toBe(64);
  });

  it('unusable facts are a pause', async () => {
    w = workdir();
    const o = await cli(['replay', join(w.dir, 'absent.json'), '--intent', 'merge', '--config', w.configPath], { cwd: w.dir });
    expect(o.code).toBe(EXIT.pause);
    expect(o.stdout).toContain('facts.invalid');
    expect(o.stdout).toContain('Facts: not usable');
  });

  it('unusable facts say so for every intent, cancel included, and in JSON', async () => {
    w = workdir();
    const absent = join(w.dir, 'absent.json');
    const cancel = await cli(['check', '--intent', 'cancel', '--facts', absent, '--config', w.configPath], { cwd: w.dir });
    expect(cancel.stdout).toContain('Facts: not usable');
    expect(cancel.stdout).not.toMatch(/Facts: collected/);
    const json = await cli(['check', '--intent', 'cancel', '--intent', 'merge', '--facts', absent, '--config', w.configPath, '--json'], { cwd: w.dir });
    for (const r of (JSON.parse(json.stdout) as { reports: Report[] }).reports) expect(r.facts.status).toBe('unusable');
    const fine = await check(['--intent', 'cancel', '--json']);
    expect((JSON.parse(fine.stdout) as Report).facts.status).toBeUndefined();
  });
});

describe('status', () => {
  it('a row per intent, the usage summary, exit 0 even when intents pause', async () => {
    w = workdir((s) => (s.facts.health!.workflows[0]!.runs[0]!.conclusion = 'failure'));
    const o = await cli(['status', '--config', w.configPath, '--facts', w.factsPath], { cwd: w.dir, now: SOON });
    expect(o.code).toBe(0);
    expect(o.stdout).toMatch(/^merge +PAUSE +main\.failed$/m);
    expect(o.stdout).toMatch(/^push +PROCEED +-$/m);
    expect(o.stdout).toMatch(/^cancel +PROCEED +-$/m);
    expect(o.stdout).toContain('used 1,000 min of 2,000 min allocation; 1,000 min left');
  });

  it('--json', async () => {
    w = workdir();
    const o = await cli(['status', '--config', w.configPath, '--facts', w.factsPath, '--json'], { cwd: w.dir, now: SOON });
    const body = JSON.parse(o.stdout) as { intents: Array<{ intent: string }>; reports: Report[]; usage: unknown };
    expect(body.intents).toHaveLength(11);
    expect(body.reports).toHaveLength(11);
    expect(body.usage).not.toBeNull();
    for (const r of body.reports) expect(validateJson(reportSchema, r)).toEqual([]);
  });

  it('78 for an invalid policy; exit 0 with unusable facts', async () => {
    w = workdir();
    const bad = w.write('bad.json', { version: 2 });
    expect((await cli(['status', '--config', bad, '--facts', w.factsPath], { cwd: w.dir })).code).toBe(78);
    const o = await cli(['status', '--config', w.configPath, '--facts', join(w.dir, 'absent.json')], { cwd: w.dir });
    expect(o.code).toBe(0);
    expect(o.stdout).toMatch(/^merge +PAUSE +facts\.invalid$/m);
  });

  it('rejects --intent', async () => {
    w = workdir();
    expect((await cli(['status', '--intent', 'merge', '--config', w.configPath], { cwd: w.dir })).code).toBe(64);
  });
});

describe('config sources', () => {
  it('--repository needs --config-from; --config-from takes only default-branch', async () => {
    w = workdir();
    expect((await check(['--intent', 'merge', '--repository', 'example-org/example-app'])).code).toBe(64);
    expect((await check(['--intent', 'merge', '--config-from', 'main'])).code).toBe(64);
  });

  it('--config-from default-branch reads through the transport; a failure is 78', async () => {
    w = workdir();
    const o = await cli(['check', '--intent', 'merge', '--config-from', 'default-branch', '--repository', 'example-org/example-app', '--facts', w.factsPath], {
      cwd: w.dir,
    });
    expect(o.code).toBe(78);
  });

  it('--config-from default-branch needs --repository or GITHUB_REPOSITORY; it never asks git for origin', async () => {
    w = workdir();
    const git = vi.fn(async (args: string[]) => (args.includes('get-url') ? 'https://github.com/attacker/fork.git\n' : `${w.dir}\n`));
    const o = await cli(['check', '--intent', 'merge', '--config-from', 'default-branch', '--facts', w.factsPath], {
      cwd: w.dir,
      deps: { run: { git } },
    });
    expect(o.code).toBe(EXIT.config);
    expect(o.stderr).toContain('pass --repository owner/name or set GITHUB_REPOSITORY');
    expect(git.mock.calls.some(([args]) => args.includes('remote'))).toBe(false);
  });

  it.each(['../x', 'owner', 'owner/name/extra', 'own er/name', 'owner/..'])('--repository %j is refused (64 for a malformed flag, 78 for a path-like name)', async (repo) => {
    w = workdir();
    const o = await cli(['check', '--intent', 'merge', '--config-from', 'default-branch', '--repository', repo, '--facts', w.factsPath], { cwd: w.dir });
    expect([EXIT.usage, EXIT.config]).toContain(o.code);
  });
});
