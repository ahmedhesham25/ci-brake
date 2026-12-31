/**
 * The built bin entry: shebang, ESM, process exit codes. Runs against
 * dist/ from `npm run build`; skipped (and says so) when dist is absent.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const BIN = fileURLToPath(new URL('../../dist/cli/bin.js', import.meta.url));
const built = existsSync(BIN);

describe.skipIf(!built)('dist/cli/bin.js (built)', () => {
  // Direct execution proves the shebang; Windows has no shebangs, so it goes through node there.
  const direct = process.platform !== 'win32';
  const spawn = (args: string[], opts: { env: NodeJS.ProcessEnv; timeout: number; cwd?: string; input?: string }) =>
    direct
      ? spawnSync(BIN, args, { ...opts, encoding: 'utf8' })
      : spawnSync(process.execPath, [BIN, ...args], { ...opts, encoding: 'utf8' });
  const run = (args: string[]) =>
    spawn(args, { env: { PATH: process.env.PATH ?? '' }, timeout: 30_000 });

  it('starts with a shebang and runs directly', () => {
    expect(readFileSync(BIN, 'utf8').startsWith('#!/usr/bin/env node\n')).toBe(true);
    const r = run(['--version']);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^\d+\.\d+\.\d+\n$/);
  });

  it('demo normal proceeds (exit 0); demo budget pauses (exit 20); demo hook denies (exit 2)', () => {
    const normal = run(['demo', 'normal']);
    expect(normal.status).toBe(0);
    expect(normal.stdout).toContain('PROCEED  open-pr');
    expect(run(['demo', 'budget']).status).toBe(20);
    const hook = run(['demo', 'hook', '--json']);
    expect(hook.status).toBe(2);
    expect(JSON.parse(hook.stdout).hook.exitCode).toBe(2);
  });

  it('hook reads the real stdin and exits only after output drains', () => {
    const r = spawn(['hook', 'claude-code'], {
      cwd: '/',
      env: { PATH: process.env.PATH ?? '' },
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'gh pr merge 1' }, cwd: '/' }),
      timeout: 30_000,
    });
    expect(r.status).toBe(2);
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(r.stderr.length).toBeGreaterThan(0);
  });

  const HOOK_BIN = fileURLToPath(new URL('../../dist/hooks/bin.js', import.meta.url));
  const MAIN = fileURLToPath(new URL('../../dist/cli/main.js', import.meta.url));
  const merge = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'gh pr merge 1' } });

  it('bin.js runs whatever path or wrapper loads it (symlink, import from another module)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-brake-bin-'));
    try {
      const link = join(dir, 'ci-brake');
      symlinkSync(BIN, link);
      const wrapper = join(dir, 'wrapper.mjs');
      writeFileSync(wrapper, `import ${JSON.stringify(new URL('../../dist/cli/bin.js', import.meta.url).href)};\n`);
      for (const argv of [[link, 'hook', 'claude-code'], [wrapper, 'hook', 'claude-code']]) {
        const r = spawnSync(process.execPath, argv, { cwd: '/', env: { PATH: process.env.PATH ?? '' }, input: merge, encoding: 'utf8', timeout: 30_000 });
        expect(r.status, argv[0]).toBe(2);
        expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('main.js is a library module: importing it prints nothing and does not exit', () => {
    const r = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `const m = await import(${JSON.stringify(MAIN)}); console.log(typeof m.main); setTimeout(() => console.log('alive'), 50);`],
      { env: { PATH: process.env.PATH ?? '' }, encoding: 'utf8', timeout: 30_000 },
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('function\nalive\n');
  });

  it('a hook payload over 1 MiB is denied as hook.input_invalid by both entries, without hanging', () => {
    const huge = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `gh pr merge 1 ${'x'.repeat(3 * 1024 * 1024)}` } });
    for (const argv of [[BIN, 'hook', 'claude-code'], [HOOK_BIN, 'claude-code']]) {
      const t0 = Date.now();
      const r = spawnSync(process.execPath, argv, { cwd: '/', env: { PATH: process.env.PATH ?? '' }, input: huge, encoding: 'utf8', timeout: 30_000 });
      expect(r.status, argv[0]).toBe(2);
      expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason).toContain('hook.input_invalid');
      expect(Date.now() - t0).toBeLessThan(10_000);
    }
  });

  it('an unknown command exits 64', () => {
    expect(run(['nope']).status).toBe(64);
  });
});

it.runIf(!built)('dist/cli/bin.js is absent: run `npm run build` to enable the spawn tests', () => {
  expect(built).toBe(false);
});
