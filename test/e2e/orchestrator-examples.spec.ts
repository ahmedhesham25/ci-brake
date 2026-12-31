/**
 * The orchestrator examples must fail closed. A fake `npx` on PATH stands in
 * for `npx --no ci-brake check …` and returns a chosen exit code and output.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, describe, expect, it } from 'vitest';

const EXAMPLES = fileURLToPath(new URL('../../examples/orchestrator/', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'ci-brake-orchestrator-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

writeFileSync(join(dir, 'npx'), '#!/bin/sh\nprintf "%s" "$FAKE_OUT"\nexit "$FAKE_EXIT"\n');
chmodSync(join(dir, 'npx'), 0o755);

const has = (bin: string): boolean => spawnSync(bin, ['--version'], { stdio: 'ignore' }).status === 0;
const future = new Date(Date.now() + 300_000).toISOString();
const past = new Date(Date.now() - 60_000).toISOString();
const report = (decision: string, expiresAt: unknown = future, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    decision,
    expiresAt,
    evaluation: { mode: 'live' },
    reasons: decision === 'proceed' ? [] : [{ code: 'main.failed', message: 'red' }],
    ...extra,
  });
const farFuture = new Date(Date.now() + 86_400_000).toISOString();

// [label, fake exit, fake stdout, expected exit of the example]
const CASES: Array<[string, number, string, number]> = [
  ['proceed', 0, report('proceed'), 0],
  ['wait', 10, report('wait'), 10],
  ['pause', 20, report('pause'), 20],
  ['an unknown exit code', 1, report('proceed'), 20],
  ['a config error exit', 78, '', 20],
  ['exit 0 with a pause decision', 0, report('pause'), 20],
  ['exit 0 with unparseable output', 0, 'oops', 20],
  ['an expired decision', 0, report('proceed', past), 20],
  // Not a live decision.
  ['a replay', 0, report('proceed', future, { evaluation: { mode: 'replay' } }), 20],
  ['a demo', 0, report('proceed', future, { evaluation: { mode: 'demo' } }), 20],
  ['no evaluation mode', 0, report('proceed', future, { evaluation: undefined }), 20],
  ['an odd evaluation', 0, report('proceed', future, { evaluation: 'live' }), 20],
  // Odd shapes.
  ['null', 0, 'null', 20],
  ['an array', 0, '[]', 20],
  ['a string', 0, '"proceed"', 20],
  ['reasons not a list', 0, report('proceed', future, { reasons: null }), 20],
  ['no expiresAt', 0, report('proceed', null), 20],
  ['a numeric expiresAt', 0, report('proceed', Date.now() + 300_000), 20],
  // Expiry that is not UTC ISO 8601 with a Z.
  ['a naive expiresAt', 0, report('proceed', farFuture.replace('Z', '')), 20],
  ['an expiresAt with an offset', 0, report('proceed', farFuture.replace('Z', '+00:00')), 20],
  ['an invalid date', 0, report('proceed', '2099-13-45T99:99:99Z'), 20],
  ['a non-date that sorts high', 0, report('proceed', 'zzzz'), 20],
  ['an expiresAt with a second line', 0, report('proceed', `${past}\nzzzz`), 20],
];

const runners: Array<[string, string, string[]]> = [
  ['client.mjs', process.execPath, [join(EXAMPLES, 'client.mjs'), 'merge', '5']],
  ...(has('python3') ? ([['client.py', 'python3', [join(EXAMPLES, 'client.py'), 'merge', '5']]] as Array<[string, string, string[]]>) : []),
  ...(has('jq') ? ([['loop.sh', 'sh', [join(EXAMPLES, 'loop.sh'), 'merge', '5', '--', 'true']]] as Array<[string, string, string[]]>) : []),
];

describe.each(runners)('examples/orchestrator/%s', (_name, cmd, args) => {
  it.each(CASES)('%s', (_label, fakeExit, fakeOut, want) => {
    const r = spawnSync(cmd, args, {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH ?? ''}`, FAKE_EXIT: String(fakeExit), FAKE_OUT: fakeOut },
    });
    expect(r.status).toBe(want);
  });
});
