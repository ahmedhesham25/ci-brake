/**
 * Scrubbing works on fields, not on serialized text: a short or unlucky token
 * value must never rewrite a decision or a state, or make the JSON invalid.
 * All token values here are synthetic.
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { scrubOutput, scrubUntrusted } from '../../src/cli/context.js';
import { validateFacts } from '../../src/facts.js';
import type { Report, Transport } from '../../src/types.js';
import { cli, workdir, type Workdir } from './helpers.js';

let w: Workdir;
afterEach(() => w?.cleanup());

describe('scrubUntrusted', () => {
  it('scrubs messages and error lists, never states, codes or keys', () => {
    const secrets = new Set(['compl', 'SYNTH']);
    const v = scrubUntrusted(
      { status: 'completed', code: 'main.failed', message: 'complete SYNTH', errors: ['SYNTH here'], nested: [{ message: 'xSYNTHx', state: 'completed' }] },
      secrets,
    );
    expect(JSON.parse(JSON.stringify(v))).toEqual({
      status: 'completed',
      code: 'main.failed',
      message: '***ete ***',
      errors: ['*** here'],
      nested: [{ message: 'x***x', state: 'completed' }],
    });
  });

  it('withholds JSON in which a secret survives outside the untrusted fields', () => {
    let withheld = false;
    const out = scrubOutput(`${JSON.stringify({ decision: 'proceed', message: 'proceed' }, null, 2)}\n`, new Set(['proceed']), () => (withheld = true));
    expect(withheld).toBe(true);
    expect(JSON.parse(out)).toMatchObject({ kind: 'error', decision: 'pause', exitCode: 70 });
    expect(out).not.toContain('proceed');
  });
});

describe('CLI output', () => {
  const brokenFacts = (dir: Workdir, message: string) => {
    const facts = JSON.parse(readFileSync(dir.factsPath, 'utf8')) as { errors: unknown[] };
    facts.errors.push({ source: 'billing', kind: 'invalid_response', status: 500, message });
    dir.write('facts.json', facts);
  };

  it('a token in a GitHub error message is scrubbed in JSON, and the JSON still parses', async () => {
    w = workdir();
    const TOKEN = 'ghp_SYNTHETICSCRUB000000000000000000000';
    brokenFacts(w, `server said ${TOKEN}`);
    const o = await cli(['check', '--intent', 'merge', '--facts', w.factsPath, '--config', w.configPath, '--json'], { cwd: w.dir, env: { GH_TOKEN: TOKEN } });
    expect(o.stdout).not.toContain(TOKEN);
    const r = JSON.parse(o.stdout) as Report;
    expect(r.decision).toBe('pause');
    expect(JSON.stringify(r.reasons)).toContain('server said ***');
  });

  it('a token that equals "proceed" cannot turn a decision into "***": the output is withheld, exit 70', async () => {
    w = workdir();
    const o = await cli(['check', '--intent', 'open-pr', '--facts', w.factsPath, '--config', w.configPath, '--json'], { cwd: w.dir, env: { GH_TOKEN: 'proceed' } });
    expect(o.code).toBe(70);
    expect(JSON.parse(o.stdout)).toMatchObject({ kind: 'error', decision: 'pause' });
    expect(o.stdout).not.toContain('proceed');
  });

  it('facts --out: a short token that matches a JSON literal never yields an invalid file', async () => {
    w = workdir();
    const t: Transport = { get: async () => ({ status: 500, headers: {}, body: { message: 'boom' } }) };
    const out = join(w.dir, 'facts-out.json');
    const o = await cli(['facts', '--out', out, '--config', w.configPath], { cwd: w.dir, env: { CI_BRAKE_TOKEN: 'null' }, deps: { transport: t } });
    // "null" is everywhere in the facts and cannot be scrubbed from literals: the file is refused, not corrupted.
    expect(o.code).toBe(70);
    expect(o.stderr).toContain('would contain a credential');
    expect(existsSync(out)).toBe(false);
  });

  it('facts --out: a token in an error message is scrubbed and the file re-validates', async () => {
    w = workdir();
    const TOKEN = 'ghp_SYNTHETICFACTS0000000000000000000000';
    const t: Transport = { get: async () => ({ status: 401, headers: {}, body: { message: `Bad credentials ${TOKEN}` } }) };
    const out = join(w.dir, 'facts-out.json');
    const o = await cli(['facts', '--out', out, '--config', w.configPath], { cwd: w.dir, env: { CI_BRAKE_TOKEN: TOKEN }, deps: { transport: t } });
    expect(o.code).toBe(0);
    const text = readFileSync(out, 'utf8');
    expect(text).not.toContain(TOKEN);
    expect(text).toContain('***');
    expect(validateFacts(JSON.parse(text)).ok).toBe(true);
  });
});

describe('human output: no terminal control from facts, GitHub or the policy', () => {
  const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;

  it('escape, OSC, C1 and bidi characters in a facts error message are not printed', async () => {
    w = workdir();
    const facts = JSON.parse(readFileSync(w.factsPath, 'utf8')) as { errors: unknown[]; health: { branch: string } | null };
    facts.errors.push({ source: 'billing', kind: 'invalid_response', status: 500, message: 'x\u001b[2J\u001b]0;pwned\u0007 \u009b31m \u202eevil\u202c' });
    w.write('facts.json', facts);
    for (const argv of [
      ['check', '--intent', 'merge'],
      ['check', '--intent', 'merge', '--intent', 'push'],
      ['status'],
    ]) {
      const o = await cli([...argv, '--facts', w.factsPath, '--config', w.configPath], { cwd: w.dir });
      expect(o.stdout + o.stderr, argv.join(' ')).not.toMatch(CONTROL);
      expect(o.stdout + o.stderr).not.toContain('\u001b');
    }
  });
});
