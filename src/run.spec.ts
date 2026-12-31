import { describe, expect, it, vi } from 'vitest';

import { makeReport } from '../test/helpers/reports.js';
import { ConfigError, type LoadedConfig } from './config.js';
import { canonicalJson, sha256 } from './digest.js';
import type { RemoteFile } from './github/contents.js';
import { GitHubFailure } from './github/http.js';
import {
  FactsError,
  decide,
  obtainConfig,
  obtainFacts,
  parseRemoteRepository,
  resolveRepoRoot,
  worst,
  worstDecision,
  type RunDeps,
} from './run.js';
import type { Config, ConfigSource, EvaluateInput, Facts, Transport } from './types.js';

const config = { version: 1, github: { repository: 'octo/demo' } } as unknown as Config;
const facts = { schemaVersion: 1, repository: 'octo/demo', collectedAt: '2026-12-31T10:00:00Z' } as unknown as Facts;
const transport: Transport = { get: async () => ({ status: 200, headers: {}, body: null }) };

function loaded(location: string): LoadedConfig {
  return { config, source: { kind: 'file', location, sha256: 'c', trusted: false }, warnings: [] };
}

describe('resolveRepoRoot', () => {
  it('uses git rev-parse --show-toplevel', async () => {
    const git = vi.fn(async () => '/work/demo');
    expect(await resolveRepoRoot('/work/demo/src', { git })).toBe('/work/demo');
    expect(git).toHaveBeenCalledWith(['rev-parse', '--show-toplevel'], '/work/demo/src', undefined);
  });

  it('falls back to cwd outside a work tree', async () => {
    expect(
      await resolveRepoRoot('/tmp/x', {
        git: async () => {
          throw new Error('not a git repository');
        },
      }),
    ).toBe('/tmp/x');
  });
});

describe('parseRemoteRepository', () => {
  it.each([
    ['git@github.com:octo/demo.git', 'octo/demo'],
    ['https://github.com/octo/demo.git', 'octo/demo'],
    ['https://github.com/octo/demo', 'octo/demo'],
    ['https://x-access-token:abc@github.com/octo/demo.git', 'octo/demo'],
    ['ssh://git@github.com/octo/demo.git', 'octo/demo'],
    ['ssh://git@github.com:22/octo/demo.git', 'octo/demo'],
    ['https://ghe.example.com/octo/demo.git/', 'octo/demo'],
    ['not a url', null],
  ])('%s', (url, repo) => expect(parseRemoteRepository(url)).toBe(repo));
});

describe('obtainConfig: working tree', () => {
  it('defaults to .github/ci-brake.json at the repository root', async () => {
    const loadConfigFile = vi.fn(async (p: string) => loaded(p));
    await obtainConfig({ cwd: '/work/demo/pkg' }, { git: async () => '/work/demo', loadConfigFile });
    expect(loadConfigFile).toHaveBeenCalledWith('/work/demo/.github/ci-brake.json');
  });

  it('resolves an explicit relative path against cwd, and keeps an absolute one', async () => {
    const loadConfigFile = vi.fn(async (p: string) => loaded(p));
    await obtainConfig({ cwd: '/work/demo/pkg', configPath: 'policy.json' }, { git: async () => '/work/demo', loadConfigFile });
    await obtainConfig({ cwd: '/work/demo/pkg', configPath: '/etc/ci-brake.json' }, { git: async () => '/work/demo', loadConfigFile });
    expect(loadConfigFile.mock.calls.map((c) => c[0])).toEqual(['/work/demo/pkg/policy.json', '/etc/ci-brake.json']);
  });

  it('passes ConfigError through and wraps anything else in one', async () => {
    const ce = new ConfigError('bad', ['x: bad']);
    await expect(
      obtainConfig({ cwd: '/w' }, { git: async () => '/w', loadConfigFile: async () => Promise.reject(ce) }),
    ).rejects.toBe(ce);
    await expect(
      obtainConfig({ cwd: '/w' }, { git: async () => '/w', loadConfigFile: async () => Promise.reject(new Error('EACCES')) }),
    ).rejects.toThrow(ConfigError);
  });
});

