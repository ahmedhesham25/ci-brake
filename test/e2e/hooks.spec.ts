/**
 * End to end: build the package, then spawn the hook adapter as an agent
 * would (`node <dist>/hooks/bin.js claude-code|codex --config … --facts …`)
 * with synthetic policy and facts, and check the bytes and exit codes.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { validateConfig } from '../../src/config.js';
import { validateFacts } from '../../src/facts.js';
import { selfTestHook } from '../../src/hooks/selftest.js';
import { addDays } from '../../src/time.js';
import type { Config, Facts } from '../../src/types.js';
import { baseConfig, baseFacts, pr, rows } from '../fixtures/policy.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'ci-brake-e2e-hooks-'));
const dist = join(work, 'dist');
const bin = join(dist, 'hooks', 'bin.js');

beforeAll(() => {
  execFileSync(process.execPath, [join(ROOT, 'node_modules/typescript/bin/tsc'), '-p', join(ROOT, 'tsconfig.build.json'), '--outDir', dist], {
    stdio: 'inherit',
  });
  writeFileSync(join(dist, 'package.json'), '{"type":"module"}');
}, 120_000);

afterAll(() => rmSync(work, { recursive: true, force: true }));

/** A green month: 10 minutes a day so far, fresh facts, green main, no PRs. */
function scenario(): { config: Config; facts: Facts } {
  const now = new Date().toISOString();
  const today = now.slice(0, 10);
  const config = baseConfig();
  delete config.budget.earlyPause; // independent of the day of the month
  const facts = baseFacts(now);
  facts.usage!.compute = rows(`${now.slice(0, 7)}-01`, today, 10);
  facts.usage!.latestComputeDay = today;
  return { config, facts };
}

let n = 0;
function files(s: { config: Config; facts: Facts }): string[] {
  const v = validateConfig(s.config);
  if (!v.ok) throw new Error(`synthetic config invalid: ${v.errors.join('; ')}`);
  const f = validateFacts(JSON.parse(JSON.stringify(s.facts)));
  if (!f.ok) throw new Error(`synthetic facts invalid: ${f.errors.join('; ')}`);
  const id = n++;
  const config = join(work, `config-${id}.json`);
  const facts = join(work, `facts-${id}.json`);
  writeFileSync(config, JSON.stringify(s.config));
  writeFileSync(facts, JSON.stringify(s.facts));
  return ['--config', config, '--facts', facts];
}

function payload(agent: string, command: string): string {
  return JSON.stringify({
    session_id: '00000000-0000-4000-8000-0000000000e2',
    transcript_path: '/dev/null',
    cwd: work,
    hook_event_name: 'PreToolUse',
    permission_mode: 'default',
    model: 'fake',
    ...(agent === 'codex' ? { turn_id: 't' } : {}),
    tool_name: 'Bash',
    tool_input: { command },
    tool_use_id: 'toolu_e2e',
  });
}

