import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { VERSION } from '../version.js';
import { NetworkError } from './http.js';
import { createTransport, resolveTokens } from './transport.js';

const SECRET = 'ghp_SYNTHETIC0000000000000000000000000000';
const BILLING_SECRET = 'ghp_SYNTHETICBILLING00000000000000000000';

describe('resolveTokens', () => {
  const none = () => null;

  it('prefers CI_BRAKE_TOKEN, then GH_TOKEN, then GITHUB_TOKEN', async () => {
    expect((await resolveTokens({ CI_BRAKE_TOKEN: 'a', GH_TOKEN: 'b', GITHUB_TOKEN: 'c' }, { readGhToken: none })).repo?.source).toBe(
      'CI_BRAKE_TOKEN',
    );
    expect((await resolveTokens({ GH_TOKEN: 'b', GITHUB_TOKEN: 'c' }, { readGhToken: none })).repo?.source).toBe('GH_TOKEN');
    expect((await resolveTokens({ GITHUB_TOKEN: 'c' }, { readGhToken: none })).repo).toEqual({ token: 'c', source: 'GITHUB_TOKEN' });
  });

  it('ignores empty variables', async () => {
    expect((await resolveTokens({ CI_BRAKE_TOKEN: '  ', GH_TOKEN: 'b' }, { readGhToken: none })).repo?.source).toBe('GH_TOKEN');
  });

  it('falls back to gh auth token only when allowed', async () => {
    expect((await resolveTokens({}, { readGhToken: () => 'g' })).repo).toEqual({ token: 'g', source: '`gh auth token`' });
    expect((await resolveTokens({}, { useGhCli: false, readGhToken: () => 'g' })).repo).toBeNull();
    expect((await resolveTokens({}, { readGhToken: () => 'unknown command "token"\n\nUsage: gh auth' })).repo).toBeNull();
    let called = false;
    await resolveTokens({ GH_TOKEN: 'b' }, { readGhToken: () => ((called = true), 'g') });
    expect(called).toBe(false);
  });

  it('uses CI_BRAKE_BILLING_TOKEN for billing, else the repository token', async () => {
    const both = (await resolveTokens({ CI_BRAKE_BILLING_TOKEN: 'x', GH_TOKEN: 'b' }, { readGhToken: none }));
    expect(both.billing?.source).toBe('CI_BRAKE_BILLING_TOKEN');
    expect(both.repo?.source).toBe('GH_TOKEN');
    expect((await resolveTokens({ GH_TOKEN: 'b' }, { readGhToken: none })).billing?.source).toBe('GH_TOKEN');
    const nothing = (await resolveTokens({}, { readGhToken: none }));
    expect(nothing).toEqual({ repo: null, billing: null });
  });

  it('billing-only token leaves the repository token empty', async () => {
    const t = (await resolveTokens({ CI_BRAKE_BILLING_TOKEN: 'x' }, { readGhToken: none }));
    expect(t.repo).toBeNull();
    expect(t.billing?.source).toBe('CI_BRAKE_BILLING_TOKEN');
  });
});

type Call = { url: string; init: RequestInit };

function fakeFetch(responses: Array<Response | Error | (() => Promise<Response>)>) {
  const calls: Call[] = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const r = responses.shift();
    if (r === undefined) throw new Error('no more responses');
    if (r instanceof Error) throw r;
    if (typeof r === 'function') return r();
    return r;
  }) as typeof fetch;
  return { f, calls };
}

const tokens = {
  repo: { token: SECRET, source: 'GH_TOKEN' },
  billing: { token: BILLING_SECRET, source: 'CI_BRAKE_BILLING_TOKEN' },
};

const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

describe.skipIf(process.platform === 'win32')('gh auth token', () => {
  it('asks gh for the github.com token by name (--hostname github.com)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-brake-gh-'));
    const saved = process.env.PATH;
    try {
      writeFileSync(join(dir, 'gh'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\necho ${SECRET}\n`);
      chmodSync(join(dir, 'gh'), 0o755);
      process.env.PATH = `${dir}${delimiter}${saved ?? ''}`;
      expect((await resolveTokens({})).repo).toEqual({ token: SECRET, source: '`gh auth token`' });
      expect(readFileSync(join(dir, 'args'), 'utf8')).toBe('auth\ntoken\n--hostname\ngithub.com\n');
    } finally {
      process.env.PATH = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('createTransport: redirects', () => {
  it('refuses a redirect (the token is never sent on), and the error names no query or token', async () => {
    let hits = 0;
    const server = createServer((req, res) => {
      hits += 1;
      if (req.url?.startsWith('/elsewhere')) {
        res.end('{}');
        return;
      }
      res.writeHead(302, { location: `/elsewhere?token=${SECRET}` }).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const { port } = server.address() as AddressInfo;
      const t = createTransport({ tokens, apiUrl: `http://127.0.0.1:${port}`, retryDelayMs: 0 });
      const err = await t.get(`/repos/example-org/example-app?per_page=100&access_token=${SECRET}`).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NetworkError);
      const message = (err as Error).message;
      expect(message).toBe('GET /repos/example-org/example-app: redirect refused');
      expect(message).not.toContain('SYNTHETIC');
      expect(hits).toBe(2); // the first try and its one retry; /elsewhere never
    } finally {
      server.close();
    }
  });
});

