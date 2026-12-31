/** fetch-based GitHub transport and token resolution. */
import { capture } from '../subprocess.js';
import type { Transport, TransportResponse } from '../types.js';
import { VERSION } from '../version.js';
import { NetworkError } from './http.js';

export interface TokenInfo {
  /** Never printed or stored. */
  token: string;
  /** Where it came from: CI_BRAKE_BILLING_TOKEN, CI_BRAKE_TOKEN, GH_TOKEN, GITHUB_TOKEN or `gh auth token`. */
  source: string;
}

export interface ResolvedTokens {
  repo: TokenInfo | null;
  /** Billing endpoints use this; falls back to `repo`. */
  billing: TokenInfo | null;
}

export const REPO_TOKEN_VARS = ['CI_BRAKE_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'] as const;
export const BILLING_TOKEN_VAR = 'CI_BRAKE_BILLING_TOKEN';
export const GH_CLI_SOURCE = '`gh auth token`';

/** Longest wait for `gh auth token`. A caller's `signal` can end it sooner. */
export const GH_AUTH_TIMEOUT_MS = 5_000;

/**
 * Reads the GitHub CLI's token for github.com; null when gh is absent,
 * logged out, too old to have `auth token`, slow, or aborted.
 * `--hostname github.com`: with GH_HOST set, or only a GHES host logged in,
 * a bare `gh auth token` returns a token for another host.
 */
async function ghAuthToken(signal?: AbortSignal): Promise<string | null> {
  try {
    const out = await capture('gh', ['auth', 'token', '--hostname', 'github.com'], {
      timeoutMs: GH_AUTH_TIMEOUT_MS,
      maxBytes: 64 * 1024,
      ...(signal ? { signal } : {}),
    });
    return out.trim() || null;
  } catch {
    // ENOENT (not on PATH), not logged in, a gh without `auth token` (it
    // exits 1), timed out or aborted: no token from gh.
    return null;
  }
}

export interface ResolveTokensOptions {
  /** Ask `gh auth token` when no variable holds a repository token. Default true. */
  useGhCli?: boolean;
  /** Replaces the gh call (tests). */
  readGhToken?: (signal?: AbortSignal) => Promise<string | null> | string | null;
  /** Ends a pending gh call (the hook's deadline). */
  signal?: AbortSignal;
}

/**
 * Billing: CI_BRAKE_BILLING_TOKEN, else the repository token. Repository:
 * the first of CI_BRAKE_TOKEN, GH_TOKEN, GITHUB_TOKEN, then `gh auth token`.
 */
export async function resolveTokens(env: Record<string, string | undefined>, opts: ResolveTokensOptions = {}): Promise<ResolvedTokens> {
  const fromEnv = (name: string): TokenInfo | null => {
    const v = env[name]?.trim();
    return v ? { token: v, source: name } : null;
  };
  let repo: TokenInfo | null = null;
  for (const name of REPO_TOKEN_VARS) {
    repo = fromEnv(name);
    if (repo) break;
  }
  if (!repo && (opts.useGhCli ?? true) && !opts.signal?.aborted) {
    const t = (await (opts.readGhToken ?? ghAuthToken)(opts.signal))?.trim();
    // One whitespace-free line, or nothing: never send gh's other output as a credential.
    if (t && /^\S+$/.test(t)) repo = { token: t, source: GH_CLI_SOURCE };
  }
  const billing = fromEnv(BILLING_TOKEN_VAR) ?? repo;
  return { repo, billing };
}

export interface TransportOptions {
  tokens: ResolvedTokens;
  apiUrl?: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  /** Pause before the single retry. Default 500 ms. */
  retryDelayMs?: number;
  /** Aborts every request (the hook's deadline). */
  signal?: AbortSignal;
}

const RETRY_STATUS = new Set([502, 503, 504]);

/** Why a fetch failed, in words that cannot contain a credential. */
function networkReason(e: unknown, timeoutMs: number): string {
  if (e instanceof Error) {
    if (e.name === 'TimeoutError') return `timed out after ${timeoutMs} ms`;
    if (e.name === 'AbortError') return 'aborted';
    const cause = (e as { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message === 'unexpected redirect') return 'redirect refused';
    const code = (e as { cause?: { code?: unknown } }).cause?.code;
    if (typeof code === 'string' && /^[A-Z_]+$/.test(code)) return code;
  }
  return 'network error';
}

/**
 * GitHub REST transport. Read-only by construction: it only issues GET.
 * Credentials go only to `apiUrl`; paths must be API paths (`/repos/...`).
 */
export function createTransport(opts: TransportOptions): Transport {
  const apiUrl = (opts.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  const doFetch = opts.fetch ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const retryDelayMs = opts.retryDelayMs ?? 500;

  async function once(path: string, token: string | null): Promise<TransportResponse> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': `ci-brake/${VERSION}`,
    };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    let res: Response;
    let text: string;
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      res = await doFetch(apiUrl + path, {
        method: 'GET',
        headers,
        // A redirect is refused (a collect error, so the decision fails closed): GitHub data comes only from apiUrl.
        redirect: 'error',
        signal: opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout,
      });
      text = await res.text();
    } catch (e) {
      throw new NetworkError(`GET ${path.split('?')[0]}: ${networkReason(e, timeoutMs)}`);
    }
    const out: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      out[k.toLowerCase()] = v;
    });
    let body: unknown = null;
    if (text !== '') {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    return { status: res.status, headers: out, body };
  }

  return {
    async get(path, o) {
      if (!path.startsWith('/')) throw new Error('transport paths must start with "/"');
      const info = o?.credential === 'billing' ? (opts.tokens.billing ?? opts.tokens.repo) : opts.tokens.repo;
      const token = info?.token ?? null;
      try {
        const res = await once(path, token);
        if (!RETRY_STATUS.has(res.status)) return res;
      } catch (e) {
        if (!(e instanceof NetworkError)) throw e;
      }
      if (opts.signal?.aborted) throw new NetworkError(`GET ${path.split('?')[0]}: aborted`);
      if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs));
      return once(path, token);
    },
  };
}
