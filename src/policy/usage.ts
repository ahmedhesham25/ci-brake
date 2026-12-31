/**
 * Accounting and budget rules over one period's usage facts.
 *
 * Observed usage is a lower bound whenever coverage is incomplete: it can trip
 * a limit, never clear one. A total that cannot be established in the
 * configured unit is null, never a guess.
 */
import { addDays, dayStartMs, isDay, periodStart } from '../time.js';
import type { ActivityFacts, ComputeRow, Config, Finding, UsageFacts, UsageView } from '../types.js';
import { amount, finding, list, round6, round6OrNull, usd } from './format.js';

const HOUR_MS = 3_600_000;

export interface PeriodCap {
  exceptionId: string;
  period: string;
  amount: number;
  baseline: number;
}

export interface UsageInput {
  config: Config;
  usage: UsageFacts;
  /** Null when not collected (the caller reports why). */
  activity: ActivityFacts | null;
  now: Date;
  /** The UTC day of `now`, inside `usage.period`. */
  today: string;
  /** The applicable owner cap for `usage.period`, if any. */
  cap: PeriodCap | null;
  /** Estimate plus in-flight work, in the budget unit. */
  need: number;
}

export interface UsageResult {
  view: UsageView;
  findings: Finding[];
  /** Whether `cap` was evaluated (it stood in for, or tightened, the period total). */
  capUsed: boolean;
}

interface Totals {
  observed: number | null;
  today: number | null;
  yesterday: number | null;
}

