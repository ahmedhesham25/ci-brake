/**
 * A fake Transport serving synthetic GitHub responses by path, plus small
 * builders for runs, jobs and pull requests. All data is invented:
 * example-org/example-app, round numbers, `'a'.repeat(40)` SHAs.
 */
import type { Config, Transport, TransportResponse } from '../../../src/types.js';

export const REPO = 'example-org/example-app';
export const SHA = 'a'.repeat(40);
export const SHA_B = 'b'.repeat(40);

type Handler = TransportResponse | ((path: string) => TransportResponse | Promise<TransportResponse>);

/** `/p?b=2&a=1` and `/p?a=1&b=2` (encoded or not) are the same key. */
export function normalize(path: string): string {
  const [p, q] = path.split('?', 2) as [string, string?];
  if (!q) return p;
  const entries = [...new URLSearchParams(q).entries()].sort(([a], [b]) => a.localeCompare(b));
  return `${p}?${entries.map(([k, v]) => `${k}=${v}`).join('&')}`;
}

export class FakeTransport implements Transport {
  readonly calls: Array<{ path: string; credential: 'billing' | 'repo' }> = [];
  readonly unmatched: string[] = [];
  private routes = new Map<string, Handler>();
  inFlight = 0;
  maxInFlight = 0;

  /** Register a response for a path written in readable (decoded) form. */
  on(path: string, handler: Handler): this {
    this.routes.set(normalize(path), handler);
    return this;
  }

  json(path: string, body: unknown, headers: Record<string, string> = {}): this {
    return this.on(path, { status: 200, headers, body });
  }

  status(path: string, status: number, body: unknown = { message: 'synthetic' }, headers: Record<string, string> = {}): this {
    return this.on(path, { status, headers, body });
  }

  async get(path: string, opts?: { credential?: 'billing' | 'repo' }): Promise<TransportResponse> {
    this.calls.push({ path: normalize(path), credential: opts?.credential ?? 'repo' });
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      await new Promise((r) => setTimeout(r, 0));
      const h = this.routes.get(normalize(path));
      if (h === undefined) {
        this.unmatched.push(normalize(path));
        return { status: 404, headers: {}, body: { message: 'Not Found' } };
      }
      return typeof h === 'function' ? await h(path) : h;
    } finally {
      this.inFlight--;
    }
  }

  called(path: string): boolean {
    return this.calls.some((c) => c.path === normalize(path));
  }

  count(prefix: string): number {
    return this.calls.filter((c) => c.path.startsWith(prefix)).length;
  }
}

export function baseConfig(over: Partial<Config> = {}): Config {
  return {
    version: 1,
    github: { repository: REPO, account: { type: 'organization', login: 'example-org' }, defaultBranch: 'main' },
    accounting: { mode: 'billing', staleAfterHours: 24 },
    budget: { unit: 'usd', allowance: 100, allocation: 80, pricePerMinute: 0.01 },
    ...over,
  };
}

let nextId = 1000;

export function run(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: nextId++,
    name: 'CI',
    path: '.github/workflows/ci.yml',
    event: 'pull_request',
    status: 'completed',
    conclusion: 'success',
    run_attempt: 1,
    head_sha: SHA,
    head_branch: 'feature',
    head_repository: { full_name: REPO },
    created_at: '2026-03-10T10:00:00Z',
    pull_requests: [],
    ...over,
  };
}

export function job(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: nextId++,
    run_id: 1,
    run_attempt: 1,
    name: 'test',
    status: 'completed',
    conclusion: 'success',
    started_at: '2026-03-10T10:00:00Z',
    completed_at: '2026-03-10T10:10:00Z',
    labels: ['ubuntu-latest'],
    runner_group_name: 'GitHub Actions',
    ...over,
  };
}

export function pull(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 1,
    draft: false,
    user: { login: 'dev-one', type: 'User' },
    labels: [],
    head: { ref: 'feature', repo: { full_name: REPO } },
    ...over,
  };
}

export const runs = (...items: unknown[]) => ({ total_count: items.length, workflow_runs: items });
export const jobs = (...items: unknown[]) => ({ total_count: items.length, jobs: items });

export function usageItem(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    date: '2026-03-10T00:00:00Z',
    product: 'actions',
    sku: 'Actions Linux',
    quantity: 100,
    unitType: 'Minutes',
    pricePerUnit: 0.006,
    grossAmount: 0.6,
    discountAmount: 0.6,
    netAmount: 0,
    organizationName: 'example-org',
    repositoryName: 'example-app',
    ...over,
  };
}
