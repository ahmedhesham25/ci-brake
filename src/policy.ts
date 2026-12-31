/**
 * The pure decision step. No clock, no network, no I/O: the same input always
 * gives the same report.
 *
 * Every rule produces findings; findings that do not apply to the intent are
 * dropped (see APPLICABILITY), active owner exceptions move the codes they
 * name to `overridden`, and the worst remaining severity decides.
 */
import {
  APPLICABILITY,
  DEFAULT_MAX_FACTS_AGE_SECONDS,
  DEFAULT_TTL_SECONDS,
  EXIT,
  INTENTS,
  REASON_CODES,
  codeApplies,
} from './codes.js';
import { assessUsage, type PeriodCap } from './policy/usage.js';
import { finding, list, round6, round6OrNull } from './policy/format.js';
import { assessConcurrency, assessFailures, assessHealth } from './policy/runs.js';
import { dayOf, isActiveAt, isPeriod, periodOf, recentWindowStartMs } from './time.js';
import {
  FACTS_SCHEMA_VERSION,
  REPORT_SCHEMA_VERSION,
  type CollectError,
  type Decision,
  type EvaluateInput,
  type Exception,
  type Finding,
  type Intent,
  type ReasonCode,
  type Report,
  type Request,
  type RuleGroup,
  type RuleStatus,
} from './types.js';
import { TOOL } from './version.js';

/** Facts dated further ahead of `now` than this are invalid, not merely early. */
const FUTURE_TOLERANCE_SECONDS = 60;
/** Slack for the facts' recent-run window: the collector starts it on a whole second and rounds its length. */
const WINDOW_TOLERANCE_HOURS = 5 / 3600;

const RULE_GROUPS: readonly RuleGroup[] = [
  'accounting',
  'budget',
  'runaway',
  'failures',
  'health',
  'concurrency',
  'estimate',
];

/** Optional config sections whose absence disables a rule group. */
const OPTIONAL_GROUPS = ['runaway', 'failures', 'health', 'concurrency'] as const;

type ExceptionStatus = Report['exceptions'][number]['status'];

/**
 * An exception is active only before it expires, for its intents, and, when
 * it has a period cap, in that cap's period: its overrides were approved
 * together with the cap, so they never apply in another period.
 */
function exceptionStatus(e: Exception, intent: Intent, now: Date): ExceptionStatus {
  if (!isActiveAt(e.expires, now)) return 'expired';
  if (e.periodCap !== undefined && e.periodCap.period !== periodOf(now)) return 'out-of-period';
  if (e.intents !== undefined && !e.intents.includes(intent)) return 'not-applicable';
  return 'active';
}

/** Whether two price maps have the same keys and the same prices. */
function samePrices(a: Record<string, number>, b: Record<string, number>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && a[k] === b[k]);
}

/** A caller number that may only tighten a decision: finite and ≥ 0, else invalid. */
function nonNegative(v: number | null | undefined): number | null | 'invalid' {
  if (v === undefined || v === null) return null;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 'invalid';
}

/**
 * Throws a TypeError for an intent outside INTENTS: that is a programming
 * error, and no rule applies to an unknown intent, so a report for one
 * could only say proceed.
 */
