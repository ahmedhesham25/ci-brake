/**
 * `init`: writes a starting policy. It fills in what it can detect (the
 * repository from the git remote, the default branch, the account type when
 * GitHub can be asked cheaply), budgets in USD unless `--unit minutes` asks
 * for a single-SKU minute budget, and leaves every owner number `null`:
 * allowance, allocation, billed-spend limit, prices, estimates and limits.
 * ci-brake has no default spending limits, and `validate` reports each null
 * as a choice the owner still has to make.
 */
import { lstat, mkdir, readdir, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { EXIT, SPENDING_INTENTS } from '../codes.js';
import { DEFAULT_CONFIG_PATH, validateConfig } from '../config.js';
import { repoPath } from '../github/http.js';
import { UsageError, parseRemoteRepository, resolveRepoRoot } from '../run.js';
import type { AccountType, BudgetUnit } from '../types.js';
import { bool, str, type FlagSpecs, type Parsed } from './args.js';
import { type Ctx } from './context.js';
import { exampleMarkers } from './examples.js';
import { writeFileAtomic } from './facts.js';

export const INIT_FLAGS: FlagSpecs = {
  config: { kind: 'string' },
  force: { kind: 'bool' },
  example: { kind: 'string' },
  'account-type': { kind: 'string' },
  unit: { kind: 'string' },
  offline: { kind: 'bool' },
  help: { kind: 'bool', short: 'h' },
};

export const EXAMPLES = ['solo-usd', 'org-minutes'] as const;
const ACCOUNT_TYPES: readonly AccountType[] = ['organization', 'user', 'enterprise'];
const UNITS: readonly BudgetUnit[] = ['usd', 'minutes'];
/** The one compute SKU a minutes template budgets; the owner changes it when their runs use another. */
const MINUTES_SKU = 'actions_linux';

/** Where the package's examples live, from src/cli or dist/cli alike. */
const EXAMPLES_DIR = new URL('../../examples/config/', import.meta.url);
/** The schema as installed in the repository, relative to the policy file's directory. */
export function schemaRef(root: string, target: string): string {
  return relative(dirname(target), join(root, 'node_modules', 'ci-brake', 'schema', 'config.v1.json')).split(sep).join('/');
}

/** Shown with the defaults when the account type was not detected. */
export const UNDETECTED_MODE =
  'accounting.mode billing: the account type was not detected; a personal account uses estimated mode instead (see docs/accounting.md)';

/** Shown with the defaults when no --unit is given. */
export const USD_DEFAULT = 'budget.unit usd: amounts are US dollars (--unit minutes budgets minutes on one SKU instead)';

/** The values init chooses that are not spending limits, shown after it writes the file. */
export const INIT_DEFAULTS = [
  'accounting.staleAfterHours 48: usage data older than 48 hours pauses (accounting.stale)',
  'failures.windowHours 24: failures are counted over the last 24 hours',
  'concurrency.excludeBots false: bot pull requests count toward maxReadyPRs',
];

export interface Detected {
  repository: string | null;
  defaultBranch: string | null;
  accountType: AccountType | null;
  /** Health workflow file, when one is obviously the CI workflow. */
  workflow: string | null;
  /** Workflow files found, for the note. */
  workflows: string[];
  notes: string[];
}

/**
 * A template with `null` for every value the owner must choose. The budget
 * is in USD unless `unit` is `minutes`, the explicit single-SKU choice.
 */
export function template(
  d: Detected,
  schema = '../node_modules/ci-brake/schema/config.v1.json',
  unit: BudgetUnit = 'usd',
): Record<string, unknown> {
  const owner = d.repository ? d.repository.slice(0, d.repository.indexOf('/')) : null;
  // Personal accounts: estimated mode is the documented path. Organizations: billing usage.
  const estimated = d.accountType === 'user';
  const minutes = unit === 'minutes';
  const github: Record<string, unknown> = {
    repository: d.repository,
    account: { type: d.accountType, login: owner },
  };
  if (d.defaultBranch) github.defaultBranch = d.defaultBranch;
  const accounting: Record<string, unknown> = { mode: estimated ? 'estimated' : 'billing', staleAfterHours: 48 };
  if (minutes) accounting.minutesSku = MINUTES_SKU;
  // USD in estimated mode prices each runner OS; minutes need no price.
  else if (estimated) accounting.estimated = { prices: { linux: null } };
  const budget: Record<string, unknown> = { unit, allowance: null, allocation: null };
  // Billed spend is only visible to billing mode, and is always in USD.
  if (!estimated) budget.maxBilledUsd = null;
  if (!minutes) budget.pricePerMinute = null;
  return {
    $schema: schema,
    version: 1,
    github,
    accounting,
    budget,
    estimates: Object.fromEntries(SPENDING_INTENTS.map((i) => [i, null])),
    runaway: { maxDaily: null },
    failures: { windowHours: 24, maxInWindow: null, maxPerCommit: null },
    health: { workflows: [{ file: d.workflow }] },
    concurrency: { maxReadyPRs: null, excludeBots: false },
  };
}

async function git(ctx: Ctx, args: string[], cwd: string): Promise<string | null> {
  try {
    return (await ctx.run.git(args, cwd)) || null;
  } catch {
    return null;
  }
}

/** The host of a git remote URL (https, ssh or scp-like), lower-cased; null when there is none. */
export function remoteHost(url: string): string | null {
  const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)[:/]/i.exec(url.trim());
  return m ? m[1]!.toLowerCase() : null;
}