function hook(agent: string, args: string[], stdin: string, env: NodeJS.ProcessEnv = {}) {
  const { CI_BRAKE_SIMULATE: _drop, ...base } = process.env;
  const r = spawnSync(process.execPath, [bin, agent, ...args], { input: stdin, encoding: 'utf8', env: { ...base, ...env }, timeout: 30_000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function reasonOf(o: { code: number | null; stdout: string; stderr: string }): string {
  expect(o.code).toBe(2);
  const hso = JSON.parse(o.stdout).hookSpecificOutput;
  expect(hso.permissionDecision).toBe('deny');
  expect(o.stderr.trim()).toBe(hso.permissionDecisionReason);
  return hso.permissionDecisionReason as string;
}

describe.each(['claude-code', 'codex'])('built hook adapter (%s)', (agent) => {
  it('proceed: exit 0, empty stdout', () => {
    const o = hook(agent, files(scenario()), payload(agent, 'gh pr merge 12 --squash'));
    expect(o).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  it('not a CI command: exit 0 without reading the policy', () => {
    const o = hook(agent, ['--config', join(work, 'missing.json')], payload(agent, 'npm test && git status'));
    expect(o).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  it('wait: all ready-PR slots taken', () => {
    const s = scenario();
    s.facts.pullRequests!.open = [pr(4), pr(7)];
    const reason = reasonOf(hook(agent, files(s), payload(agent, 'gh pr create --fill')));
    expect(reason).toMatch(/^ci-brake WAIT \(open-pr\): concurrency\.slots_full — /);
    expect(reason).toContain('Nothing is broken.');
  });

  it('pause: the default branch failed', () => {
    const s = scenario();
    s.facts.health!.workflows[0]!.runs[0]!.conclusion = 'failure';
    const reason = reasonOf(hook(agent, files(s), payload(agent, 'gh pr merge 12')));
    expect(reason).toMatch(/^ci-brake PAUSE \(merge\): main\.failed — /);
    expect(reason).toContain("Stop. Don't work around this");
    expect(reason).toContain('CI_BRAKE_INTENT=recover');
  });

  it('recover: a declared fix for the red default branch proceeds', () => {
    const s = scenario();
    s.facts.health!.workflows[0]!.runs[0]!.conclusion = 'failure';
    const o = hook(agent, files(s), payload(agent, 'CI_BRAKE_INTENT=recover gh pr merge 12'));
    expect(o).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  it('pause: an expired exception no longer covers the failure', () => {
    const s = scenario();
    s.facts.health!.workflows[0]!.runs[0]!.conclusion = 'failure';
    s.config.exceptions = [
      {
        id: 'flaky-main',
        approvedBy: 'owner',
        approvedOn: addDays(new Date().toISOString().slice(0, 10), -5),
        reason: 'known flaky test',
        expires: addDays(new Date().toISOString().slice(0, 10), -1),
        overrides: ['main.failed'],
      },
    ];
    const reason = reasonOf(hook(agent, files(s), payload(agent, 'gh pr merge 12')));
    expect(reason).toContain('main.failed');
    expect(reason).toContain('Note — exception.expired');
  });

  it('pause: stale facts', () => {
    const s = scenario();
    s.facts.collectedAt = new Date(Date.now() - 2 * 3600_000).toISOString();
    const reason = reasonOf(hook(agent, files(s), payload(agent, 'git push')));
    expect(reason).toContain('facts.stale');
    expect(reason).toContain('ci-brake facts --out');
  });

  it('pause: no configured estimate for the intent', () => {
    const s = scenario();
    delete s.config.estimates!.merge;
    const reason = reasonOf(hook(agent, files(s), payload(agent, 'gh pr merge 12')));
    expect(reason).toContain('estimate.missing');
    expect(reason).toContain('"estimates": { "merge": <minutes> }');
  });

  it('pause: a missing policy file', () => {
    const reason = reasonOf(hook(agent, ['--config', join(work, 'missing.json')], payload(agent, 'git push')));
    expect(reason).toMatch(/^ci-brake PAUSE \(push\): config\.invalid — /);
  });

  it('pause: malformed hook input', () => {
    expect(reasonOf(hook(agent, [], 'not json'))).toContain('could not read the hook input');
  });

  it('CI_BRAKE_SIMULATE=pause blocks an otherwise allowed command', () => {
    const reason = reasonOf(hook(agent, files(scenario()), payload(agent, 'gh pr merge 1'), { CI_BRAKE_SIMULATE: 'pause' }));
    expect(reason).toContain('simulated by CI_BRAKE_SIMULATE=pause');
  });

  it('an unknown agent argument still denies with exit 2', () => {
    expect(hook('cursor', [], payload(agent, 'git push')).code).toBe(2);
  });

  it.skipIf(process.platform === 'win32')('doctor self-test passes against the real adapter', async () => {
    // A `ci-brake` executable, as npm installs it, running the built CLI.
    const wrapper = join(work, `bin-${agent}`, 'ci-brake');
    mkdirSync(join(work, `bin-${agent}`), { recursive: true });
    writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(dist, 'cli', 'bin.js'))} "$@"\n`);
    chmodSync(wrapper, 0o755);
    const r = await selfTestHook(agent as 'claude-code' | 'codex', `"${wrapper}" hook ${agent} ${files(scenario()).map((a) => `"${a}"`).join(' ')}`, work);
    expect(r).toMatchObject({ pass: true, exitCode: 2, denyJson: true, stderrNonEmpty: true });
  });
});

/**
 * `--timeout-ms` bounds the whole hook run, subprocesses included: git and
 * `gh auth token` that never answer must not hold the decision past the limit.
 */
describe.skipIf(process.platform === 'win32').each(['claude-code', 'codex'])('hook time limit with hanging git and gh (%s)', (agent) => {
  const slow = join(work, `slowbin-${agent}`);
  beforeAll(() => {
    mkdirSync(slow, { recursive: true });
    for (const name of ['git', 'gh']) {
      writeFileSync(join(slow, name), '#!/bin/sh\nsleep 30\n');
      chmodSync(join(slow, name), 0o755);
    }
  });

  function timed(args: string[]): { ms: number; code: number | null; stdout: string; stderr: string } {
    const env: NodeJS.ProcessEnv = { PATH: `${slow}${delimiter}${process.env.PATH ?? ''}`, HOME: process.env.HOME ?? work };
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [bin, agent, ...args, '--timeout-ms', '1000'], {
      input: payload(agent, 'gh pr merge 1'),
      encoding: 'utf8',
      env,
      cwd: work,
      timeout: 40_000,
    });
    return { ms: Date.now() - t0, code: r.status, stdout: r.stdout, stderr: r.stderr };
  }

  it('policy from the default branch, no token in the environment (gh hangs)', () => {
    const o = timed(['--config-from', 'default-branch', '--repository', 'example-org/example-app']);
    const { ms } = o;
    expect(reasonOf(o)).toContain('hook.timeout');
    expect(ms).toBeLessThanOrEqual(2000);
  }, 45_000);

  it('working-tree policy, facts collected live (gh hangs)', () => {
    const [, config] = files(scenario());
    const o = timed(['--config', config!]);
    const { ms } = o;
    expect(reasonOf(o)).toContain('hook.timeout');
    expect(ms).toBeLessThanOrEqual(2000);
  }, 45_000);

  it('a relative facts file resolves against the hook process cwd and runs no subprocess', () => {
    const [, config, , facts] = files(scenario());
    const o = timed(['--config', config!, '--facts', facts!.slice(work.length + 1)]);
    expect({ code: o.code, stdout: o.stdout }).toEqual({ code: 0, stdout: '' });
    expect(o.ms).toBeLessThanOrEqual(2000);
  }, 45_000);
});
