import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { FileReadError, MAX_FACTS_BYTES, readRegularFile } from './readfile.js';
import { FactsError, obtainFacts } from './run.js';
import type { Config } from './types.js';

const dir = mkdtempSync(join(tmpdir(), 'ci-brake-read-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const config = { version: 1, github: { repository: 'example-org/example-app' } } as unknown as Config;

describe('readRegularFile', () => {
  it('reads a regular file', async () => {
    writeFileSync(join(dir, 'a.json'), '{"a":1}');
    expect(await readRegularFile(join(dir, 'a.json'))).toBe('{"a":1}');
  });

  it('refuses a directory', async () => {
    await expect(readRegularFile(dir)).rejects.toMatchObject({ reason: 'not_regular' });
  });

  it('refuses a file over the cap without reading it', async () => {
    const big = join(dir, 'big.json');
    writeFileSync(big, '');
    truncateSync(big, MAX_FACTS_BYTES + 1); // sparse: nothing is written
    await expect(readRegularFile(big)).rejects.toBeInstanceOf(FileReadError);
    writeFileSync(join(dir, 'small.json'), 'x'.repeat(11));
    await expect(readRegularFile(join(dir, 'small.json'), 10)).rejects.toMatchObject({ reason: 'too_large' });
    expect(await readRegularFile(join(dir, 'small.json'), 11)).toBe('x'.repeat(11));
  });

  it.skipIf(process.platform === 'win32')('refuses a FIFO without blocking, even with no writer', async () => {
    const fifo = join(dir, 'facts.fifo');
    execFileSync('mkfifo', [fifo]);
    const t0 = Date.now();
    await expect(readRegularFile(fifo)).rejects.toMatchObject({ reason: 'not_regular' });
    expect(Date.now() - t0).toBeLessThan(1000);
    // Through obtainFacts it is facts.invalid material: a FactsError naming why.
    await expect(obtainFacts({ config, cwd: dir, factsPath: fifo })).rejects.toThrow(new FactsError(`${fifo}: not a regular file`));
    await expect(obtainFacts({ config, cwd: dir, factsPath: join(dir, 'big.json') })).rejects.toThrow(/larger than 67108864 bytes/);
  });
});