function accountTypeFlag(p: Parsed): AccountType | undefined {
  const flagType = str(p, 'account-type');
  if (flagType === undefined) return undefined;
  if (!(ACCOUNT_TYPES as readonly string[]).includes(flagType)) {
    throw new UsageError(`--account-type must be one of ${ACCOUNT_TYPES.join(', ')}, not "${flagType}"`);
  }
  return flagType as AccountType;
}

function unitFlag(p: Parsed): BudgetUnit | undefined {
  const unit = str(p, 'unit');
  if (unit === undefined) return undefined;
  if (!(UNITS as readonly string[]).includes(unit)) {
    throw new UsageError(`--unit must be one of ${UNITS.join(', ')}, not "${unit}"`);
  }
  return unit as BudgetUnit;
}

async function detect(ctx: Ctx, root: string, p: Parsed): Promise<Detected> {
  const notes: string[] = [];
  const remote = await git(ctx, ['remote', 'get-url', 'origin'], root);
  let repository = remote ? parseRemoteRepository(remote) : null;
  if (repository) notes.push(`repository ${repository} (from the git remote "origin")`);
  // The token is sent to api.github.com only for a repository that lives there.
  const host = remote ? remoteHost(remote) : null;
  const onGitHub = host === 'github.com';
  if (repository && !onGitHub) notes.push(`origin is on ${host ?? 'an unknown host'}, not github.com: the account type was not looked up`);

  const head = await git(ctx, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], root);
  let defaultBranch = head ? head.replace(/^origin\//, '') : null;
  if (defaultBranch) notes.push(`default branch ${defaultBranch} (from origin/HEAD)`);

  let accountType: AccountType | null = null;
  const flagType = accountTypeFlag(p);
  if (flagType !== undefined) {
    accountType = flagType;
    notes.push(`account type ${accountType} (from --account-type)`);
  } else if (repository && onGitHub && !bool(p, 'offline') && (await ctx.tokens()).repo) {
    // One cheap, read-only request; anything unexpected leaves placeholders.
    try {
      const res = await (await ctx.transport()).get(repoPath(repository));
      const body = res.body as { owner?: { type?: unknown }; default_branch?: unknown; full_name?: unknown } | null;
      if (res.status === 200 && body) {
        const t = body.owner?.type;
        if (t === 'Organization') accountType = 'organization';
        else if (t === 'User') accountType = 'user';
        if (accountType) notes.push(`account type ${accountType} (from GitHub)`);
        if (!defaultBranch && typeof body.default_branch === 'string') {
          defaultBranch = body.default_branch;
          notes.push(`default branch ${defaultBranch} (from GitHub)`);
        }
        if (typeof body.full_name === 'string' && /^[^/\s]+\/[^/\s]+$/.test(body.full_name)) repository = body.full_name;
      }
    } catch {
      // offline or refused: placeholders stay
    }
  }

  let workflows: string[] = [];
  try {
    workflows = (await readdir(join(root, '.github', 'workflows'))).filter((f) => /\.ya?ml$/.test(f)).sort();
  } catch {
    workflows = [];
  }
  const workflow = workflows.find((f) => /^ci\.ya?ml$/.test(f)) ?? null;
  if (workflow) notes.push(`health workflow ${workflow} (found in .github/workflows)`);
  return { repository, defaultBranch, accountType, workflow, workflows, notes };
}

