import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { writeFileAtomic } from '../../src/cli/facts.js';
import { validateConfig } from '../../src/config.js';
import { validateFacts } from '../../src/facts.js';
import type { Transport } from '../../src/types.js';
import { FakeTransport } from '../fixtures/github/fake.js';
import { cli, workdir, type Workdir } from './helpers.js';

let w: Workdir;
afterEach(() => w?.cleanup());

const gitRepo = (dir: string) => ({
  git: async (args: string[]) => {
    if (args[0] === 'rev-parse') return dir;
    if (args[0] === 'remote') return 'git@github.com:example-org/example-app.git';
    if (args[0] === 'symbolic-ref') return 'origin/main';
    throw new Error(`unexpected git ${args.join(' ')}`);
  },
});

function nulls(o: unknown, path = ''): string[] {
  if (o === null) return [path];
  if (typeof o !== 'object') return [];
  return Object.entries(o as Record<string, unknown>).flatMap(([k, v]) => nulls(v, path ? `${path}.${k}` : k));
}

/** Replaces every null with `n`: a synthetic stand-in for the owner's choices. */
function fillNulls(o: any, n: number): any {
  if (o === null) return n;
  if (Array.isArray(o)) return o.map((v) => fillNulls(v, n));
  if (typeof o === 'object') return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, fillNulls(v, n)]));
  return o;
}

