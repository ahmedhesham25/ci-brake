/**
 * `doctor`: read-only diagnostics. Node version, the policy, which token
 * sources are present (names only, never values), GitHub permission probes
 * when a token is available, the agent hooks (settings, versions, a
 * synthetic deny), and the age of a facts file.
 *
 * Works offline: probes are then reported as skipped. Exit 0 when nothing is
 * an error (warnings do not fail), else 78.
 */
import { EXIT } from '../codes.js';
import { ConfigError, type LoadedConfig } from '../config.js';
import { DEFAULT_MAX_FACTS_AGE_SECONDS } from '../codes.js';
import { validateFacts } from '../facts.js';
import { BILLING_TOKEN_VAR, REPO_TOKEN_VARS } from '../github/transport.js';
import { HOOK_AGENTS, runHook, type HookAgent } from '../hooks/index.js';
import { selfTestPayload } from '../hooks/selftest.js';
import { evaluate } from '../policy.js';
import { FileReadError } from '../readfile.js';
import { decide, resolveRepoRoot, UsageError } from '../run.js';
import { isAbsolute, resolve } from 'node:path';
import type { Report } from '../types.js';
import { VERSION } from '../version.js';
import { demos, type PolicyDemo } from '../demo/scenarios.js';
import { bool, str, type FlagSpecs, type Parsed } from './args.js';
import { json, type Ctx } from './context.js';
import { POLICY_FLAGS, loadPolicy } from './decide.js';
import { plain, terminalWidth, wrap } from './render.js';

/** As in the policy: facts dated more than this far ahead of the clock are refused. */
const FUTURE_TOLERANCE_SECONDS = 60;

export const DOCTOR_FLAGS: FlagSpecs = {
  ...POLICY_FLAGS,
  facts: { kind: 'string' },
  offline: { kind: 'bool' },
  'no-selftest': { kind: 'bool' },
  json: { kind: 'bool' },
  help: { kind: 'bool', short: 'h' },
};

export type CheckLevel = 'ok' | 'info' | 'warn' | 'error' | 'skipped';

export interface DoctorCheck {
  area: 'node' | 'config' | 'tokens' | 'probes' | 'hooks' | 'facts';
  level: CheckLevel;
  message: string;
}

const MIN_NODE_MAJOR = 22;

/** A proceed report from the synthetic "normal" scenario: the self-test must still deny under CI_BRAKE_SIMULATE=pause. */
function syntheticProceed(intents: string[]): Report[] {
  const normal = demos().find((d): d is PolicyDemo => d.kind === 'policy' && d.name === 'normal')!;
  return intents.map((intent) =>
    evaluate({ facts: normal.facts, config: normal.config, request: { intent: intent as Report['intent'], inFlightMinutes: 0 } }),
  );
}

/** Runs the hook adapter in-process on a synthetic `gh pr merge` with CI_BRAKE_SIMULATE=pause. */
export async function inProcessSelfTest(agent: HookAgent, root: string, now: Date): Promise<{ pass: boolean; problem: string | null }> {
  let stdout = '';
  let stderr = '';
  const code = await runHook(
    agent,
    [],
    { stdin: selfTestPayload(agent, root), stdout: (s) => (stdout += s), stderr: (s) => (stderr += s) },
    {
      env: { CI_BRAKE_SIMULATE: 'pause' },
      processCwd: () => root,
      now: () => now,
      run: { git: async () => root },
      evaluateIntents: async (args) => syntheticProceed(args.intents),
    },
  );
  const problems: string[] = [];
  if (code !== 2) problems.push(`exit code ${code}, expected 2`);
  try {
    const o = JSON.parse(stdout) as { hookSpecificOutput?: { permissionDecision?: unknown } };
    if (o.hookSpecificOutput?.permissionDecision !== 'deny') problems.push('stdout is not a deny');
  } catch {
    problems.push('stdout is not JSON');
  }
  if (stderr.trim() === '') problems.push('stderr is empty');
  return { pass: problems.length === 0, problem: problems.length ? problems.join('; ') : null };
}

