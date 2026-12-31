/** Every --json output names its schema version and its kind. */
import { afterEach, describe, expect, it } from 'vitest';

import { CONFIG_VERSION } from '../../src/index.js';
import { cli, workdir, type Workdir } from './helpers.js';

let w: Workdir;
afterEach(() => w?.cleanup());

const parse = (s: string) => JSON.parse(s) as Record<string, unknown>;

describe('JSON outputs: schemaVersion and kind', () => {
  it('check (one intent: report; several: reports), replay, status', async () => {
    w = workdir();
    const base = ['--config', w.configPath, '--facts', w.factsPath, '--json'];
    const one = parse((await cli(['check', '--intent', 'merge', ...base], { cwd: w.dir })).stdout);
    expect(one).toMatchObject({ schemaVersion: 1, kind: 'report', intent: 'merge' });
    expect(Object.keys(one).slice(0, 2)).toEqual(['schemaVersion', 'kind']);
    const several = parse((await cli(['check', '--intent', 'merge', '--intent', 'push', ...base], { cwd: w.dir })).stdout);
    expect(several).toMatchObject({ schemaVersion: 1, kind: 'reports' });
    expect((several.reports as Array<Record<string, unknown>>)[0]!.kind).toBeUndefined();
    const replay = parse((await cli(['replay', w.factsPath, '--intent', 'merge', '--config', w.configPath, '--json'], { cwd: w.dir })).stdout);
    expect(replay).toMatchObject({ schemaVersion: 1, kind: 'report' });
    const status = parse((await cli(['status', ...base], { cwd: w.dir })).stdout);
    expect(status).toMatchObject({ schemaVersion: 1, kind: 'status' });
  });

  it('error, validate (ok and failed, with location), doctor, demo', async () => {
    w = workdir();
    const err = parse((await cli(['check', '--intent', 'merge', '--config', '/nonexistent/p.json', '--json'], { cwd: w.dir })).stdout);
    expect(err).toMatchObject({ schemaVersion: 1, kind: 'error', decision: 'pause', exitCode: 78 });

    const ok = parse((await cli(['validate', '--config', w.configPath, '--json'], { cwd: w.dir })).stdout);
    expect(ok).toMatchObject({ schemaVersion: 1, kind: 'validate', ok: true, location: w.configPath, errors: [] });
    const badPath = w.write('bad.json', { version: 1 });
    const bad = parse((await cli(['validate', '--config', badPath, '--json'], { cwd: w.dir })).stdout);
    expect(bad).toMatchObject({ schemaVersion: 1, kind: 'validate', ok: false, location: badPath });
    expect((bad.errors as string[]).length).toBeGreaterThan(0);

    const doctor = parse(
      (await cli(['doctor', '--config', w.configPath, '--offline', '--no-selftest', '--json'], { cwd: w.dir, deps: { run: { git: async () => w.dir } } })).stdout,
    );
    expect(doctor).toMatchObject({ schemaVersion: 1, kind: 'doctor' });
    expect(typeof doctor.errorCount).toBe('number');
    expect(Array.isArray(doctor.errors)).toBe(true);
    expect((doctor.errors as unknown[]).length).toBe(doctor.errorCount);

    for (const args of [['demo', '--json'], ['demo', 'normal', '--json'], ['demo', 'all', '--json']]) {
      expect(parse((await cli(args, { cwd: w.dir })).stdout), args.join(' ')).toMatchObject({ schemaVersion: 1, kind: 'demo' });
    }
  });

  it('exports CONFIG_VERSION', () => {
    expect(CONFIG_VERSION).toBe(1);
  });
});
