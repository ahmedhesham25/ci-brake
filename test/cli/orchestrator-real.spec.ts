/**
 * The orchestrator examples against the real built CLI (not a fake): an
 * `npx` shim on PATH drops `--no ci-brake` and runs dist/cli/bin.js with a
 * synthetic policy and fresh facts. Skipped when dist is absent.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, describe, expect, it } from 'vitest';

import type { Config, Facts } from '../../src/types.js';
import { baseConfig, baseFacts, rows } from '../fixtures/policy.js';

const BIN = fileURLToPath(new URL('../../dist/cli/bin.js', import.meta.url));
const EXAMPLES = fileURLToPath(new URL('../../examples/orchestrator/', import.meta.url));
const built = existsSync(BIN) && process.platform !== 'win32';
const dir = mkdtempSync(join(tmpdir(), 'ci-brake-orchestrator-real-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// npx --no ci-brake <args...>  →  node dist/cli/bin.js <args...> --config … --facts …
writeFileSync(
  join(dir, 'npx'),
  `#!/bin/sh\n[ "$1" = "--no" ] && shift\n[ "$1" = "ci-brake" ] && shift\nexec "${process.execPath}" "${BIN}" "$@" --config "$CB_CONFIG" --facts "$CB_FACTS"\n`,
);
chmodSync(join(dir, 'npx'), 0o755);

let n = 0;
function files(mutate: (s: { config: Config; facts: Facts }) => void = () => {}): { CB_CONFIG: string; CB_FACTS: string } {
  const now = new Date().toISOString();
  const config = baseConfig();
  delete config.budget.earlyPause; // independent of the day of the month
  const facts = baseFacts(now);
  facts.usage!.compute = rows(`${now.slice(0, 7)}-01`, now.slice(0, 10), 10);
  facts.usage!.latestComputeDay = now.slice(0, 10);
  const s = { config, facts };
  mutate(s);
  const id = n++;
  const CB_CONFIG = join(dir, `config-${id}.json`);
  const CB_FACTS = join(dir, `facts-${id}.json`);
  writeFileSync(CB_CONFIG, JSON.stringify(s.config));
  writeFileSync(CB_FACTS, JSON.stringify(s.facts));
  return { CB_CONFIG, CB_FACTS };
}

const has = (bin: string): boolean => spawnSync(bin, ['--version'], { stdio: 'ignore' }).status === 0;
const runners: Array<[string, string, string[]]> = [
  ['client.mjs', process.execPath, [join(EXAMPLES, 'client.mjs'), 'merge', '5']],
  ...(has('python3') ? ([['client.py', 'python3', [join(EXAMPLES, 'client.py'), 'merge', '5']]] as Array<[string, string, string[]]>) : []),
  ...(has('jq') ? ([['loop.sh', 'sh', [join(EXAMPLES, 'loop.sh'), 'merge', '5', '--', 'true']]] as Array<[string, string, string[]]>) : []),
];

describe.skipIf(!built).each(runners)('examples/orchestrator/%s with the real CLI', (_name, cmd, args) => {
  const run = (env: Record<string, string>) =>
    spawnSync(cmd, args, { encoding: 'utf8', timeout: 60_000, env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH ?? ''}`, ...env } }).status;

  it('proceed', () => expect(run(files())).toBe(0));
  it('pause: red main', () => expect(run(files((s) => (s.facts.health!.workflows[0]!.runs[0]!.conclusion = 'failure')))).toBe(20));
  it('an invalid policy (exit 78) is a pause', () => expect(run({ ...files(), CB_CONFIG: join(dir, 'absent.json') })).toBe(20));
  it('unusable facts are a pause', () => expect(run({ ...files(), CB_FACTS: join(dir, 'absent.json') })).toBe(20));
});
