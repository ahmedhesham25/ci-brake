/**
 * The published declarations must compile for a consumer without @types/node
 * (types: []). Runs tsc against dist/ from `npm run build`; skipped when dist
 * is absent.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const TSC = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
const built = existsSync(join(ROOT, 'dist', 'index.d.ts')) && existsSync(TSC);

describe.skipIf(!built)('public declarations', () => {
  it('compile without @types/node', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-brake-consumer-'));
    try {
      mkdirSync(join(dir, 'node_modules'));
      symlinkSync(ROOT, join(dir, 'node_modules', 'ci-brake'), 'junction');
      writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
      writeFileSync(
        join(dir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { strict: true, module: 'nodenext', moduleResolution: 'nodenext', target: 'es2022', types: [], noEmit: true, skipLibCheck: false }, files: ['use.ts'] }),
      );
      writeFileSync(
        join(dir, 'use.ts'),
        [
          "import * as api from 'ci-brake';",
          "import type { HookDeps, RunDeps, Report, ObtainConfigOptions } from 'ci-brake';",
          'export const decision = (r: Report) => r.decision;',
          'export type Used = [HookDeps, RunDeps, ObtainConfigOptions, typeof api];',
          '',
        ].join('\n'),
      );
      const r = spawnSync(process.execPath, [TSC, '-p', join(dir, 'tsconfig.json')], { encoding: 'utf8', timeout: 60_000 });
      expect(r.stdout + r.stderr).toBe('');
      expect(r.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
