// Checks .github/workflows/release.yml: the publish job's structure, and the
// registry check it runs before `npm publish`, executed against a local fake
// registry. The workflow is read as text, so no YAML parser is needed.
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const workflow = readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8');
const lines = workflow.split('\n');
const indentOf = (line: string): number => line.length - line.trimStart().length;

/** The lines of a top-level job, `jobs.<name>`. */
function jobLines(name: string): string[] {
  const start = lines.indexOf(`  ${name}:`);
  expect(start, `job ${name}`).toBeGreaterThan(-1);
  const end = lines.findIndex((l, i) => i > start && /^ {2}\S/.test(l));
  return lines.slice(start, end === -1 ? undefined : end);
}

/** The steps of a job, each as its lines. */
function steps(job: string[]): string[][] {
  const out: string[][] = [];
  for (const line of job) {
    if (/^ {6}- /.test(line)) out.push([line]);
    else if (out.length > 0 && (line.trim() === '' || indentOf(line) > 6)) out.at(-1)!.push(line);
  }
  return out;
}

const stepName = (step: string[]): string => /^ {6}(?:- | {2})name: (.*)$/m.exec(step.join('\n'))?.[1] ?? '';

/** A step's `run: |` block, dedented. */
function runBlock(step: string[]): string {
  const at = step.findIndex((l) => l.trim() === 'run: |');
  expect(at, `run: | in ${stepName(step)}`).toBeGreaterThan(-1);
  const keyIndent = indentOf(step[at]!);
  const body: string[] = [];
  for (const line of step.slice(at + 1)) {
    if (line.trim() !== '' && indentOf(line) <= keyIndent) break;
    body.push(line);
  }
  const bodyIndent = Math.min(...body.filter((l) => l.trim() !== '').map(indentOf));
  return body.map((l) => l.slice(bodyIndent)).join('\n');
}

const verify = jobLines('verify');
const publish = jobLines('publish');
const publishSteps = steps(publish);
const registryStep = publishSteps.find((s) => s.some((l) => l.trim() === 'id: registry'));

describe('release workflow structure', () => {
  it('pins every action to a full commit SHA', () => {
    const uses = lines.filter((l) => /^\s*(- )?uses: /.test(l));
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) expect(line).toMatch(/uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v/);
  });

  it('grants id-token: write only to the publish job', () => {
    expect(workflow).toMatch(/^permissions: \{\}$/m);
    expect(verify.join('\n')).not.toContain('id-token');
    const perms = publish.join('\n');
    expect(perms).toMatch(/permissions:\n {6}contents: read\n {6}id-token: write/);
  });

  it('runs no repository code, build or dependency install in the publish job', () => {
    const text = publish.join('\n');
    expect(text).not.toContain('actions/checkout');
    expect(text).not.toMatch(/npm (ci|install|run|exec)\b/);
    expect(text).not.toMatch(/\bnpx\b/);
  });

  it('decides whether to publish in the publish job, not from verify outputs', () => {
    // Re-running failed jobs reuses verify's outputs from the first attempt.
    expect(publish.some((l) => /^ {4}if:/.test(l))).toBe(false);
    expect(workflow).not.toContain('needs.verify.outputs.publish');
    expect(registryStep, 'registry step').toBeDefined();
    expect(registryStep!.some((l) => l.trim() === 'shell: node {0}')).toBe(true);
  });

  it('tests the registry script exactly as the runner executes it', () => {
    // The runner substitutes ${{ }} before running a script, so the text
    // tested here would differ from what runs; values come through env.
    expect(runBlock(registryStep!)).not.toContain('${{');
  });

  it('never lets a failed step in the publish job pass as a skip', () => {
    expect(publish.join('\n')).not.toContain('continue-on-error');
  });

  it('checks the tarball digest, then the registry, then publishes only if needed', () => {
    const names = publishSteps.map(stepName);
    const digest = names.indexOf('Verify the tarball is the one that was tested');
    const registry = names.indexOf('Check whether npm already has this version');
    const pub = names.indexOf('Publish');
    expect(digest).toBeGreaterThan(-1);
    expect(registry).toBeGreaterThan(digest);
    expect(pub).toBeGreaterThan(registry);
    const publishStep = publishSteps[pub]!.join('\n');
    expect(publishStep).toContain("if: steps.registry.outputs.publish == 'true'");
    expect(publishStep).toContain('npm publish "./$FILE" --provenance --ignore-scripts');
  });
});

// ---- the registry check, run against a fake registry --------------------

type Reply = { status: number; body?: unknown; raw?: string };

const dir = mkdtempSync(join(tmpdir(), 'ci-brake-release-'));
const script = join(dir, 'registry-check.cjs');
const tarball = join(dir, 'pkg-1.2.3.tgz');
const bytes = randomBytes(256);
const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
let server: Server | undefined;
let base = '';
let replies: Reply[] = [];
let requests: string[] = [];