export function assessUsage(input: UsageInput): UsageResult {
  const { config, usage, activity, now, today, cap } = input;
  // Every amount compared with a threshold is rounded to 6 decimals first,
  // the precision reports carry: $0.3 + $0.6 + $0.1 is $1, not 0.9999999999999999.
  const need = round6(input.need);
  const unit = config.budget.unit;
  const billing = config.accounting.mode === 'billing';
  const findings: Finding[] = [];

  const pStart = periodStart(usage.period);
  const available = config.accounting.availableFrom;
  const from = available !== undefined && available > pStart ? available : pStart;
  const complete = from === pStart;
  const yesterday = addDays(today, -1);

  // --- Integrity: rows that cannot be true make every total untrustworthy.
  const contradictions = findContradictions(usage, today);
  if (contradictions.length) {
    findings.push(
      finding('accounting.contradictory', `Usage data is inconsistent: ${list(contradictions, 3)}.`, {
        problems: contradictions,
      }),
    );
  }

  // --- Which rows count toward this repository's budget.
  const filter =
    billing && config.accounting.repositories
      ? new Set(config.accounting.repositories.map((r) => r.toLowerCase()))
      : null;
  // An empty name (hand-written facts; the collector writes null) is no repository too.
  const repoOf = (r: ComputeRow) => (r.repository === null || r.repository === '' ? null : r.repository);
  const counted = usage.compute.filter((r) => {
    const repo = repoOf(r);
    return filter === null || (repo !== null && filter.has(repo.toLowerCase()));
  });
  const unsupported: string[] = [];
  const unattributed = filter === null ? 0 : usage.compute.filter((r) => repoOf(r) === null).length;
  if (unattributed > 0) {
    unsupported.push(`${unattributed} usage row(s) carry no repository, so accounting.repositories cannot be applied`);
  }

  // --- Amount of one row in the budget unit.
  let rowAmount: (r: ComputeRow) => number;
  if (unit === 'minutes') {
    const sku = config.accounting.minutesSku ?? '';
    const others = [...new Set(counted.filter((r) => r.sku !== sku && r.minutes > 0).map((r) => r.sku))].sort();
    if (others.length) unsupported.push(`minutes on other SKUs (${others.join(', ')}) cannot be totalled as ${sku}`);
    rowAmount = (r) => (r.sku === sku ? r.minutes : 0);
  } else {
    const unpriced = counted.filter((r) => r.grossUsd === null).length;
    if (unpriced) unsupported.push(`${unpriced} usage row(s) have no USD amount`);
    if (usage.unpricedLabels.length) {
      unsupported.push(`jobs ran on unpriced runner labels (${list([...usage.unpricedLabels].sort())})`);
    }
    rowAmount = (r) => r.grossUsd ?? 0;
  }
  if (unsupported.length) {
    findings.push(
      finding('accounting.unsupported', `Usage cannot be totalled in ${unit}: ${unsupported.join('; ')}.`, {
        unit,
        problems: unsupported,
      }),
    );
  }

  // Coverage that starts in the future covers nothing: every total would be 0
  // whatever the rows say, and a cap could never bind.
  const notYet = from > today;
  if (notYet) {
    findings.push(
      finding(
        'accounting.unavailable',
        `Usage is trusted only from ${from} (accounting.availableFrom), which is after today (${today}), so no usage can be counted yet.`,
        { availableFrom: from, today },
      ),
    );
  }

  const known = contradictions.length === 0 && unsupported.length === 0 && !notYet;
  const totals: Totals = known
    ? {
        observed: round6(sum(counted.filter((r) => r.day >= from && r.day <= today), rowAmount)),
        today: round6(sum(counted.filter((r) => r.day === today), rowAmount)),
        yesterday: round6(sum(counted.filter((r) => r.day === yesterday), rowAmount)),
      }
    : { observed: null, today: null, yesterday: null };
  const observed = totals.observed;
  const periodToDate = complete ? observed : null;

  if (usage.truncated) {
    findings.push(
      finding('collect.truncated', 'The run listing for usage hit an API limit, so usage is only a lower bound.', {
        source: 'estimate',
      }),
    );
  }

  // --- Holes: covered days the reporting lag cannot explain.
  const missingDays: string[] = [];
  if (billing && activity) {
    const usageDays = new Set(counted.filter((r) => r.minutes > 0).map((r) => r.day));
    const checked = new Set(activity.checkedDays);
    const billable = new Set(activity.billableRunDays);
    const ran: string[] = [];
    const unchecked: string[] = [];
    for (let d = from, last = addDays(today, -2); d <= last; d = addDays(d, 1)) {
      if (usageDays.has(d)) continue;
      if (billable.has(d)) ran.push(d);
      else if (!checked.has(d)) unchecked.push(d);
    }
    missingDays.push(...[...ran, ...unchecked].sort());
    if (missingDays.length) {
      const parts: string[] = [];
      if (ran.length) parts.push(`billable runs ran on ${list(ran)} but no usage is reported`);
      if (unchecked.length) parts.push(`${list(unchecked)} had no usage and were not checked for runs`);
      findings.push(
        finding('accounting.missing_days', `Usage has holes: ${parts.join('; ')}.`, { missing: ran, unchecked }),
      );
    }
  }

  // --- Freshness: is the newest reported day recent enough?
  // Age runs from 00:00 UTC of the newest day: the conservative basis, since
  // a usage item says usage was reported for that day, not when.
  const latest = usage.latestComputeDay;
  const ageHours = latest !== null && isDay(latest) ? (now.getTime() - dayStartMs(latest)) / HOUR_MS : null;
  const recent = activity ? activity.recentBillableRun : null;
  const staleAfter = config.accounting.staleAfterHours;
  let status: UsageView['freshness']['status'];
  if (ageHours !== null && ageHours <= staleAfter) {
    status = 'current';
  } else if (!billing) {
    // Rebuilt from the runs themselves: an old newest day only means nothing ran.
    status = 'quiet';
  } else if (recent === null) {
    status = 'unknown';
  } else if (recent) {
    status = 'stale';
    const window = activity?.recentWindowHours;
    const ranRecently = window !== undefined ? `within the last ${window} h` : 'recently';
    findings.push(
      finding(
        'accounting.stale',
        latest === null
          ? `No compute usage is reported this period, but a billable run started ${ranRecently}.`
          : `Usage is reported for days through ${latest} (${Math.floor(ageHours ?? 0)} h since that day began, limit ${staleAfter} h), but a billable run started ${ranRecently}.`,
        { latestUsageDay: latest, ageHours: round6OrNull(ageHours), staleAfterHours: staleAfter },
      ),
    );
  } else {
    status = 'quiet';
    if (latest === null) {
      findings.push(
        finding('accounting.no_usage_yet', 'No compute usage is reported this period and nothing billable ran recently.'),
      );
    }
  }

  // --- Owner cap for the period.
  let capView: UsageView['cap'] = null;
  if (cap && observed !== null) {
    const used = round6(Math.max(0, observed - cap.baseline));
    const remaining = round6(cap.amount - used);
    capView = { ...cap, used, remaining };
    if (remaining <= 0) {
      findings.push(
        finding(
          'budget.cap_reached',
          `The owner cap for ${cap.period} is used up: ${amount(used, unit)} of ${amount(cap.amount, unit)}.`,
          { exceptionId: cap.exceptionId, used, amount: cap.amount },
        ),
      );
    } else if (need > remaining) {
      findings.push(
        finding(
          'budget.estimate_exceeds_cap',
          `This action needs ${amount(need, unit)} but ${amount(remaining, unit)} of the owner cap for ${cap.period} is left.`,
          { exceptionId: cap.exceptionId, need, remaining },
        ),
      );
    }
  } else if (!complete && !cap) {
    findings.push(
      finding(
        'accounting.incomplete',
        `Usage is available only from ${from}, so the ${usage.period} total cannot be established and no owner cap applies.`,
        { from, periodStart: pStart },
      ),
    );
  }

  // --- Allocation, early pause, runaway: observed trips limits even when incomplete.
  const { allocation, allowance, earlyPause } = config.budget;
  if (observed !== null) {
    const allocationLeft = round6(allocation - observed);
    if (observed >= allocation) {
      findings.push(
        finding(
          'budget.allocation_reached',
          `Usage this period is ${amount(observed, unit)}, at or above the ${amount(allocation, unit)} allocation${complete ? '' : ' (a lower bound)'}.`,
          { observed, allocation },
        ),
      );
    }
    // Checked on its own, not only below the allocation, so that overriding
    // allocation_reached alone can never make more usage give a looser decision.
    if (complete && need > allocationLeft) {
      findings.push(
        finding(
          'budget.estimate_exceeds_allocation',
          `This action needs ${amount(need, unit)} but ${amount(Math.max(0, allocationLeft), unit)} of the allocation is left.`,
          { need, remaining: allocationLeft },
        ),
      );
    }
    if (earlyPause && now.getUTCDate() < earlyPause.beforeDay && observed >= earlyPause.amount) {
      findings.push(
        finding(
          'budget.early_pause',
          `Usage reached ${amount(observed, unit)} before day ${earlyPause.beforeDay} (early-pause amount ${amount(earlyPause.amount, unit)}).`,
          { observed, amount: earlyPause.amount, beforeDay: earlyPause.beforeDay },
        ),
      );
    }
  }
  if (config.runaway) {
    const max = config.runaway.maxDaily;
    const days: Array<[string, number | null]> = [
      [today, totals.today],
      [yesterday, totals.yesterday],
    ];
    for (const [day, value] of days) {
      if (value !== null && value > max) {
        findings.push(
          finding('runaway.daily', `Usage on ${day} is ${amount(value, unit)}, above the ${amount(max, unit)} daily limit.`, {
            day,
            amount: value,
            maxDaily: max,
          }),
        );
      }
    }
  }

  // --- Money: account-level, never filtered by repository.
  const periodRows = usage.compute.filter((r) => r.day >= pStart && r.day <= today);
  const includedUsedUsd = contradictions.length === 0 ? sumOrNull(periodRows.map((r) => r.discountUsd)) : null;
  let billedUsd: number | null = null;
  if (billing) {
    if (contradictions.length === 0) {
      const net = sumOrNull(periodRows.map((r) => r.netUsd));
      billedUsd = net === null || usage.otherActionsNetUsd === null ? null : round6(net + usage.otherActionsNetUsd);
      const max = config.budget.maxBilledUsd;
      if (billedUsd === null) {
        findings.push(
          finding('accounting.unavailable', 'Billed Actions spend is unknown: the usage lacks net amounts.', {
            rule: 'budget.billed_limit',
          }),
        );
      } else if (max !== undefined && billedUsd > max) {
        findings.push(
          finding(
            'budget.billed_limit',
            `Billed Actions spend this period is ${usd(billedUsd)}, above the ${usd(max)} limit.`,
            { billedUsd, maxBilledUsd: max },
          ),
        );
      }
    }
  } else {
    findings.push(
      finding('accounting.estimated', "Usage is estimated from this repository's workflow jobs, not read from billing."),
      finding('rule.unavailable', 'Billed spend is unknown in estimated mode, so the billed-spend limit was not checked.', {
        rule: 'budget.billed_limit',
      }),
    );
  }

  const view: UsageView = {
    unit,
    source: usage.source,
    period: usage.period,
    coverage: { from, through: usage.latestComputeDay, complete, missingDays },
    observed: round6OrNull(observed),
    periodToDate: round6OrNull(periodToDate),
    today: round6OrNull(totals.today),
    yesterday: round6OrNull(totals.yesterday),
    allowance,
    allocation,
    allocationRemaining: periodToDate === null ? null : round6(allocation - periodToDate),
    reserve: round6(Math.max(0, allowance - allocation)),
    includedUsedUsd: round6OrNull(includedUsedUsd),
    billedUsd: round6OrNull(billedUsd),
    cap: capView,
    freshness: {
      latestUsageDay: latest,
      ageHours: round6OrNull(ageHours),
      recentBillableRun: recent,
      status,
    },
  };
  return { view, findings, capUsed: capView !== null };
}

