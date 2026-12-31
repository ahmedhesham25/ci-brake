import { describe, expect, it } from 'vitest';
import { FakeTransport } from '../../test/fixtures/github/fake.js';
import type { Transport } from '../types.js';
import {
  GitHubFailure,
  NetworkError,
  classifyError,
  getOk,
  limitConcurrency,
  linkToPath,
  nextLink,
  paginate,
  toCollectError,
} from './http.js';
import { arrayBody, listOf } from './model.js';

const res = (status: number, headers: Record<string, string> = {}, body: unknown = null) => ({ status, headers, body });

describe('classifyError', () => {
  it('401 is auth', () => {
    const e = classifyError(res(401, {}, { message: 'Bad credentials' }), 'reading x');
    expect(e.kind).toBe('auth');
    expect(e.status).toBe(401);
    expect(e.message).toContain('missing, expired or revoked');
    expect(e.message).toContain('Bad credentials');
  });

  it('403 without rate-limit signals is auth, with an SSO note when GitHub sends one', () => {
    expect(classifyError(res(403, { 'x-ratelimit-remaining': '4999' }), 'reading x').kind).toBe('auth');
    expect(classifyError(res(403, { 'x-github-sso': 'required; url=https://github.com/x' }), 'r').message).toContain('SAML SSO');
  });

  it('403/429 with remaining 0, retry-after or a rate-limit message is rate_limited', () => {
    const a = classifyError(res(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000000' }), 'listing runs');
    expect(a.kind).toBe('rate_limited');
    expect(a.message).toContain('2027-01-15T08:00:00.000Z');
    expect(classifyError(res(403, { 'retry-after': '60' }), 'x').message).toContain('Retry after 60 s');
    expect(classifyError(res(429), 'x').kind).toBe('rate_limited');
    expect(classifyError(res(403, {}, { message: 'You have exceeded a secondary rate limit.' }), 'x').kind).toBe('rate_limited');
  });

  it('404 says not found or not permitted', () => {
    const e = classifyError(res(404), 'reading repository example-org/example-app');
    expect(e.kind).toBe('not_found');
    expect(e.message).toContain('not found or not permitted');
  });

  it('anything else is invalid_response', () => {
    expect(classifyError(res(500), 'x').kind).toBe('invalid_response');
    expect(classifyError(res(422, {}, { message: 'Validation Failed' }), 'x').message).toContain('Validation Failed');
  });

  it('shortens and cleans GitHub messages', () => {
    const e = classifyError(res(500, {}, { message: `a\u0000b${'x'.repeat(300)}` }), 'x');
    expect(e.message).not.toContain('\u0000');
    expect(e.message.length).toBeLessThan(260);
  });
});

describe('getOk', () => {
  it('maps transport network failures to network failures', async () => {
    const t: Transport = { get: async () => Promise.reject(new NetworkError('GET /x: ECONNRESET')) };
    await expect(getOk(t, '/x', 'reading x')).rejects.toMatchObject({ kind: 'network', message: 'Could not reach GitHub while reading x: GET /x: ECONNRESET' });
    const t2: Transport = { get: async () => Promise.reject(new Error('secret-bearing text')) };
    const e = (await getOk(t2, '/x', 'reading x').catch((x: unknown) => x)) as GitHubFailure;
    expect(e.message).not.toContain('secret');
  });

  it('a non-JSON 200 body is passed on (callers validate it)', async () => {
    const t = new FakeTransport().json('/x', null);
    expect((await getOk(t, '/x', 'x')).body).toBeNull();
  });
});

describe('links', () => {
  it('finds rel="next"', () => {
    const link =
      '<https://api.github.com/repositories/1/actions/runs?page=2>; rel="next", <https://api.github.com/repositories/1/actions/runs?page=5>; rel="last"';
    expect(nextLink(link)).toBe('https://api.github.com/repositories/1/actions/runs?page=2');
    expect(nextLink('<https://api.github.com/x?page=1>; rel="prev"')).toBeNull();
    expect(nextLink(undefined)).toBeNull();
  });

  it('maps a next URL back to an API path, only on the same origin', () => {
    expect(linkToPath('https://api.github.com/repositories/1/pulls?page=2', 'https://api.github.com')).toBe('/repositories/1/pulls?page=2');
    expect(linkToPath('https://ghe.example.com/api/v3/repos/a/b?page=2', 'https://ghe.example.com/api/v3')).toBe('/repos/a/b?page=2');
    expect(linkToPath('https://evil.example.com/repos/a/b?page=2', 'https://api.github.com')).toBeNull();
    expect(linkToPath('https://ghe.example.com/other/x', 'https://ghe.example.com/api/v3')).toBeNull();
  });
});

describe('paginate', () => {
  const opts = (maxPages = 10) => ({
    what: 'listing things',
    extract: arrayBody,
    parse: (x: unknown) => x as number,
    perPage: 2,
    maxPages,
  });

  it('follows Link rel="next"', async () => {
    const t = new FakeTransport()
      .json('/things?per_page=2', [1, 2], { link: '<https://api.github.com/things?per_page=2&page=2>; rel="next"' })
      .json('/things?per_page=2&page=2', [3], { link: '<https://api.github.com/things?per_page=2&page=1>; rel="prev"' });
    expect(await paginate(t, '/things?per_page=2', opts())).toEqual({ items: [1, 2, 3], truncated: false });
  });

  it('without Link, requests the next page while pages are full and stops on a short page', async () => {
    const t = new FakeTransport()
      .json('/things?per_page=2', [1, 2])
      .json('/things?per_page=2&page=2', [3, 4])
      .json('/things?per_page=2&page=3', []);
    expect(await paginate(t, '/things?per_page=2', opts())).toEqual({ items: [1, 2, 3, 4], truncated: false });
    expect(t.calls).toHaveLength(3);
  });

  it('marks truncation when the page limit stops it', async () => {
    const t = new FakeTransport()
      .json('/things?per_page=2', [1, 2], { link: '<https://api.github.com/things?per_page=2&page=2>; rel="next"' })
      .json('/things?per_page=2&page=2', [3, 4], { link: '<https://api.github.com/things?per_page=2&page=3>; rel="next"' });
    expect(await paginate(t, '/things?per_page=2', opts(2))).toEqual({ items: [1, 2, 3, 4], truncated: true });
    expect(t.calls).toHaveLength(2);
  });

  it('a full last page at the page limit is truncation, whatever the Link header says', async () => {
    // GitHub's run listings stop at 1,000 results and may then omit rel="next".
    const t = new FakeTransport().json('/things?per_page=2', [1, 2], { link: '' });
    expect(await paginate(t, '/things?per_page=2', opts(1))).toEqual({ items: [1, 2], truncated: true });
    const t2 = new FakeTransport()
      .json('/things?per_page=2', [1, 2], { link: '<https://api.github.com/things?per_page=2&page=2>; rel="next"' })
      .json('/things?per_page=2&page=2', [3, 4], { link: '<https://api.github.com/things?per_page=2&page=1>; rel="prev"' });
    expect(await paginate(t2, '/things?per_page=2', opts(2))).toEqual({ items: [1, 2, 3, 4], truncated: true });
  });

  it('a short last page at the page limit is not truncation', async () => {
    const t = new FakeTransport()
      .json('/things?per_page=2', [1, 2], { link: '<https://api.github.com/things?per_page=2&page=2>; rel="next"' })
      .json('/things?per_page=2&page=2', [3], { link: '' });
    expect(await paginate(t, '/things?per_page=2', opts(2))).toEqual({ items: [1, 2, 3], truncated: false });
  });

  it('fails on a missing list, an error page, or a foreign next link', async () => {
    const t = new FakeTransport().json('/a', { nope: true });
    await expect(paginate(t, '/a', { ...opts(), extract: listOf('items') })).rejects.toMatchObject({ kind: 'invalid_response' });
    const t2 = new FakeTransport().json('/a', [1, 2], { link: '<https://api.github.com/a?page=2>; rel="next"' }).status('/a?page=2', 500);
    await expect(paginate(t2, '/a', opts())).rejects.toMatchObject({ kind: 'invalid_response', status: 500 });
    const t3 = new FakeTransport().json('/a', [1, 2], { link: '<https://evil.example.com/a?page=2>; rel="next"' });
    await expect(paginate(t3, '/a', opts())).rejects.toThrow('outside the API');
  });
});

describe('limitConcurrency', () => {
  it('keeps at most n requests in flight', async () => {
    const t = new FakeTransport();
    for (let i = 0; i < 20; i++) t.json(`/x/${i}`, i);
    const limited = limitConcurrency(t, 4);
    const out = await Promise.all(Array.from({ length: 20 }, (_, i) => limited.get(`/x/${i}`)));
    expect(out.map((r) => r.body)).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(t.maxInFlight).toBe(4);
  });
});

describe('toCollectError', () => {
  it('keeps kind, status and message of a GitHubFailure; hides anything else', () => {
    expect(toCollectError(new GitHubFailure('auth', 'm', 401), 'billing')).toEqual({ source: 'billing', kind: 'auth', status: 401, message: 'm' });
    expect(toCollectError(new GitHubFailure('network', 'm'), 'health')).toEqual({ source: 'health', kind: 'network', message: 'm' });
    const e = toCollectError(new TypeError('raw response text'), 'failures');
    expect(e.kind).toBe('invalid_response');
    expect(e.message).not.toContain('raw response');
  });
});
