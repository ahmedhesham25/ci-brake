import { describe, expect, it } from 'vitest';

import { readFileSync } from 'node:fs';

import { APPLICABILITY, EXIT, HOOK_CODES, INTENTS, REASON_CODES, SPENDING_INTENTS } from './codes.js';
import { evaluate } from './policy.js';
import { scenario } from '../test/fixtures/policy.js';

describe('exported tables are deep-frozen', () => {
  it.each([
    ['INTENTS', INTENTS],
    ['SPENDING_INTENTS', SPENDING_INTENTS],
    ['REASON_CODES', REASON_CODES],
    ['REASON_CODES[main.failed]', REASON_CODES['main.failed']],
    ['APPLICABILITY', APPLICABILITY],
    ['APPLICABILITY.health', APPLICABILITY.health],
    ['EXIT', EXIT],
    ['HOOK_CODES', HOOK_CODES],
    ['HOOK_CODES[hook.timeout]', HOOK_CODES['hook.timeout']],
  ])('%s', (_name, value) => {
    expect(Object.isFrozen(value)).toBe(true);
  });

  it('a consumer cannot loosen a rule by mutating them', () => {
    expect(() => (APPLICABILITY.health as Intent[]).splice(0)).toThrow(TypeError);
    expect(() => {
      (APPLICABILITY.health as Intent[]).length = 0;
    }).toThrow(TypeError);
    expect(() => (INTENTS as Intent[]).sort()).toThrow(TypeError);
    expect(() => {
      (REASON_CODES['main.failed'] as { severity: string }).severity = 'notice';
    }).toThrow(TypeError);
    expect(() => {
      (EXIT as Record<string, number>).pause = 0;
    }).toThrow(TypeError);
    const s = scenario();
    expect(APPLICABILITY.health).toContain('merge');
    expect(evaluate({ facts: s.facts, config: s.config, request: { intent: 'merge' } }).rules.health).toBe('applied');
  });
});

type Intent = (typeof INTENTS)[number];

describe('hook refusal codes', () => {
  it('cannot be changed by a consumer', () => {
    expect(() => {
      (HOOK_CODES['hook.error'] as { meaning: string }).meaning = '';
    }).toThrow(TypeError);
    expect(() => {
      (HOOK_CODES as Record<string, unknown>)['hook.new'] = { meaning: '', remedy: '' };
    }).toThrow(TypeError);
  });

  it('are not reason codes, so no report carries one and no exception can override one', () => {
    for (const code of Object.keys(HOOK_CODES)) expect(Object.hasOwn(REASON_CODES, code), code).toBe(false);
  });

  it('match the table in docs/decisions.md#hook-refusal-codes', () => {
    const doc = readFileSync(new URL('../docs/decisions.md', import.meta.url), 'utf8');
    const start = doc.indexOf('\n## Hook refusal codes\n');
    expect(start).toBeGreaterThan(-1);
    const end = doc.indexOf('\n## ', start + 1);
    const rows = doc
      .slice(start, end === -1 ? undefined : end)
      .split('\n')
      .filter((l) => /^\| `[^`]+` \|/.test(l))
      .map((l) => l.slice(2, -2).split(' | '));
    const table = Object.fromEntries(rows.map(([code, meaning, remedy]) => [code!.slice(1, -1), { meaning, remedy }]));
    expect(table).toEqual(HOOK_CODES);
  });
});
