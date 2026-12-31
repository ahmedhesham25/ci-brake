/**
 * The shared decision pipeline: find the repository, obtain the policy and
 * the facts, evaluate. Used by `check`, `status` and the agent hooks, so all
 * three reach the same decision for the same inputs.
 *
 * Every dependency is a plain function parameter with a default, so tests can
 * replace GitHub, the file system and git without a framework.
 */
import { isAbsolute, resolve } from 'node:path';

import {
  ConfigError,
  DEFAULT_CONFIG_PATH,
  loadConfigFile,
  parseConfigText,
  type LoadedConfig,
} from './config.js';
import { canonicalJson, sha256 } from './digest.js';
import { validateFacts } from './facts.js';
import { collectFacts } from './github/collect.js';
import { readDefaultBranchFile } from './github/contents.js';
import { GitHubFailure, NetworkError } from './github/http.js';
import { createTransport, resolveTokens } from './github/transport.js';
import { evaluate } from './policy.js';
import { FileReadError, readRegularFile } from './readfile.js';
import { SubprocessError, capture } from './subprocess.js';
import type { Config, ConfigSource, Decision, Facts, Report, Request, Transport } from './types.js';

export { ConfigError } from './config.js';

/** The facts could not be read or are invalid. Callers treat it as pause. */
export class FactsError extends Error {
  constructor(
    message: string,
    readonly errors: string[] = [],
  ) {
    super(message);
    this.name = 'FactsError';
  }
}

/** Bad command-line usage. The CLI maps it to exit 64; callers treat it as pause. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export interface RunDeps {
  loadConfigFile: typeof loadConfigFile;
  parseConfigText: typeof parseConfigText;
  readDefaultBranchFile: typeof readDefaultBranchFile;
  validateFacts: typeof validateFacts;
  collectFacts: typeof collectFacts;
  resolveTokens: typeof resolveTokens;
  createTransport: typeof createTransport;
  evaluate: typeof evaluate;
  readText: (path: string) => Promise<string>;
  /** Runs git with `args` in `cwd`; resolves to trimmed stdout or rejects. `signal` ends it early. */
  git: (args: string[], cwd: string, signal?: AbortSignal) => Promise<string>;
}

/** Longest wait for one git call. */
export const GIT_TIMEOUT_MS = 10_000;

export const defaultRunDeps: RunDeps = {
  loadConfigFile,
  parseConfigText,
  readDefaultBranchFile,
  validateFacts,
  collectFacts,
  resolveTokens,
  createTransport,
  evaluate,
  readText: (path) => readRegularFile(path),
  git: async (args, cwd, signal) =>
    (await capture('git', args, { cwd, timeoutMs: GIT_TIMEOUT_MS, ...(signal ? { signal } : {}) })).trim(),
};

function withDeps(deps?: Partial<RunDeps>): RunDeps {
  return { ...defaultRunDeps, ...deps };
}

/** The repository's top-level directory, or `cwd` when it is not inside a git work tree. */
export async function resolveRepoRoot(cwd: string, deps?: Partial<RunDeps>, signal?: AbortSignal): Promise<string> {
  try {
    const root = await withDeps(deps).git(['rev-parse', '--show-toplevel'], cwd, signal);
    return root || cwd;
  } catch {
    return cwd;
  }
}

/** `owner/name`, as GitHub allows it (never `.` or `..`). */
export const REPOSITORY_RE = /^(?!\.\.?\/)[A-Za-z0-9_.-]+\/(?!\.\.?$)[A-Za-z0-9_.-]+$/;

