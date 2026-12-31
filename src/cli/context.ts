/**
 * What every command receives: the process I/O (injected, so tests drive
 * `main()` in-process) and replaceable dependencies (GitHub, git, the hook
 * self-test), plus small shared helpers.
 */
import { attribute } from '../github/attribute.js';
import { probe } from '../github/probe.js';
import type { ResolvedTokens } from '../github/transport.js';
import { checkAgentVersions, inspectHooks, selfTestHook } from '../hooks/selftest.js';
import { defaultRunDeps, type RunDeps } from '../run.js';
import type { Transport } from '../types.js';

export interface CliIO {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** The clock. Default: the real time. */
  now?: () => Date;
  /** Reads all of stdin (only `hook` uses it). */
  stdin?: () => Promise<string>;
  /** Whether stdout is a terminal; colour needs it. */
  isTTY?: boolean;
}

export interface CliDeps {
  /** Pipeline dependencies: file system, git, GitHub, policy. */
  run: Partial<RunDeps>;
  /** Use this transport instead of one built from the resolved tokens (tests). */
  transport?: Transport;
  probe: typeof probe;
  attribute: typeof attribute;
  inspectHooks: typeof inspectHooks;
  checkAgentVersions: typeof checkAgentVersions;
  selfTestHook: typeof selfTestHook;
  /** `process.versions.node`. */
  nodeVersion: string;
}

export const defaultCliDeps: CliDeps = {
  run: {},
  probe,
  attribute,
  inspectHooks,
  checkAgentVersions,
  selfTestHook,
  nodeVersion: process.versions.node,
};

export interface Ctx {
  io: CliIO;
  deps: CliDeps;
  run: RunDeps;
  now: () => Date;
  /** Token values to scrub from every output line. */
  secrets: Set<string>;
  /** Resolves tokens once (sources are safe to show, values never). */
  tokens: () => Promise<ResolvedTokens>;
  /** A GitHub transport built from the resolved tokens (or the injected one). */
  transport: () => Promise<Transport>;
}

/** Environment variables that may hold a credential. Their values are scrubbed from all output. */
export const SECRET_VARS = ['CI_BRAKE_TOKEN', 'CI_BRAKE_BILLING_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'] as const;

/** `secrets` is filled with every token value found in the environment, then with resolved tokens. */
export function createCtx(io: CliIO, deps: CliDeps, secrets: Set<string> = new Set()): Ctx {
  const run: RunDeps = { ...defaultRunDeps, ...deps.run };
  for (const name of SECRET_VARS) {
    const v = io.env[name]?.trim();
    if (v && v.length >= 4) secrets.add(v);
  }
  let tokens: Promise<ResolvedTokens> | undefined;
  let transport: Promise<Transport> | undefined;
  const ctx: Ctx = {
    io,
    deps,
    run,
    now: io.now ?? (() => new Date()),
    secrets,
    tokens: () => {
      tokens ??= run.resolveTokens(io.env).then((t) => {
        for (const x of [t.repo, t.billing]) if (x && x.token.length >= 4) secrets.add(x.token);
        return t;
      });
      return tokens;
    },
    transport: () => {
      transport ??= deps.transport ? Promise.resolve(deps.transport) : ctx.tokens().then((t) => run.createTransport({ tokens: t }));
      return transport;
    },
  };
  return ctx;
}

/** Replaces every known secret value in `s`. Defence in depth: nothing is meant to print one. */
export function scrub(s: string, secrets: ReadonlySet<string>): string {
  let out = s;
  for (const v of secrets) if (out.includes(v)) out = out.split(v).join('***');
  return out;
}

export function containsSecret(s: string, secrets: ReadonlySet<string>): boolean {
  for (const v of secrets) if (s.includes(v)) return true;
  return false;
}

/** String fields whose text can come from outside (GitHub error bodies, exceptions, files). */
const UNTRUSTED_KEYS = new Set(['message', 'problem', 'detail']);
/** Lists of such text. */
const UNTRUSTED_LIST_KEYS = new Set(['errors', 'warnings', 'notes']);

/**
 * A copy of `value` with secrets scrubbed from its untrusted text fields
 * only. Decisions, codes, states and timestamps are never rewritten, so a
 * short token can no longer turn "completed" into "***d" or make the JSON
 * invalid, as scrubbing the serialized text could.
 */
export function scrubUntrusted<T>(value: T, secrets: ReadonlySet<string>): T {
  if (!secrets.size) return value;
  const walk = (v: unknown, key: string | null): unknown => {
    if (typeof v === 'string') return key !== null && UNTRUSTED_KEYS.has(key) ? scrub(v, secrets) : v;
    if (Array.isArray(v)) {
      const listOfText = key !== null && UNTRUSTED_LIST_KEYS.has(key);
      return v.map((x) => (listOfText && typeof x === 'string' ? scrub(x, secrets) : walk(x, null)));
    }
    if (v && typeof v === 'object') {
      const out = Object.create(null) as Record<string, unknown>;
      for (const [k, x] of Object.entries(v)) out[k] = walk(x, k);
      return out;
    }
    return v;
  };
  return walk(value, null) as T;
}

/** The JSON printed instead of output that would still hold a credential after scrubbing. */
export const WITHHELD_JSON = `${JSON.stringify(
  {
    schemaVersion: 1,
    kind: 'error',
    error: { code: 'internal', message: 'output withheld: it would have contained a credential', errors: [] },
    decision: 'pause',
    exitCode: 70,
  },
  null,
  2,
)}\n`;

/**
 * Scrubs one stdout or stderr write. JSON (every --json output is one write
 * of `json()`) is parsed, scrubbed field by field and printed again; if a
 * secret survives in any other field, the output is withheld and `onWithheld`
 * runs (main then exits 70). Anything else is scrubbed as text.
 */
export function scrubOutput(s: string, secrets: ReadonlySet<string>, onWithheld: () => void): string {
  if (!containsSecret(s, secrets)) return s;
  const head = s.trimStart()[0];
  if (head === '{' || head === '[') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(s);
    } catch {
      return scrub(s, secrets);
    }
    const text = json(scrubUntrusted(parsed, secrets));
    if (!containsSecret(text, secrets)) return text;
    onWithheld();
    return WITHHELD_JSON;
  }
  return scrub(s, secrets);
}

export function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