export function evaluate(input: EvaluateInput): Report {
  const { facts, config, request } = input;
  const intent = request.intent;
  if (!(INTENTS as readonly unknown[]).includes(intent)) {
    throw new TypeError(`evaluate: unknown intent "${String(intent)}" (expected one of ${INTENTS.join(', ')})`);
  }
  const unit = config.budget.unit;
  const findings: Finding[] = [];

  // --- Time and facts integrity.
  const collectedMs = Date.parse(facts.collectedAt);
  let now = input.now ?? new Date(collectedMs);
  if (!Number.isFinite(now.getTime())) {
    // A report dated at the epoch is already expired: nobody can act on it.
    now = new Date(0);
    findings.push(finding('facts.invalid', 'There is no valid evaluation time: facts.collectedAt is not a timestamp.'));
  }
  const ageSeconds = Number.isFinite(collectedMs) ? (now.getTime() - collectedMs) / 1000 : 0;
  const maxAge = config.decision?.maxFactsAgeSeconds ?? DEFAULT_MAX_FACTS_AGE_SECONDS;
  if (!Number.isFinite(collectedMs)) {
    if (input.now !== undefined) findings.push(finding('facts.invalid', 'facts.collectedAt is not a timestamp.'));
  } else if (ageSeconds < -FUTURE_TOLERANCE_SECONDS) {
    findings.push(
      finding('facts.invalid', `The facts are dated ${Math.round(-ageSeconds)} s in the future.`, {
        collectedAt: facts.collectedAt,
      }),
    );
  } else if (ageSeconds > maxAge) {
    findings.push(
      finding('facts.stale', `The facts are ${Math.round(ageSeconds)} s old (largest allowed ${maxAge} s); collect again.`, {
        ageSeconds: round6(ageSeconds),
        maxFactsAgeSeconds: maxAge,
      }),
    );
  }
  if (facts.schemaVersion !== FACTS_SCHEMA_VERSION) {
    findings.push(finding('facts.invalid', `Facts schema version ${String(facts.schemaVersion)} is not supported.`));
  }
  if (facts.repository.toLowerCase() !== config.github.repository.toLowerCase()) {
    findings.push(
      finding('facts.invalid', `The facts describe ${facts.repository}, not ${config.github.repository}.`, {
        factsRepository: facts.repository,
        configRepository: config.github.repository,
      }),
    );
  }
  if (
    facts.account.type !== config.github.account.type ||
    facts.account.login.toLowerCase() !== config.github.account.login.toLowerCase()
  ) {
    findings.push(finding('facts.invalid', 'The facts describe a different billing account than the configuration.'));
  }
  if (config.accounting.mode === 'billing' && config.github.account.type !== 'organization') {
    findings.push(
      finding(
        'accounting.experimental',
        `Billing usage for a${config.github.account.type === 'user' ? ' user' : 'n enterprise'} account is not verified end to end; organization billing is the supported path${config.github.account.type === 'user' ? ' and estimated mode is the documented path for personal accounts' : ''}.`,
        { accountType: config.github.account.type },
      ),
    );
  }

  // --- Collector errors. A section that is null because of one is reported once.
  const errored = new Set<CollectError['source']>();
  for (const e of facts.errors) {
    errored.add(e.source);
    const data: Record<string, unknown> = { source: e.source, kind: e.kind, status: e.status ?? null };
    findings.push(
      e.kind === 'auth'
        ? finding('auth.insufficient', `The credential cannot read ${e.source}: ${e.message}`, data)
        : finding('collect.failed', `Reading ${e.source} failed (${e.kind}): ${e.message}`, data),
    );
  }
  const covered = (...sources: Array<CollectError['source']>) =>
    errored.has('repository') || sources.some((s) => errored.has(s));
  const missingSection = (section: string) =>
    findings.push(finding('facts.invalid', `The facts lack the ${section} section and report no error for it.`, { section }));

  // --- Estimate.
  const estimateRaw = nonNegative(request.estimateMinutes);
  const inFlightRaw = nonNegative(request.inFlightMinutes);
  const suppliedMinutes = estimateRaw === 'invalid' ? null : estimateRaw;
  const inFlightMinutes = inFlightRaw === 'invalid' ? null : inFlightRaw;
  const configuredMinutes = intent === 'cancel' ? null : (config.estimates?.[intent] ?? null);
  const candidates = [suppliedMinutes, configuredMinutes].filter((v): v is number => v !== null);
  const usedMinutes = candidates.length ? Math.max(...candidates) : null;
  const toUnit = (m: number) => (unit === 'usd' ? m * (config.budget.pricePerMinute ?? 0) : m);
  const estimateAmount = usedMinutes === null ? null : toUnit(usedMinutes);
  const inFlightAmount = inFlightMinutes === null ? null : toUnit(inFlightMinutes);
  if (estimateRaw === 'invalid') {
    findings.push(finding('estimate.missing', 'The supplied estimate is not a number ≥ 0.', { supplied: String(request.estimateMinutes) }));
  } else if (usedMinutes === null && intent !== 'cancel') {
    findings.push(finding('estimate.missing', `No estimate was supplied or configured for ${intent}.`, { intent }));
  }
  if (inFlightRaw === 'invalid') {
    findings.push(
      finding('estimate.in_flight_missing', 'The supplied in-flight estimate is not a number ≥ 0.', {
        supplied: String(request.inFlightMinutes),
      }),
    );
  } else if (inFlightMinutes === null) {
    if (config.budget.requireInFlight) {
      findings.push(finding('estimate.in_flight_missing', 'The policy requires an in-flight estimate and none was supplied.'));
    } else if (facts.pullRequests && facts.pullRequests.open.length > 0) {
      findings.push(
        finding(
          'estimate.in_flight_assumed_zero',
          `No in-flight estimate was supplied although ${facts.pullRequests.open.length} PR(s) are open; in-flight work was counted as zero.`,
          { openPullRequests: facts.pullRequests.open.length },
        ),
      );
    }
  }
  const need = (estimateAmount ?? 0) + (inFlightAmount ?? 0);
  // A caller PR count can only raise the measured count; an invalid one pauses like an invalid estimate.
  const prsSupplied = request.prsInFlight;
  const prsInvalid =
    prsSupplied !== undefined &&
    prsSupplied !== null &&
    !(typeof prsSupplied === 'number' && Number.isInteger(prsSupplied) && prsSupplied >= 0);
  if (prsInvalid) {
    findings.push(
      finding('estimate.missing', 'The supplied PR count (prsInFlight) is not a whole number ≥ 0.', {
        field: 'prsInFlight',
        supplied: String(prsSupplied),
      }),
    );
  }

  // --- Exceptions (statuses first: a period cap feeds the budget rules).
  const exceptions = config.exceptions ?? [];
  const statuses = exceptions.map((e) => exceptionStatus(e, intent, now));
  const activeExceptions = exceptions.filter((_, i) => statuses[i] === 'active');
  const period = periodOf(now);
  const capException = activeExceptions.find((e) => e.periodCap?.period === period);
  const cap: PeriodCap | null =
    capException?.periodCap !== undefined
      ? { exceptionId: capException.id, ...capException.periodCap }
      : null;

  // --- Usage and budget.
  let usageView: Report['usage'] = null;
  let capUsed = false;
  if (config.accounting.mode === 'billing' && facts.activity === null && !covered('activity')) {
    missingSection('activity');
  }
  if (config.accounting.mode === 'billing' && facts.activity !== null && Number.isFinite(collectedMs)) {
    // The freshness rule relies on the facts' window: it must reach as far back as this policy's would.
    const required = (collectedMs - recentWindowStartMs(collectedMs, config.accounting.staleAfterHours)) / 3_600_000;
    const window = facts.activity.recentWindowHours;
    if (!(window >= required - WINDOW_TOLERANCE_HOURS)) {
      findings.push(
        finding(
          'facts.invalid',
          `Recent runs were checked over ${round6(window)} h, but the policy needs ${round6(required)} h (staleAfterHours, and at least back to 00:00 UTC yesterday).`,
          { recentWindowHours: window, requiredHours: round6(required) },
        ),
      );
    }
  }
  if (facts.usage === null) {
    if (!covered('billing', 'estimate')) {
      findings.push(finding('accounting.unavailable', 'No usage was collected and no error explains why.'));
    }
  } else if (facts.usage.source !== config.accounting.mode) {
    findings.push(
      finding(
        'facts.invalid',
        `The usage was collected in ${facts.usage.source} mode but the policy uses ${config.accounting.mode} mode.`,
        { factsSource: facts.usage.source, configMode: config.accounting.mode },
      ),
    );
  } else if (config.accounting.mode === 'estimated' && facts.usage.prices === undefined) {
    findings.push(
      finding('facts.invalid', 'The estimated usage does not record the prices it was priced with; collect again.'),
    );
  } else if (
    config.accounting.mode === 'estimated' &&
    !samePrices(facts.usage.prices ?? {}, config.accounting.estimated?.prices ?? {})
  ) {
    findings.push(
      finding(
        'facts.invalid',
        "The usage was estimated with other prices than the policy's accounting.estimated.prices; collect again.",
      ),
    );
  } else if (!isPeriod(facts.usage.period) || facts.usage.period !== period) {
    findings.push(
      finding('facts.invalid', `The usage describes period ${String(facts.usage.period)}, not ${period}; collect again.`, {
        factsPeriod: facts.usage.period,
        period,
      }),
    );
  } else {
    const result = assessUsage({
      config,
      usage: facts.usage,
      activity: facts.activity,
      now,
      today: dayOf(now),
      cap,
      need,
    });
    usageView = result.view;
    capUsed = result.capUsed;
    findings.push(...result.findings);
  }

  // --- Failures.
  let failuresView: Report['failures'] = null;
  if (config.failures) {
    if (facts.failures === null) {
      if (!covered('failures')) missingSection('failures');
    } else if (facts.failures.windowHours !== config.failures.windowHours) {
      findings.push(
        finding(
          'facts.invalid',
          `Failed runs were collected over ${facts.failures.windowHours} h, but the policy window is ${config.failures.windowHours} h.`,
        ),
      );
    } else {
      const result = assessFailures(config.failures, facts.failures, now);
      failuresView = result.view;
      findings.push(...result.findings);
    }
  }

  // --- Default branch health.
  let healthView: Report['health'] = null;
  // The configured branch, or else the default branch the facts read from GitHub.
  const healthBranch = config.github.defaultBranch ?? facts.defaultBranch;
  if (config.health) {
    if (facts.health === null) {
      if (!covered('health')) {
        findings.push(finding('main.unknown', 'The default branch CI state was not collected.'));
      }
    } else if (healthBranch === null || facts.health.branch !== healthBranch) {
      findings.push(
        finding(
          'facts.invalid',
          healthBranch === null
            ? `Health was read for ${facts.health.branch}, but the facts name no default branch to check it against.`
            : `Health was read for ${facts.health.branch}, not ${healthBranch}.`,
        ),
      );
    } else {
      const result = assessHealth(config.health, facts.health);
      healthView = result.view;
      findings.push(...result.findings);
    }
  }

  // --- Concurrency.
  let concurrencyView: Report['concurrency'] = null;
  if (config.concurrency) {
    if (facts.pullRequests === null && !covered('pullRequests')) missingSection('pullRequests');
    const prs = prsInvalid ? null : (prsSupplied ?? null);
    const result = assessConcurrency(config.concurrency, facts.pullRequests, prs);
    concurrencyView = result.view;
    findings.push(...result.findings);
  }

  // --- Applicability, overrides, notices.
  const applicable = findings.filter((f) => codeApplies(f.code, intent));
  const reasons: Finding[] = [];
  const overridden: Report['overridden'] = [];
  let notices: Finding[] = [];
  const applied = new Map<string, ReasonCode[]>();
  for (const f of applicable) {
    if (f.severity === 'notice') {
      notices.push(f);
      continue;
    }
    const by = REASON_CODES[f.code].overridable
      ? activeExceptions.find((e) => e.overrides?.includes(f.code))
      : undefined;
    if (by) {
      overridden.push({ ...f, exceptionId: by.id });
      const codes = applied.get(by.id) ?? [];
      if (!codes.includes(f.code)) codes.push(f.code);
      applied.set(by.id, codes);
    } else {
      reasons.push(f);
    }
  }

  exceptions.forEach((e, i) => {
    if (statuses[i] === 'expired') {
      notices.push(
        finding('exception.expired', `Owner exception ${e.id} expired (${e.expires}) and has no effect.`, {
          exceptionId: e.id,
          expires: e.expires,
        }),
      );
    } else if (statuses[i] === 'active') {
      const codes = applied.get(e.id) ?? [];
      const usedCap = capUsed && cap?.exceptionId === e.id;
      if (codes.length || usedCap) {
        const parts: string[] = [];
        if (codes.length) parts.push(`overrode ${list(codes)}`);
        if (usedCap) parts.push(`set the ${cap.period} period cap`);
        notices.push(
          finding('exception.applied', `Owner exception ${e.id} (approved by ${e.approvedBy}) ${parts.join(' and ')}.`, {
            exceptionId: e.id,
            overrides: codes,
            periodCap: usedCap ? cap.period : null,
          }),
        );
      }
    }
  });

  const rules = {} as Record<RuleGroup, RuleStatus>;
  for (const group of RULE_GROUPS) {
    if (!APPLICABILITY[group].includes(intent)) rules[group] = 'not-applicable';
    else if ((OPTIONAL_GROUPS as readonly string[]).includes(group) && config[group as (typeof OPTIONAL_GROUPS)[number]] === undefined) {
      rules[group] = 'disabled';
      notices.push(finding('rule.disabled', `The ${group} rule is not configured, so it was not checked.`, { rule: group }));
    } else rules[group] = 'applied';
  }

  const untrusted =
    input.configSource && !input.configSource.trusted
      ? finding(
          'config.untrusted',
          `The configuration was read from ${input.configSource.location}, which whoever runs the check can edit.`,
          { location: input.configSource.location },
        )
      : null;
  if (untrusted) notices.push(untrusted);

  if (intent === 'cancel') {
    // Cancelling reduces spend: nothing blocks it, and nothing else is worth saying.
    reasons.length = 0;
    overridden.length = 0;
    applied.clear();
    notices = [finding('intent.never_blocked', 'Cancelling runs reduces spend and is never blocked.')];
    if (untrusted) notices.push(untrusted);
  }

  const severityRank = (f: Finding) => (f.severity === 'pause' ? 0 : 1);
  reasons.sort((a, b) => severityRank(a) - severityRank(b));
  const decision: Decision = reasons.some((r) => r.severity === 'pause')
    ? 'pause'
    : reasons.length
      ? 'wait'
      : 'proceed';
  const ttl = config.decision?.ttlSeconds ?? DEFAULT_TTL_SECONDS;

  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    tool: { name: TOOL.name, version: TOOL.version },
    decision,
    exitCode: EXIT[decision],
    intent,
    decidedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttl * 1000).toISOString(),
    reasons,
    overridden,
    notices,
    rules,
    usage: usageView,
    health: healthView,
    failures: failuresView,
    concurrency: concurrencyView,
    estimate: {
      unit,
      suppliedMinutes: round6OrNull(suppliedMinutes),
      configuredMinutes: round6OrNull(configuredMinutes),
      usedMinutes: round6OrNull(usedMinutes),
      amount: round6OrNull(estimateAmount),
      inFlightMinutes: round6OrNull(inFlightMinutes),
      inFlightAmount: round6OrNull(inFlightAmount),
    },
    exceptions: exceptions.map((e, i) => ({
      id: e.id,
      status: statuses[i] ?? 'expired',
      expires: e.expires,
      approvedBy: e.approvedBy,
      applied: applied.get(e.id) ?? [],
    })),
    config: input.configSource ? { ...input.configSource } : null,
    facts: { collectedAt: facts.collectedAt, ageSeconds: round6(ageSeconds), sha256: input.factsSha256 ?? null },
    evaluation: { mode: input.now !== undefined ? 'live' : 'replay' },
  };
}

/** One report per intent over the same facts (for `status`). */
export function evaluateAll(
  input: Omit<EvaluateInput, 'request'> & { request?: Omit<Request, 'intent'> },
): Record<Intent, Report> {
  const out = {} as Record<Intent, Report>;
  for (const intent of INTENTS) out[intent] = evaluate({ ...input, request: { ...input.request, intent } });
  return out;
}
