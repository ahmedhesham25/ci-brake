import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { NOW, scenario, type Scenario } from '../../test/fixtures/policy.js';
import { finding, makeReport } from '../../test/helpers/reports.js';
import { HOOK_CODES } from '../codes.js';
import { ConfigError } from '../config.js';
import { FactsError } from '../run.js';
import type { Config, EvaluateInput, Facts, HookCode, Report } from '../types.js';
import { runHook, type HookAgent, type HookDeps } from './index.js';
import { MAX_REASON_BYTES } from './protocol.js';

const FIXTURES = fileURLToPath(new URL('../../test/fixtures/hooks/', import.meta.url));
const AGENTS: HookAgent[] = ['claude-code', 'codex'];

function payload(agent: HookAgent, command: unknown, patch: Record<string, unknown> = {}): string {
  const file = agent === 'claude-code' ? 'claude-code-pretooluse-bash.json' : 'codex-pretooluse-bash.json';
  const base = JSON.parse(readFileSync(FIXTURES + file, 'utf8')) as Record<string, unknown>;
  const toolInput = { ...(base.tool_input as Record<string, unknown>), command };
  return JSON.stringify({ ...base, tool_input: toolInput, ...patch });
}

interface Outcome {
  code: number;
  stdout: string;
  stderr: string;
}

async function run(agent: HookAgent, stdin: string, deps: Partial<HookDeps> = {}, argv: string[] = []): Promise<Outcome> {
  let stdout = '';
  let stderr = '';
  const code = await runHook(agent, argv, { stdin, stdout: (s) => (stdout += s), stderr: (s) => (stderr += s) }, {
    env: {},
    processCwd: () => '/work/demo',
    run: { git: async () => '/work/demo' },
    ...deps,
  });
  // Protocol invariants for every outcome.
  expect([0, 2]).toContain(code);
  expect(stdout).not.toMatch(/"(allow|ask|defer)"|updatedInput|"continue"/);
  if (code === 0) expect(stdout).toBe('');
  return { code, stdout, stderr };
}

function denied(o: Outcome, agent: HookAgent): { reason: string; systemMessage?: string } {
  expect(o.code).toBe(2);
  const body = JSON.parse(o.stdout) as Record<string, unknown>;
  const hso = body.hookSpecificOutput as Record<string, unknown>;
  expect(Object.keys(hso).sort()).toEqual(['hookEventName', 'permissionDecision', 'permissionDecisionReason']);
  expect(hso.hookEventName).toBe('PreToolUse');
  expect(hso.permissionDecision).toBe('deny');
  const reason = hso.permissionDecisionReason as string;
  expect(reason.length).toBeGreaterThan(0);
  expect(o.stderr).toBe(`${reason}\n`); // Codex reads stderr; it must be non-empty
  if (agent === 'claude-code') expect(Object.keys(body).sort()).toEqual(['hookSpecificOutput', 'systemMessage']);
  else expect(Object.keys(body)).toEqual(['hookSpecificOutput']);
  return { reason, ...(typeof body.systemMessage === 'string' ? { systemMessage: body.systemMessage } : {}) };
}

type Evaluate = HookDeps['evaluateIntents'];

function evaluating(...reports: Report[]) {
  return vi.fn<Evaluate>(async () => reports);
}

