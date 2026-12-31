/**
 * Human-readable output. Plain text, at most ~78 columns where it can wrap,
 * colour only on the decision word and only when the caller allows it
 * (stdout is a TTY and NO_COLOR is unset).
 */
import { INTENTS, REASON_CODES } from '../codes.js';
import type { BudgetUnit, Decision, Finding, Intent, Report, UsageView } from '../types.js';
import { hintFor } from './hints.js';

export interface RenderOptions {
  color: boolean;
  /** Wrap width. Default 78. */
  width?: number;
}

const WORD: Record<Decision, string> = { proceed: 'PROCEED', wait: 'WAIT', pause: 'PAUSE' };
const COLOR: Record<Decision, string> = { proceed: '32', wait: '33', pause: '31' };

/** Whether to colour: stdout is a terminal and NO_COLOR is unset (any value disables it). */
export function useColor(isTTY: boolean | undefined, env: NodeJS.ProcessEnv): boolean {
  return isTTY === true && env.NO_COLOR === undefined && env.TERM !== 'dumb';
}

/**
 * `s` without control, bidi-override or zero-width characters (C0 and C1
 * controls become spaces). Every string that comes from facts, GitHub, the
 * policy or repository files goes through this before it is printed, so an
 * escape sequence in a GitHub message cannot rewrite the terminal.
 */
export function plain(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '');
}

/** A copy of `value` with every string (keys included) passed through plain(). */
export function plainDeep<T>(value: T): T {
  if (typeof value === 'string') return plain(value) as T;
  if (Array.isArray(value)) return value.map(plainDeep) as T;
  if (value && typeof value === 'object') {
    const out = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(value)) out[plain(k)] = plainDeep(v);
    return out as T;
  }
  return value;
}

export function decisionWord(d: Decision, color: boolean): string {
  return color ? `\u001b[1;${COLOR[d]}m${WORD[d]}\u001b[0m` : WORD[d];
}

/** The wrap width: COLUMNS when it is a whole number (at least 60), else 78. */
export function terminalWidth(env: Record<string, string | undefined>): number {
  const raw = env.COLUMNS?.trim() ?? '';
  return /^\d{1,4}$/.test(raw) ? Math.max(60, Number(raw)) : 78;
}

/** `s` cut to `width` columns, ending in "…" when cut. */
export function truncate(s: string, width: number): string {
  const chars = [...s];
  return chars.length <= width ? s : `${chars.slice(0, width - 1).join('')}…`;
}

/** Greedy word wrap; every line starts with `indent`. */
export function wrap(text: string, indent: string, width = 78): string[] {
  const words = text.replace(/\s+/g, ' ').trim().split(' ');
  const lines: string[] = [];
  let line = indent;
  for (const w of words) {
    if (line.length > indent.length && line.length + 1 + w.length > width) {
      lines.push(line);
      line = indent + w;
    } else {
      line += (line.length > indent.length ? ' ' : '') + w;
    }
  }
  if (line.length > indent.length) lines.push(line);
  return lines;
}

function group(n: number): string {
  const [int, frac] = String(n).split('.') as [string, string?];
  const g = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return frac ? `${g}.${frac}` : g;
}

/** `1,234 min` or `$12.34`. */
export function amount(unit: BudgetUnit, n: number | null): string {
  if (n === null) return 'unknown';
  if (unit === 'usd') return `$${(Math.round(n * 100) / 100).toFixed(2)}`;
  return `${group(Math.round(n * 100) / 100)} min`;
}

function minutes(n: number | null): string {
  return n === null ? 'none' : `${group(Math.round(n * 100) / 100)} min`;
}

function findingLines(f: Finding, width: number, withHint: boolean): string[] {
  const out = wrap(`${f.code} — ${REASON_CODES[f.code]?.summary ?? ''}`, '  ', width);
  const summary = REASON_CODES[f.code]?.summary;
  if (f.message && f.message !== summary) out.push(...wrap(f.message, '    ', width));
  if (withHint) out.push(...wrap(`To clear: ${hintFor(f) ?? 'see the documentation.'}`, '    ', width));
  return out;
}