describe('createTransport', () => {
  it('sends GitHub headers and the selected token', async () => {
    const { f, calls } = fakeFetch([jsonResponse(200, { ok: 1 }), jsonResponse(200, {})]);
    const t = createTransport({ tokens, fetch: f, retryDelayMs: 0 });
    const res = await t.get('/repos/example-org/example-app');
    expect(res).toEqual({ status: 200, headers: { 'content-type': 'application/json' }, body: { ok: 1 } });
    const h = calls[0]!.init.headers as Record<string, string>;
    expect(calls[0]!.url).toBe('https://api.github.com/repos/example-org/example-app');
    expect(calls[0]!.init.method).toBe('GET');
    expect(h['Accept']).toBe('application/vnd.github+json');
    expect(h['X-GitHub-Api-Version']).toBe('2022-11-28');
    expect(h['User-Agent']).toBe(`ci-brake/${VERSION}`);
    expect(h['Authorization']).toBe(`Bearer ${SECRET}`);
    await t.get('/organizations/example-org/settings/billing/usage?year=2026&month=3', { credential: 'billing' });
    expect((calls[1]!.init.headers as Record<string, string>)['Authorization']).toBe(`Bearer ${BILLING_SECRET}`);
  });

  it('omits Authorization without a token and uses a custom API URL', async () => {
    const { f, calls } = fakeFetch([jsonResponse(200, {})]);
    const t = createTransport({ tokens: { repo: null, billing: null }, fetch: f, apiUrl: 'https://ghe.example.com/api/v3/' });
    await t.get('/repos/example-org/example-app');
    expect(calls[0]!.url).toBe('https://ghe.example.com/api/v3/repos/example-org/example-app');
    expect((calls[0]!.init.headers as Record<string, string>)['Authorization']).toBeUndefined();
  });

  it('billing falls back to the repository token', async () => {
    const { f, calls } = fakeFetch([jsonResponse(200, {})]);
    const t = createTransport({ tokens: { repo: tokens.repo, billing: null }, fetch: f });
    await t.get('/x', { credential: 'billing' });
    expect((calls[0]!.init.headers as Record<string, string>)['Authorization']).toBe(`Bearer ${SECRET}`);
  });

  it('returns null body for non-JSON and empty bodies, and never throws for HTTP status', async () => {
    const { f } = fakeFetch([new Response('<html>', { status: 500 }), new Response(null, { status: 204 })]);
    const t = createTransport({ tokens, fetch: f, retryDelayMs: 0 });
    expect(await t.get('/a')).toMatchObject({ status: 500, body: null });
    expect(await t.get('/b')).toMatchObject({ status: 204, body: null });
  });

  it('retries once on 502/503/504', async () => {
    const { f, calls } = fakeFetch([jsonResponse(503, {}), jsonResponse(200, { n: 2 })]);
    const t = createTransport({ tokens, fetch: f, retryDelayMs: 0 });
    expect((await t.get('/x')).body).toEqual({ n: 2 });
    expect(calls).toHaveLength(2);

    const twice = fakeFetch([jsonResponse(502, {}), jsonResponse(504, { last: true })]);
    const t2 = createTransport({ tokens, fetch: twice.f, retryDelayMs: 0 });
    expect(await t2.get('/x')).toMatchObject({ status: 504, body: { last: true } });
    expect(twice.calls).toHaveLength(2);
  });

  it('does not retry other statuses', async () => {
    const { f, calls } = fakeFetch([jsonResponse(500, {}), jsonResponse(200, {})]);
    const t = createTransport({ tokens, fetch: f, retryDelayMs: 0 });
    expect((await t.get('/x')).status).toBe(500);
    expect(calls).toHaveLength(1);
  });

  it('retries a network error once, then throws a NetworkError without the token', async () => {
    const err = Object.assign(new TypeError(`fetch failed for ${SECRET}`), { cause: { code: 'ECONNRESET' } });
    const ok = fakeFetch([err, jsonResponse(200, { fine: true })]);
    expect((await createTransport({ tokens, fetch: ok.f, retryDelayMs: 0 }).get('/x')).body).toEqual({ fine: true });

    const bad = fakeFetch([err, err]);
    const p = createTransport({ tokens, fetch: bad.f, retryDelayMs: 0 }).get('/repos/example-org/example-app?per_page=1');
    await expect(p).rejects.toBeInstanceOf(NetworkError);
    const e = (await p.catch((x: unknown) => x)) as Error;
    expect(e.message).toBe('GET /repos/example-org/example-app: ECONNRESET');
    expect(e.message).not.toContain(SECRET);
    expect(bad.calls).toHaveLength(2);
  });

  it('turns a timeout into a network error', async () => {
    const hang = (init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
      });
    const f = ((_u: string, init?: RequestInit) => hang(init)) as unknown as typeof fetch;
    const t = createTransport({ tokens, fetch: f, timeoutMs: 20, retryDelayMs: 0 });
    await expect(t.get('/x')).rejects.toThrow('GET /x: timed out after 20 ms');
  });

  it('refuses anything but an API path', async () => {
    const { f } = fakeFetch([]);
    const t = createTransport({ tokens, fetch: f });
    await expect(t.get('https://elsewhere.example.com/x')).rejects.toThrow('must start with');
  });
});