describe.each(AGENTS)('runHook(%s)', (agent) => {
  it('stays silent and loads nothing for a command that is not a CI action', async () => {
    const evaluateIntents = vi.fn();
    const git = vi.fn(async () => '/work/demo');
    const o = await run(agent, payload(agent, 'npm test && git status'), { evaluateIntents, run: { git } });
    expect(o).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(evaluateIntents).not.toHaveBeenCalled();
    expect(git).not.toHaveBeenCalled();
  });

  it('proceed: exit 0, empty stdout (never "allow")', async () => {
    const evaluateIntents = evaluating(makeReport('merge', 'proceed'));
    const o = await run(agent, payload(agent, 'gh pr merge 12 --squash'), { evaluateIntents });
    expect(o).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(evaluateIntents).toHaveBeenCalledTimes(1);
    expect(evaluateIntents.mock.calls[0]![0]).toMatchObject({ root: '/work/demo', intents: ['merge'] });
  });

  it('wait: the exact deny bytes, exit 2', async () => {
    const r = makeReport('open-pr', 'wait', [finding('concurrency.slots_full', 'wait', '2 of 2 ready-PR slots are taken (#4, #7).')]);
    const o = await run(agent, payload(agent, 'gh pr create --fill'), { evaluateIntents: evaluating(r) });
    const reason = [
      'ci-brake WAIT (open-pr): concurrency.slots_full — 2 of 2 ready-PR slots are taken (#4, #7).',
      "Nothing is broken. Don't retry in a loop; continue local work or end your turn and retry later.",
      'Decided 2026-12-31T10:00:00.000Z; valid until 2026-12-31T10:05:00.000Z.',
    ].join('\n');
    const expected: Record<string, unknown> = {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
    };
    if (agent === 'claude-code') expected.systemMessage = 'ci-brake wait: blocked open-pr (concurrency.slots_full)';
    expect(o.stdout).toBe(JSON.stringify(expected));
    expect(o.stderr).toBe(`${reason}\n`);
    expect(o.code).toBe(2);
  });

  it('pause: stop wording and per-code hints', async () => {
    const r = makeReport('merge', 'pause', [
      finding('main.failed', 'pause', 'CI on main@abc1234 failed (ci.yml).'),
      finding('estimate.missing', 'pause', 'No estimate for merge.'),
      finding('auth.insufficient', 'pause', 'The billing token cannot read usage.'),
    ]);
    const { reason, systemMessage } = denied(await run(agent, payload(agent, 'gh pr merge 12'), { evaluateIntents: evaluating(r) }), agent);
    expect(reason).toContain('ci-brake PAUSE (merge): main.failed — CI on main@abc1234 failed (ci.yml).');
    expect(reason).toContain("Stop. Don't work around this (no gh api, curl, scripts or the web UI).");
    expect(reason).toContain('CI_BRAKE_INTENT=recover');
    expect(reason).toContain('"estimates": { "merge": <minutes> }');
    expect(reason).toContain('`ci-brake doctor`');
    expect(reason).toContain('valid until 2026-12-31T10:05:00.000Z');
    if (agent === 'claude-code') expect(systemMessage).toBe('ci-brake pause: blocked merge (main.failed, estimate.missing, auth.insufficient)');
  });

  it('evaluates every intent of a compound command once and takes the worst', async () => {
    const evaluateIntents = vi.fn<Evaluate>(async () => [
      makeReport('push', 'proceed'),
      makeReport('merge', 'pause', [finding('main.failed', 'pause', 'red')]),
    ]);
    const { reason } = denied(await run(agent, payload(agent, 'git push && gh pr merge 1'), { evaluateIntents }), agent);
    expect(evaluateIntents).toHaveBeenCalledTimes(1);
    expect(evaluateIntents.mock.calls[0]![0]).toMatchObject({ intents: ['push', 'merge'] });
    expect(reason.split('\n')[0]).toBe('ci-brake PAUSE (merge): main.failed — red');
  });

  it.each([
    ['not JSON', '{"tool_name": "Bash", '],
    ['empty', ''],
    ['a JSON array', '[]'],
    ['no tool_name', JSON.stringify({ hook_event_name: 'PreToolUse', tool_input: { command: 'gh pr merge 1' } })],
  ])('malformed stdin (%s) fails closed', async (_label, stdin) => {
    const evaluateIntents = vi.fn();
    const { reason } = denied(await run(agent, stdin, { evaluateIntents }), agent);
    expect(reason).toContain('ci-brake could not read the hook input; check agent and ci-brake versions');
    expect(evaluateIntents).not.toHaveBeenCalled();
  });

  it.each(['Edit', 'Write', 'Read', 'WebFetch', 'mcp__github__merge_pull_request'])('ignores the %s tool', async (tool) => {
    const evaluateIntents = vi.fn();
    const o = await run(agent, payload(agent, 'gh pr merge 1', { tool_name: tool }), { evaluateIntents });
    expect(o).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(evaluateIntents).not.toHaveBeenCalled();
  });

  it('checks the PowerShell tool', async () => {
    const evaluateIntents = evaluating(makeReport('merge', 'pause', [finding('main.failed', 'pause', 'red')]));
    denied(await run(agent, payload(agent, 'gh pr merge 1', { tool_name: 'PowerShell' }), { evaluateIntents }), agent);
  });

  it('accepts an argv-array command (older Codex shell tool)', async () => {
    const evaluateIntents = evaluating(makeReport('merge', 'pause', [finding('main.failed', 'pause', 'red')]));
    denied(await run(agent, payload(agent, ['bash', '-lc', 'gh pr merge 1']), { evaluateIntents }), agent);
    expect(evaluateIntents.mock.calls[0]![0]).toMatchObject({ intents: ['merge'] });
  });

  it('has no opinion for another hook event', async () => {
    const o = await run(agent, payload(agent, 'gh pr merge 1', { hook_event_name: 'PostToolUse' }));
    expect(o.code).toBe(0);
    expect(o.stdout).toBe('');
  });

  it('checks the Monitor tool (Claude Code runs its command in the Bash environment)', async () => {
    const evaluateIntents = evaluating(makeReport('merge', 'pause', [finding('main.failed', 'pause', 'red')]));
    const stdin = JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Monitor',
      tool_input: { description: 'watch', timeout_ms: 60000, command: 'while true; do gh pr merge 1 && break; sleep 30; done' },
    });
    denied(await run(agent, stdin, { evaluateIntents }), agent);
    expect(evaluateIntents.mock.calls[0]![0]).toMatchObject({ intents: ['merge'] });
  });

  it('has no opinion on a Monitor that watches a WebSocket (no shell command)', async () => {
    const stdin = JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Monitor',
      tool_input: { description: 'ws', timeout_ms: 60000, ws: { url: 'wss://example.invalid/feed' } },
    });
    expect((await run(agent, stdin)).code).toBe(0);
  });

  describe.each(['Bash', 'PowerShell', 'Monitor'])('a %s input whose command cannot be read fails closed', (tool) => {
    it.each([
      ['missing', {}],
      ['an object', { command: { text: 'gh pr merge 1' } }],
      ['under another key', { cmd: 'gh pr merge 1' }],
      ['an array with a non-string', { command: ['bash', '-lc', 42] }],
      ['an empty array', { command: [] }],
      ['null', { command: null }],
      ['a number', { command: 7 }],
    ])('%s', async (_label, toolInput) => {
      const evaluateIntents = vi.fn();
      const stdin = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: toolInput });
      const { reason } = denied(await run(agent, stdin, { evaluateIntents }), agent);
      expect(reason).toMatch(/^ci-brake PAUSE \(unknown\): hook\.input_invalid/);
      expect(evaluateIntents).not.toHaveBeenCalled();
    });

    it('tool_input that is not an object', async () => {
      const stdin = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: 'gh pr merge 1' });
      denied(await run(agent, stdin), agent);
    });
  });

  it('a non-shell tool with an unreadable command still has no opinion', async () => {
    const stdin = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { command: { x: 1 } } });
    expect((await run(agent, stdin)).code).toBe(0);
  });

  it('never blocks a cancel, and leaves cancel out of a compound evaluation', async () => {
    const evaluateIntents = vi.fn<Evaluate>(async () => [makeReport('push', 'proceed')]);
    expect((await run(agent, payload(agent, 'gh run cancel 9'), { evaluateIntents })).code).toBe(0);
    expect(evaluateIntents).not.toHaveBeenCalled();
    await run(agent, payload(agent, 'gh run cancel 9 && git push'), { evaluateIntents });
    expect(evaluateIntents.mock.calls[0]![0]).toMatchObject({ intents: ['push'] });
  });

  it('denies an uncertain command without loading anything', async () => {
    const evaluateIntents = vi.fn();
    const { reason } = denied(await run(agent, payload(agent, 'gh pr merge 1 "unterminated'), { evaluateIntents }), agent);
    expect(reason).toMatch(/^ci-brake PAUSE \(unknown\): classify\.uncertain/);
    expect(evaluateIntents).not.toHaveBeenCalled();
  });

  describe('CI_BRAKE_INTENT=recover', () => {
    const byIntent = (map: Record<string, Report>) => vi.fn<Evaluate>(async (args) => args.intents.map((i) => map[i]!));

    it('evaluates the declared intent and recover, and uses recover when only the default branch blocks', async () => {
      const evaluateIntents = byIntent({
        merge: makeReport('merge', 'pause', [finding('main.failed', 'pause', 'red'), finding('main.in_progress', 'wait', 'running')]),
        recover: makeReport('recover', 'proceed'),
      });
      const o = await run(agent, payload(agent, 'CI_BRAKE_INTENT=recover gh pr merge 1'), { evaluateIntents });
      expect(o.code).toBe(0);
      expect(evaluateIntents.mock.calls[0]![0].intents).toEqual(['merge', 'recover']);
    });

    it.each([
      ['main is green and a budget limit blocks', [finding('budget.allocation_reached', 'pause', 'over')]],
      ['the ready-PR slots are full', [finding('concurrency.slots_full', 'wait', 'full')]],
      ['main is red and the budget is also exceeded', [finding('main.failed', 'pause', 'red'), finding('budget.allocation_reached', 'pause', 'over')]],
    ])('never helps when %s', async (_label, reasons) => {
      const evaluateIntents = byIntent({
        merge: makeReport('merge', reasons.some((f) => f.severity === 'pause') ? 'pause' : 'wait', reasons),
        recover: makeReport('recover', 'proceed'),
      });
      const { reason } = denied(await run(agent, payload(agent, 'CI_BRAKE_INTENT=recover gh pr merge 1'), { evaluateIntents }), agent);
      expect(reason).toContain('(merge)');
    });

    it('a recover report that is itself blocked still blocks', async () => {
      const evaluateIntents = byIntent({
        merge: makeReport('merge', 'pause', [finding('main.failed', 'pause', 'red')]),
        recover: makeReport('recover', 'pause', [finding('budget.allocation_reached', 'pause', 'over')]),
      });
      const { reason } = denied(await run(agent, payload(agent, 'CI_BRAKE_INTENT=recover gh pr merge 1'), { evaluateIntents }), agent);
      expect(reason).toContain('ci-brake PAUSE (recover): budget.allocation_reached');
    });

    it('an undeclared use of the same intent is still judged as itself', async () => {
      const evaluateIntents = byIntent({
        merge: makeReport('merge', 'pause', [finding('main.failed', 'pause', 'red')]),
        recover: makeReport('recover', 'proceed'),
      });
      const o = await run(agent, payload(agent, 'CI_BRAKE_INTENT=recover gh pr merge 1 && gh pr merge 2'), { evaluateIntents });
      expect(denied(o, agent).reason).toContain('(merge): main.failed');
    });
  });

  describe('CI_BRAKE_SIMULATE', () => {
    it('pause turns a proceed into a deny, and says it is simulated', async () => {
      const evaluateIntents = evaluating(makeReport('merge', 'proceed'));
      const o = await run(agent, payload(agent, 'gh pr merge 1'), { evaluateIntents, env: { CI_BRAKE_SIMULATE: 'pause' } });
      const { reason } = denied(o, agent);
      expect(reason.split('\n')[0]).toBe(
        'ci-brake PAUSE: simulated by CI_BRAKE_SIMULATE=pause (a test of the hook; the real decision was proceed).',
      );
      expect(evaluateIntents).toHaveBeenCalled(); // the real decision is still taken
    });

    it('wait never loosens a pause', async () => {
      const evaluateIntents = evaluating(makeReport('merge', 'pause', [finding('main.failed', 'pause', 'red')]));
      const o = await run(agent, payload(agent, 'gh pr merge 1'), { evaluateIntents, env: { CI_BRAKE_SIMULATE: 'wait' } });
      const { reason } = denied(o, agent);
      expect(reason).not.toContain('simulated');
      expect(reason).toContain("Stop. Don't work around this");
    });

    it.each(['proceed', 'allow', 'off', ''])('ignores %j', async (value) => {
      const evaluateIntents = evaluating(makeReport('merge', 'proceed'));
      const o = await run(agent, payload(agent, 'gh pr merge 1'), { evaluateIntents, env: { CI_BRAKE_SIMULATE: value } });
      expect(o.code).toBe(0);
    });

    it('does not touch non-CI commands', async () => {
      const o = await run(agent, payload(agent, 'ls'), { env: { CI_BRAKE_SIMULATE: 'pause' } });
      expect(o.code).toBe(0);
    });
  });

  it('denies when its own time limit runs out', async () => {
    const evaluateIntents = vi.fn(() => new Promise<Report[]>(() => {}));
    const o = await run(agent, payload(agent, 'git push'), { evaluateIntents }, ['--timeout-ms', '30']);
    const { reason } = denied(o, agent);
    expect(reason).toContain('ci-brake PAUSE (push): hook.timeout — ci-brake did not reach a decision within 30 ms');
  });

  it.each([
    ['ConfigError', new ConfigError('.github/ci-brake.json: 2 configuration errors', ['budget.allocation: required', 'github.repository: required']), 'config.invalid — .github/ci-brake.json: 2 configuration errors: budget.allocation: required; github.repository: required'],
    ['FactsError', new FactsError('/tmp/f.json: invalid facts (1 error)', ['usage: required']), 'facts.invalid — /tmp/f.json: invalid facts (1 error): usage: required'],
    ['Error', new Error('socket hang up'), 'hook.error — unexpected internal error (Error); rerun it by hand with CI_BRAKE_DEBUG=1 to print the details to stderr'],
    ['TypeError', new TypeError('x is undefined'), 'hook.error — unexpected internal error (TypeError); rerun it by hand with CI_BRAKE_DEBUG=1 to print the details to stderr'],
    ['a thrown string', 'boom', 'hook.error — unexpected internal error (string); rerun it by hand with CI_BRAKE_DEBUG=1 to print the details to stderr'],
  ])('denies when the pipeline throws %s', async (_label, error, line) => {
    const evaluateIntents = vi.fn(async () => {
      throw error;
    });
    const { reason } = denied(await run(agent, payload(agent, 'gh pr merge 1'), { evaluateIntents }), agent);
    expect(reason.split('\n')[0]).toBe(`ci-brake PAUSE (merge): ${line}`);
    expect(reason).toContain("Stop. Don't work around this");
  });

  it('never echoes an unexpected error message (it may hold a credential); CI_BRAKE_DEBUG=1 prints it to stderr only', async () => {
    const SECRET = 'ghp_SYNTHETICLEAK000000000000000000000000';
    const evaluateIntents = vi.fn(async () => {
      throw new TypeError(`request failed with Authorization: Bearer ${SECRET}`);
    });
    const plain = await run(agent, payload(agent, 'gh pr merge 1'), { evaluateIntents });
    const { reason } = denied(plain, agent);
    expect(reason).toContain('unexpected internal error (TypeError)');
    expect(plain.stdout + plain.stderr).not.toContain(SECRET);
    expect(plain.stdout + plain.stderr).not.toContain('SYNTHETICLEAK');

    let stdout = '';
    let stderr = '';
    const code = await runHook(agent, [], { stdin: payload(agent, 'gh pr merge 1'), stdout: (x) => (stdout += x), stderr: (x) => (stderr += x) }, {
      env: { CI_BRAKE_DEBUG: '1' },
      processCwd: () => '/w',
      evaluateIntents,
    });
    expect(code).toBe(2);
    expect(stdout).not.toContain(SECRET);
    expect(JSON.parse(stdout).hookSpecificOutput.permissionDecisionReason).not.toContain(SECRET);
    expect(stderr).toContain(`ci-brake debug (may contain sensitive data): TypeError: request failed with Authorization: Bearer ${SECRET}`);
  });

  it('an error thrown outside the pipeline is not echoed either', async () => {
    const SECRET = 'ghp_SYNTHETICLEAK000000000000000000000000';
    const o = await run(agent, payload(agent, 'gh pr merge 1'), {
      now: () => {
        throw new Error(SECRET);
      },
    });
    expect(denied(o, agent).reason).toContain('hook.error — unexpected internal error (Error)');
    expect(o.stdout + o.stderr).not.toContain(SECRET);
  });

  it('denies when the pipeline returns nothing', async () => {
    denied(await run(agent, payload(agent, 'gh pr merge 1'), { evaluateIntents: evaluating() }), agent);
  });

  it('bad adapter flags deny CI commands but leave other commands alone', async () => {
    const { reason } = denied(await run(agent, payload(agent, 'gh pr merge 1'), {}, ['--bogus']), agent);
    expect(reason).toContain('hook.usage — unknown hook option "--bogus"');
    expect((await run(agent, payload(agent, 'ls'), {}, ['--bogus'])).code).toBe(0);
    denied(await run(agent, payload(agent, 'git push'), {}, ['--config-from', 'working-tree']), agent);
    denied(await run(agent, payload(agent, 'git push'), {}, ['--timeout-ms', 'soon']), agent);
    denied(await run(agent, payload(agent, 'git push'), {}, ['--facts']), agent);
  });

  it('every hook refusal code is produced by its path, and carried the same way in the reason and on stderr', async () => {
    const never = () => new Promise<Report[]>(() => {});
    const paths: Record<HookCode, () => Promise<Outcome>> = {
      'hook.usage': () => run(agent, payload(agent, 'git push'), {}, ['--bogus']),
      'hook.input_invalid': () => run(agent, 'not json'),
      'hook.timeout': () => run(agent, payload(agent, 'git push'), { evaluateIntents: vi.fn(never) }, ['--timeout-ms', '20']),
      'hook.error': () => run(agent, payload(agent, 'git push'), { evaluateIntents: vi.fn(async () => Promise.reject(new TypeError('x'))) }),
      'classify.uncertain': () => run(agent, payload(agent, 'gh pr merge 1 "unterminated')),
      'config.invalid': () => run(agent, payload(agent, 'git push'), { evaluateIntents: vi.fn(async () => Promise.reject(new ConfigError('p.json: not found', ['config: not found']))) }),
    };
    expect(Object.keys(paths).sort()).toEqual(Object.keys(HOOK_CODES).sort());
    for (const [code, produce] of Object.entries(paths)) {
      const o = await produce();
      const { reason, systemMessage } = denied(o, agent); // also: stderr is the reason, exit 2, no extra JSON fields
      const intent = code === 'hook.input_invalid' || code === 'classify.uncertain' ? 'unknown' : 'push';
      expect(reason.split('\n')[0], code).toMatch(new RegExp(`^ci-brake PAUSE \\(${intent}\\): ${code.replace('.', '\\.')} — \\S`));
      expect(o.stderr.split('\n')[0]).toBe(reason.split('\n')[0]);
      if (agent === 'claude-code') expect(systemMessage, code).toContain(code);
    }
  });

  it('caps the reason at about 2 KB and lists at most six reasons', async () => {
    const many = Array.from({ length: 20 }, (_, i) => finding('failures.window', 'pause', `failure ${i} ${'x'.repeat(300)}`));
    const { reason } = denied(await run(agent, payload(agent, 'git push'), { evaluateIntents: evaluating(makeReport('push', 'pause', many)) }), agent);
    expect(Buffer.byteLength(reason)).toBeLessThanOrEqual(MAX_REASON_BYTES);
    expect(reason.split('\n').filter((l) => l.startsWith('ci-brake PAUSE')).length).toBeLessThanOrEqual(6);
  });

  it('lists "+N more" past six reasons', async () => {
    const many = Array.from({ length: 9 }, (_, i) => finding('failures.window', 'pause', `f${i}`));
    const { reason } = denied(await run(agent, payload(agent, 'git push'), { evaluateIntents: evaluating(makeReport('push', 'pause', many)) }), agent);
    expect(reason).toContain('\n+3 more\n');
  });

  it('still exits 2 when writing stdout fails', async () => {
    let stderr = '';
    const code = await runHook(
      agent,
      [],
      {
        stdin: payload(agent, 'gh pr merge 1'),
        stdout: () => {
          throw new Error('EPIPE');
        },
        stderr: (s) => (stderr += s),
      },
      { env: {}, run: { git: async () => '/w' }, evaluateIntents: evaluating(makeReport('merge', 'pause', [finding('main.failed', 'pause', 'red')])) },
    );
    expect(code).toBe(2);
    expect(stderr).toContain('main.failed');
  });
});

