/** UTC calendar helpers. Days are `YYYY-MM-DD`, periods `YYYY-MM`. */

const DAY_MS = 86_400_000;

export const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const PERIOD_RE = /^\d{4}-\d{2}$/;

/** The UTC day of `d`. */
export function dayOf(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** The UTC calendar month of `d`. */
export function periodOf(d: Date): string {
  return d.toISOString().slice(0, 7);
}

/** Milliseconds at 00:00 UTC of `day`. */
export function dayStartMs(day: string): number {
  return Date.parse(`${day}T00:00:00Z`);
}

export function addDays(day: string, n: number): string {
  return new Date(dayStartMs(day) + n * DAY_MS).toISOString().slice(0, 10);
}

export function periodStart(period: string): string {
  return `${period}-01`;
}

export function previousPeriod(period: string): string {
  const [y, m] = period.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
}

export function nextPeriod(period: string): string {
  const [y, m] = period.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
}

/**
 * Start (ms) of the recent-billable-run window for facts collected at `atMs`:
 * the earlier of `atMs - staleAfterHours` and 00:00 UTC of the day before.
 * Gap checking stops at the day before yesterday, so the window always
 * covers yesterday and today.
 */
export function recentWindowStartMs(atMs: number, staleAfterHours: number): number {
  return Math.min(atMs - staleAfterHours * 3_600_000, dayStartMs(addDays(dayOf(new Date(atMs)), -1)));
}

/** Whether `s` is a real calendar day in `YYYY-MM-DD` form. */
export function isDay(s: unknown): s is string {
  if (typeof s !== 'string' || !DAY_RE.test(s)) return false;
  const ms = dayStartMs(s); // NaN for e.g. day 32 or month 13
  return Number.isFinite(ms) && dayOf(new Date(ms)) === s;
}

/**
 * Whether `s` is an ISO timestamp (`YYYY-MM-DDT…`) whose date part is a real
 * calendar day and that parses. `Date.parse` rolls `2027-02-30T00:00Z` over to
 * 2 March; this rejects it.
 */
export function isTimestamp(s: unknown): s is string {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(s) && isDay(s.slice(0, 10)) && Number.isFinite(Date.parse(s));
}

export function isPeriod(s: unknown): s is string {
  return typeof s === 'string' && PERIOD_RE.test(s) && isDay(`${s}-01`);
}

/**
 * The first instant an `expires` value no longer covers. `YYYY-MM-DD` is
 * inclusive (it covers that whole UTC day); an ISO timestamp is exact.
 * Returns NaN for anything else.
 */
export function expiryEndMs(expires: string): number {
  if (DAY_RE.test(expires)) return isDay(expires) ? dayStartMs(expires) + DAY_MS : NaN;
  return isTimestamp(expires) ? Date.parse(expires) : NaN;
}

export function isActiveAt(expires: string, now: Date): boolean {
  const end = expiryEndMs(expires);
  return Number.isFinite(end) && now.getTime() < end;
}
