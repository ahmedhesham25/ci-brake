/**
 * Internal GitHub REST helpers shared by the collectors: error
 * classification, JSON reads, pagination and a concurrency limit.
 *
 * Every failure becomes a {@link GitHubFailure} whose message is safe to show:
 * it names the request in plain words and never includes a token.
 */
import type { CollectError, Transport, TransportResponse } from '../types.js';

export type Credential = 'billing' | 'repo';
export type FailureKind = CollectError['kind'];

/** A GitHub read that did not produce a usable answer. */
export class GitHubFailure extends Error {
  constructor(
    readonly kind: FailureKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'GitHubFailure';
  }
}

/** Thrown by the transport when GitHub could not be reached (after its retry). */
export class NetworkError extends Error {
  readonly kind = 'network' as const;
  constructor(message: string) {
    super(message);
    this.name = 'NetworkError';
  }
}

/** GitHub's own `message` field, shortened and stripped of control characters. */
function githubMessage(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const m = (body as { message?: unknown }).message;
  if (typeof m !== 'string' || m.trim() === '') return null;
  const clean = m.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return clean.length > 160 ? `${clean.slice(0, 157)}...` : clean;
}

function said(body: unknown): string {
  const m = githubMessage(body);
  return m ? ` GitHub said: "${m}".` : '';
}

function isRateLimited(res: TransportResponse): boolean {
  if (res.status === 429) return true;
  if (res.status !== 403) return false;
  if (res.headers['x-ratelimit-remaining'] === '0') return true;
  if (res.headers['retry-after'] !== undefined) return true;
  // Secondary rate limits answer 403 with a message and sometimes no headers.
  return /rate limit/i.test(githubMessage(res.body) ?? '');
}

function retryHint(res: TransportResponse): string {
  const after = Number(res.headers['retry-after']);
  if (Number.isFinite(after) && after > 0) return ` Retry after ${after} s.`;
  const reset = Number(res.headers['x-ratelimit-reset']);
  if (Number.isFinite(reset) && reset > 0) {
    return ` The limit resets at ${new Date(reset * 1000).toISOString()}.`;
  }
  return ' Wait and retry.';
}

/**
 * Maps a non-2xx response to a failure kind with an actionable message.
 * `what` names the request in plain words, e.g. "listing workflow runs of example-org/example-app".
 */
export function classifyError(res: TransportResponse, what = 'GitHub request'): GitHubFailure {
  const s = res.status;
  if (isRateLimited(res)) {
    return new GitHubFailure('rate_limited', `GitHub rate limit reached while ${what} (${s}).${retryHint(res)}`, s);
  }
  if (s === 401) {
    return new GitHubFailure(
      'auth',
      `GitHub rejected the credential while ${what} (401): the token is missing, expired or revoked.${said(res.body)}`,
      s,
    );
  }
  if (s === 403) {
    const sso = res.headers['x-github-sso'] ? ' The organization uses SAML SSO: authorize the token for it.' : '';
    return new GitHubFailure(
      'auth',
      `GitHub denied permission while ${what} (403): the token lacks a required permission or scope.${sso}${said(res.body)}`,
      s,
    );
  }
  if (s === 404) {
    return new GitHubFailure(
      'not_found',
      `GitHub answered 404 while ${what}: not found or not permitted (GitHub also answers 404 when the token may not see the resource).`,
      s,
    );
  }
  return new GitHubFailure('invalid_response', `GitHub answered ${s} while ${what}.${said(res.body)}`, s);
}

/** GET that returns the response only when it is 2xx; anything else throws a {@link GitHubFailure}. */
export async function getOk(
  transport: Transport,
  path: string,
  what: string,
  credential: Credential = 'repo',
): Promise<TransportResponse> {
  let res: TransportResponse;
  try {
    res = await transport.get(path, { credential });
  } catch (e) {
    if (e instanceof GitHubFailure) throw e;
    const detail = e instanceof NetworkError ? e.message : 'the request failed';
    throw new GitHubFailure('network', `Could not reach GitHub while ${what}: ${detail}`);
  }
  if (res.status < 200 || res.status > 299) throw classifyError(res, what);
  return res;
}

export function invalid(what: string, problem: string): GitHubFailure {
  return new GitHubFailure('invalid_response', `Unexpected response from GitHub while ${what}: ${problem}.`);
}