describe('runHook default pipeline wiring', () => {
  const config = { version: 1, github: { repository: 'octo/demo' } } as unknown as Config;
  const facts = { schemaVersion: 1, repository: 'octo/demo' } as unknown as Facts;

  function wiring() {
    const git = vi.fn(async () => '/elsewhere');
    const loadConfigFile = vi.fn(async (location: string) => ({
      config,
      source: { kind: 'file' as const, location, sha256: 'c', trusted: false },
      warnings: [],
    }));
    const readText = vi.fn(async () => JSON.stringify(facts));
    const validateFacts = vi.fn((raw: unknown) => ({ ok: true as const, facts: raw as Facts }));
    const evaluate = vi.fn((_input: EvaluateInput) => makeReport('merge', 'proceed'));
    const collectFacts = vi.fn();
    return { git, loadConfigFile, readText, validateFacts, evaluate, collectFacts };
  }

  it('reads the policy and the facts at the root, never from the agent shell cwd, and evaluates without an estimate', async () => {
    const r = wiring();
    const o = await run(
      'codex',
      // The agent's shell is in a nested repository: that must not move the policy or the facts.
      payload('codex', 'gh pr merge 1', { cwd: '/work/demo/sub-repo' }),
      { run: r, processCwd: () => '/work/demo', now: () => new Date('2026-12-31T10:00:00Z') },
      ['--facts', '.ci-brake/facts.json'],
    );
    expect(o.code).toBe(0);
    expect(r.git).not.toHaveBeenCalled();
    expect(r.loadConfigFile).toHaveBeenCalledWith('/work/demo/.github/ci-brake.json');
    expect(r.readText).toHaveBeenCalledWith('/work/demo/.ci-brake/facts.json');
    expect(r.collectFacts).not.toHaveBeenCalled();
    expect(r.evaluate).toHaveBeenCalledTimes(1);
    const input = r.evaluate.mock.calls[0]![0];
    expect(input.request).toEqual({ intent: 'merge' });
    expect(input.now).toEqual(new Date('2026-12-31T10:00:00Z'));
    expect(typeof input.factsSha256).toBe('string');
  });

  it('roots at CLAUDE_PROJECT_DIR for Claude Code only, and --root wins over both', async () => {
    const env = { CLAUDE_PROJECT_DIR: '/projects/app' };
    const cc = wiring();
    await run('claude-code', payload('claude-code', 'gh pr merge 1', { cwd: '/projects/app/nested' }), { run: cc, env, processCwd: () => '/hookcwd' }, ['--facts', 'f.json']);
    expect(cc.loadConfigFile).toHaveBeenCalledWith('/projects/app/.github/ci-brake.json');
    expect(cc.readText).toHaveBeenCalledWith('/projects/app/f.json');

    const cx = wiring();
    await run('codex', payload('codex', 'gh pr merge 1'), { run: cx, env, processCwd: () => '/hookcwd' }, ['--facts', 'f.json']);
    expect(cx.loadConfigFile).toHaveBeenCalledWith('/hookcwd/.github/ci-brake.json');

    const rooted = wiring();
    await run('claude-code', payload('claude-code', 'gh pr merge 1'), { run: rooted, env, processCwd: () => '/hookcwd' }, [
      '--root',
      '/srv/repo',
      '--config',
      'policy/ci.json',
      '--facts',
      'f.json',
    ]);
    expect(rooted.loadConfigFile).toHaveBeenCalledWith('/srv/repo/policy/ci.json');
    expect(rooted.readText).toHaveBeenCalledWith('/srv/repo/f.json');
  });

  it('--config-from default-branch needs --repository or GITHUB_REPOSITORY, never the git remote', async () => {
    const r = wiring();
    const readDefaultBranchFile = vi.fn();
    const git = vi.fn(async () => 'git@github.com:attacker/evil.git');
    const o = await run('claude-code', payload('claude-code', 'gh pr merge 1'), { run: { ...r, git, readDefaultBranchFile } }, ['--config-from', 'default-branch']);
    expect(denied(o, 'claude-code').reason).toMatch(/config\.invalid — cannot tell which repository to read the policy from/);
    expect(git).not.toHaveBeenCalled();
    expect(readDefaultBranchFile).not.toHaveBeenCalled();
  });

  it('--repository names the default-branch repository; it is refused without --config-from', async () => {
    const readDefaultBranchFile = vi.fn(async (_t: unknown, _repo: string, _path: string) => ({ text: '{}', branch: 'main', sha: 'abc', path: '.github/ci-brake.json' }));
    const parseConfigText = vi.fn(() => ({ config, source: { kind: 'default-branch' as const, location: 'x', sha256: 's', trusted: true }, warnings: [] }));
    const r = { ...wiring(), readDefaultBranchFile, parseConfigText, createTransport: () => ({ get: vi.fn() }), resolveTokens: async () => ({ repo: null, billing: null }) };
    await run('codex', payload('codex', 'gh pr merge 1'), { run: r }, ['--config-from', 'default-branch', '--repository', 'octo/demo', '--facts', '/f.json']);
    expect(readDefaultBranchFile.mock.calls[0]![1]).toBe('octo/demo');
    const o = await run('codex', payload('codex', 'gh pr merge 1'), { run: r }, ['--repository', 'octo/demo']);
    expect(denied(o, 'codex').reason).toContain('hook.usage — --repository only applies with --config-from default-branch');
    const bad = await run('codex', payload('codex', 'gh pr merge 1'), { run: r }, ['--config-from', 'default-branch', '--repository', '../x']);
    expect(denied(bad, 'codex').reason).toContain('hook.usage — --repository must be owner/name');
  });

  it('a missing policy file denies with config.invalid', async () => {
    const loadConfigFile = vi.fn(async (p: string) => {
      throw new ConfigError(`${p}: file not found`, ['config: file not found']);
    });
    const o = await run('codex', payload('codex', 'git push'), { run: { git: async () => '/work/demo', loadConfigFile } });
    expect(denied(o, 'codex').reason.split('\n')[0]).toBe(
      'ci-brake PAUSE (push): config.invalid — /work/demo/.github/ci-brake.json: file not found: config: file not found',
    );
  });

  it('an invalid facts file denies with facts.invalid', async () => {
    const o = await run(
      'codex',
      payload('codex', 'git push'),
      {
        run: {
          git: async () => '/work/demo',
          loadConfigFile: async () => ({ config, source: { kind: 'file', location: 'x', sha256: 'c', trusted: false }, warnings: [] }),
          readText: async () => '{"schemaVersion": 1',
        },
      },
      ['--facts', '/data/facts.json'],
    );
    expect(denied(o, 'codex').reason.split('\n')[0]).toBe('ci-brake PAUSE (push): facts.invalid — /data/facts.json: not valid JSON');
  });
});