/** lstat, or null when nothing is there. Never follows a link. */
async function lstatOrNull(path: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** A path for the "Then run" line: single-quoted when the shell would split or expand it. */
export function shellQuote(s: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Refuses to write through a symbolic link: the target itself, or (for a
 * target inside the repository) any directory between the root and it.
 */
async function assertNoLinks(root: string, target: string, shown: string): Promise<void> {
  const st = await lstatOrNull(target);
  if (st?.isSymbolicLink()) throw new UsageError(`${shown} is a symbolic link; init does not write through links, even with --force`);
  if (st && !st.isFile()) throw new UsageError(`${shown} exists and is not a regular file`);
  const rel = relative(root, dirname(target));
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return;
  let dir = root;
  for (const part of rel.split(sep)) {
    dir = join(dir, part);
    const d = await lstatOrNull(dir);
    if (d === null) return;
    if (d.isSymbolicLink()) throw new UsageError(`${relative(root, dir)} is a symbolic link; init does not write through links`);
  }
}

export async function cmdInit(ctx: Ctx, p: Parsed): Promise<number> {
  if (p.positionals.length) throw new UsageError(`init takes no arguments (got "${p.positionals[0]}")`);
  const root = await resolveRepoRoot(ctx.io.cwd, ctx.run);
  const configPath = str(p, 'config');
  const target = configPath
    ? isAbsolute(configPath)
      ? configPath
      : resolve(ctx.io.cwd, configPath)
    : resolve(root, DEFAULT_CONFIG_PATH);
  const shown = relative(ctx.io.cwd, target) || target;
  const example = str(p, 'example');
  if (example !== undefined && !(EXAMPLES as readonly string[]).includes(example)) {
    throw new UsageError(`--example must be one of ${EXAMPLES.join(', ')}, not "${example}"`);
  }
  if (example !== undefined && str(p, 'account-type') !== undefined) {
    throw new UsageError('--example and --account-type cannot be combined');
  }
  if (example !== undefined && str(p, 'unit') !== undefined) {
    throw new UsageError('--example and --unit cannot be combined (each example has its own unit)');
  }
  accountTypeFlag(p); // a bad --account-type or --unit is reported before "already exists"
  const unit = unitFlag(p) ?? 'usd';
  const force = bool(p, 'force');
  await assertNoLinks(root, target, shown);
  if ((await lstatOrNull(target)) && !force) {
    throw new UsageError(`${shown} already exists; pass --force to overwrite it`);
  }
  const schema = schemaRef(root, target);

  let text: string;
  const out: string[] = [];
  if (example !== undefined) {
    const raw = JSON.parse(await readFile(new URL(`${example}.json`, EXAMPLES_DIR), 'utf8')) as Record<string, unknown>;
    raw.$schema = schema;
    text = `${JSON.stringify(raw, null, 2)}\n`;
    out.push(
      `Wrote ${shown} from the example "${example}".`,
      'EXAMPLE VALUES: every name, budget, price, estimate, date and limit in it is an',
      'illustration to replace, not a recommendation. ci-brake has no default spending',
      'limits; see examples/config/README.md in the package.',
      'Still example values (validate warns about each until you replace it):',
      ...exampleMarkers(raw).map((m) => `  ${m}`),
    );
  } else {
    const detected = await detect(ctx, root, p);
    text = `${JSON.stringify(template(detected, schema, unit), null, 2)}\n`;
    out.push(`Wrote ${shown}.`);
    if (unit === 'minutes') detected.notes.push(`budget unit minutes on the one SKU ${MINUTES_SKU} (from --unit)`);
    if (detected.notes.length) out.push('Detected:', ...detected.notes.map((n) => `  ${n}`));
    const defaults = unit === 'usd' ? [USD_DEFAULT, ...INIT_DEFAULTS] : [...INIT_DEFAULTS];
    if (detected.accountType === null) defaults.unshift(UNDETECTED_MODE);
    out.push('Defaults chosen (not spending limits; change them in the file):', ...defaults.map((d) => `  ${d}`));
    if (!detected.workflow && detected.workflows.length) {
      out.push(`Workflows found (pick the one whose runs on the default branch decide its health): ${detected.workflows.join(', ')}`);
    }
  }

  await mkdir(dirname(target), { recursive: true });
  try {
    // Atomic, never through a link; without --force it cannot replace a file that appeared meanwhile.
    await writeFileAtomic(target, text, 0o644, { replace: force });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new UsageError(`${shown} already exists; pass --force to overwrite it`);
    throw err;
  }

  const v = validateConfig(JSON.parse(text));
  if (!v.ok) {
    out.push(
      '',
      `You must choose ${v.errors.length} value(s) before ci-brake can decide anything.`,
      'They are left null on purpose: spending limits are the owner\'s choice.',
      ...v.errors.map((e) => `  ${e}`),
    );
  }
  for (const w of v.warnings) out.push(`  warning: ${w}`);
  out.push('', `Then run: ci-brake validate${configPath ? ` --config ${shellQuote(configPath)}` : ''}`);
  ctx.io.stdout(out.join('\n') + '\n');
  return EXIT.proceed;
}