export async function cmdDoctor(ctx: Ctx, p: Parsed): Promise<number> {
  if (p.positionals.length) throw new UsageError(`doctor takes no arguments (got "${p.positionals[0]}")`);
  const checks: DoctorCheck[] = [];
  const add = (area: DoctorCheck['area'], level: CheckLevel, message: string): void => void checks.push({ area, level, message });
  const offline = bool(p, 'offline');
  if (offline && str(p, 'config-from') !== undefined) {
    throw new UsageError('--offline and --config-from default-branch cannot be combined: reading the default branch needs GitHub');
  }
  const now = ctx.now();
  const root = await resolveRepoRoot(ctx.io.cwd, ctx.run);

  // --- Node
  const major = Number(ctx.deps.nodeVersion.split('.')[0]);
  add('node', major >= MIN_NODE_MAJOR ? 'ok' : 'error', `Node.js ${ctx.deps.nodeVersion} (needs ${MIN_NODE_MAJOR} or later)`);

  // --- Tokens (names only). With --config-from default-branch the policy read needs them first.
  const tokens = await ctx.tokens();
  if (tokens.repo) {
    add('tokens', 'ok', `repository token from ${tokens.repo.source}`);
  } else {
    add('tokens', 'warn', `no repository token (looked at ${REPO_TOKEN_VARS.join(', ')} and \`gh auth token\`): \`check\` cannot read GitHub without one`);
  }
  if (tokens.billing && tokens.billing.source !== tokens.repo?.source) {
    add('tokens', 'ok', `billing token from ${tokens.billing.source}`);
  } else if (tokens.billing) {
    add('tokens', 'info', `billing reads use the repository token (${BILLING_TOKEN_VAR} is not set)`);
  }

  // --- Policy
  let loaded: LoadedConfig | null = null;
  try {
    loaded = await loadPolicy(ctx, p);
    add('config', 'ok', `valid policy: ${loaded.source.location}`);
    for (const w of loaded.warnings) add('config', 'warn', w);
    if (!loaded.source.trusted) {
      add('config', 'info', 'the policy was read from the working tree, which whoever runs the check can edit; --config-from default-branch reads the reviewed one');
    }
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    add('config', 'error', err.message);
    for (const e of err.errors) add('config', 'error', e);
  }

  // --- GitHub probes
  if (offline) add('probes', 'skipped', 'GitHub permission probes skipped (--offline)');
  else if (!loaded) add('probes', 'skipped', 'GitHub permission probes skipped: no valid policy');
  else if (!tokens.repo && !tokens.billing) add('probes', 'skipped', 'GitHub permission probes skipped: no token');
  else {
    const results = await ctx.deps.probe(loaded.config, await ctx.transport(), { tokens, now });
    for (const r of results) {
      if (r.ok) add('probes', r.hint ? 'warn' : 'ok', `${r.purpose}: ok${r.hint ? `. ${r.hint}` : ''}`);
      else add('probes', 'error', `${r.purpose}: failed${r.status !== null ? ` (HTTP ${r.status})` : ''}. ${r.hint ?? ''}`.trim());
    }
  }

  // --- Hooks
  const inspection = ctx.deps.inspectHooks(root);
  if (inspection.entries.length) {
    add('hooks', 'ok', `${inspection.entries.length} ci-brake hook entr${inspection.entries.length === 1 ? 'y' : 'ies'}: ${inspection.entries.map((e) => `${e.agent} in ${e.file}`).join(', ')}`);
  }
  for (const f of inspection.findings) add('hooks', f.level, `${f.file}: ${f.message}`);
  const configured = new Set(inspection.entries.map((e) => e.agent));
  for (const v of ctx.deps.checkAgentVersions()) {
    if (!v.installed) {
      add('hooks', configured.has(v.agent) ? 'warn' : 'info', `${v.agent}: not installed (or not on PATH)`);
    } else if (v.ok === false) {
      add('hooks', configured.has(v.agent) ? 'error' : 'warn', `${v.agent} ${v.version}: older than ${v.minimum}, which a failing hook needs to block (onFailure "block")`);
    } else if (v.ok === null) {
      add('hooks', 'warn', `${v.agent}: version could not be read (needs ${v.minimum} or later)`);
    } else {
      add('hooks', 'ok', `${v.agent} ${v.version} (needs ${v.minimum} or later)`);
    }
  }
  for (const agent of HOOK_AGENTS) {
    const r = await inProcessSelfTest(agent, root, now);
    add('hooks', r.pass ? 'ok' : 'error', r.pass
      ? `self-test (${agent}, in-process): a synthetic \`gh pr merge\` was denied with exit 2`
      : `self-test (${agent}, in-process) failed: ${r.problem}`);
  }
  if (inspection.entries.length) {
    if (offline || bool(p, 'no-selftest')) {
      add('hooks', 'skipped', `running the configured hook commands skipped (${offline ? '--offline' : '--no-selftest'})`);
    } else {
      for (const e of inspection.entries) {
        const r = await ctx.deps.selfTestHook(e.agent, e.command, root, { args: e.args, env: ctx.io.env });
        if (r.skipped) {
          add('hooks', 'warn', `${e.file} (${e.agent}): ${r.problem ?? 'not self-tested'}; it was not run. Use the form in examples/ to have doctor test it.`);
          continue;
        }
        add('hooks', r.pass ? 'ok' : 'error', r.pass
          ? `self-test (${e.agent}, ${e.file}): the configured command denied a synthetic \`gh pr merge\` with exit 2`
          : `self-test (${e.agent}, ${e.file}) failed: ${r.problem}`);
      }
    }
  }

  // --- Facts age
  const factsPath = str(p, 'facts');
  if (factsPath !== undefined) {
    const path = isAbsolute(factsPath) ? factsPath : resolve(ctx.io.cwd, factsPath);
    let text: string | null = null;
    try {
      text = await ctx.run.readText(path);
    } catch (err) {
      const why = err instanceof FileReadError ? err.message : (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'file not found' : 'cannot be read';
      add('facts', 'error', `${path}: ${why}`);
    }
    if (text !== null) {
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        add('facts', 'error', `${path}: not valid JSON`);
      }
      if (raw !== undefined) {
        const v = validateFacts(raw);
        if (!v.ok) {
          add('facts', 'error', `${path}: invalid facts`);
          for (const e of v.errors.slice(0, 10)) add('facts', 'error', e);
        } else {
          const ageSeconds = Math.round((now.getTime() - Date.parse(v.facts.collectedAt)) / 1000);
          const maxAge = loaded?.config.decision?.maxFactsAgeSeconds ?? DEFAULT_MAX_FACTS_AGE_SECONDS;
          const future = ageSeconds < -FUTURE_TOLERANCE_SECONDS;
          if (future) {
            add('facts', 'error', `${path}: collected ${v.facts.collectedAt}, ${-ageSeconds} s in the future; check pauses on it (facts.invalid)`);
          } else {
            add('facts', ageSeconds > maxAge ? 'warn' : 'ok',
              `${path}: collected ${v.facts.collectedAt}, ${ageSeconds} s old (check pauses above ${maxAge} s)`);
          }
          if (loaded) {
            // Whatever else makes check refuse these facts (the usage period, for one) is an error here too.
            const [r] = decide({ config: loaded.config, configSource: loaded.source, facts: v.facts, requests: [{ intent: 'merge' }], now }, ctx.run);
            for (const f of r?.reasons ?? []) {
              if (f.code !== 'facts.invalid' || (future && f.data !== undefined && 'collectedAt' in f.data)) continue;
              add('facts', 'error', `${path}: ${f.message}`);
            }
          }
          if (v.facts.errors.length) add('facts', 'warn', `${path}: records ${v.facts.errors.length} GitHub read error(s); check will pause on them`);
          if (loaded && v.facts.repository.toLowerCase() !== loaded.config.github.repository.toLowerCase()) {
            add('facts', 'error', `${path}: describes ${v.facts.repository}, not ${loaded.config.github.repository}`);
          }
        }
      }
    }
  }

  const errors = checks.filter((c) => c.level === 'error').length;
  const warnings = checks.filter((c) => c.level === 'warn').length;
  if (bool(p, 'json')) {
    const messages = (level: CheckLevel) => checks.filter((c) => c.level === level).map((c) => `${c.area}: ${c.message}`);
    ctx.io.stdout(
      json({
        schemaVersion: 1,
        kind: 'doctor',
        ok: errors === 0,
        version: VERSION,
        errorCount: errors,
        warningCount: warnings,
        errors: messages('error'),
        warnings: messages('warn'),
        checks,
      }),
    );
  } else {
    const out = [`ci-brake doctor ${VERSION}`];
    const tag: Record<CheckLevel, string> = { ok: '[ok]   ', info: '[info] ', warn: '[warn] ', error: '[error]', skipped: '[skip] ' };
    for (const c of checks) {
      const lines = wrap(`${c.area}: ${plain(c.message)}`, '        ', terminalWidth(ctx.io.env));
      out.push(`${tag[c.level]} ${lines.join('\n').trimStart()}`);
    }
    out.push('', errors ? `${errors} error(s), ${warnings} warning(s)` : `no errors, ${warnings} warning(s)`);
    ctx.io.stdout(out.join('\n') + '\n');
  }
  return errors ? EXIT.config : EXIT.proceed;
}
