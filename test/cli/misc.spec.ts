/** Help, version, renderer hints and colour, the hook, attribute and validate commands, and the argument parser. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseArgs, parseNonNegative } from '../../src/cli/args.js';
import { COMMAND_HELP } from '../../src/cli/help.js';
import { HINTS } from '../../src/cli/hints.js';
import { renderReport, useColor } from '../../src/cli/render.js';
import { REASON_CODES } from '../../src/codes.js';
import { GitHubFailure } from '../../src/github/http.js';
import { UsageError } from '../../src/run.js';
import type { ReasonCode } from '../../src/types.js';
import { VERSION } from '../../src/version.js';
import { makeReport } from '../helpers/reports.js';
import { cli, workdir, type Workdir } from './helpers.js';

const cwd = '/nonexistent-cwd';
let w: Workdir | undefined;
afterEach(() => {
  w?.cleanup();
  w = undefined;
});

describe('help and version', () => {
  it('--help and help list every command; exit 0', async () => {
    for (const argv of [['--help'], ['-h'], ['help']]) {
      const o = await cli(argv, { cwd });
      expect(o.code).toBe(0);
      for (const c of ['check', 'status', 'replay', 'facts', 'init', 'validate', 'doctor', 'attribute', 'demo', 'hook']) {
        expect(o.stdout).toMatch(new RegExp(`^  ${c} `, 'm'));
      }
      expect(o.stdout).toContain('advisory');
      expect(o.stdout).toContain('not a security boundary');
    }
  });

  it('per-command --help', async () => {
    for (const c of Object.keys(COMMAND_HELP).filter((k) => k !== 'hook')) {
      const o = await cli([c, '--help'], { cwd });
      expect(o.code, c).toBe(0);
      expect(o.stdout).toBe(COMMAND_HELP[c]);
      expect(o.stdout.startsWith(`usage: ci-brake ${c}`)).toBe(true);
      expect((await cli(['help', c], { cwd })).stdout).toBe(COMMAND_HELP[c]);
    }
    expect((await cli(['check', '-h'], { cwd })).stdout).toBe(COMMAND_HELP.check);
  });

  it('help lines fit a narrow terminal', () => {
    for (const text of Object.values(COMMAND_HELP)) {
      for (const line of text.split('\n')) expect(line.length, line).toBeLessThanOrEqual(80);
    }
  });

  it('--version prints the version', async () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '../../package.json'), 'utf8')) as { version: string };
    const o = await cli(['--version'], { cwd });
    expect(o).toEqual({ code: 0, stdout: `${VERSION}\n`, stderr: '' });
    expect(VERSION).toBe(pkg.version);
  });

  it('no command, an unknown command or a top-level unknown flag: 64 with a short usage line', async () => {
    for (const argv of [[], ['deploy'], ['--frobnicate'], ['help', 'deploy'], ['--version', 'x']]) {
      const o = await cli(argv, { cwd });
      expect(o.code, argv.join(' ')).toBe(64);
      expect(o.stdout).toBe('');
      expect(o.stderr).toMatch(/usage: ci-brake <command> \[options\]/);
    }
  });

  it('prototype names are not commands, topics or flags: 64', async () => {
    for (const argv of [
      ['__proto__'],
      ['constructor'],
      ['toString'],
      ['help', '__proto__'],
      ['help', 'toString'],
      ['help', 'constructor'],
      ['help', 'check', 'facts'],
      ['check', '--constructor', 'x'],
      ['check', '--__proto__', 'x'],
      ['check', '--toString'],
      ['facts', '--hasOwnProperty'],
    ]) {
      const o = await cli(argv, { cwd });
      expect(o.code, argv.join(' ')).toBe(64);
      expect(o.stdout, argv.join(' ')).toBe('');
    }
  });

  it('--help alone is 0; --help with other arguments is 64', async () => {
    expect((await cli(['check', '--help'], { cwd })).code).toBe(0);
    expect((await cli(['replay', '--help'], { cwd })).code).toBe(0);
    for (const argv of [
      ['check', '--intent', 'merge', '--help'],
      ['replay', 'x.json', '--help'],
      ['facts', '-h', '--out', 'f.json'],
    ]) {
      const o = await cli(argv, { cwd });
      expect(o.code, argv.join(' ')).toBe(64);
      expect(o.stderr).toContain('--help cannot be combined');
    }
  });
});

describe('renderer', () => {
  it('estimate.missing for a bad PR count hints at --prs, not only the estimate', () => {
    const prs = { code: 'estimate.missing' as const, severity: 'pause' as const, message: 'The supplied PR count (prsInFlight) is not a whole number ≥ 0.', data: { field: 'prsInFlight', supplied: '-1' } };
    const est = { code: 'estimate.missing' as const, severity: 'pause' as const, message: 'No estimate was supplied or configured for merge.', data: { intent: 'merge' } };
    const text = renderReport(makeReport('merge', 'pause', [prs]), { color: false }).replace(/\s+/g, ' ');
    expect(text).toContain('To clear: Pass --prs as a whole number ≥ 0');
    const other = renderReport(makeReport('merge', 'pause', [est]), { color: false }).replace(/\s+/g, ' ');
    expect(other).toContain('a valid estimate or PR count');
  });

  it('facts dated ahead of the clock are "from the future", not a negative age', () => {
    const r = { ...makeReport('merge', 'pause'), facts: { collectedAt: '2027-03-21T12:10:00.000Z', ageSeconds: -600, sha256: 'a'.repeat(64) } };
    const text = renderReport(r, { color: false });
    expect(text).toContain('Facts: collected 2027-03-21T12:10:00.000Z, 600 s from the future');
    expect(text).not.toContain('-600');
  });

  it('every ReasonCode has a non-empty hint', () => {
    for (const code of Object.keys(REASON_CODES) as ReasonCode[]) {
      expect(HINTS[code]?.trim().length ?? 0, code).toBeGreaterThan(10);
    }
    expect(Object.keys(HINTS).sort()).toEqual(Object.keys(REASON_CODES).sort());
  });

  it('shows the decision in words, each reason with code, summary and hint, and the expiry', () => {
    const r = makeReport('merge', 'pause', [{ code: 'main.failed', severity: 'pause', message: 'CI on main failed: ci.yml.' }]);
    r.notices = [{ code: 'exception.expired', severity: 'notice', message: 'Owner exception x expired.' }];
    r.overridden = [{ code: 'runaway.daily', severity: 'pause', message: 'Today is high.', exceptionId: 'exc-1' }];
    const text = renderReport(r, { color: false });
    expect(text).toMatch(/^PAUSE {2}merge\n/);
    expect(text).toContain('main.failed — CI on the default branch tip did not succeed.');
    expect(text).toContain('CI on main failed: ci.yml.');
    expect(text.replace(/\s+/g, ' ')).toContain(`To clear: ${HINTS['main.failed']}`);
    expect(text).toContain('valid until 2026-12-31T10:05:00.000Z');
    expect(text).toContain('exception.expired — Owner exception x expired.');
    expect(text).toContain('runaway.daily — overridden by exc-1');
    for (const line of text.split('\n')) expect(line.length, line).toBeLessThanOrEqual(80);
  });

  it('colour only on a TTY without NO_COLOR', async () => {
    expect(useColor(true, {})).toBe(true);
    expect(useColor(true, { NO_COLOR: '' })).toBe(false);
    expect(useColor(false, {})).toBe(false);
    expect(useColor(undefined, {})).toBe(false);
    const tty = await cli(['demo', 'budget'], { cwd, isTTY: true });
    expect(tty.stdout).toContain('\u001b[1;31mPAUSE\u001b[0m');
    const noColor = await cli(['demo', 'budget'], { cwd, isTTY: true, env: { NO_COLOR: '1' } });
    expect(noColor.stdout).not.toMatch(/\u001b\[/);
    const json = await cli(['demo', 'budget', '--json'], { cwd, isTTY: true });
    expect(json.stdout).not.toMatch(/\u001b\[/);
  });
});

describe('hook', () => {
  const payload = (command: string) =>
    JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: '/work/example-app' });

  it('a command that is not a CI action: exit 0, no output', async () => {
    const o = await cli(['hook', 'claude-code'], { cwd, stdin: payload('npm test') });
    expect(o).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  it('a CI action with no policy denies (exit 2, deny JSON, stderr)', async () => {
    const o = await cli(['hook', 'codex'], { cwd, stdin: payload('gh pr merge 3') });
    expect(o.code).toBe(2);
    expect(JSON.parse(o.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(o.stderr).toContain('config.invalid');
  });

  it('an unknown agent or missing stdin still answers in the deny format, never 64', async () => {
    const unknown = await cli(['hook', 'cursor'], { cwd, stdin: payload('gh pr merge 3') });
    expect(unknown.code).toBe(2);
    expect(JSON.parse(unknown.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(unknown.stderr).toMatch(/^ci-brake PAUSE \(unknown\): hook\.usage — unknown agent "cursor"/);
    const none = await cli(['hook', 'claude-code'], { cwd });
    expect(none.code).toBe(2);
    expect(none.stderr).toMatch(/^ci-brake PAUSE \(unknown\): hook\.input_invalid — /);
  });

  it('hook --help and -h deny with exit 2, like bin.js (help is `ci-brake help hook`)', async () => {
    for (const flag of ['--help', '-h']) {
      const o = await cli(['hook', flag], { cwd, stdin: payload('gh pr merge 3') });
      expect(o.code).toBe(2);
      expect(JSON.parse(o.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
    }
    expect((await cli(['help', 'hook'], { cwd })).stdout).toBe(COMMAND_HELP.hook);
  });

  it('caps hook stdin at 1 MiB: a larger payload is denied as hook.input_invalid', async () => {
    const { Readable } = await import('node:stream');
    const { readStdinCapped, StdinTooLarge } = await import('../../src/hooks/stdin.js');
    const huge = payload(`gh pr merge 3 ${'x'.repeat(2 * 1024 * 1024)}`);
    let pulled = 0;
    const stream = Readable.from((function* () {
      for (let i = 0; i < huge.length; i += 64 * 1024) {
        pulled += 1;
        yield Buffer.from(huge.slice(i, i + 64 * 1024));
      }
    })());
    await expect(readStdinCapped(stream)).rejects.toBeInstanceOf(StdinTooLarge);
    expect(pulled).toBeLessThan(huge.length / (64 * 1024)); // it stopped reading
    const o = await cli(['hook', 'claude-code'], {
      cwd,
      stdin: () => readStdinCapped(Readable.from([Buffer.from(huge)])),
    });
    expect(o.code).toBe(2);
    expect(JSON.parse(o.stdout).hookSpecificOutput.permissionDecisionReason).toContain('hook.input_invalid');
  });
});

describe('attribute', () => {
  it('prints approximate minutes; a GitHub failure is 69', async () => {
    w = workdir();
    const attribute = vi.fn(async (_config: unknown, _opts: { hours: number }) => ({
      approximate: true as const,
      windowHours: 6,
      runs: 3,
      minutesByWorkflow: { CI: 30, Lint: 4 },
      minutesByPullRequest: { '#12': 20, 'push:main': 14 },
      truncated: false,
      unreadRuns: 0,
    }));
    const o = await cli(['attribute', '--config', w.configPath, '--hours', '6'], { cwd: w.dir, deps: { attribute } });
    expect(o.code).toBe(0);
    expect(attribute.mock.calls[0]![1]).toMatchObject({ hours: 6 });
    expect(o.stdout).toMatch(/^ {2}CI +30 min$/m);
    expect(o.stdout).toContain('Informational only');
    const json = await cli(['attribute', '--config', w.configPath, '--json'], { cwd: w.dir, deps: { attribute } });
    expect(JSON.parse(json.stdout).runs).toBe(3);

    const failing = vi.fn(async () => {
      throw new GitHubFailure('auth', 'Listing runs needs "Actions: read".', 403);
    });
    const f = await cli(['attribute', '--config', w.configPath], { cwd: w.dir, deps: { attribute: failing } });
    expect(f.code).toBe(69);
    expect(f.stderr).toContain('Actions: read');
    expect((await cli(['attribute', '--config', w.configPath, '--hours', '0'], { cwd: w.dir, deps: { attribute } })).code).toBe(64);
  });
});

describe('validate', () => {
  it('0 with the location; 78 listing every error with its path', async () => {
    w = workdir();
    const ok = await cli(['validate', '--config', w.configPath], { cwd: w.dir });
    expect(ok.code).toBe(0);
    expect(ok.stdout.startsWith(`valid: ${w.configPath}\n`)).toBe(true);
    const bad = w.write('bad.json', { version: 1, github: { repository: 'nope' }, budget: { unit: 'usd' }, extra: 1 });
    const o = await cli(['validate', '--config', bad, '--json'], { cwd: w.dir });
    expect(o.code).toBe(78);
    const body = JSON.parse(o.stdout) as { ok: boolean; errors: string[] };
    expect(body.ok).toBe(false);
    expect(body.errors).toEqual(expect.arrayContaining(['extra: unknown key', 'github.repository: must be owner/name']));
  });
  it('warns (exit 0) about values only the shipped examples use', async () => {
    w = workdir((sc) => {
      sc.config.exceptions = [
        { id: 'a', approvedBy: 'example-owner', approvedOn: '2027-03-01', reason: 'r', expires: '2027-03-31', overrides: ['budget.early_pause'] },
        { id: 'b', approvedBy: 'someone', approvedOn: '2027-03-01', reason: 'Example: lift it', expires: '2027-03-31', overrides: ['budget.early_pause'] },
      ] as never;
    });
    const o = await cli(['validate', '--config', w.configPath], { cwd: w.dir });
    expect(o.code).toBe(0);
    expect(o.stdout).toContain('warning: github.repository is "example-org/example-app", the example\'s name');
    expect(o.stdout).toContain('exceptions[0].approvedBy is "example-owner"');
    expect(o.stdout).toContain('exceptions[1].reason says it is an example');
    const json = JSON.parse((await cli(['validate', '--config', w.configPath, '--json'], { cwd: w.dir })).stdout) as { warnings: string[] };
    expect(json.warnings.filter((x) => x.includes('example'))).toHaveLength(3);
    w.cleanup();
    w = workdir((sc) => {
      sc.config.github.repository = 'acme/app';
      sc.facts.repository = 'acme/app';
    });
    expect((await cli(['validate', '--config', w.configPath], { cwd: w.dir })).stdout).toBe(`valid: ${w.configPath}\n`);
  });
});

describe('parseArgs', () => {
  const specs = { n: { kind: 'decimal' as const }, i: { kind: 'integer' as const }, s: { kind: 'string' as const }, b: { kind: 'bool' as const, short: 'x' } };

  it('numbers: missing is null, 0 is 0', () => {
    expect(parseArgs(['--n', '0'], specs).flags.get('n')).toBe(0);
    expect(parseArgs(['--n', ''], specs).flags.get('n')).toBeNull();
    expect(parseArgs(['--n', ' \t'], specs).flags.get('n')).toBeNull();
    expect(parseArgs(['--n'], specs).flags.get('n')).toBeNull();
    const p = parseArgs(['--n', '-x'], specs);
    expect(p.flags.get('n')).toBeNull();
    expect(p.flags.get('b')).toBe(true);
    expect(parseArgs([], specs).flags.has('n')).toBe(false);
  });

  it.each(['-1', '1e3', '0x10', 'Infinity', 'NaN', '1,5', '1.2.3', 'abc', '+1'])('rejects %s', (v) => {
    expect(() => parseArgs(['--n', v], specs)).toThrow(UsageError);
  });

  it('an inline value must be a number; only the space-separated form skips a flag-like token; "--n --" is 64', () => {
    for (const argv of [['--n=-x'], ['--n=--prs'], ['--n=-5'], ['--n=abc'], ['--n', '--'], ['--n', '--', 'x']]) {
      expect(() => parseArgs(argv, specs), argv.join(' ')).toThrow(UsageError);
    }
    expect(parseArgs(['--n', '--b'], specs).flags.get('n')).toBeNull();
    expect(parseArgs(['--n='], specs).flags.get('n')).toBeNull();
    expect(parseArgs(['--n=2'], specs).flags.get('n')).toBe(2);
  });

  it('accepts decimals and rejects fractions for integers', () => {
    expect(parseNonNegative('--n', '2.50')).toBe(2.5);
    expect(parseNonNegative('--n', '.5')).toBe(0.5);
    expect(parseNonNegative('--n', '3.')).toBe(3);
    expect(() => parseNonNegative('--i', '1.5', true)).toThrow(UsageError);
  });

  it('strings need a value; unknown flags, repeats and values on booleans are errors', () => {
    expect(() => parseArgs(['--s'], specs)).toThrow('needs a value');
    expect(() => parseArgs(['--s', '--b'], specs)).toThrow('needs a value');
    expect(() => parseArgs(['--nope'], specs)).toThrow('unknown option');
    expect(() => parseArgs(['-q'], specs)).toThrow('unknown option');
    expect(() => parseArgs(['--s', 'a', '--s', 'b'], specs)).toThrow('twice');
    expect(() => parseArgs(['--b=1'], specs)).toThrow('takes no value');
    expect(parseArgs(['--', '--n'], specs).positionals).toEqual(['--n']);
  });
});