describe('init', () => {
  it('writes the template with every owner number null, and validation names each one', async () => {
    w = workdir();
    mkdirSync(join(w.dir, '.github/workflows'), { recursive: true });
    writeFileSync(join(w.dir, '.github/workflows/ci.yml'), '');
    const o = await cli(['init', '--offline'], { cwd: w.dir, deps: { run: gitRepo(w.dir) } });
    expect(o.code).toBe(0);
    const path = join(w.dir, '.github/ci-brake.json');
    const written = JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
    expect(written.github).toEqual({ repository: 'example-org/example-app', account: { type: null, login: 'example-org' }, defaultBranch: 'main' });
    expect(written.health).toEqual({ workflows: [{ file: 'ci.yml' }] });
    const empty = nulls(written);
    for (const p of ['budget.allowance', 'budget.allocation', 'budget.maxBilledUsd', 'runaway.maxDaily', 'concurrency.maxReadyPRs', 'estimates.merge', 'estimates.start']) {
      expect(empty).toContain(p);
    }
    const v = validateConfig(written);
    expect(v.ok).toBe(false);
    if (!v.ok) {
      for (const p of empty) expect(v.errors.some((e) => e.startsWith(`${p}:`)), p).toBe(true);
      expect(v.errors.filter((e) => e.includes("owner's choice")).length).toBeGreaterThan(10);
    }
    expect(o.stdout).toContain('You must choose');
    expect(o.stdout).toContain('budget.allowance');

    const validate = await cli(['validate'], { cwd: w.dir, deps: { run: gitRepo(w.dir) } });
    expect(validate.code).toBe(78);
    expect(validate.stderr).toContain("budget.allocation: not set — this is the owner's choice");
  });

  it('refuses to overwrite without --force', async () => {
    w = workdir();
    const target = w.write('mine.json', '{"keep":true}');
    const o = await cli(['init', '--config', target, '--offline'], { cwd: w.dir });
    expect(o.code).toBe(64);
    expect(o.stderr).toContain('already exists; pass --force');
    expect(readFileSync(target, 'utf8')).toBe('{"keep":true}');
    const forced = await cli(['init', '--config', target, '--offline', '--force'], { cwd: w.dir });
    expect(forced.code).toBe(0);
    expect(readFileSync(target, 'utf8')).not.toContain('keep');
  });

  it('leaves placeholders when nothing can be detected', async () => {
    w = workdir();
    const o = await cli(['init', '--offline'], { cwd: w.dir });
    expect(o.code).toBe(0);
    const written = JSON.parse(readFileSync(join(w.dir, '.github/ci-brake.json'), 'utf8')) as Record<string, any>;
    expect(written.github.repository).toBeNull();
    expect(written.github.account).toEqual({ type: null, login: null });
    expect(written.health.workflows[0].file).toBeNull();
  });

  it('a personal account gets the estimated-mode USD template, prices null', async () => {
    w = workdir();
    const target = join(w.dir, 'p.json');
    await cli(['init', '--config', target, '--account-type', 'user'], { cwd: w.dir });
    const written = JSON.parse(readFileSync(target, 'utf8')) as Record<string, any>;
    expect(written.accounting).toEqual({ mode: 'estimated', staleAfterHours: 48, estimated: { prices: { linux: null } } });
    expect(written.budget).toEqual({ unit: 'usd', allowance: null, allocation: null, pricePerMinute: null });
  });

  it('an organization gets a USD billing-mode budget, which validates once the placeholders are filled', async () => {
    w = workdir();
    const target = join(w.dir, 'org.json');
    const o = await cli(['init', '--config', target, '--offline', '--account-type', 'organization'], { cwd: w.dir, deps: { run: gitRepo(w.dir) } });
    expect(o.code).toBe(0);
    expect(o.stdout).toContain('budget.unit usd: amounts are US dollars');
    const written = JSON.parse(readFileSync(target, 'utf8')) as Record<string, any>;
    expect(written.accounting).toEqual({ mode: 'billing', staleAfterHours: 48 });
    expect(written.budget).toEqual({ unit: 'usd', allowance: null, allocation: null, maxBilledUsd: null, pricePerMinute: null });
    // Synthetic owner choices: every null filled, nothing else changed.
    const filled = fillNulls(written, 1);
    filled.health.workflows[0].file = 'ci.yml';
    const v = validateConfig(filled);
    expect(v.ok, JSON.stringify(v)).toBe(true);
  });

  it('enterprise and undetected account types also default to USD in billing mode', async () => {
    w = workdir();
    for (const args of [['--account-type', 'enterprise'], []]) {
      const target = join(w.dir, `t${args.length}.json`);
      expect((await cli(['init', '--config', target, '--offline', ...args], { cwd: w.dir })).code).toBe(0);
      const written = JSON.parse(readFileSync(target, 'utf8')) as Record<string, any>;
      expect(written.accounting).toEqual({ mode: 'billing', staleAfterHours: 48 });
      expect(written.budget.unit).toBe('usd');
    }
  });

  it('--unit minutes writes the single-SKU minutes shape, in billing and in estimated mode', async () => {
    w = workdir();
    const org = join(w.dir, 'org.json');
    const o = await cli(['init', '--config', org, '--offline', '--account-type', 'organization', '--unit', 'minutes'], { cwd: w.dir });
    expect(o.code).toBe(0);
    expect(o.stdout).toContain('budget unit minutes on the one SKU actions_linux (from --unit)');
    expect(o.stdout).not.toContain('budget.unit usd');
    const written = JSON.parse(readFileSync(org, 'utf8')) as Record<string, any>;
    expect(written.accounting).toEqual({ mode: 'billing', staleAfterHours: 48, minutesSku: 'actions_linux' });
    expect(written.budget).toEqual({ unit: 'minutes', allowance: null, allocation: null, maxBilledUsd: null });
    const filled = fillNulls(written, 1);
    filled.github = { repository: 'example-org/example-app', account: { type: 'organization', login: 'example-org' } };
    filled.health.workflows[0].file = 'ci.yml';
    expect(validateConfig(filled).ok).toBe(true);

    const user = join(w.dir, 'user.json');
    expect((await cli(['init', '--config', user, '--account-type', 'user', '--unit', 'minutes'], { cwd: w.dir })).code).toBe(0);
    const personal = JSON.parse(readFileSync(user, 'utf8')) as Record<string, any>;
    expect(personal.accounting).toEqual({ mode: 'estimated', staleAfterHours: 48, minutesSku: 'actions_linux' });
    expect(personal.budget).toEqual({ unit: 'minutes', allowance: null, allocation: null });
    const p = fillNulls(personal, 1);
    p.github = { repository: 'example-user/example-app', account: { type: 'user', login: 'example-user' } };
    p.health.workflows[0].file = 'ci.yml';
    expect(validateConfig(p).ok).toBe(true);

    // --unit usd is the default, spelled out.
    const usd = join(w.dir, 'usd.json');
    expect((await cli(['init', '--config', usd, '--offline', '--unit', 'usd'], { cwd: w.dir })).code).toBe(0);
    expect((JSON.parse(readFileSync(usd, 'utf8')) as Record<string, any>).budget.unit).toBe('usd');
  });

  it('a bad --unit, or --unit with --example, is a usage error before anything is written', async () => {
    w = workdir();
    const target = join(w.dir, 'p.json');
    const bad = await cli(['init', '--config', target, '--offline', '--unit', 'hours'], { cwd: w.dir });
    expect(bad.code).toBe(64);
    expect(bad.stderr).toContain('--unit must be one of usd, minutes, not "hours"');
    const both = await cli(['init', '--config', target, '--example', 'org-minutes', '--unit', 'minutes'], { cwd: w.dir });
    expect(both.code).toBe(64);
    expect(both.stderr).toContain('--example and --unit cannot be combined');
    expect(existsSync(target)).toBe(false);
    // Reported before "already exists", like --account-type.
    const existing = w.write('mine.json', '{}');
    const first = await cli(['init', '--config', existing, '--unit', 'hours'], { cwd: w.dir });
    expect(first.stderr).toContain('--unit must be one of');
  });

  it('asks GitHub for the account type when a token is available', async () => {
    w = workdir();
    const t = new FakeTransport().json('/repos/example-org/example-app', {
      full_name: 'example-org/example-app',
      default_branch: 'trunk',
      owner: { type: 'Organization' },
    });
    const target = join(w.dir, 'p.json');
    const o = await cli(['init', '--config', target], {
      cwd: w.dir,
      env: { GH_TOKEN: 'synthetic-token-value' },
      deps: { transport: t, run: { git: async (args: string[]) => (args[0] === 'remote' ? 'https://github.com/example-org/example-app.git' : (() => { throw new Error('no'); })()) } },
    });
    expect(o.code).toBe(0);
    const written = JSON.parse(readFileSync(target, 'utf8')) as Record<string, any>;
    expect(written.github.account.type).toBe('organization');
    expect(written.github.defaultBranch).toBe('trunk');
    expect(o.stdout).toContain('account type organization (from GitHub)');
    expect(o.stdout + o.stderr).not.toContain('synthetic-token-value');
  });

  it('--example copies a labelled example that validates', async () => {
    w = workdir();
    for (const name of ['solo-usd', 'org-minutes']) {
      const target = join(w.dir, `${name}.json`);
      const o = await cli(['init', '--config', target, '--example', name], { cwd: w.dir });
      expect(o.code).toBe(0);
      expect(o.stdout).toContain('EXAMPLE VALUES');
      const written = JSON.parse(readFileSync(target, 'utf8')) as Record<string, unknown>;
      // Relative to the file's own directory (here the repository root).
      expect(written.$schema).toBe('node_modules/ci-brake/schema/config.v1.json');
      expect(validateConfig(written).ok).toBe(true);
      expect(o.stdout).toContain('Still example values');
      expect(o.stdout).toMatch(/github\.repository is "example-(org|user)\/example-app"/);
    }
    expect((await cli(['init', '--example', 'big-org'], { cwd: w.dir })).code).toBe(64);
  });
});

