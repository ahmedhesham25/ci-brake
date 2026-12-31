/**
 * `check`, `status` and `replay`: obtain the policy and the facts, evaluate,
 * print. They share run.ts with the hooks, so all reach the same decision.
 *
 * Fail closed: a policy that cannot be loaded is exit 78; facts that cannot
 * be read or are invalid still produce a report, a pause with `facts.invalid`.
 */
import { EXIT, INTENTS, codeApplies } from '../codes.js';
import type { LoadedConfig } from '../config.js';
import { finding } from '../policy/format.js';
import { FactsError, UsageError, decide, obtainConfig, obtainFacts, worstDecision } from '../run.js';
import type { Config, ConfigSource, Decision, Facts, Intent, Report, Request } from '../types.js';
import { TOOL } from '../version.js';
import { bool, list, num, str, type FlagSpecs, type Parsed } from './args.js';
import { json, type Ctx } from './context.js';
import { plain, renderReports, renderStatus, statusRows, terminalWidth, useColor } from './render.js';

export const POLICY_FLAGS: FlagSpecs = {
  config: { kind: 'string' },
  'config-from': { kind: 'string' },
  repository: { kind: 'string' },
};

export const DECIDE_FLAGS: FlagSpecs = {
  ...POLICY_FLAGS,
  intent: { kind: 'list' },
  estimate: { kind: 'decimal' },
  'in-flight': { kind: 'decimal' },
  prs: { kind: 'integer' },
  facts: { kind: 'string' },
  json: { kind: 'bool' },
  help: { kind: 'bool', short: 'h' },
};

const REPOSITORY_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** Loads the policy named by --config / --config-from / --repository. Throws ConfigError or UsageError. */
export async function loadPolicy(ctx: Ctx, p: Parsed): Promise<LoadedConfig> {
  const from = str(p, 'config-from');
  if (from !== undefined && from !== 'default-branch') {
    throw new UsageError(`--config-from accepts only "default-branch", not "${from}"`);
  }
  const repository = str(p, 'repository');
  if (repository !== undefined && !REPOSITORY_RE.test(repository)) {
    throw new UsageError(`--repository must be owner/name, not "${repository}"`);
  }
  if (repository !== undefined && from === undefined) {
    throw new UsageError('--repository only applies with --config-from default-branch');
  }
  const configPath = str(p, 'config');
  return obtainConfig(
    {
      cwd: ctx.io.cwd,
      env: ctx.io.env,
      fromDefaultBranch: from === 'default-branch',
      ...(configPath !== undefined ? { configPath } : {}),
      ...(repository !== undefined ? { repository } : {}),
      // Only build a transport (and resolve tokens) when GitHub is read.
      ...(from === 'default-branch' ? { transport: await ctx.transport() } : {}),
    },
    ctx.run,
  );
}

/** The caller's numbers, with "not supplied" kept apart from 0. */
export function requestFields(p: Parsed): Omit<Request, 'intent'> {
  const out: Omit<Request, 'intent'> = {};
  const estimate = num(p, 'estimate');
  const inFlight = num(p, 'in-flight');
  const prs = num(p, 'prs');
  if (estimate !== undefined) out.estimateMinutes = estimate;
  if (inFlight !== undefined) out.inFlightMinutes = inFlight;
  if (prs !== undefined) out.prsInFlight = prs;
  return out;
}

export function parseIntents(p: Parsed, required: boolean): Intent[] {
  const raw = list(p, 'intent');
  if (raw.length === 0 && required) {
    throw new UsageError(`--intent is required (one of ${INTENTS.join(', ')})`);
  }
  const out: Intent[] = [];
  for (const v of raw) {
    if (!(INTENTS as readonly string[]).includes(v)) {
      throw new UsageError(`unknown intent "${v}" (expected one of ${INTENTS.join(', ')})`);
    }
    if (!out.includes(v as Intent)) out.push(v as Intent);
  }
  return out;
}

/**
 * Reports for facts that could not be used: every spending intent pauses
 * with `facts.invalid`, carrying the reason. The rest of each report comes
 * from the real policy step over empty facts, so its shape is the usual one.
 */
export function invalidFactsReports(
  config: Config,
  configSource: ConfigSource,
  requests: Request[],
  now: Date,
  err: FactsError,
): Report[] {
  const placeholder: Facts = {
    schemaVersion: 1,
    tool: { name: TOOL.name, version: TOOL.version },
    collectedAt: now.toISOString(),
    repository: config.github.repository,
    account: { ...config.github.account },
    defaultBranch: null,
    usage: null,
    activity: null,
    health: null,
    failures: null,
    pullRequests: null,
    // A repository-level error marks every section as explained, so only facts.invalid is reported.
    errors: [{ source: 'repository', kind: 'invalid_response', message: 'no usable facts' }],
  };
  const detail = err.errors.slice(0, 5).join('; ');
  const more = err.errors.length > 5 ? ` (+${err.errors.length - 5} more)` : '';
  const message = `The facts could not be used: ${err.message}${detail ? `: ${detail}${more}` : ''}`;
  return decide({ config, configSource, facts: placeholder, requests, now }).map((r) => {
    const reasons = r.reasons.filter((f) => !(f.code === 'collect.failed' && f.data?.source === 'repository'));
    if (codeApplies('facts.invalid', r.intent)) reasons.unshift(finding('facts.invalid', message));
    const decision: Decision = reasons.some((f) => f.severity === 'pause') ? 'pause' : reasons.length ? 'wait' : 'proceed';
    return { ...r, reasons, decision, exitCode: EXIT[decision], facts: { ...r.facts, status: 'unusable' as const } };
  });
}

