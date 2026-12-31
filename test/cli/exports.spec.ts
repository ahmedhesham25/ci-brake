/** Pins the public library API: adding or removing an export is a deliberate change to this list. */
import { describe, expect, it } from 'vitest';

import * as api from '../../src/index.js';

const EXPORTS = [
  'APPLICABILITY',
  'CONFIG_VERSION',
  'ConfigError',
  'DEFAULT_CONFIG_PATH',
  'DEFAULT_MAX_FACTS_AGE_SECONDS',
  'DEFAULT_TTL_SECONDS',
  'EXIT',
  'FACTS_SCHEMA_VERSION',
  'FactsError',
  'HOOK_CODES',
  'INTENTS',
  'REASON_CODES',
  'REPORT_SCHEMA_VERSION',
  'SPENDING_INTENTS',
  'VERSION',
  'codeApplies',
  'collectFacts',
  'createTransport',
  'decide',
  'evaluate',
  'evaluateAll',
  'loadConfigFile',
  'obtainConfig',
  'obtainFacts',
  'parseConfigText',
  'resolveTokens',
  'runHook',
  'validateConfig',
  'validateFacts',
  'worst',
  'worstDecision',
];

describe('public API', () => {
  it('exports exactly the stable list', () => {
    expect(Object.keys(api).sort()).toEqual(EXPORTS);
  });

  it('UsageError is a CLI concept and is not exported; HookDeps and RunDeps types are', async () => {
    expect('UsageError' in api).toBe(false);
    // Type-only exports: this file fails to compile if they disappear.
    const deps: Partial<api.HookDeps> = {};
    const run: Partial<api.RunDeps> = {};
    expect([deps, run]).toHaveLength(2);
  });

  it('exit codes', () => {
    expect(api.EXIT).toEqual({ proceed: 0, wait: 10, pause: 20, usage: 64, config: 78, unavailable: 69, internal: 70 });
  });
});
