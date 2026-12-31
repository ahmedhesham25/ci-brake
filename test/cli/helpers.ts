/**
 * Drive `main()` in-process: a fake io that captures output, a temporary
 * working directory, and dependencies that never reach GitHub, git or the
 * agents installed on this machine. All data is synthetic.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { main, type CliDeps } from '../../src/cli/main.js';
import { resolveTokens } from '../../src/github/transport.js';
import type { Config, Facts, Transport } from '../../src/types.js';
import { NOW, scenario } from '../fixtures/policy.js';

export interface Outcome {
  code: number;
  stdout: string;
  stderr: string;
}

/** A transport that fails every request, so a test that reaches GitHub shows it. */
export const offlineTransport: Transport = {
  get: async () => {
    throw new Error('test transport: no network');
  },
};

export function testDeps(over: Partial<CliDeps> = {}): Partial<CliDeps> {
  return {
    transport: offlineTransport,
    checkAgentVersions: () => [],
    selfTestHook: async () => {
      throw new Error('selfTestHook must be stubbed in this test');
    },
    nodeVersion: '22.0.0',
    ...over,
    run: {
      git: async () => {
        throw new Error('not a git repository');
      },
      resolveTokens: (env) => resolveTokens(env, { useGhCli: false }),
      ...over.run,
    },
  };
}

export interface RunOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  now?: string;
  stdin?: string | (() => Promise<string>);
  isTTY?: boolean;
  deps?: Partial<CliDeps>;
}

export async function cli(argv: string[], o: RunOptions): Promise<Outcome> {
  let stdout = '';
  let stderr = '';
  const code = await main(
    argv,
    {
      stdout: (s) => (stdout += s),
      stderr: (s) => (stderr += s),
      env: o.env ?? {},
      cwd: o.cwd,
      now: () => new Date(o.now ?? NOW),
      ...(o.stdin !== undefined ? { stdin: typeof o.stdin === 'function' ? o.stdin : async () => o.stdin as string } : {}),
      ...(o.isTTY !== undefined ? { isTTY: o.isTTY } : {}),
    },
    testDeps(o.deps),
  );
  return { code, stdout, stderr };
}

export interface Workdir {
  dir: string;
  configPath: string;
  factsPath: string;
  write(name: string, value: unknown): string;
  cleanup(): void;
}

/** A temp dir holding `.github/ci-brake.json` and `facts.json` from the green baseline scenario (or a mutation of it). */
export function workdir(mutate?: (s: { config: Config; facts: Facts }) => void): Workdir {
  const dir = mkdtempSync(join(tmpdir(), 'ci-brake-cli-'));
  const s = scenario();
  mutate?.(s);
  const write = (name: string, value: unknown): string => {
    const path = join(dir, name);
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
    return path;
  };
  const configPath = write('policy.json', s.config);
  const factsPath = write('facts.json', s.facts);
  return { dir, configPath, factsPath, write, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** NOW plus 30 seconds: fresh facts for `check --facts`. */
export const SOON = new Date(Date.parse(NOW) + 30_000).toISOString();