function sum(rows: ComputeRow[], f: (r: ComputeRow) => number): number {
  return rows.reduce((acc, r) => acc + f(r), 0);
}

function sumOrNull(values: Array<number | null>): number | null {
  let total = 0;
  for (const v of values) {
    if (v === null) return null;
    total += v;
  }
  return total;
}

function isAmount(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

/**
 * Problems that mean the usage data cannot be true as given.
 *
 * GitHub clamps net at zero: a discount slightly above gross with net 0 is
 * normal. So net is checked against max(0, gross - discount), not against
 * gross - discount.
 */
export function findContradictions(usage: UsageFacts, today: string): string[] {
  const out: string[] = [];
  const pStart = periodStart(usage.period);
  const previousLastDay = addDays(pStart, -1);
  let newestWithMinutes: string | null = null;
  for (const [i, r] of usage.compute.entries()) {
    const at = `row ${i} (${String(r.day)}, ${String(r.sku)})`;
    if (!isDay(r.day)) {
      out.push(`${at}: day is not a calendar day`);
      continue;
    }
    if (!isAmount(r.minutes)) out.push(`${at}: minutes is negative or not a number`);
    for (const key of ['grossUsd', 'discountUsd', 'netUsd'] as const) {
      const v = r[key];
      if (v !== null && !isAmount(v)) out.push(`${at}: ${key} is negative or not a number`);
    }
    const { grossUsd: g, discountUsd: d, netUsd: n } = r;
    if (isAmount(g) && isAmount(n)) {
      const tol = Math.max(0.01, 1e-6 * g);
      if (n > g + tol) out.push(`${at}: net is above gross`);
      else if (isAmount(d) && Math.abs(n - Math.max(0, g - d)) > tol) out.push(`${at}: net does not equal gross minus discount`);
    }
    if (r.day > today) out.push(`${at}: dated after today`);
    else if (r.day < pStart && !(today === pStart && r.day === previousLastDay)) out.push(`${at}: outside the period`);
    if (isAmount(r.minutes) && r.minutes > 0 && (newestWithMinutes === null || r.day > newestWithMinutes)) {
      newestWithMinutes = r.day;
    }
  }
  const other = usage.otherActionsNetUsd;
  if (other !== null && !isAmount(other)) out.push('otherActionsNetUsd is negative or not a number');
  const latest = usage.latestComputeDay;
  if (latest !== null) {
    if (!isDay(latest)) out.push('latestComputeDay is not a calendar day');
    else if (latest > today) out.push(`latestComputeDay ${latest} is after today`);
  }
  if (newestWithMinutes !== null && (latest === null || latest < newestWithMinutes)) {
    out.push(`latestComputeDay ${latest ?? 'null'} is older than usage reported for ${newestWithMinutes}`);
  }
  return out;
}