export function renderUsage(u: UsageView, width = 78): string[] {
  const out: string[] = [];
  out.push(`Usage (${u.unit === 'usd' ? 'USD' : 'minutes'}, ${u.source}, period ${u.period}):`);
  const used = u.periodToDate ?? u.observed;
  const usedLabel = u.periodToDate === null && u.observed !== null ? 'at least ' : '';
  out.push(
    ...wrap(
      `used ${usedLabel}${amount(u.unit, used)} of ${amount(u.unit, u.allocation)} allocation; ` +
        `${amount(u.unit, u.allocationRemaining)} left`,
      '  ',
      width,
    ),
  );
  out.push(
    ...wrap(
      `allowance ${amount(u.unit, u.allowance)}, reserve ${amount(u.unit, u.reserve)}; ` +
        `today ${amount(u.unit, u.today)}, yesterday ${amount(u.unit, u.yesterday)}`,
      '  ',
      width,
    ),
  );
  if (u.billedUsd !== null || u.includedUsedUsd !== null) {
    out.push(`  billed $${(u.billedUsd ?? 0).toFixed(2)}; included allowance used ${u.includedUsedUsd === null ? 'unknown' : `$${u.includedUsedUsd.toFixed(2)}`}`);
  }
  if (u.cap) {
    out.push(
      ...wrap(
        `owner cap ${u.cap.exceptionId} (${u.cap.period}): ${amount(u.unit, u.cap.used)} of ${amount(u.unit, u.cap.amount)} used, ${amount(u.unit, u.cap.remaining)} left`,
        '  ',
        width,
      ),
    );
  }
  const cov = u.coverage;
  out.push(
    ...wrap(
      `coverage ${cov.from} to ${cov.through ?? 'no usage yet'}${cov.complete ? '' : ' (incomplete)'}` +
        `${cov.missingDays.length ? `, missing ${cov.missingDays.join(', ')}` : ''}; freshness ${u.freshness.status}`,
      '  ',
      width,
    ),
  );
  return out;
}

function contextLines(r: Report, width: number): string[] {
  const out: string[] = [];
  if (r.usage) out.push('', ...renderUsage(r.usage, width));
  if (r.health) out.push(`Default branch ${r.health.branch} @ ${r.health.sha.slice(0, 12)}: ${r.health.state}`);
  if (r.concurrency && r.concurrency.limit !== null) {
    out.push(`Ready-PR slots: ${r.concurrency.used ?? 'unknown'} of ${r.concurrency.limit} used`);
  }
  if (r.config) out.push(`Policy: ${r.config.location}${r.config.trusted ? ' (default branch)' : ' (working tree)'}`);
  out.push(factsLine(r));
  return out;
}

function factsLine(r: Report): string {
  const invalid = r.reasons.some((f) => f.code === 'facts.invalid');
  // `status` marks facts that could not be used, for every intent (cancel has no facts.invalid reason).
  if (r.facts.status === 'unusable' || (invalid && r.facts.sha256 === null && r.usage === null)) {
    return `Facts: not usable${invalid ? ' (see facts.invalid)' : ''}`;
  }
  const age = Math.round(r.facts.ageSeconds);
  return age < 0
    ? `Facts: collected ${r.facts.collectedAt}, ${-age} s from the future`
    : `Facts: collected ${r.facts.collectedAt}, ${age} s old`;
}