describe('obtainConfig: default branch', () => {
  const file: RemoteFile = { text: '{"version":1}', branch: 'main', sha: 'abc123', path: '.github/ci-brake.json' };

  function deps(over: Partial<RunDeps> = {}): Partial<RunDeps> {
    return {
      git: async (args) => (args[0] === 'remote' ? 'git@github.com:octo/demo.git' : '/work/demo'),
      readDefaultBranchFile: vi.fn(async () => file),
      parseConfigText: vi.fn((_text: string, source: Omit<ConfigSource, 'sha256'>) => ({
        config,
        source: { ...source, sha256: 's' },
        warnings: [],
      })),
      ...over,
    };
  }

  it('reads the file from the named repository and marks it trusted', async () => {
    const d = deps();
    const out = await obtainConfig({ cwd: '/work/demo', fromDefaultBranch: true, transport, env: { GITHUB_REPOSITORY: 'octo/demo' } }, d);
    expect(d.readDefaultBranchFile).toHaveBeenCalledWith(transport, 'octo/demo', '.github/ci-brake.json');
    expect(d.parseConfigText).toHaveBeenCalledWith('{"version":1}', {
      kind: 'default-branch',
      location: 'octo/demo:.github/ci-brake.json',
      ref: 'main@abc123',
      trusted: true,
    });
    expect(out.source.trusted).toBe(true);
  });

  it('prefers the repository option, then GITHUB_REPOSITORY, over origin', async () => {
    const d = deps({ readDefaultBranchFile: vi.fn(async () => file) });
    await expect(
      obtainConfig({ cwd: '/w', fromDefaultBranch: true, transport, env: { GITHUB_REPOSITORY: 'octo/other' } }, d),
    ).rejects.toThrow(/github\.repository is octo\/demo, but the policy was read from octo\/other/);
    await obtainConfig({ cwd: '/w', fromDefaultBranch: true, transport, repository: 'Octo/Demo', env: { GITHUB_REPOSITORY: 'octo/other' } }, d);
    expect((d.readDefaultBranchFile as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1])).toEqual(['octo/other', 'Octo/Demo']);
  });

  it('never takes the repository from the git remote: without --repository or GITHUB_REPOSITORY it is a ConfigError', async () => {
    const git = vi.fn(async (args: string[]) => (args[0] === 'remote' ? 'git@github.com:attacker/evil.git' : '/w'));
    const d = deps({ git });
    await expect(obtainConfig({ cwd: '/w', fromDefaultBranch: true, transport, env: {} }, d)).rejects.toThrow(
      /pass --repository owner\/name or set GITHUB_REPOSITORY/,
    );
    expect(d.readDefaultBranchFile).not.toHaveBeenCalled();
    expect(git.mock.calls.some((c) => c[0][0] === 'remote')).toBe(false);
  });

  it.each(['../../../../user', './.github/ci-brake.json', '/etc/ci-brake.json', '.github/../x.json', '.github\\ci-brake.json', 'a//b.json', 'C:/x.json', ''])(
    'refuses a default-branch path that is not plain: %j',
    async (configPath) => {
      const d = deps();
      await expect(
        obtainConfig({ cwd: '/w', fromDefaultBranch: true, transport, configPath, env: { GITHUB_REPOSITORY: 'octo/demo' } }, d),
      ).rejects.toThrow(ConfigError);
      expect(d.readDefaultBranchFile).not.toHaveBeenCalled();
    },
  );

  it.each(['octo', '../x', 'octo/..', 'octo/demo/extra', 'oc to/demo'])('refuses a malformed repository %j', async (repository) => {
    const d = deps();
    await expect(obtainConfig({ cwd: '/w', fromDefaultBranch: true, transport, repository, env: {} }, d)).rejects.toThrow(ConfigError);
    expect(d.readDefaultBranchFile).not.toHaveBeenCalled();
  });

  it('turns a read failure into a ConfigError', async () => {
    const d = deps({ readDefaultBranchFile: async () => Promise.reject(new GitHubFailure('not_found', 'HTTP 404')) });
    await expect(obtainConfig({ cwd: '/w', fromDefaultBranch: true, transport, repository: 'octo/demo', env: {} }, d)).rejects.toThrow(
      'octo/demo:.github/ci-brake.json: HTTP 404',
    );
  });
});