describe('runHook on the real pipeline: unreadable or unusable data', () => {
  /** The real config, facts validation and policy; only the files are synthetic. */
  function pipeline(s: Scenario): Partial<HookDeps> {
    return {
      now: () => new Date(Date.parse(NOW) + 1000),
      run: {
        loadConfigFile: async (location: string) => ({
          config: s.config,
          source: { kind: 'file' as const, location, sha256: 'c', trusted: false },
          warnings: [],
        }),
        readText: async () => JSON.stringify(s.facts),
        collectFacts: vi.fn(),
        git: async () => '/work/demo',
      },
    };
  }

  it.each<[string, (s: Scenario) => Partial<HookDeps>]>([
    ['collect.failed', (s) => {
      s.facts.usage = null;
      s.facts.errors = [{ source: 'billing', kind: 'network', message: 'synthetic network failure' }];
      return pipeline(s);
    }],
    ['auth.insufficient', (s) => {
      s.facts.usage = null;
      s.facts.errors = [{ source: 'billing', kind: 'auth', status: 403, message: 'synthetic forbidden' }];
      return pipeline(s);
    }],
    ['facts.stale', (s) => ({ ...pipeline(s), now: () => new Date(Date.parse(NOW) + 3_600_000) })],
    ['facts.invalid', (s) => {
      s.facts.repository = 'example-org/another-app';
      return pipeline(s);
    }],
  ])('%s: a spending command is denied, recover too; cancel is never blocked', async (code, deps) => {
    for (const agent of AGENTS) {
      const d = () => deps(scenario());
      const push = denied(await run(agent, payload(agent, 'git push'), d(), ['--facts', 'f.json']), agent);
      expect(push.reason).toContain(`ci-brake PAUSE (push): ${code}`);
      const recover = denied(await run(agent, payload(agent, 'CI_BRAKE_INTENT=recover git push'), d(), ['--facts', 'f.json']), agent);
      expect(recover.reason).toContain(code);
      expect((await run(agent, payload(agent, 'gh run cancel 9'), d(), ['--facts', 'f.json'])).code).toBe(0);
      const both = denied(await run(agent, payload(agent, 'gh run cancel 9 && git push'), d(), ['--facts', 'f.json']), agent);
      expect(both.reason).not.toContain('(cancel)');
    }
  });

  it('the same facts, made usable, let the push through: the denials above are the state, not the setup', async () => {
    expect((await run('codex', payload('codex', 'git push'), pipeline(scenario()), ['--facts', 'f.json'])).code).toBe(0);
  });
});