describe('init: safety and defaults', () => {
  it.skipIf(process.platform === 'win32')('never writes through a symbolic link, even with --force', async () => {
    w = workdir();
    mkdirSync(join(w.dir, 'outside'));
    mkdirSync(join(w.dir, 'repo/.github'), { recursive: true });
    const repo = join(w.dir, 'repo');
    const git = { git: async (args: string[]) => (args[0] === 'rev-parse' ? repo : (() => { throw new Error('no'); })()) };
    // A dangling link at the default path.
    symlinkSync(join(w.dir, 'outside/created.json'), join(repo, '.github/ci-brake.json'));
    const dangling = await cli(['init', '--offline'], { cwd: repo, deps: { run: git } });
    expect(dangling.code).toBe(64);
    expect(dangling.stderr).toContain('symbolic link');
    expect(existsSync(join(w.dir, 'outside/created.json'))).toBe(false);
    // A link to an existing file, with --force.
    const precious = join(w.dir, 'outside/precious.txt');
    writeFileSync(precious, 'keep me');
    const link = join(repo, 'p.json');
    symlinkSync(precious, link);
    const forced = await cli(['init', '--config', link, '--offline', '--force'], { cwd: repo, deps: { run: git } });
    expect(forced.code).toBe(64);
    expect(readFileSync(precious, 'utf8')).toBe('keep me');
    // A linked .github directory.
    rmSync(join(repo, '.github'), { recursive: true });
    symlinkSync(join(w.dir, 'outside'), join(repo, '.github'));
    const dir = await cli(['init', '--offline'], { cwd: repo, deps: { run: git } });
    expect(dir.code).toBe(64);
    expect(existsSync(join(w.dir, 'outside/ci-brake.json'))).toBe(false);
  });

  it('writes 0644 atomically, leaves no temp file, and prints the defaults it chose', async () => {
    w = workdir();
    const o = await cli(['init', '--offline'], { cwd: w.dir });
    expect(o.code).toBe(0);
    const path = join(w.dir, '.github/ci-brake.json');
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o644);
    expect(readdirSync(join(w.dir, '.github'))).toEqual(['ci-brake.json']);
    const written = JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
    expect(written.concurrency.excludeBots).toBe(false);
    expect(written.accounting.staleAfterHours).toBe(48);
    expect(written.failures.windowHours).toBe(24);
    expect(o.stdout).toContain('Defaults chosen (not spending limits');
    for (const d of ['staleAfterHours 48', 'windowHours 24', 'excludeBots false']) expect(o.stdout).toContain(d);
  });

  it('says it chose billing mode when the account type was not detected, and not when it was', async () => {
    w = workdir();
    const undetected = await cli(['init', '--offline'], { cwd: w.dir });
    expect(undetected.code).toBe(0);
    expect(undetected.stdout).toContain('accounting.mode billing: the account type was not detected');
    const org = await cli(['init', '--offline', '--force', '--account-type', 'organization'], { cwd: w.dir });
    expect(org.code).toBe(0);
    expect(org.stdout).not.toContain('accounting.mode billing');
  });

  it('$schema is relative to the file it is written into', async () => {
    w = workdir();
    const nested = join(w.dir, 'config/policies/ci-brake.json');
    expect((await cli(['init', '--config', nested, '--offline'], { cwd: w.dir })).code).toBe(0);
    expect((JSON.parse(readFileSync(nested, 'utf8')) as { $schema: string }).$schema).toBe('../../node_modules/ci-brake/schema/config.v1.json');
    expect((await cli(['init', '--offline'], { cwd: w.dir })).code).toBe(0);
    expect((JSON.parse(readFileSync(join(w.dir, '.github/ci-brake.json'), 'utf8')) as { $schema: string }).$schema).toBe('../node_modules/ci-brake/schema/config.v1.json');
  });

  it('asks GitHub only for a github.com remote', async () => {
    w = workdir();
    const get = vi.fn(async () => ({ status: 200, headers: {}, body: { owner: { type: 'Organization' } } }));
    const target = join(w.dir, 'p.json');
    const o = await cli(['init', '--config', target], {
      cwd: w.dir,
      env: { GH_TOKEN: 'synthetic-token-value' },
      deps: { transport: { get }, run: { git: async (args: string[]) => (args[0] === 'remote' ? 'git@gitlab.com:example-org/example-app.git' : (() => { throw new Error('no'); })()) } },
    });
    expect(o.code).toBe(0);
    expect(get).not.toHaveBeenCalled();
    expect(o.stdout).toContain('origin is on gitlab.com, not github.com');
  });

  it('a bad --account-type is reported before "already exists"; the Then-run path is quoted', async () => {
    w = workdir();
    const target = w.write('my policy.json', '{}');
    const bad = await cli(['init', '--config', target, '--account-type', 'team'], { cwd: w.dir });
    expect(bad.code).toBe(64);
    expect(bad.stderr).toContain('--account-type must be one of');
    const spaced = join(w.dir, "it's here.json");
    const o = await cli(['init', '--config', spaced, '--offline'], { cwd: w.dir });
    expect(o.stdout).toContain(`Then run: ci-brake validate --config '${spaced.replace(/'/g, `'\\''`)}'`);
  });
});

describe('facts --out', () => {
  const TOKEN = 'ghp_syntheticTokenValue0000000000000000';

  it('writes valid facts atomically with mode 0600 and never prints the token', async () => {
    w = workdir();
    const seen: string[] = [];
    // Every read fails with a message that tries to echo the token: it must still never be printed.
    const t: Transport = {
      get: async (path) => {
        seen.push(path);
        return { status: 401, headers: {}, body: { message: `Bad credentials ${TOKEN}` } };
      },
    };
    const out = join(w.dir, 'out', 'facts.json');
    const o = await cli(['facts', '--out', out, '--config', w.configPath], { cwd: w.dir, env: { CI_BRAKE_TOKEN: TOKEN }, deps: { transport: t } });
    expect(o.code).toBe(0);
    expect(seen.length).toBeGreaterThan(0);
    const text = readFileSync(out, 'utf8');
    expect(validateFacts(JSON.parse(text)).ok).toBe(true);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(w.dir, 'out'))).toEqual(['facts.json']);
    expect(o.stdout).toContain('Wrote facts for example-org/example-app');
    expect(o.stderr).toContain('GitHub read(s) failed');
    for (const s of [o.stdout, o.stderr, text]) expect(s).not.toContain(TOKEN);
  });

  it.skipIf(process.platform === 'win32')('--group-readable writes mode 0640; the default stays 0600', async () => {
    w = workdir();
    const a = join(w.dir, 'a.json');
    const b = join(w.dir, 'b.json');
    expect((await cli(['facts', '--out', a, '--config', w.configPath], { cwd: w.dir })).code).toBe(0);
    expect((await cli(['facts', '--out', b, '--group-readable', '--config', w.configPath], { cwd: w.dir })).code).toBe(0);
    expect(statSync(a).mode & 0o777).toBe(0o600);
    expect(statSync(b).mode & 0o777).toBe(0o640);
  });

  it('replaces an existing file, which ends up 0600', async () => {
    w = workdir();
    const out = w.write('facts-out.json', 'old');
    await import('node:fs').then((fs) => fs.chmodSync(out, 0o644));
    await writeFileAtomic(out, 'new\n');
    expect(readFileSync(out, 'utf8')).toBe('new\n');
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(readdirSync(w.dir).filter((f) => f.includes('.tmp'))).toEqual([]);
  });

  it('warns when there is no token, needs --out, and 78 on a bad policy', async () => {
    w = workdir();
    const out = join(w.dir, 'f.json');
    const o = await cli(['facts', '--out', out, '--config', w.configPath], { cwd: w.dir });
    expect(o.code).toBe(0);
    expect(o.stderr).toContain('no GitHub token found');
    expect((await cli(['facts', '--config', w.configPath], { cwd: w.dir })).code).toBe(64);
    expect((await cli(['facts', '--out', out, '--config', join(w.dir, 'none.json')], { cwd: w.dir })).code).toBe(78);
  });

  it('the written facts drive check --facts', async () => {
    w = workdir();
    const out = join(w.dir, 'f.json');
    await cli(['facts', '--out', out, '--config', w.configPath], { cwd: w.dir });
    expect(existsSync(out)).toBe(true);
    const o = await cli(['check', '--intent', 'merge', '--config', w.configPath, '--facts', out], { cwd: w.dir });
    expect(o.code).toBe(20); // every read failed in the offline transport
  });
});
