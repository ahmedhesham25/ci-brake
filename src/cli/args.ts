/**
 * A small, strict argument parser. No dependencies, no abbreviations, no
 * guessing: an unknown flag or a malformed value is a UsageError (exit 64).
 *
 * Numeric flags have one deliberate leniency: an empty value, a blank value
 * or, in the space-separated form only, a following token that looks like a
 * flag means "not supplied", never 0. Scripts that pass `--estimate "$EST"`
 * with EST unset then get the policy's own estimate (or `estimate.missing`),
 * not a free pass. An inline value (`--estimate=-x`) is what the caller
 * wrote, so it must be a number; `--estimate --` is a usage error.
 */
import { UsageError } from '../run.js';

export type FlagKind = 'bool' | 'string' | 'list' | 'decimal' | 'integer';

export interface FlagSpec {
  kind: FlagKind;
  /** One-letter alias, without the dash. */
  short?: string;
}

export type FlagSpecs = Record<string, FlagSpec>;

export interface Parsed {
  /** Flags by name without the leading dashes. A numeric flag given without a usable value is `null`. */
  flags: Map<string, string | string[] | number | boolean | null>;
  positionals: string[];
}

const DECIMAL_RE = /^(?:\d+(?:\.\d*)?|\.\d+)$/;
const INTEGER_RE = /^\d+$/;
/** `-x`, `--word`: a token a caller meant as a flag. `-5` and `-.5` are values (and invalid ones). */
const FLAG_LIKE_RE = /^--?[A-Za-z]/;

export function looksLikeFlag(s: string): boolean {
  return FLAG_LIKE_RE.test(s);
}

/**
 * A non-negative decimal (`12`, `0`, `2.5`, `.5`), or null for "not supplied".
 * Throws UsageError for anything else (`-1`, `1e3`, `0x10`, `abc`, `Infinity`).
 */
export function parseNonNegative(flag: string, raw: string | undefined, integer = false, inline = false): number | null {
  if (raw === undefined) return null;
  const v = raw.trim();
  if (v === '' || (!inline && looksLikeFlag(v))) return null;
  if (!(integer ? INTEGER_RE : DECIMAL_RE).test(v)) {
    throw new UsageError(`${flag} must be a ${integer ? 'whole number' : 'number'} ≥ 0, not "${raw}"`);
  }
  const n = Number(v);
  if (!Number.isFinite(n)) throw new UsageError(`${flag} is out of range: "${raw}"`);
  return n;
}

export function parseArgs(argv: readonly string[], specs: FlagSpecs): Parsed {
  const flags: Parsed['flags'] = new Map();
  const positionals: string[] = [];
  const byShort = new Map<string, string>();
  for (const [name, s] of Object.entries(specs)) if (s.short) byShort.set(s.short, name);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith('-') || arg === '-' || !looksLikeFlag(arg)) {
      positionals.push(arg);
      continue;
    }
    let name: string;
    let inline: string | undefined;
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      name = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
      inline = eq > 0 ? arg.slice(eq + 1) : undefined;
    } else {
      if (arg.length !== 2) throw new UsageError(`unknown option "${arg}"`);
      const long = byShort.get(arg.slice(1));
      if (!long) throw new UsageError(`unknown option "${arg}"`);
      name = long;
    }
    // Own keys only: `--constructor`, `--toString` or `--__proto__` must not find Object.prototype.
    const spec = Object.hasOwn(specs, name) ? specs[name] : undefined;
    if (!spec) throw new UsageError(`unknown option "--${name}"`);
    const flag = `--${name}`;

    if (spec.kind === 'bool') {
      if (inline !== undefined) throw new UsageError(`${flag} takes no value`);
      if (flags.has(name)) throw new UsageError(`${flag} was given twice`);
      flags.set(name, true);
      continue;
    }

    if (spec.kind === 'decimal' || spec.kind === 'integer') {
      if (flags.has(name)) throw new UsageError(`${flag} was given twice`);
      let raw = inline;
      if (raw === undefined) {
        const next = argv[i + 1];
        if (next === '--') throw new UsageError(`${flag} needs a value before "--"`);
        // A flag-like next token is not consumed: it is the next option.
        if (next !== undefined && !looksLikeFlag(next.trim())) {
          raw = next;
          i++;
        }
      }
      flags.set(name, parseNonNegative(flag, raw, spec.kind === 'integer', inline !== undefined));
      continue;
    }

    // string or list: a value is required.
    let value = inline;
    if (value === undefined) {
      const next = argv[i + 1];
      if (next !== undefined && !looksLikeFlag(next) && next !== '--') {
        value = next;
        i++;
      }
    }
    if (value === undefined || value.trim() === '') throw new UsageError(`${flag} needs a value`);
    if (spec.kind === 'list') {
      const prev = flags.get(name);
      flags.set(name, [...(Array.isArray(prev) ? prev : []), value]);
    } else {
      if (flags.has(name)) throw new UsageError(`${flag} was given twice`);
      flags.set(name, value);
    }
  }
  return { flags, positionals };
}

/** Typed accessors over a Parsed result. */
export function str(p: Parsed, name: string): string | undefined {
  const v = p.flags.get(name);
  return typeof v === 'string' ? v : undefined;
}

export function list(p: Parsed, name: string): string[] {
  const v = p.flags.get(name);
  return Array.isArray(v) ? v : [];
}

export function bool(p: Parsed, name: string): boolean {
  return p.flags.get(name) === true;
}

/** `undefined`: flag absent or given without a usable value. A number (0 included) otherwise. */
export function num(p: Parsed, name: string): number | undefined {
  const v = p.flags.get(name);
  return typeof v === 'number' ? v : undefined;
}