/** The decision, its reasons, overrides, notices and the estimate: what differs per intent. */
function decisionLines(r: Report, opts: RenderOptions): string[] {
  const width = opts.width ?? 78;
  const out: string[] = [];
  out.push(`${decisionWord(r.decision, opts.color)}  ${r.intent}`);
  const mode = r.evaluation?.mode;
  if (mode === 'replay') out.push('  REPLAY: evaluated at the facts\' collection time; not a live decision');
  else if (mode === 'demo') out.push('  DEMO: not a live decision');
  out.push(`  decided ${r.decidedAt}`);
  out.push(`  valid until ${r.expiresAt}`);

  if (r.reasons.length) {
    out.push('', `Blocking (${r.reasons.length}):`);
    for (const f of r.reasons) out.push(...findingLines(f, width, true));
  }
  if (r.overridden.length) {
    out.push('', `Overridden by owner exceptions (${r.overridden.length}):`);
    for (const f of r.overridden) {
      out.push(...wrap(`${f.code} — overridden by ${f.exceptionId}`, '  ', width));
      out.push(...wrap(f.message, '    ', width));
    }
  }
  const active = r.exceptions.filter((e) => e.status === 'active' && e.applied.length);
  if (active.length) {
    out.push('', 'Exceptions applied:');
    for (const e of active) out.push(...wrap(`${e.id} (approved by ${e.approvedBy}, expires ${e.expires}): ${e.applied.join(', ')}`, '  ', width));
  }
  if (r.notices.length) {
    out.push('', `Notices (${r.notices.length}):`);
    for (const f of r.notices) out.push(...wrap(`${f.code} — ${f.message}`, '  ', width));
  }
  if (r.intent !== 'cancel') {
    const e = r.estimate;
    const parts = [`${minutes(e.usedMinutes)} estimated`];
    if (e.suppliedMinutes !== null || e.configuredMinutes !== null) {
      parts.push(`(given ${minutes(e.suppliedMinutes)}, policy ${minutes(e.configuredMinutes)})`);
    }
    out.push('', ...wrap(`This action: ${parts.join(' ')}; in flight ${minutes(e.inFlightMinutes)}`, '', width));
  }
  return out;
}

/** One report, for a terminal. */
export function renderReport(report: Report, opts: RenderOptions): string {
  const r = plainDeep(report);
  return [...decisionLines(r, opts), ...contextLines(r, opts.width ?? 78)].join('\n') + '\n';
}

/** Several reports: each decision, the shared context once, then the overall (worst) decision. */
export function renderReports(raw: Report[], overall: Decision, opts: RenderOptions): string {
  if (raw.length === 1) return renderReport(raw[0]!, opts);
  const reports = plainDeep(raw);
  const out: string[] = [];
  reports.forEach((r, i) => {
    if (i) out.push('');
    out.push(...decisionLines(r, opts));
  });
  out.push(...contextLines(reports[0]!, opts.width ?? 78));
  out.push('', `Overall: ${decisionWord(overall, opts.color)} (the most restrictive of ${reports.map((r) => r.intent).join(', ')})`);
  return out.join('\n') + '\n';
}

export interface StatusRow {
  intent: Intent;
  decision: Decision;
  top: Pick<Finding, 'code' | 'message'> | null;
}

export function statusRows(reports: Report[]): StatusRow[] {
  return reports.map((r) => {
    const f = r.reasons[0];
    return { intent: r.intent, decision: r.decision, top: f ? { code: f.code, message: f.message } : null };
  });
}

export function renderStatus(raw: Report[], opts: RenderOptions): string {
  const reports = plainDeep(raw);
  const rows = statusRows(reports);
  const iw = Math.max(6, ...INTENTS.map((i) => i.length)) + 2;
  const out: string[] = [];
  out.push(`${'INTENT'.padEnd(iw)}${'DECISION'.padEnd(10)}TOP REASON`);
  for (const row of rows) {
    const word = WORD[row.decision];
    const shown = opts.color ? decisionWord(row.decision, true) + ' '.repeat(10 - word.length) : word.padEnd(10);
    const extra = row.top ? (reports.find((r) => r.intent === row.intent)?.reasons.length ?? 1) - 1 : 0;
    out.push(`${row.intent.padEnd(iw)}${shown}${row.top ? row.top.code : '-'}${extra > 0 ? ` (+${extra})` : ''}`);
  }
  const withUsage = reports.find((r) => r.usage !== null);
  if (withUsage?.usage) out.push('', ...renderUsage(withUsage.usage, opts.width ?? 78));
  else out.push('', 'Usage: not available (see the reasons above).');
  const ref = reports[0];
  if (ref) {
    if (ref.config) out.push(`Policy: ${ref.config.location}${ref.config.trusted ? ' (default branch)' : ' (working tree)'}`);
    out.push(factsLine(ref));
    out.push(`Decided ${ref.decidedAt}; valid until ${ref.expiresAt}`);
  }
  return out.join('\n') + '\n';
}
