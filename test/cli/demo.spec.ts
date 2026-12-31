import { describe, expect, it } from 'vitest';

import { DEMO_NAMES, demos } from '../../src/demo/scenarios.js';
import { validateConfig } from '../../src/config.js';
import { validateFacts } from '../../src/facts.js';
import type { Report } from '../../src/types.js';
import { terminalWidth } from '../../src/cli/render.js';
import { cli } from './helpers.js';

const cwd = '/nonexistent-demo-cwd';

const EXPECTED: Record<string, { decision?: string; code: number; reason?: string; notice?: string }> = {
  normal: { decision: 'proceed', code: 0 },
  budget: { decision: 'pause', code: 20, reason: 'budget.estimate_exceeds_allocation' },
  slots: { decision: 'wait', code: 10, reason: 'concurrency.slots_full' },
  'main-failing': { decision: 'pause', code: 20, reason: 'main.failed' },
  recovery: { decision: 'proceed', code: 0 },
  stale: { decision: 'pause', code: 20, reason: 'accounting.stale' },
  'expired-exception': { decision: 'pause', code: 20, reason: 'main.failed', notice: 'exception.expired' },
  hook: { code: 2 },
};

describe('demo', () => {
  it('every scenario uses valid synthetic policy and facts', () => {
    for (const d of demos()) {
      expect(validateConfig(d.config).ok, d.name).toBe(true);
      expect(validateFacts(JSON.parse(JSON.stringify(d.facts))).ok, d.name).toBe(true);
      expect(d.config.github.repository).toBe('example-org/example-app');
    }
    expect(Object.keys(EXPECTED).sort()).toEqual([...DEMO_NAMES].sort());
  });

  it.each(Object.entries(EXPECTED).filter(([n]) => n !== 'hook'))('%s reaches its decision and exit code', async (name, e) => {
    const o = await cli(['demo', name, '--json'], { cwd, env: {} });
    expect(o.code).toBe(e.code);
    const body = JSON.parse(o.stdout) as { decision: string; ok: boolean; reports: Report[] };
    expect(body.ok).toBe(true);
    expect(body.decision).toBe(e.decision);
    const reasons = body.reports.flatMap((r) => r.reasons.map((f) => f.code));
    if (e.reason) expect(reasons).toContain(e.reason);
    else expect(reasons).toEqual([]);
    if (e.notice) expect(body.reports[0]!.notices.map((f) => f.code)).toContain(e.notice);
    if (name === 'expired-exception') expect(body.reports[0]!.overridden).toEqual([]);
    if (name === 'main-failing') expect(body.reports.map((r) => r.intent)).toEqual(['merge', 'ready-pr']);

    const human = await cli(['demo', name], { cwd, env: {} });
    expect(human.code).toBe(e.code);
    expect(human.stdout).toContain(`=== ${name}:`);
    expect(human.stdout).toContain(`(exit ${e.code})`);
  });

  it('hook: deny JSON, non-empty stderr, exit 2', async () => {
    const o = await cli(['demo', 'hook', '--json'], { cwd, env: {} });
    expect(o.code).toBe(2);
    const body = JSON.parse(o.stdout) as { ok: boolean; hook: { stdout: any; stderr: string; exitCode: number; stdin: any } };
    expect(body.ok).toBe(true);
    expect(body.hook.exitCode).toBe(2);
    expect(body.hook.stdin.tool_input.command).toBe('gh pr merge 42 --squash');
    expect(body.hook.stdout.hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
    expect(body.hook.stdout.hookSpecificOutput.permissionDecisionReason).toContain('main.failed');
    expect(body.hook.stderr.trim().length).toBeGreaterThan(0);
    expect(body.hook.stderr).toBe(`${body.hook.stdout.hookSpecificOutput.permissionDecisionReason}\n`);

    const human = await cli(['demo', 'hook'], { cwd, env: {} });
    expect(human.code).toBe(2);
    expect(human.stdout).toContain('stdout (deny JSON; --json shows it in full):');
    expect(human.stdout).toContain('exit code: 2');
  });

  it('no scenario lists them; all runs each with a heading and explanation', async () => {
    const list = await cli(['demo'], { cwd, env: {} });
    expect(list.code).toBe(0);
    for (const n of DEMO_NAMES) expect(list.stdout).toContain(`  ${n}`);
    const all = await cli(['demo', 'all'], { cwd, env: {} });
    expect(all.code).toBe(0);
    // Headings and explanations are wrapped to the terminal: compare with whitespace collapsed.
    const flat = all.stdout.replace(/\s+/g, ' ');
    for (const d of demos()) {
      expect(flat).toContain(`=== ${d.name}: ${d.title} === ${d.explanation} `);
    }
    const json = await cli(['demo', 'all', '--json'], { cwd, env: {} });
    const body = JSON.parse(json.stdout) as { ok: boolean; scenarios: unknown[] };
    expect(body.ok).toBe(true);
    expect(body.scenarios).toHaveLength(DEMO_NAMES.length);
  });

  it('is deterministic and needs nothing from the environment', async () => {
    const a = await cli(['demo', 'all'], { cwd, env: {}, now: '2030-01-01T00:00:00Z' });
    const b = await cli(['demo', 'all'], { cwd: '/elsewhere', env: { GH_TOKEN: 'synthetic-unused' }, now: '2040-06-01T00:00:00Z' });
    expect(a.stdout).toBe(b.stdout);
    expect(a.stdout).not.toMatch(/\u001b\[/);
  });

  it('demo reports say they are demos, in text and JSON', async () => {
    const text = await cli(['demo', 'normal'], { cwd, env: {} });
    expect(text.stdout).toContain('DEMO: not a live decision');
    const json = JSON.parse((await cli(['demo', 'budget', '--json'], { cwd, env: {} })).stdout) as { reports?: Array<{ evaluation?: unknown }> };
    expect(JSON.stringify(json)).toContain('"evaluation":{"mode":"demo"}');
    expect(JSON.stringify(json)).not.toContain('"mode":"live"');
  });

  it.each([
    [{}, 78],
    [{ COLUMNS: '60' }, 60],
    [{ COLUMNS: '40' }, 60],
    [{ COLUMNS: '120' }, 120],
    [{ COLUMNS: 'wide' }, 78],
  ])('fits the terminal width (%j: %i columns), the hook payload lines included', async (env, width) => {
    expect(terminalWidth(env)).toBe(width);
    for (const argv of [['demo'], ['demo', 'all']]) {
      const o = await cli(argv, { cwd, env });
      for (const line of o.stdout.split('\n')) expect([...line].length, line).toBeLessThanOrEqual(width);
    }
  });

  it('an unknown scenario is a usage error', async () => {
    const o = await cli(['demo', 'everything'], { cwd, env: {} });
    expect(o.code).toBe(64);
    expect(o.stderr).toContain('unknown demo scenario');
  });
});
