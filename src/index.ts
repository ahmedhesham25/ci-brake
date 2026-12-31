/**
 * The public library API. Everything exported here is stable within a major
 * version; test/cli/exports.spec.ts pins the list. Internals (collector
 * helpers, renderers, the CLI's commands) are not exported.
 */
export * from './types.js';
export * from './codes.js';
export { VERSION } from './version.js';

export { evaluate, evaluateAll } from './policy.js';
export {
  ConfigError,
  DEFAULT_CONFIG_PATH,
  loadConfigFile,
  parseConfigText,
  validateConfig,
  type ConfigValidation,
  type LoadedConfig,
} from './config.js';
export { validateFacts, type FactsValidation } from './facts.js';
export { collectFacts } from './github/collect.js';
export { createTransport, resolveTokens, type ResolvedTokens, type TokenInfo, type TransportOptions } from './github/transport.js';
export {
  FactsError,
  decide,
  obtainConfig,
  obtainFacts,
  worst,
  worstDecision,
  type DecideInput,
  type ObtainConfigOptions,
  type ObtainFactsOptions,
  type ObtainedFacts,
  type RunDeps,
} from './run.js';
export { runHook, type HookAgent, type HookDeps, type HookIO, type HookOptions } from './hooks/index.js';