interface Evaluated {
  reports: Report[];
  overall: Decision;
}

async function evaluateWith(
  ctx: Ctx,
  loaded: LoadedConfig,
  requests: Request[],
  opts: { factsPath?: string; replay: boolean },
): Promise<Evaluated> {
  const now = ctx.now();
  let reports: Report[];
  try {
    const { facts, sha256 } = await obtainFacts(
      {
        config: loaded.config,
        cwd: ctx.io.cwd,
        env: ctx.io.env,
        now,
        ...(opts.factsPath !== undefined ? { factsPath: opts.factsPath } : { transport: await ctx.transport() }),
      },
      ctx.run,
    );
    reports = decide({
      config: loaded.config,
      configSource: loaded.source,
      facts,
      factsSha256: sha256,
      requests,
      // Replay evaluates at facts.collectedAt (the policy's default); everything else at the real time.
      ...(opts.replay ? {} : { now }),
    }, ctx.run);
  } catch (err) {
    if (!(err instanceof FactsError)) throw err;
    reports = invalidFactsReports(loaded.config, loaded.source, requests, now, err);
    if (opts.replay) reports = reports.map((r) => ({ ...r, evaluation: { mode: 'replay' } }));
  }
  return { reports, overall: worstDecision(reports.map((r) => r.decision)) };
}

/**
 * The JSON shape: one intent prints its Report unchanged; several print
 * `{ schemaVersion, decision, exitCode, expiresAt, reports }` where decision
 * is the most restrictive and expiresAt the earliest.
 */
export function reportsJson(reports: Report[], overall: Decision): unknown {
  // One report: the Report itself, with the additive kind "report".
  if (reports.length === 1) {
    const { schemaVersion, ...rest } = reports[0]!;
    return { schemaVersion, kind: 'report', ...rest };
  }
  const expiresAt = reports.map((r) => r.expiresAt).sort()[0] ?? null;
  return { schemaVersion: 1, kind: 'reports', decision: overall, exitCode: EXIT[overall], expiresAt, reports };
}

function printWarnings(ctx: Ctx, loaded: LoadedConfig): void {
  for (const w of loaded.warnings) ctx.io.stderr(`ci-brake: policy warning: ${plain(w)}\n`);
}

export async function cmdCheck(ctx: Ctx, p: Parsed): Promise<number> {
  if (p.positionals.length) throw new UsageError(`check takes no arguments (got "${p.positionals[0]}")`);
  const intents = parseIntents(p, true);
  const fields = requestFields(p);
  const loaded = await loadPolicy(ctx, p);
  const factsPath = str(p, 'facts');
  const { reports, overall } = await evaluateWith(ctx, loaded, intents.map((intent) => ({ intent, ...fields })), {
    replay: false,
    ...(factsPath !== undefined ? { factsPath } : {}),
  });
  return finish(ctx, p, loaded, reports, overall);
}

export async function cmdReplay(ctx: Ctx, p: Parsed): Promise<number> {
  if (str(p, 'facts') !== undefined) throw new UsageError('replay takes the facts file as its argument, not --facts');
  if (p.positionals.length !== 1) throw new UsageError('replay needs exactly one facts file: ci-brake replay <facts.json> --intent <intent>');
  const intents = parseIntents(p, true);
  const fields = requestFields(p);
  const loaded = await loadPolicy(ctx, p);
  const { reports, overall } = await evaluateWith(ctx, loaded, intents.map((intent) => ({ intent, ...fields })), {
    replay: true,
    factsPath: p.positionals[0]!,
  });
  return finish(ctx, p, loaded, reports, overall);
}

function finish(ctx: Ctx, p: Parsed, loaded: LoadedConfig, reports: Report[], overall: Decision): number {
  if (bool(p, 'json')) {
    ctx.io.stdout(json(reportsJson(reports, overall)));
  } else {
    printWarnings(ctx, loaded);
    ctx.io.stdout(renderReports(reports, overall, { color: useColor(ctx.io.isTTY, ctx.io.env), width: terminalWidth(ctx.io.env) }));
  }
  return EXIT[overall];
}

export const STATUS_FLAGS: FlagSpecs = {
  ...POLICY_FLAGS,
  'in-flight': { kind: 'decimal' },
  prs: { kind: 'integer' },
  facts: { kind: 'string' },
  json: { kind: 'bool' },
  help: { kind: 'bool', short: 'h' },
};

/** Every intent's decision and top reason, plus the usage summary. Exit 0 unless the policy is invalid. */
export async function cmdStatus(ctx: Ctx, p: Parsed): Promise<number> {
  if (p.positionals.length) throw new UsageError(`status takes no arguments (got "${p.positionals[0]}")`);
  const fields = requestFields(p);
  const loaded = await loadPolicy(ctx, p);
  const factsPath = str(p, 'facts');
  const { reports } = await evaluateWith(ctx, loaded, INTENTS.map((intent) => ({ intent, ...fields })), {
    replay: false,
    ...(factsPath !== undefined ? { factsPath } : {}),
  });
  if (bool(p, 'json')) {
    const usage = reports.find((r) => r.usage !== null)?.usage ?? null;
    ctx.io.stdout(
      json({
        schemaVersion: 1,
        kind: 'status',
        decidedAt: reports[0]?.decidedAt ?? null,
        expiresAt: reports.map((r) => r.expiresAt).sort()[0] ?? null,
        usage,
        intents: statusRows(reports),
        reports,
      }),
    );
  } else {
    printWarnings(ctx, loaded);
    ctx.io.stdout(renderStatus(reports, { color: useColor(ctx.io.isTTY, ctx.io.env), width: terminalWidth(ctx.io.env) }));
  }
  return EXIT.proceed;
}
