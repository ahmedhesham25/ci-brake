/** Number rounding, unit formatting and finding construction for the policy step. */
import { REASON_CODES } from '../codes.js';
import type { BudgetUnit, Finding, ReasonCode } from '../types.js';

/** Rounds to 6 decimals (reports never carry float noise), normalizing -0. */
export function round6(n: number): number {
  const r = Math.round(n * 1e6) / 1e6;
  return Object.is(r, -0) ? 0 : r;
}

export function round6OrNull(n: number | null): number | null {
  return n === null ? null : round6(n);
}

const USD = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const COUNT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });

export function usd(n: number): string {
  return n < 0 ? `-$${USD.format(-n)}` : `$${USD.format(n)}`;
}

/** `$12.34` or `1,234 min`. */
export function amount(n: number, unit: BudgetUnit): string {
  return unit === 'usd' ? usd(n) : `${COUNT.format(n)} min`;
}

export function count(n: number): string {
  return COUNT.format(n);
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${count(n)} ${n === 1 ? one : many}`;
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

export function finding(code: ReasonCode, message: string, data?: Record<string, unknown>): Finding {
  const f: Finding = { code, severity: REASON_CODES[code].severity, message };
  if (data !== undefined) f.data = data;
  return f;
}

export function list(items: readonly string[], max = 5): string {
  return items.length <= max ? items.join(', ') : `${items.slice(0, max).join(', ')} and ${items.length - max} more`;
}