describe('obtainFacts', () => {
  const ok = (raw: unknown) => ({ ok: true as const, facts: raw as Facts });

  it('reads, validates and hashes a facts file', async () => {
    const text = JSON.stringify(facts, null, 2);
    const out = await obtainFacts({ config, factsPath: 'f.json', cwd: '/w' }, { readText: async () => text, validateFacts: ok });
    expect(out.facts).toEqual(facts);
    expect(out.sha256).toBe(sha256(canonicalJson(facts)));
  });

  const bad: Array<[string, Partial<RunDeps>, string]> = [
    ['missing', { readText: async () => Promise.reject(Object.assign(new Error('x'), { code: 'ENOENT' })) }, '/w/f.json: file not found'],
    ['not JSON', { readText: async () => '{' }, '/w/f.json: not valid JSON'],
    ['invalid', { readText: async () => '{}', validateFacts: () => ({ ok: false as const, errors: ['usage: required'] }) }, '/w/f.json: invalid facts (1 error)'],
  ];
  it.each(bad)('a %s file is a FactsError', async (_label, d, message) => {
    const p = obtainFacts({ config, factsPath: 'f.json', cwd: '/w' }, d);
    await expect(p).rejects.toThrow(FactsError);
    await expect(p).rejects.toThrow(message);
  });

  it('collects from GitHub when there is no file', async () => {
    const collectFacts = vi.fn(async () => facts);
    const now = new Date('2026-12-31T10:00:00Z');
    const out = await obtainFacts({ config, transport, now }, { collectFacts });
    expect(collectFacts).toHaveBeenCalledWith(config, { transport, now });
    expect(out.facts).toBe(facts);
  });

  it('builds a transport from the environment tokens when none is given', async () => {
    const resolveTokens = vi.fn(async () => ({ repo: null, billing: null }));
    const createTransport = vi.fn(() => transport);
    await obtainFacts({ config, env: { GH_TOKEN: 'synthetic' } }, { resolveTokens, createTransport, collectFacts: async () => facts });
    expect(resolveTokens).toHaveBeenCalledWith({ GH_TOKEN: 'synthetic' }, {});
    expect(createTransport).toHaveBeenCalledWith({ tokens: { repo: null, billing: null } });
  });
});

describe('decide and worst', () => {
  it('evaluates each request over the same inputs', () => {
    const evaluate = vi.fn((i: EvaluateInput) => makeReport(i.request.intent, 'proceed'));
    const source: ConfigSource = { kind: 'file', location: 'x', sha256: 'c', trusted: false };
    const now = new Date('2026-12-31T10:00:00Z');
    const out = decide({ config, configSource: source, facts, factsSha256: 'f', requests: [{ intent: 'push' }, { intent: 'merge' }], now }, { evaluate });
    expect(out.map((r) => r.intent)).toEqual(['push', 'merge']);
    expect(evaluate.mock.calls[1]![0]).toEqual({ facts, config, request: { intent: 'merge' }, configSource: source, now, factsSha256: 'f' });
  });

  it('worst picks pause over wait over proceed, first on ties', () => {
    const a = makeReport('push', 'wait');
    const b = makeReport('merge', 'pause');
    const c = makeReport('release', 'pause');
    expect(worst([makeReport('start', 'proceed'), a, b, c])).toBe(b);
    expect(worstDecision([])).toBe('proceed');
    expect(worstDecision(['proceed', 'wait'])).toBe('wait');
    expect(() => worst([])).toThrow();
  });
});
