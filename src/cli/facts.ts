/**
 * `facts --out <file>`: the trusted-process half of credential separation.
 * It reads GitHub with the caller's token and writes plain facts JSON that
 * workers then evaluate with `check --facts`, so workers need no token.
 *
 * The file is written atomically (temp file in the same directory, then
 * rename) with mode 0600, or 0640 with --group-readable. Token values are
 * never printed or written.
 */
import { randomBytes } from 'node:crypto';
import { chmod, link, mkdir, open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { EXIT } from '../codes.js';
import { validateFacts } from '../facts.js';
import { REPO_TOKEN_VARS } from '../github/transport.js';
import { UsageError, obtainFacts } from '../run.js';
import { bool, str, type FlagSpecs, type Parsed } from './args.js';
import { containsSecret, scrubUntrusted, type Ctx } from './context.js';
import { plain } from './render.js';
import { POLICY_FLAGS, loadPolicy } from './decide.js';

export const FACTS_FLAGS: FlagSpecs = {
  ...POLICY_FLAGS,
  out: { kind: 'string', short: 'o' },
  'group-readable': { kind: 'bool' },
  help: { kind: 'bool', short: 'h' },
};

/**
 * Writes `text` to `path` atomically with `mode` (default 0600), whatever the
 * umask: a temp file in the same directory (created with wx), then rename.
 * With `replace: false` the final step is a hard link, which fails with
 * EEXIST rather than replace anything that appeared at `path` meanwhile.
 * Neither step follows a symbolic link at `path`.
 */
export async function writeFileAtomic(path: string, text: string, mode = 0o600, opts: { replace?: boolean } = {}): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const fh = await open(tmp, 'wx', mode);
  try {
    try {
      await fh.writeFile(text, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await chmod(tmp, mode); // exact, whatever the umask
    if (opts.replace === false) {
      await link(tmp, path);
      await unlink(tmp);
    } else {
      await rename(tmp, path);
    }
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

export async function cmdFacts(ctx: Ctx, p: Parsed): Promise<number> {
  if (p.positionals.length) throw new UsageError(`facts takes no arguments (got "${p.positionals[0]}"); use --out <file>`);
  const out = str(p, 'out');
  if (out === undefined) throw new UsageError('facts needs --out <file>');
  const target = isAbsolute(out) ? out : resolve(ctx.io.cwd, out);

  const loaded = await loadPolicy(ctx, p);
  const tokens = await ctx.tokens();
  if (!tokens.repo) {
    ctx.io.stderr(
      `ci-brake: no GitHub token found (looked at ${REPO_TOKEN_VARS.join(', ')} and \`gh auth token\`); ` +
        'reading anonymously, so most reads will fail and be recorded as errors.\n',
    );
  }
  const { facts } = await obtainFacts(
    { config: loaded.config, cwd: ctx.io.cwd, env: ctx.io.env, now: ctx.now(), transport: await ctx.transport() },
    ctx.run,
  );
  // Defence in depth: GitHub error text lands in facts.errors; no credential may reach the file.
  // Only that text is scrubbed, then the result is checked again: a file that
  // would be invalid, or would still hold a credential, is not written.
  const cleaned = scrubUntrusted(facts, ctx.secrets);
  const valid = validateFacts(JSON.parse(JSON.stringify(cleaned)));
  if (!valid.ok) {
    ctx.io.stderr(`ci-brake: the collected facts are not valid, so ${target} was not written:\n${valid.errors.slice(0, 5).map((e) => `  ${e}\n`).join('')}`);
    return EXIT.internal;
  }
  const text = `${JSON.stringify(cleaned, null, 2)}\n`;
  if (containsSecret(text, ctx.secrets)) {
    ctx.io.stderr(`ci-brake: the facts would contain a credential, so ${target} was not written\n`);
    return EXIT.internal;
  }
  try {
    // 0600 by default; --group-readable (0640) for a worker that runs as another user in the file's group.
    await writeFileAtomic(target, text, bool(p, 'group-readable') ? 0o640 : 0o600);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'unknown error';
    ctx.io.stderr(`ci-brake: cannot write ${target} (${code})\n`);
    return EXIT.internal;
  }
  ctx.io.stdout(`Wrote facts for ${facts.repository} (collected ${facts.collectedAt}) to ${target}\n`);
  if (facts.errors.length) {
    ctx.io.stderr(`ci-brake: ${facts.errors.length} GitHub read(s) failed; \`check --facts\` will pause on them:\n`);
    for (const e of facts.errors) {
      ctx.io.stderr(`  ${e.source} (${e.kind}${e.status !== undefined ? ` ${e.status}` : ''}): ${plain(e.message)}\n`);
    }
  }
  return EXIT.proceed;
}