/** Parses `Link: <url>; rel="next", ...` and returns the next URL, if any. */
export function nextLink(link: string | undefined): string | null {
  if (!link) return null;
  // Lazy match up to `>;`, so a raw `>` inside a URL (unusual but legal) does not cut it short.
  for (const m of link.matchAll(/<([^<]*?)>\s*;\s*rel="?([^";,]+)"?/g)) {
    if (m[2]?.split(/\s+/).includes('next')) return m[1] ?? null;
  }
  return null;
}

/**
 * Turns an absolute `next` URL from a Link header back into an API path.
 * The transport only sends credentials to its own API base, so a URL on any
 * other origin is refused rather than followed.
 */
export function linkToPath(url: string, apiUrl: string): string | null {
  let u: URL;
  let base: URL;
  try {
    u = new URL(url);
    base = new URL(apiUrl);
  } catch {
    return null;
  }
  if (u.origin !== base.origin) return null;
  const prefix = base.pathname.replace(/\/+$/, '');
  if (prefix && !u.pathname.startsWith(`${prefix}/`)) return null;
  return u.pathname.slice(prefix.length) + u.search;
}

function withPage(path: string, page: number): string {
  const [p, q = ''] = path.split('?', 2) as [string, string?];
  const params = new URLSearchParams(q);
  params.set('page', String(page));
  return `${p}?${params.toString()}`;
}

export interface PageOptions<T> {
  what: string;
  /** Items from one page's body, or null when the body has the wrong shape. */
  extract: (body: unknown) => unknown[] | null;
  parse: (item: unknown) => T;
  /** The `per_page` the path asks for: a shorter page is the last one. */
  perPage: number;
  maxPages: number;
  credential?: Credential;
  apiUrl?: string;
}

export interface Paged<T> {
  items: T[];
  /** The page limit stopped the listing while more pages remained. */
  truncated: boolean;
}

/**
 * Follows `rel="next"` links (or, with no Link header, requests the next
 * `page` while pages come back full) up to `maxPages` pages. Stopping at the
 * limit with more pages, or with a full last page, is `truncated`.
 */
export async function paginate<T>(transport: Transport, path: string, o: PageOptions<T>): Promise<Paged<T>> {
  const items: T[] = [];
  const apiUrl = o.apiUrl ?? 'https://api.github.com';
  let current: string | null = path;
  for (let page = 1; current !== null; page++) {
    const res = await getOk(transport, current, o.what, o.credential ?? 'repo');
    const raw = o.extract(res.body);
    if (raw === null) throw invalid(o.what, 'the list is missing');
    for (const r of raw) items.push(o.parse(r));

    let next: string | null = null;
    const link = res.headers['link'];
    if (link !== undefined) {
      const url = nextLink(link);
      if (url !== null) {
        next = linkToPath(url, apiUrl);
        if (next === null) throw invalid(o.what, 'a pagination link points outside the API');
      }
    } else if (raw.length >= o.perPage) {
      next = withPage(path, page + 1);
    }
    // At the page limit, a full page means the listing may go on, even when
    // GitHub sends no rel="next" (its run listings stop at 1,000 results).
    if (page >= o.maxPages && (next !== null || raw.length >= o.perPage)) return { items, truncated: true };
    current = next;
  }
  return { items, truncated: false };
}

/** Wraps a transport so at most `limit` requests are in flight at once. */
export function limitConcurrency(transport: Transport, limit: number): Transport {
  let active = 0;
  const queue: Array<() => void> = [];
  const release = () => {
    active--;
    queue.shift()?.();
  };
  return {
    async get(path, opts) {
      if (active >= limit) await new Promise<void>((r) => queue.push(r));
      active++;
      try {
        return await transport.get(path, opts);
      } finally {
        release();
      }
    },
  };
}

/** `owner/name` with each part URL-encoded. */
export function repoPath(repository: string): string {
  return `/repos/${repository.split('/').map(encodeURIComponent).join('/')}`;
}

/** A slash-separated value (branch, file path) with each segment encoded. */
export function encodeSegments(value: string): string {
  return value.split('/').map(encodeURIComponent).join('/');
}

/** ISO time without milliseconds, the form GitHub's `created` qualifier documents. */
export function isoSeconds(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Converts any error from a section into a {@link CollectError}. */
export function toCollectError(e: unknown, source: CollectError['source']): CollectError {
  if (e instanceof GitHubFailure) {
    return e.status === undefined
      ? { source, kind: e.kind, message: e.message }
      : { source, kind: e.kind, status: e.status, message: e.message };
  }
  // A bug or a shape this code did not expect: never echo the raw error text,
  // which could quote response data.
  return { source, kind: 'invalid_response', message: 'Unexpected response from GitHub: the data could not be read.' };
}