/** `owner/name` from a GitHub remote URL (https, ssh or scp-like), or null. */
export function parseRemoteRepository(url: string): string | null {
  const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?[^/:]+[:/](?:\d+\/)?([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

export interface ObtainConfigOptions {
  cwd: string;
  /**
   * The repository root, used as is. When absent it is found with
   * `git rev-parse --show-toplevel` from `cwd` (the CLI); the hooks always
   * pass it, so the policy location never follows the agent's shell.
   */
  root?: string;
  /** A policy file path; relative paths resolve against `cwd`. Default: `.github/ci-brake.json` at the repository root. */
  configPath?: string;
  /** Read the policy from the repository's default branch instead of the working tree. */
  fromDefaultBranch?: boolean;
  /**
   * `owner/name` for `fromDefaultBranch`. Default: GITHUB_REPOSITORY. Never
   * taken from the git remote: whoever can edit the working tree can point
   * `origin` at a repository of their own.
   */
  repository?: string;
  transport?: Transport;
  env?: Record<string, string | undefined>;
  /** Ends pending git, gh and GitHub calls (the hook's deadline). */
  signal?: AbortSignal;
}

const ERROR_LOCATIONS = new WeakMap<ConfigError, string>();

/** Where the policy was being read from when `err` was thrown by obtainConfig; null when unknown. */
export function configErrorLocation(err: ConfigError): string | null {
  return ERROR_LOCATIONS.get(err) ?? null;
}

function located(err: ConfigError, location: string): ConfigError {
  if (!ERROR_LOCATIONS.has(err)) ERROR_LOCATIONS.set(err, location);
  return err;
}

/** Loads and validates the policy. Throws ConfigError for every failure. */
export async function obtainConfig(opts: ObtainConfigOptions, deps?: Partial<RunDeps>): Promise<LoadedConfig> {
  const d = withDeps(deps);
  const env = opts.env ?? process.env;

  if (!opts.fromDefaultBranch) {
    const path = opts.configPath
      ? isAbsolute(opts.configPath)
        ? opts.configPath
        : resolve(opts.cwd, opts.configPath)
      : resolve(opts.root ?? (await resolveRepoRoot(opts.cwd, d, opts.signal)), DEFAULT_CONFIG_PATH);
    try {
      return await d.loadConfigFile(path);
    } catch (err) {
      throw located(asConfigError(err, path), path);
    }
  }

  const repository = opts.repository ?? (env.GITHUB_REPOSITORY?.trim() || undefined);
  if (!repository) {
    throw new ConfigError(
      'cannot tell which repository to read the policy from: pass --repository owner/name or set GITHUB_REPOSITORY',
      ['config: --config-from default-branch needs --repository owner/name or GITHUB_REPOSITORY (the git remote is not used)'],
    );
  }
  if (!REPOSITORY_RE.test(repository)) {
    throw new ConfigError(`the repository to read the policy from must be owner/name, not "${repository}"`, [
      'config: --repository / GITHUB_REPOSITORY must be owner/name',
    ]);
  }
  const path = defaultBranchPath(opts.configPath ?? DEFAULT_CONFIG_PATH);
  const location = `${repository}:${path}`;
  let loaded: LoadedConfig;
  try {
    const transport =
      opts.transport ??
      d.createTransport({
        tokens: await d.resolveTokens(env, opts.signal ? { signal: opts.signal } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    const file = await d.readDefaultBranchFile(transport, repository, path);
    loaded = d.parseConfigText(file.text, {
      kind: 'default-branch',
      location,
      ref: `${file.branch}@${file.sha}`,
      trusted: true,
    });
  } catch (err) {
    throw located(asConfigError(err, location), location);
  }
  if (loaded.config.github.repository.toLowerCase() !== repository.toLowerCase()) {
    throw located(
      new ConfigError(
        `${location}: github.repository is ${loaded.config.github.repository}, but the policy was read from ${repository}`,
        [`github.repository: must be ${repository} for a policy read from that repository`],
      ),
      location,
    );
  }
  return loaded;
}

/**
 * A repository-relative path for the contents API: plain segments only.
 * `.`/`..` segments, empty segments, absolute paths and backslashes are
 * refused, so the request can never leave `contents/`.
 */
export function defaultBranchPath(path: string): string {
  const segments = path.split('/');
  const bad =
    path === '' ||
    path.includes('\\') ||
    isAbsolute(path) ||
    /^[A-Za-z]:/.test(path) ||
    segments.some((s) => s === '' || s === '.' || s === '..');
  if (bad) {
    throw new ConfigError(
      `--config "${path}" cannot be read from the default branch: give a path relative to the repository root, without "." or ".." segments or backslashes`,
      ['config: a default-branch policy path must be a plain repository-relative path, e.g. .github/ci-brake.json'],
    );
  }
  return path;
}

function asConfigError(err: unknown, location: string): ConfigError {
  if (err instanceof ConfigError) return err;
  // GitHub and network failures carry messages written to be shown; anything else shows only its name.
  const safe = err instanceof GitHubFailure || err instanceof NetworkError || err instanceof SubprocessError;
  const name = err instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(err.name) ? err.name : 'Error';
  const message = safe ? (err as Error).message : `unexpected error (${name})`;
  return new ConfigError(`${location}: ${message}`, [`config: ${message}`]);
}

export interface ObtainFactsOptions {
  config: Config;
  /** Read facts from this JSON file instead of GitHub. */
  factsPath?: string;
  /** Relative `factsPath` resolves against this. Default: process.cwd(). */
  cwd?: string;
  transport?: Transport;
  env?: Record<string, string | undefined>;
  now?: Date;
  /** Ends pending gh and GitHub calls (the hook's deadline). */
  signal?: AbortSignal;
}

export interface ObtainedFacts {
  facts: Facts;
  /** sha256 of the canonical facts JSON. */
  sha256: string;
}

/**
 * Facts from a file (validated; FactsError when unreadable or invalid) or
 * collected from GitHub. Collection never throws for API errors: they land
 * in `facts.errors` and the policy pauses on them.
 */
export async function obtainFacts(opts: ObtainFactsOptions, deps?: Partial<RunDeps>): Promise<ObtainedFacts> {
  const d = withDeps(deps);
  if (opts.factsPath) {
    const path = isAbsolute(opts.factsPath) ? opts.factsPath : resolve(opts.cwd ?? process.cwd(), opts.factsPath);
    let text: string;
    try {
      text = await d.readText(path);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const why = err instanceof FileReadError ? err.message : code === 'ENOENT' ? 'file not found' : 'cannot be read';
      throw new FactsError(`${path}: ${why}`);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new FactsError(`${path}: not valid JSON`);
    }
    const v = d.validateFacts(raw);
    if (!v.ok) throw new FactsError(`${path}: invalid facts (${v.errors.length} error${v.errors.length === 1 ? '' : 's'})`, v.errors);
    return { facts: v.facts, sha256: sha256(canonicalJson(raw)) };
  }
  const transport =
    opts.transport ??
    d.createTransport({
      tokens: await d.resolveTokens(opts.env ?? process.env, opts.signal ? { signal: opts.signal } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  const facts = await d.collectFacts(opts.config, { transport, ...(opts.now ? { now: opts.now } : {}) });
  return { facts, sha256: sha256(canonicalJson(facts)) };
}

export interface DecideInput {
  config: Config;
  configSource: ConfigSource;
  facts: Facts;
  factsSha256?: string;
  requests: Request[];
  now?: Date;
}

/** One report per request, over the same facts and policy. */
export function decide(input: DecideInput, deps?: Partial<RunDeps>): Report[] {
  const d = withDeps(deps);
  return input.requests.map((request) =>
    d.evaluate({
      facts: input.facts,
      config: input.config,
      request,
      configSource: input.configSource,
      ...(input.now ? { now: input.now } : {}),
      ...(input.factsSha256 ? { factsSha256: input.factsSha256 } : {}),
    }),
  );
}

const RANK: Record<Decision, number> = { proceed: 0, wait: 1, pause: 2 };

/** The most restrictive decision. */
export function worstDecision(decisions: Decision[]): Decision {
  return decisions.reduce<Decision>((a, b) => (RANK[b] > RANK[a] ? b : a), 'proceed');
}

/** The report with the most restrictive decision (the first one on a tie). Throws on an empty list. */
export function worst(reports: Report[]): Report {
  if (reports.length === 0) throw new Error('worst() needs at least one report');
  return reports.reduce((a, b) => (RANK[b.decision] > RANK[a.decision] ? b : a));
}
