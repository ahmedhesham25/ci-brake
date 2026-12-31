/**
 * GitHub's billing usage report: endpoint per account type and the one
 * function that reads its items.
 *
 * Shape (`?year=Y&month=M`, one item per UTC day x SKU x repository, no
 * pagination): `{ usageItems: [{ date, product, sku, quantity, unitType,
 * pricePerUnit, grossAmount, discountAmount, netAmount, organizationName,
 * repositoryName }] }`. `date` is the first usage timestamp of its UTC day
 * (`2026-01-02T00:00:33Z`), so only its day part is used. `quantity` can be
 * fractional. `repositoryName` is the bare name and empty for account-level
 * items. `netAmount` is used as given (GitHub clamps it at 0), never derived.
 */
import type { AccountType } from '../types.js';
import { dayOf, isDay } from '../time.js';
import { invalid } from './http.js';

export interface UsageItem {
  /** UTC day the usage began. */
  day: string;
  product: string;
  /** As GitHub spells it, e.g. `Actions Linux`. */
  sku: string;
  unitType: string;
  quantity: number;
  grossAmount: number;
  discountAmount: number;
  netAmount: number;
  /** Repository name without owner; null for account-level items. */
  repository: string | null;
}

const ACCOUNT_PATH: Record<AccountType, string> = {
  organization: 'organizations',
  user: 'users',
  enterprise: 'enterprises',
};

/** `period` is `YYYY-MM`. No other query parameter is sent: GitHub ignores most and rejects `hour` here. */
export function usagePath(type: AccountType, login: string, period: string): string {
  const [y, m] = period.split('-').map(Number) as [number, number];
  return `/${ACCOUNT_PATH[type]}/${encodeURIComponent(login)}/settings/billing/usage?year=${y}&month=${m}`;
}

/** `Actions Linux` -> `actions_linux`; matches the IDs of GitHub's usage summary. */
export function normalizeSku(sku: string): string {
  return sku
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** Actions items only: other products (licences, AI credits, ...) are ignored entirely. */
export function isActionsItem(i: Pick<UsageItem, 'product'>): boolean {
  return i.product.toLowerCase() === 'actions';
}

export function isComputeItem(i: Pick<UsageItem, 'product' | 'unitType'>): boolean {
  return isActionsItem(i) && i.unitType.toLowerCase() === 'minutes';
}

/** Actions storage, the one non-compute Actions unit ci-brake knows. */
export function isStorageItem(i: Pick<UsageItem, 'product' | 'unitType'>): boolean {
  return isActionsItem(i) && i.unitType.toLowerCase() === 'gigabytehours';
}

/** Validates and reads a usage report body. Any malformed item rejects the whole report. */
export function parseUsageItems(body: unknown, what: string): UsageItem[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid(what, 'the body is not an object');
  const list = (body as { usageItems?: unknown }).usageItems;
  if (!Array.isArray(list)) throw invalid(what, '"usageItems" is not a list');
  return list.map((raw, i) => {
    const bad = (field: string) => invalid(what, `usage item ${i} has an invalid "${field}"`);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid(what, `usage item ${i} is not an object`);
    const o = raw as Record<string, unknown>;
    const s = (k: string): string => {
      const v = o[k];
      if (typeof v !== 'string' || v === '') throw bad(k);
      return v;
    };
    const n = (k: string): number => {
      const v = o[k];
      if (typeof v !== 'number' || !Number.isFinite(v)) throw bad(k);
      return v;
    };
    const date = s('date');
    const ms = Date.parse(date);
    if (!/^\d{4}-\d{2}-\d{2}/.test(date) || !isDay(date.slice(0, 10)) || !Number.isFinite(ms)) throw bad('date');
    const repo = o['repositoryName'];
    if (repo !== undefined && repo !== null && typeof repo !== 'string') throw bad('repositoryName');
    return {
      day: dayOf(new Date(ms)),
      product: s('product'),
      sku: s('sku'),
      unitType: s('unitType'),
      quantity: n('quantity'),
      grossAmount: n('grossAmount'),
      discountAmount: n('discountAmount'),
      netAmount: n('netAmount'),
      repository: typeof repo === 'string' && repo !== '' ? repo : null,
    };
  });
}