async function check(
  ...replyList: Reply[]
): Promise<{ code: number; stdout: string; output: string }> {
  replies = replyList;
  requests = [];
  const outFile = join(dir, `out-${randomBytes(4).toString('hex')}`);
  writeFileSync(outFile, '');
  const env = {
    PATH: process.env.PATH ?? '',
    NAME: 'example-pkg',
    VERSION: '1.2.3',
    FILE: tarball,
    GITHUB_OUTPUT: outFile,
    REGISTRY_URL: `${base}/`,
    RETRY_DELAY_MS: '1',
  };
  return new Promise((resolve) => {
    execFile(process.execPath, [script], { env }, (err, stdout) => {
      const code = err ? Number((err as { code?: number }).code ?? 1) : 0;
      resolve({ code, stdout, output: readFileSync(outFile, 'utf8') });
    });
  });
}

const packument = (versions: Record<string, unknown>, time: Record<string, string> = {}) => ({
  name: 'example-pkg',
  versions,
  time,
});

describe('release registry check', () => {
  beforeAll(async () => {
    writeFileSync(script, runBlock(registryStep!));
    writeFileSync(tarball, bytes);
    const fake = createServer((req, res) => {
      requests.push(req.url ?? '');
      const reply = replies.length > 1 ? replies.shift()! : replies[0]!;
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(reply.raw ?? JSON.stringify(reply.body ?? {}));
    });
    server = fake;
    await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

  it('publishes when the package does not exist', async () => {
    const r = await check({ status: 404, body: { error: 'Not found' } });
    expect(r).toMatchObject({ code: 0, output: 'publish=true\n' });
    expect(requests).toEqual(['/example-pkg']);
  });

  it('publishes when the package exists without this version', async () => {
    const r = await check({ status: 200, body: packument({ '1.2.2': { dist: { integrity: 'sha512-x' } } }) });
    expect(r).toMatchObject({ code: 0, output: 'publish=true\n' });
  });

  it('skips publishing when this version is on npm with the same contents', async () => {
    const r = await check({ status: 200, body: packument({ '1.2.3': { dist: { integrity } } }) });
    expect(r).toMatchObject({ code: 0, output: 'publish=false\n' });
    expect(r.stdout).toContain('::notice::example-pkg@1.2.3 is already on npm');
  });

  it('fails when this version is on npm with different contents', async () => {
    const r = await check({ status: 200, body: packument({ '1.2.3': { dist: { integrity: 'sha512-other' } } }) });
    expect(r).toMatchObject({ code: 1, output: '' });
    expect(r.stdout).toContain('::error::example-pkg@1.2.3 is already on npm with different contents');
  });

  it('fails when this version was unpublished', async () => {
    const r = await check({ status: 200, body: packument({}, { '1.2.3': '2026-01-01T00:00:00.000Z' }) });
    expect(r).toMatchObject({ code: 1, output: '' });
    expect(r.stdout).toContain('unpublished');
  });

  it('retries a server error and then decides', async () => {
    const r = await check({ status: 503 }, { status: 200, body: packument({ '1.2.3': { dist: { integrity } } }) });
    expect(r).toMatchObject({ code: 0, output: 'publish=false\n' });
    expect(requests).toHaveLength(2);
  });

  it('fails, never publishes, when server errors persist', async () => {
    const r = await check({ status: 500 });
    expect(r).toMatchObject({ code: 1, output: '' });
    expect(r.stdout).toContain('::error::Could not read');
    expect(requests).toHaveLength(3);
  });

  it('fails at once on a client error other than 404', async () => {
    const r = await check({ status: 403 });
    expect(r).toMatchObject({ code: 1, output: '' });
    expect(requests).toHaveLength(1);
  });

  it('fails on an answer that is not JSON', async () => {
    const r = await check({ status: 200, raw: '<html>maintenance</html>' });
    expect(r).toMatchObject({ code: 1, output: '' });
  });

  it('fails on a 200 answer whose body is null', async () => {
    const r = await check({ status: 200, raw: 'null' });
    expect(r).toMatchObject({ code: 1, output: '' });
    expect(r.stdout).toContain('no versions list');
  });

  it('fails with a clear message when the package was unpublished', async () => {
    const r = await check({ status: 200, body: { name: 'example-pkg', time: { unpublished: { time: '2026-01-01' } } } });
    expect(r).toMatchObject({ code: 1, output: '' });
    expect(r.stdout).toContain('example-pkg was unpublished from npm');
  });

  it('fails on JSON without a versions list', async () => {
    const r = await check({ status: 200, body: { name: 'example-pkg' } });
    expect(r).toMatchObject({ code: 1, output: '' });
    expect(r.stdout).toContain('no versions list');
  });

  it('fails when the registry cannot be reached', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const saved = base;
    base = `http://127.0.0.1:${port}`;
    try {
      const r = await check({ status: 200 });
      expect(r).toMatchObject({ code: 1, output: '' });
      expect(r.stdout).toContain('::error::Could not read');
    } finally {
      base = saved;
    }
  });
});
