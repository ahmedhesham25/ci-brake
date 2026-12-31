/**
 * Best-effort recognition of CI-spending GitHub commands in a shell command
 * string, as an agent's shell tool would run it.
 *
 * This is a guardrail, not a sandbox. It understands enough POSIX shell
 * (quotes, escapes, separators, `$(…)`, backticks, `sh -c '…'`, `eval`, here
 * documents fed to a shell, common wrappers) to catch the forms agents
 * actually type. It cannot see through variables used as command names,
 * aliases, functions defined elsewhere, scripts, Makefiles or package
 * scripts. See classify.spec.ts for the exact coverage.
 */
import type { Intent } from '../types.js';

export interface Classification {
  /** Distinct intents, in order of appearance. */
  intents: Intent[];
  /**
   * The command could not be read reliably and looks like it may call GitHub
   * (unbalanced quotes, a GitHub CLI subcommand held in a variable, …). The
   * hook adapter treats it as a CI action and denies it.
   */
  uncertain: boolean;
  /** Human-readable descriptions of what matched, e.g. `gh pr merge`. */
  matched: string[];
  /**
   * The intents a `CI_BRAKE_INTENT=recover` prefix turned into `recover`, as
   * they would be without it. The hook evaluates both and uses recover only
   * for a red, unvalidated or running default branch.
   */
  declared: Intent[];
}

/** Intents a `CI_BRAKE_INTENT=recover` prefix turns into `recover`. */
const RECOVERABLE: ReadonlySet<Intent> = new Set<Intent>([
  'merge',
  'push',
  'ready-pr',
  'open-pr',
  'open-draft-pr',
  'dispatch',
  'rerun',
]);

const MAX_DEPTH = 6;

export function classifyCommand(command: string): Classification {
  const acc: Acc = { intents: [], uncertain: false, matched: [], declared: [] };
  classifyInto(command, acc, 0, false);
  return acc;
}

type Acc = Classification;

function add(acc: Acc, intent: Intent, what: string, recover: boolean): void {
  const final: Intent = recover && RECOVERABLE.has(intent) ? 'recover' : intent;
  if (!acc.intents.includes(final)) acc.intents.push(final);
  if (final !== intent && !acc.declared.includes(intent)) acc.declared.push(intent);
  acc.matched.push(final === intent ? what : `${what} (declared recover)`);
}

function markUncertain(acc: Acc, why: string): void {
  acc.uncertain = true;
  acc.matched.push(`uncertain: ${why}`);
}

/**
 * Raw-text signs that an unparseable command may reach GitHub. Every test
 * is an independent linear scan: no `a[\s\S]*b` pairs, which backtrack
 * quadratically on long input.
 */
export function looksLikeGitHub(text: string): boolean {
  return (
    /(^|[^\w.-])gh(\.exe)?\s/.test(text) ||
    (/\bgit\b/.test(text) && /\bpush\b/.test(text)) ||
    /api\.github\.com|\/api\/v3\//.test(text) ||
    (/\b(jj|gt|sl|git-town)\b/.test(text) && /\b(push|submit|ss|ship|propose|sync)\b/.test(text))
  );
}

function classifyInto(text: string, acc: Acc, depth: number, recover: boolean): void {
  if (depth > MAX_DEPTH) {
    if (looksLikeGitHub(text)) markUncertain(acc, 'nesting too deep to read');
    return;
  }
  let parsed: Parsed;
  try {
    parsed = parse(text);
  } catch {
    if (looksLikeGitHub(text)) markUncertain(acc, 'could not tokenize the command');
    return;
  }
  for (const body of parsed.substitutions) classifyInto(body, acc, depth + 1, recover);
  const cmds = parsed.commands;
  for (let i = 0; i < cmds.length; i++) {
    const cmd = cmds[i]!;
    const res = classifySimple(cmd, acc, depth, recover);
    if (res === 'stdin-shell') {
      // A shell reading its script from stdin: a here-document or here-string
      // on it, or `echo|printf|cat <<EOF … | sh` before it in a pipeline.
      const segRecover = recover || hasRecoverAssignment(cmd.words);
      for (const body of cmd.heredocs) classifyInto(body, acc, depth + 1, segRecover);
      for (const s of cmd.hereStrings) classifyInto(s, acc, depth + 1, segRecover);
      let j = i;
      while (j > 0 && cmds[j]!.pipedFromPrevious) {
        j--;
        const prev = cmds[j]!;
        for (const body of prev.heredocs) classifyInto(body, acc, depth + 1, segRecover);
        const name = prev.words[0] ? baseName(prev.words[0].text) : '';
        if (name === 'echo' || name === 'printf') {
          const args = prev.words.slice(1).filter((w) => !/^-[neE]+$/.test(w.text));
          classifyInto(args.map((w) => w.text).join(' ').replace(/\\n/g, '\n'), acc, depth + 1, segRecover);
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

interface Word {
  text: string;
  /** Source text of the word, before quote removal (used only to read Windows paths). */
  raw?: string;
  /** Contains an expansion whose value is unknown (`$X`, `$(…)`, backticks). */
  dynamic: boolean;
}

interface SimpleCommand {
  words: Word[];
  heredocs: string[];
  hereStrings: string[];
  pipedFromPrevious: boolean;
}

interface Parsed {
  commands: SimpleCommand[];
  /** Bodies of `$(…)`, backticks and `<(…)`, classified recursively. */
  substitutions: string[];
}

class TokenizeError extends Error {}

const NAME_START = /[A-Za-z_]/;
const SPECIAL_PARAM = /[0-9@*#?$!-]/;

function parse(s: string): Parsed {
  const commands: SimpleCommand[] = [];
  const substitutions: string[] = [];
  let cur: SimpleCommand = newCommand(false);
  let buf: string | null = null;
  let dyn = false;
  let wordStart = 0;
  let skip: null | 'redirect' | 'heredoc' | 'heredoc-strip' | 'herestring' = null;
  const pendingHeredocs: Array<{ cmd: SimpleCommand; delim: string; strip: boolean; quoted: boolean }> = [];
  let i = 0;

  const endWord = (): void => {
    if (buf === null) return;
    const w: Word = { text: buf, dynamic: dyn, raw: s.slice(wordStart, i) };
    buf = null;
    dyn = false;
    if (skip === 'redirect') {
      skip = null;
      return;
    }
    if (skip === 'heredoc' || skip === 'heredoc-strip') {
      // A quoted delimiter (`'EOF'`, `"EOF"`, `\EOF`) makes the body literal; otherwise it expands.
      pendingHeredocs.push({ cmd: cur, delim: w.text, strip: skip === 'heredoc-strip', quoted: /['"\\]/.test(w.raw ?? '') });
      skip = null;
      return;
    }
    if (skip === 'herestring') {
      cur.hereStrings.push(w.text);
      skip = null;
      return;
    }
    cur.words.push(w);
  };
  const endCommand = (nextPiped: boolean): void => {
    endWord();
    if (cur.words.length || cur.heredocs.length || cur.hereStrings.length) commands.push(cur);
    cur = newCommand(nextPiped && (cur.words.length > 0 || commands.length > 0));
  };
  const append = (t: string): void => {
    buf = (buf ?? '') + t;
  };
  const startWord = (): void => {
    if (buf === null) wordStart = i;
  };

  while (i < s.length) {
    const c = s[i]!;
    const n = s[i + 1];
    startWord();
    if (c === ' ' || c === '\t' || c === '\r') {
      endWord();
      i++;
    } else if (c === '\n') {
      endWord();
      i++;
      // Here-document bodies start on the line after their operator.
      while (pendingHeredocs.length) {
        const h = pendingHeredocs.shift()!;
        const { body, next } = readHeredoc(s, i, h.delim, h.strip);
        h.cmd.heredocs.push(body);
        if (!h.quoted) scanExpansions(body, substitutions); // `$(…)` in an unquoted body runs
        i = next;
      }
      endCommand(false);
    } else if (c === '\\') {
      if (n === '\n') i += 2;
      else {
        append(n ?? '');
        i += 2;
      }
    } else if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) throw new TokenizeError('unbalanced single quote');
      append(s.slice(i + 1, end));
      i = end + 1;
    } else if (c === '$' && n === "'") {
      let j = i + 2;
      let out = '';
      while (j < s.length && s[j] !== "'") {
        if (s[j] === '\\' && j + 1 < s.length) {
          const e = s[j + 1]!;
          out += e === 'n' ? '\n' : e === 't' ? '\t' : e;
          j += 2;
        } else out += s[j++];
      }
      if (j >= s.length) throw new TokenizeError('unbalanced $\' quote');
      append(out);
      i = j + 1;
    } else if (c === '"') {
      i = readDouble(s, i + 1, (t) => append(t), () => (dyn = true), substitutions);
      if (buf === null) buf = '';
    } else if (c === '$' || c === '`') {
      const r = readExpansion(s, i, substitutions);
      if (r === null) {
        append('$');
        i++;
      } else {
        append(r.raw);
        dyn = true;
        i = r.next;
      }
    } else if ((c === '<' || c === '>') && n === '(' && buf === null) {
      const { body, next } = readBalanced(s, i + 2, '(', ')');
      substitutions.push(body);
      append(s.slice(i, next));
      dyn = true;
      i = next;
    } else if (c === '#' && buf === null) {
      while (i < s.length && s[i] !== '\n') i++;
    } else if (c === '(' && n === '(' && buf === null && cur.words.length === 0) {
      // `(( … ))`: arithmetic, whose `<<` is a shift, not a here-document. Its
      // expansions still run; text that reads like GitHub is also read as
      // nested subshells (`((cd x && git push))`), which bash falls back to.
      endCommand(false);
      const { body, next } = readBalanced(s, i + 1, '(', ')');
      scanExpansions(body, substitutions);
      if (looksLikeGitHub(body)) substitutions.push(body);
      i = next;
    } else if (c === ';' || c === '(' || c === ')') {
      endCommand(false);
      i += c === ';' && n === ';' ? 2 : 1;
    } else if (c === '|') {
      if (n === '|') {
        endCommand(false);
        i += 2;
      } else {
        endCommand(true);
        i += n === '&' ? 2 : 1;
      }
    } else if (c === '&') {
      if (n === '&') {
        endCommand(false);
        i += 2;
      } else if (n === '>') {
        endWord();
        skip = 'redirect';
        i += s[i + 2] === '>' ? 3 : 2;
      } else {
        endCommand(false);
        i++;
      }
    } else if (c === '<' || c === '>') {
      // A bare number right before a redirection is a file descriptor.
      if (buf !== null && /^\d+$/.test(buf) && !dyn) buf = null;
      endWord();
      if (c === '<' && n === '<' && s[i + 2] === '<') {
        skip = 'herestring';
        i += 3;
      } else if (c === '<' && n === '<') {
        skip = s[i + 2] === '-' ? 'heredoc-strip' : 'heredoc';
        i += s[i + 2] === '-' ? 3 : 2;
      } else {
        skip = 'redirect';
        i += n === '>' || n === '&' || n === '|' || (c === '<' && n === '>') ? 2 : 1;
      }
    } else {
      append(c);
      i++;
    }
  }
  endCommand(false);
  return { commands, substitutions };
}

function newCommand(piped: boolean): SimpleCommand {
  return { words: [], heredocs: [], hereStrings: [], pipedFromPrevious: piped };
}

function readHeredoc(s: string, start: number, delim: string, strip: boolean): { body: string; next: number } {
  const lines: string[] = [];
  let i = start;
  while (i < s.length) {
    let end = s.indexOf('\n', i);
    if (end < 0) end = s.length;
    const line = s.slice(i, end);
    i = end + 1;
    if ((strip ? line.replace(/^\t+/, '') : line) === delim) return { body: lines.join('\n'), next: i };
    lines.push(line);
  }
  return { body: lines.join('\n'), next: s.length };
}

/** Reads a double-quoted string starting after the opening quote; returns the index after the closing quote. */
function readDouble(
  s: string,
  start: number,
  append: (t: string) => void,
  markDynamic: () => void,
  substitutions: string[],
): number {
  let i = start;
  while (i < s.length) {
    const c = s[i]!;
    if (c === '"') return i + 1;
    if (c === '\\') {
      const n = s[i + 1];
      if (n === undefined) break;
      if (n === '\n') {
        i += 2;
        continue;
      }
      append(n === '$' || n === '`' || n === '"' || n === '\\' ? n : `\\${n}`);
      i += 2;
    } else if (c === '$' || c === '`') {
      const r = readExpansion(s, i, substitutions);
      if (r === null) {
        append('$');
        i++;
      } else {
        append(r.raw);
        markDynamic();
        i = r.next;
      }
    } else {
      append(c);
      i++;
    }
  }
  throw new TokenizeError('unbalanced double quote');
}

/** `$NAME`, `${…}`, `$(…)`, `$((…))` or a backtick substitution at `i`; null when `$` is literal. */
function readExpansion(s: string, i: number, substitutions: string[]): { raw: string; next: number } | null {
  const c = s[i];
  const n = s[i + 1];
  if (c === '`') {
    let j = i + 1;
    let body = '';
    while (j < s.length && s[j] !== '`') {
      if (s[j] === '\\' && j + 1 < s.length) {
        body += s[j + 1];
        j += 2;
      } else body += s[j++];
    }
    if (j >= s.length) throw new TokenizeError('unbalanced backtick');
    substitutions.push(body);
    return { raw: s.slice(i, j + 1), next: j + 1 };
  }
  if (n === '(') {
    const { body, next } = readBalanced(s, i + 2, '(', ')');
    if (body.startsWith('(') && body.endsWith(')')) scanExpansions(body.slice(1, -1), substitutions); // `$(( … ))`
    else substitutions.push(body);
    return { raw: s.slice(i, next), next };
  }
  if (n === '{') {
    const { next } = readBalanced(s, i + 2, '{', '}');
    return { raw: s.slice(i, next), next };
  }
  if (n !== undefined && NAME_START.test(n)) {
    let j = i + 1;
    while (j < s.length && /[A-Za-z0-9_]/.test(s[j]!)) j++;
    return { raw: s.slice(i, j), next: j };
  }
  if (n !== undefined && SPECIAL_PARAM.test(n)) return { raw: s.slice(i, i + 2), next: i + 2 };
  return null;
}

/** Collects the `$(…)` and backtick bodies in text that expands like a double-quoted string (here-document bodies, arithmetic). */
function scanExpansions(text: string, substitutions: string[]): void {
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === '\\') i += 2;
    else if (c === '$' || c === '`') {
      const r = readExpansion(text, i, substitutions);
      i = r ? r.next : i + 1;
    } else i++;
  }
}

/** A here-document delimiter word at `start`: quotes removed. */
function readDelimiter(s: string, start: number): { delim: string; next: number } {
  let i = start;
  let delim = '';
  while (i < s.length && !/[\s;&|()<>]/.test(s[i]!)) {
    const c = s[i]!;
    if (c === "'" || c === '"') {
      const end = s.indexOf(c, i + 1);
      if (end < 0) throw new TokenizeError('unbalanced quote in a here-document delimiter');
      delim += s.slice(i + 1, end);
      i = end + 1;
    } else if (c === '\\') {
      delim += s[i + 1] ?? '';
      i += 2;
    } else {
      delim += c;
      i++;
    }
  }
  if (delim === '') throw new TokenizeError('here-document without a delimiter');
  return { delim, next: i };
}

/**
 * Scans to the matching close bracket, respecting quotes, comments and
 * here-documents (`<<EOF`, `<<'EOF'`, `<<-EOF`, several per line), whose
 * bodies may hold unbalanced quotes; returns the body and the index after
 * the close. Inside `$(( … ))` a `<<` is a shift.
 */
function readBalanced(s: string, start: number, open: string, close: string): { body: string; next: number } {
  let depth = 1;
  let i = start;
  const commands = open === '(' && s[start] !== '(';
  const pending: Array<{ delim: string; strip: boolean }> = [];
  let wordStart = true;
  while (i < s.length) {
    const c = s[i]!;
    if (c === '\\') {
      i += 2;
      wordStart = false;
      continue;
    }
    if (c === '\n') {
      i++;
      while (pending.length) {
        const h = pending.shift()!;
        i = readHeredoc(s, i, h.delim, h.strip).next;
      }
      wordStart = true;
      continue;
    }
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) throw new TokenizeError('unbalanced single quote');
      i = end + 1;
    } else if (c === '"') {
      i = readDouble(s, i + 1, () => {}, () => {}, []);
    } else if (c === '`') {
      const end = s.indexOf('`', i + 1);
      if (end < 0) throw new TokenizeError('unbalanced backtick');
      i = end + 1;
    } else if (commands && c === '#' && wordStart) {
      while (i < s.length && s[i] !== '\n') i++;
      continue;
    } else if (commands && c === '<' && s[i + 1] === '<' && s[i + 2] === '<') {
      i += 3;
    } else if (commands && c === '<' && s[i + 1] === '<') {
      let j = i + 2;
      const strip = s[j] === '-';
      if (strip) j++;
      while (s[j] === ' ' || s[j] === '\t') j++;
      const { delim, next } = readDelimiter(s, j);
      pending.push({ delim, strip });
      i = next;
    } else if (c === open) {
      depth++;
      i++;
    } else if (c === close) {
      depth--;
      if (depth === 0) return { body: s.slice(start, i), next: i + 1 };
      i++;
    } else i++;
    wordStart = /[\s;&|(]/.test(c);
  }
  throw new TokenizeError(`unbalanced ${open}`);
}

// ---------------------------------------------------------------------------
// Simple commands
// ---------------------------------------------------------------------------

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const KEYWORDS = new Set(['!', '{', '}', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'nohup', 'builtin']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'fish']);
const POWERSHELLS = new Set(['pwsh', 'powershell']);

function hasRecoverAssignment(words: Word[]): boolean {
  for (const w of words) {
    if (!ASSIGNMENT.test(w.text)) break;
    if (w.text === 'CI_BRAKE_INTENT=recover') return true;
  }
  return false;
}

function baseName(text: string): string {
  const b = text.split(/[\\/]/).pop() ?? text;
  return b.replace(/\.exe$/i, '').toLowerCase();
}

/** The command's base name; a Windows drive path (`C:\tools\gh.exe`) is read from the raw text. */
function commandName(w: Word): string {
  if (w.raw && /^["']?[A-Za-z]:\\/.test(w.raw)) return baseName(w.raw.replace(/["']/g, ''));
  return baseName(w.text);
}

type SimpleResult = 'done' | 'stdin-shell';

const words = (list: Word[]): string => list.map((w) => w.text).join(' ');
const plainCommand = (list: Word[]): SimpleCommand => ({ words: list, heredocs: [], hereStrings: [], pipedFromPrevious: false });

/** Arguments that read like a GitHub CLI or git push call (`pr merge …`, `push …`, `api …`). */
function argsLookLikeGitHub(args: Word[]): boolean {
  const first = args.find((a) => !a.text.startsWith('-'))?.text ?? '';
  return ['pr', 'workflow', 'run', 'release', 'api', 'repo', 'push', 'subtree', 'town', 'send-pack'].includes(first) || looksLikeGitHub(words(args));
}

/** A command word whose name only the shell knows: `$"gh"`, `$'\x67h'`, `{gh,}`, `g[h]`, `/usr/bin/g?`. */
function obscuredName(w: Word): boolean {
  const raw = w.raw ?? w.text;
  if (raw === '[' || raw === '[[') return false;
  return /\$["']/.test(raw) || braceList(raw) || /[*?[]/.test(raw.replace(/'[^']*'|"[^"]*"/g, ''));
}

/**
 * A `{`, then a `,`, then a `}`, in that order: a possible brace expansion.
 * Linear in the length (a backtracking regex was quadratic on long runs of
 * `{`), and a superset of the earlier `/\{[^}]*,[^}]*\}/`, so nothing it
 * flagged before goes unflagged.
 */
function braceList(raw: string): boolean {
  const open = raw.indexOf('{');
  if (open < 0) return false;
  const comma = raw.indexOf(',', open + 1);
  return comma >= 0 && raw.indexOf('}', comma + 1) >= 0;
}

/** `"$(command -v gh)"`, `$(which git)`, `` `type -p gh` ``: the command is gh or git, under another spelling. */
function lookedUpName(w: Word): boolean {
  return /(\$\(|`)\s*(command\s+-[vV]|which|type\s+-[pPa]|whence|where(\.exe)?)\s+["']?(gh|git|curl|wget|jj|gt|sl)\b/.test(w.raw ?? w.text);
}

/** The script a `<(…)` operand produces, when it is plainly printed (`echo`, `printf`, `cat <<EOF`); null when unknown. */
function processSubstitutionOutput(w: Word): { known: string | null; body: string } | null {
  const raw = w.raw ?? '';
  if (!raw.startsWith('<(') || !raw.endsWith(')')) return null;
  const body = raw.slice(2, -1);
  try {
    const parsed = parse(body);
    const out: string[] = [];
    for (const c of parsed.commands) {
      const name = c.words[0] ? baseName(c.words[0].text) : '';
      if (name === 'echo' || name === 'printf') out.push(words(c.words.slice(1).filter((x) => !/^-[neE]+$/.test(x.text))).replace(/\\n/g, '\n'));
      else if (name === 'cat' && c.words.length === 1 && c.heredocs.length) out.push(...c.heredocs);
      else return { known: null, body };
    }
    return { known: out.join('\n'), body };
  } catch {
    return { known: null, body };
  }
}

function classifySimple(cmd: SimpleCommand, acc: Acc, depth: number, inheritedRecover: boolean): SimpleResult {
  let list = cmd.words;
  let recover = inheritedRecover;
  const takeAssignments = (): void => {
    // Count first and slice once: slicing per word was quadratic in long assignment runs.
    let i = 0;
    while (i < list.length && ASSIGNMENT.test(list[i]!.text)) {
      if (list[i]!.text === 'CI_BRAKE_INTENT=recover') recover = true;
      i++;
    }
    if (i) list = list.slice(i);
  };
  /** Classify text the wrapper runs as a shell script. */
  const script = (text: string): SimpleResult => {
    classifyInto(text, acc, depth + 1, recover);
    return 'done';
  };
  /** Classify words the wrapper runs as a command (no shell between). */
  const nested = (rest: Word[]): SimpleResult => {
    if (rest.length) classifySimple(plainCommand(rest), acc, depth + 1, recover);
    return 'done';
  };

  // Strip assignments, keywords and wrappers until the real command name.
  for (let guard = 0; guard < 20 && list.length; guard++) {
    takeAssignments();
    const first = list[0];
    if (!first) break;
    const name = baseName(first.text);
    const rest = list.slice(1);
    if (KEYWORDS.has(first.text)) {
      list = rest;
    } else if (name === 'time') {
      list = skipOptions(rest, new Set());
    } else if (name === 'command') {
      if (rest[0] && /^-[a-zA-Z]*[vV]/.test(rest[0].text)) return 'done'; // a lookup, not a run
      list = skipOptions(rest, new Set());
    } else if (name === 'exec') {
      list = skipOptions(rest, new Set(['-a']));
    } else if (name === 'env') {
      const r = stripEnv(rest);
      if (r.split !== null) {
        classifyInto(r.split, acc, depth + 1, recover || r.recover);
        return 'done';
      }
      if (r.recover) recover = true;
      list = r.rest;
    } else if (name === 'nice') {
      list = skipOptions(rest, new Set(['-n', '--adjustment']));
    } else if (name === 'sudo' || name === 'doas') {
      list = skipOptions(rest, new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-U', '-T']));
    } else if (name === 'xargs') {
      list = skipOptions(
        rest,
        new Set(['-a', '-d', '-E', '-I', '-L', '-n', '-P', '-s', '--arg-file', '--delimiter', '--max-args', '--max-procs', '--max-lines', '--max-chars', '--process-slot-var', '--eof', '--replace']),
      );
    } else if (name === 'timeout') {
      list = skipOptions(rest, new Set(['-s', '-k', '--signal', '--kill-after'])).slice(1); // the duration
    } else if (name === 'setsid') {
      list = skipOptions(rest, new Set());
    } else if (name === 'stdbuf') {
      list = skipOptions(rest, new Set(['-i', '-o', '-e', '--input', '--output', '--error']));
    } else if (name === 'ionice') {
      if (rest.some((w) => /^(-p|-P|-u|--pid|--pgid|--uid)$/.test(w.text))) return 'done'; // changes running processes
      list = skipOptions(rest, new Set(['-c', '-n', '--class', '--classdata']));
    } else if (name === 'chrt') {
      if (rest.some((w) => /^(-p|--pid)$/.test(w.text))) return 'done';
      list = skipOptions(rest, new Set(['-T', '-P', '-D', '--sched-runtime', '--sched-period', '--sched-deadline'])).slice(1); // the priority
    } else if (name === 'taskset') {
      if (rest.some((w) => /^-[a-z]*p[a-z]*$|^--pid$/.test(w.text))) return 'done';
      list = skipOptions(rest, new Set()).slice(1); // the mask or CPU list
    } else if (name === 'flock') {
      const r = skipOptions(rest, new Set(['-w', '--timeout', '-E', '--conflict-exit-code']));
      // `flock FILE -c SCRIPT`, `flock FILE CMD …`, or `flock FD` (no command).
      const after = r.slice(1);
      const k = after.findIndex((w) => w.text === '-c' || w.text === '--command');
      if (k >= 0) return script(after[k + 1]?.text ?? '');
      list = after;
    } else if (name === 'watch') {
      // watch joins its arguments and runs them with `sh -c`.
      return script(words(skipOptions(rest, new Set(['-n', '--interval', '-q', '--equexit']))));
    } else if (name === 'script' || name === 'su' || name === 'runuser') {
      const k = rest.findIndex((w) => w.text === '-c' || w.text === '--command' || /^-[A-Za-z]*c$/.test(w.text));
      if (k >= 0) return script(rest[k + 1]?.text ?? '');
      const eq = rest.find((w) => w.text.startsWith('--command='));
      if (eq) return script(eq.text.slice('--command='.length));
      return 'done';
    } else if (name === 'find') {
      // `-exec CMD … ;` / `-execdir`, `-ok`, `-okdir`: each runs CMD.
      for (let i = 0; i < rest.length; i++) {
        if (!/^-(exec|execdir|ok|okdir)$/.test(rest[i]!.text)) continue;
        const end = rest.findIndex((w, j) => j > i && (w.text === ';' || w.text === '+'));
        nested(rest.slice(i + 1, end < 0 ? undefined : end));
        if (end < 0) break;
        i = end;
      }
      return 'done';
    } else if (name === 'parallel' || name === 'sem') {
      // GNU parallel: COMMAND ::: ARGS. With no command, each argument is a command.
      const r = skipOptions(rest, new Set(['-j', '--jobs', '-S', '--sshlogin', '--delay', '--timeout', '-a', '--arg-file', '--joblog', '--results', '-N', '-n', '-L', '-E', '-I', '--colsep', '-C', '-d', '--tmpdir', '--workdir', '--env']));
      const k = r.findIndex((w) => /^:::+\+?$|^::::\+?$/.test(w.text));
      const template = k < 0 ? r : r.slice(0, k);
      if (template.length) script(words(template));
      if (k >= 0) for (const w of r.slice(k + 1)) if (!/^:::/.test(w.text)) script(w.text);
      return 'done';
    } else if (name === 'cmd') {
      const k = rest.findIndex((w) => /^\/[ck]$/i.test(w.text));
      if (k >= 0) return script(words(rest.slice(k + 1)));
      return 'done';
    } else if (name === 'iex' || name === 'invoke-expression') {
      return script(words(rest.filter((w) => !/^-command$/i.test(w.text))));
    } else if (name === 'start-process' || name === 'saps' || name === 'start') {
      return classifyStartProcess(rest, acc, depth, recover);
    } else break;
  }

  const first = list[0];
  if (!first) return 'done';
  const args = list.slice(1);
  if (first.dynamic) {
    // `$X pr merge` stays silent (documented); a lookup of gh or git by another spelling is read as uncertain.
    if (lookedUpName(first)) markUncertain(acc, 'a command found with `command -v`/`which` cannot be read');
    return 'done';
  }
  if (obscuredName(first) && argsLookLikeGitHub(args)) {
    markUncertain(acc, 'a command name built by quoting, brace or glob expansion');
    return 'done';
  }
  const name = commandName(first);

  if (SHELLS.has(name) || name === 'source' || name === '.') {
    // `bash <(…)`, `source <(…)`: the substitution's output is the script.
    const operand = SHELLS.has(name) ? args.find((a) => !a.text.startsWith('-') && !a.text.startsWith('+')) : args[0];
    const sub = operand ? processSubstitutionOutput(operand) : null;
    if (sub) {
      if (sub.known !== null) classifyInto(sub.known, acc, depth + 1, recover);
      else if (looksLikeGitHub(sub.body)) markUncertain(acc, `${name} running the output of a command`);
      return 'done';
    }
    if (!SHELLS.has(name)) return 'done'; // a script file
    const shell = shellScript(args);
    if (shell === 'stdin') return 'stdin-shell';
    if (shell !== null) {
      if (shell.dynamic) {
        if (looksLikeGitHub(shell.text)) markUncertain(acc, `${name} -c with an expanded script`);
      } else classifyInto(shell.text, acc, depth + 1, recover);
    }
    return 'done';
  }
  if (POWERSHELLS.has(name)) {
    const k = args.findIndex((a) => /^-(c|command)$/i.test(a.text));
    if (k >= 0) classifyInto(words(args.slice(k + 1)), acc, depth + 1, recover);
    return 'done';
  }
  if (name === 'eval') {
    classifyInto(words(args), acc, depth + 1, recover);
    return 'done';
  }
  if (name === 'gh') classifyGh(args, acc, recover);
  else if (name === 'git') classifyGit(args, acc, recover);
  else if (name === 'git-town') classifyGitTown(args, acc, recover);
  else if (name === 'jj') classifyJj(args, acc, recover);
  else if (name === 'gt') classifyGraphite(args, acc, recover);
  else if (name === 'sl') classifySapling(args, acc, recover);
  else if (name === 'curl' || name === 'wget') classifyHttp(name, args, acc, recover);
  else if (name === 'http' || name === 'https' || name === 'xh' || name === 'xhs') classifyHttpie(name, args, acc, recover);
  else if (/^(invoke-restmethod|invoke-webrequest|irm|iwr)$/.test(name)) classifyPsWeb(name, args, acc, recover);
  return 'done';
}

/** `Start-Process gh 'pr merge 1'`, `Start-Process -FilePath gh -ArgumentList 'pr','merge','1'`. */
function classifyStartProcess(args: Word[], acc: Acc, depth: number, recover: boolean): SimpleResult {
  let file: Word | undefined;
  const list: Word[] = [];
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!.text;
    if (/^-(f|filepath|path)$/i.test(t)) file = args[++i];
    else if (/^-(a|args|argumentlist)$/i.test(t)) {
      while (i + 1 < args.length && !args[i + 1]!.text.startsWith('-')) list.push(args[++i]!);
    } else if (t.startsWith('-')) {
      if (i + 1 < args.length && !args[i + 1]!.text.startsWith('-') && !/^-(wait|nonewwindow|passthru|usenewenvironment)$/i.test(t)) i++;
    } else if (!file) file = args[i];
    else list.push(args[i]!);
  }
  if (!file) return 'done';
  const text = `${file.text} ${list.map((w) => w.text.replace(/,$/, '').split(',').join(' ')).join(' ')}`;
  if ((file.dynamic || list.some((w) => w.dynamic)) && looksLikeGitHub(`${text} `)) {
    markUncertain(acc, 'Start-Process with expanded arguments');
    return 'done';
  }
  classifyInto(text, acc, depth + 1, recover);
  return 'done';
}

/** Skips leading options (and the values of `withValue` options) up to the first operand. */
function skipOptions(list: Word[], withValue: Set<string>): Word[] {
  let i = 0;
  while (i < list.length) {
    const t = list[i]!.text;
    if (t === '--') return list.slice(i + 1);
    if (!t.startsWith('-') || t === '-') break;
    const flag = t.includes('=') ? t.slice(0, t.indexOf('=')) : t;
    if (withValue.has(flag) && !t.includes('=')) i += 2;
    else i++;
  }
  return list.slice(i);
}

function stripEnv(list: Word[]): { rest: Word[]; split: string | null; recover: boolean } {
  let i = 0;
  let recover = false;
  while (i < list.length) {
    const t = list[i]!.text;
    if (t === '--') {
      i++;
      break;
    }
    if (t === '-S' || t === '--split-string') {
      return { rest: [], split: words(list.slice(i + 1)), recover };
    }
    if (t.startsWith('--split-string=')) {
      return { rest: [], split: [t.slice(15), ...list.slice(i + 1).map((w) => w.text)].join(' '), recover };
    }
    if (t === '-u' || t === '--unset' || t === '-C' || t === '--chdir') i += 2;
    else if (t.startsWith('-')) i++;
    else if (ASSIGNMENT.test(t)) {
      if (t === 'CI_BRAKE_INTENT=recover') recover = true;
      i++;
    } else break;
  }
  return { rest: list.slice(i), split: null, recover };
}

/** For `sh -c SCRIPT`: the script word; 'stdin' when the shell reads stdin (`sh`, `sh -s ARGS…`); null for a script file. */
function shellScript(args: Word[]): Word | 'stdin' | null {
  let hasC = false;
  let hasS = false;
  let i = 0;
  while (i < args.length) {
    const t = args[i]!.text;
    if (t === '--' || t === '-') {
      i++;
      break;
    }
    if (t === '-o' || t === '+o' || t === '--rcfile' || t === '--init-file') {
      i += 2;
      continue;
    }
    if (/^-[A-Za-z]+$/.test(t)) {
      if (t.includes('c')) hasC = true;
      if (t.includes('s')) hasS = true;
      i++;
      continue;
    }
    if (t === '--command') {
      hasC = true; // fish
      i++;
      continue;
    }
    if (t.startsWith('--') || t.startsWith('+')) {
      i++;
      continue;
    }
    break;
  }
  const operand = args[i];
  if (hasC) return operand ?? null;
  if (hasS) return 'stdin'; // the remaining words are positional parameters
  return operand === undefined ? 'stdin' : null;
}

// ---------------------------------------------------------------------------
// gh, git, curl and friends
// ---------------------------------------------------------------------------

const GH_GLOBAL_VALUE_FLAGS = new Set(['-R', '--repo', '--hostname']);

function positionals(args: Word[], valueFlags: Set<string>, limit: number): Word[] {
  const out: Word[] = [];
  for (let i = 0; i < args.length && out.length < limit; i++) {
    const t = args[i]!.text;
    if (t.startsWith('-') && t !== '-') {
      if (valueFlags.has(t)) i++;
      continue;
    }
    out.push(args[i]!);
  }
  return out;
}

/**
 * Whether one of `flags` is given as a flag, not as the value of a
 * value-taking flag (`--subject --disable-auto` sets the subject).
 */
function hasFlag(args: Word[], valueFlags: ReadonlySet<string>, ...flags: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!.text;
    if (flags.includes(t)) return true;
    if (valueFlags.has(t)) i++;
  }
  return false;
}

const GH_PR_MERGE_VALUE_FLAGS = new Set([...GH_GLOBAL_VALUE_FLAGS, '--subject', '-t', '--body', '-b', '--body-file', '-F', '--author-email', '-A', '--match-head-commit']);
const GH_PR_CREATE_VALUE_FLAGS = new Set([
  ...GH_GLOBAL_VALUE_FLAGS,
  '-t', '--title', '-b', '--body', '-F', '--body-file', '-B', '--base', '-H', '--head', '-a', '--assignee',
  '-l', '--label', '-m', '--milestone', '-p', '--project', '-r', '--reviewer', '-T', '--template', '--recover',
]);

function classifyGh(args: Word[], acc: Acc, recover: boolean): void {
  const [group, sub] = positionals(args, GH_GLOBAL_VALUE_FLAGS, 2);
  if (!group) return;
  if (group.dynamic) {
    markUncertain(acc, 'gh with an expanded subcommand');
    return;
  }
  if (group.text === 'api') {
    classifyGhApi(args.slice(args.indexOf(group) + 1), acc, recover);
    return;
  }
  if (!sub) return;
  if (sub.dynamic && ['pr', 'workflow', 'run', 'release', 'repo'].includes(group.text)) {
    markUncertain(acc, `gh ${group.text} with an expanded subcommand`);
    return;
  }
  const g = group.text;
  const s = sub.text;
  const rest = args.slice(args.indexOf(sub) + 1);
  if (g === 'pr' && (s === 'create' || s === 'new')) {
    const draft = hasFlag(rest, GH_PR_CREATE_VALUE_FLAGS, '--draft', '-d', '--draft=true');
    add(acc, draft ? 'open-draft-pr' : 'open-pr', `gh pr ${s}${draft ? ' --draft' : ''}`, recover);
  } else if (g === 'pr' && s === 'ready') {
    if (!hasFlag(rest, GH_GLOBAL_VALUE_FLAGS, '--undo')) add(acc, 'ready-pr', 'gh pr ready', recover);
  } else if (g === 'pr' && s === 'merge') {
    if (!hasFlag(rest, GH_PR_MERGE_VALUE_FLAGS, '--disable-auto')) add(acc, 'merge', 'gh pr merge', recover);
  } else if (g === 'pr' && (s === 'reopen' || s === 'revert')) {
    add(acc, 'open-pr', `gh pr ${s}`, recover); // a reopened PR, or the revert PR, runs its checks
  } else if (g === 'pr' && s === 'update-branch') {
    add(acc, 'push', 'gh pr update-branch', recover);
  } else if (g === 'repo' && s === 'sync') {
    add(acc, 'push', 'gh repo sync', recover);
  } else if (g === 'workflow' && s === 'run') {
    add(acc, 'dispatch', 'gh workflow run', recover);
  } else if (g === 'run' && s === 'rerun') {
    add(acc, 'rerun', 'gh run rerun', recover);
  } else if (g === 'run' && s === 'cancel') {
    add(acc, 'cancel', 'gh run cancel', recover);
  } else if (g === 'release' && (s === 'create' || s === 'new')) {
    add(acc, 'release', `gh release ${s}`, recover);
  } else if (g === 'release' && s === 'edit' && rest.some((a) => /^--draft=(false|f|0)$/i.test(a.text))) {
    add(acc, 'release', 'gh release edit --draft=false', recover);
  }
}

const GH_API_VALUE_FLAGS = new Set([
  '-X', '--method', '-f', '-F', '--field', '--raw-field', '-H', '--header', '--input',
  '-q', '--jq', '-t', '--template', '--hostname', '--cache', '-p', '--preview',
]);
const FIELD_FLAGS = new Set(['-f', '-F', '--field', '--raw-field']);

function classifyGhApi(args: Word[], acc: Acc, recover: boolean): void {
  let method: string | null = null;
  let endpoint: Word | null = null;
  let implied = false;
  let input = false;
  const bodies: Word[] = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    const t = w.text;
    const eq = t.startsWith('--') ? t.indexOf('=') : -1;
    const flag = eq > 0 ? t.slice(0, eq) : t;
    const attachedShort = /^-[XfF]./.test(t) ? t.slice(2) : null;
    let value: Word | null = null;
    if (eq > 0 && GH_API_VALUE_FLAGS.has(flag)) value = { text: t.slice(eq + 1), dynamic: w.dynamic };
    else if (attachedShort !== null) value = { text: attachedShort, dynamic: w.dynamic };
    else if (GH_API_VALUE_FLAGS.has(flag)) value = args[++i] ?? null;
    else if (t.startsWith('-') && t !== '-') continue;
    else {
      endpoint ??= w;
      continue;
    }
    const f = attachedShort !== null ? t.slice(0, 2) : flag;
    if (f === '-X' || f === '--method') method = value ? value.text.toUpperCase() : method;
    else if (FIELD_FLAGS.has(f)) {
      implied = true;
      if (value) bodies.push(value);
    } else if (f === '--input') {
      implied = true;
      input = true;
    }
  }
  const effective = method ?? (implied ? 'POST' : 'GET');
  if (!endpoint) return;
  const write = effective === 'POST' || effective === 'PUT' || effective === 'PATCH';
  if (endpoint.dynamic) {
    if (write) markUncertain(acc, 'gh api write to an expanded endpoint');
    return;
  }
  const path = normalizePath(endpoint.text);
  if (path === 'graphql' || path.endsWith('/graphql')) {
    // A query from a file, stdin or a substitution cannot be read.
    const hidden = input || bodies.some((b) => b.dynamic || /^query=@/.test(b.text));
    if (hidden) markUncertain(acc, 'gh api graphql with a query from a file, stdin or a substitution');
    else classifyGraphql(bodies.map((b) => b.text).join('\n'), 'gh api graphql', acc, recover);
    return;
  }
  if (!write) return;
  classifyRestPath(path, effective, bodies.map((b) => b.text), `gh api ${effective}`, acc, recover);
}

function normalizePath(p: string): string {
  return p
    .replace(/^https?:\/\/[^/]+\/(api\/v3\/)?/i, '')
    .replace(/^\/+/, '')
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '');
}

const REST_TABLE: Array<[RegExp, Intent]> = [
  [/(^|\/)pulls\/[^/]+\/merge$/, 'merge'],
  [/(^|\/)pulls\/[^/]+\/update-branch$/, 'push'],
  [/(^|\/)actions\/workflows\/[^/]+\/dispatches$/, 'dispatch'],
  [/^repos\/[^/]+\/[^/]+\/dispatches$/, 'dispatch'],
  [/(^|\/)actions\/runs\/[^/]+\/(rerun|rerun-failed-jobs)$/, 'rerun'],
  [/(^|\/)actions\/jobs\/[^/]+\/rerun$/, 'rerun'],
  // Approving a fork PR's waiting run starts it: treated as a re-run of that run.
  [/(^|\/)actions\/runs\/[^/]+\/approve$/, 'rerun'],
  [/(^|\/)check-(suites|runs)\/[^/]+\/rerequest$/, 'rerun'],
  [/(^|\/)actions\/runs\/[^/]+\/(cancel|force-cancel)$/, 'cancel'],
  [/(^|\/)releases$/, 'release'],
  [/(^|\/)pulls$/, 'open-pr'],
  [/(^|\/)git\/refs(\/.*)?$/, 'push'],
  [/(^|\/)contents\/.+$/, 'push'],
  [/(^|\/)merges$/, 'push'],
  [/(^|\/)merge-upstream$/, 'push'],
];

function classifyRestPath(path: string, method: string, bodies: string[], label: string, acc: Acc, recover: boolean): void {
  // Reopening a pull request (`PATCH …/pulls/N` with state=open) runs its checks again.
  if (method === 'PATCH' && /(^|\/)pulls\/[^/]+$/.test(path) && bodies.some((b) => /(^|[^\w])"?state"?\s*[=:]\s*"?open\b/.test(b))) {
    add(acc, 'open-pr', `${label} ${path} (state=open)`, recover);
    return;
  }
  for (const [re, intent] of REST_TABLE) {
    if (!re.test(path)) continue;
    let final = intent;
    if (intent === 'open-pr' && bodies.some((b) => /(^|[^\w])"?draft"?\s*[=:]\s*true/.test(b))) final = 'open-draft-pr';
    add(acc, final, `${label} ${path}`, recover);
    return;
  }
}

const GRAPHQL_MUTATIONS: Array<[RegExp, Intent]> = [
  [/\bmergePullRequest\b/, 'merge'],
  [/\benablePullRequestAutoMerge\b/, 'merge'],
  [/\benqueuePullRequest\b/, 'merge'],
  [/\bmarkPullRequestReadyForReview\b/, 'ready-pr'],
  [/\bcreatePullRequest\b/, 'open-pr'],
  [/\breopenPullRequest\b/, 'open-pr'],
  [/\b(mergeBranch|createCommitOnBranch|updatePullRequestBranch|updateRefs?|createRef)\b/, 'push'],
  [/\brerequestCheckSuite\b/, 'rerun'],
];

function classifyGraphql(body: string, label: string, acc: Acc, recover: boolean): void {
  for (const [re, intent] of GRAPHQL_MUTATIONS) {
    const m = re.exec(body);
    if (m) add(acc, intent, `${label} ${m[0]}`, recover);
  }
}

const GIT_GLOBAL_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--exec-path']);
/** `git push` options that take a value: a value is never read as `--dry-run`. */
const GIT_PUSH_VALUE_FLAGS = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']);

/** Whether `git push`'s own arguments ask for a dry run (`--dry-run`, `-n` alone or clustered; `-on` is `-o n`). */
function gitPushDryRun(rest: Word[]): boolean {
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]!.text;
    if (t === '--') return false;
    if (t === '--dry-run') return true;
    if (GIT_PUSH_VALUE_FLAGS.has(t)) {
      i++;
      continue;
    }
    if (/^-[A-Za-z0-9]+$/.test(t)) {
      for (const ch of t.slice(1)) {
        if (ch === 'o') break; // the rest of the cluster is the option's value
        if (ch === 'n') return true;
      }
    }
  }
  return false;
}

function classifyGit(args: Word[], acc: Acc, recover: boolean): void {
  // An inline alias (`git -c alias.p=push p`) can name any subcommand.
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!.text;
    if (!t.startsWith('-')) break;
    const value = t === '-c' || t === '--config-env' ? (args[++i]?.text ?? '') : t.startsWith('-c') ? t.slice(2) : '';
    if (/^alias\./i.test(value) && looksLikeGitHub(`git ${words(args)}`)) {
      markUncertain(acc, 'git with an inline alias');
      return;
    }
  }
  const [sub, sub2] = positionals(args, GIT_GLOBAL_VALUE_FLAGS, 2);
  if (!sub) return;
  if (sub.dynamic) {
    markUncertain(acc, 'git with an expanded subcommand');
    return;
  }
  const rest = args.slice(args.indexOf(sub) + 1);
  // A dry run updates no remote ref, so it starts no CI.
  if (sub.text === 'push' && !gitPushDryRun(rest)) add(acc, 'push', 'git push', recover);
  else if (sub.text === 'subtree' && sub2?.text === 'push') add(acc, 'push', 'git subtree push', recover);
  else if (sub.text === 'send-pack') add(acc, 'push', 'git send-pack', recover);
  else if (sub.text === 'town') classifyGitTown(rest, acc, recover);
}

/** Git Town: `sync` pushes, `propose` opens a PR, `ship` merges. */
function classifyGitTown(args: Word[], acc: Acc, recover: boolean): void {
  const sub = args.find((a) => !a.text.startsWith('-'))?.text;
  if (sub === 'sync') add(acc, 'push', 'git town sync', recover);
  else if (sub === 'propose' || sub === 'new-pull-request') {
    add(acc, 'push', `git town ${sub}`, recover);
    add(acc, 'open-pr', `git town ${sub}`, recover);
  } else if (sub === 'ship') {
    add(acc, 'push', 'git town ship', recover);
    add(acc, 'merge', 'git town ship', recover);
  }
}

/** Jujutsu: `jj git push`. */
function classifyJj(args: Word[], acc: Acc, recover: boolean): void {
  const [a, b] = positionals(args, new Set(['-R', '--repository', '--at-op', '--at-operation', '--color', '--config', '--config-toml']), 2);
  if (a?.text === 'git' && b?.text === 'push' && !hasFlag(args, new Set(), '--dry-run')) add(acc, 'push', 'jj git push', recover);
}

/** Graphite: `gt submit` / `gt ss` push branches and open or update PRs; `gt merge` merges. */
function classifyGraphite(args: Word[], acc: Acc, recover: boolean): void {
  const sub = args.find((a) => !a.text.startsWith('-'))?.text;
  if (sub === 'submit' || sub === 'ss' || sub === 's') {
    if (hasFlag(args, new Set(), '--dry-run')) return;
    add(acc, 'push', `gt ${sub}`, recover);
    add(acc, 'open-pr', `gt ${sub}`, recover);
  } else if (sub === 'merge') add(acc, 'merge', 'gt merge', recover);
}

/** Sapling: `sl push`, `sl pr submit` (also `sl pr s`). */
function classifySapling(args: Word[], acc: Acc, recover: boolean): void {
  const [a, b] = positionals(args, new Set(['-R', '--repository', '--cwd', '--config']), 2);
  if (a?.text === 'push') add(acc, 'push', 'sl push', recover);
  else if (a?.text === 'pr' && (b?.text === 'submit' || b?.text === 's')) {
    add(acc, 'push', 'sl pr submit', recover);
    add(acc, 'open-pr', 'sl pr submit', recover);
  }
}

const CURL_DATA_LONG = new Set(['--data', '--data-raw', '--data-binary', '--data-urlencode', '--data-ascii', '--json', '--form', '--form-string']);
/** curl short options that take a value (`-X PUT`, `-XPUT`, `-sX PUT`, `-fsSLX POST`). */
const CURL_SHORT_VALUE = new Set('XdFHTouAebcKmwxyYzCErUQD'.split(''));
const CURL_LONG_VALUE = new Set([
  '--header', '--output', '--user', '--user-agent', '--referer', '--cookie', '--cookie-jar', '--config', '--max-time',
  '--write-out', '--proxy', '--connect-timeout', '--retry', '--cacert', '--cert', '--key', '--range', '--resolve', '--oauth2-bearer',
]);

/** A URL that begins with a variable (`"$GITHUB_API_URL/…"`, `${API}/repos/…`): it may be GitHub. */
const VARIABLE_URL = /^\$/;

function urlIsGitHub(t: string): boolean {
  return /api\.github\.com|\/api\/v3\//i.test(t);
}

function classifyUrls(name: string, urls: Word[], effective: string, bodies: string[], acc: Acc, recover: boolean): void {
  const write = effective === 'POST' || effective === 'PUT' || effective === 'PATCH';
  for (const url of urls) {
    if (url.dynamic && VARIABLE_URL.test(url.text)) {
      if (write) markUncertain(acc, `${name} ${effective} to a URL held in a variable`);
      continue;
    }
    if (!urlIsGitHub(url.text)) continue;
    const path = normalizePath(url.text.replace(/^(?!https?:)/i, 'https://'));
    if (path === 'graphql') classifyGraphql(bodies.join('\n'), `${name} graphql`, acc, recover);
    else if (write) classifyRestPath(path, effective, bodies, `${name} ${effective}`, acc, recover);
  }
}

function classifyHttp(name: string, args: Word[], acc: Acc, recover: boolean): void {
  let method: string | null = null;
  let implied: string | null = null;
  const bodies: string[] = [];
  const urls: Word[] = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    const t = w.text;
    if (name === 'curl') {
      if (t === '--request') method = (args[++i]?.text ?? '').toUpperCase();
      else if (t.startsWith('--request=')) method = t.slice(10).toUpperCase();
      else if (t === '--url') {
        const u = args[++i];
        if (u) urls.push(u);
      } else if (t.startsWith('--url=')) urls.push({ ...w, text: t.slice(6) });
      else if (CURL_DATA_LONG.has(t)) {
        implied ??= 'POST';
        bodies.push(args[++i]?.text ?? '');
      } else if (/^--(data|data-raw|data-binary|data-urlencode|data-ascii|json|form|form-string)=/.test(t)) {
        implied ??= 'POST';
        bodies.push(t.slice(t.indexOf('=') + 1));
      } else if (t === '--upload-file') {
        implied = 'PUT';
        i++;
      } else if (CURL_LONG_VALUE.has(t)) i++;
      else if (t.startsWith('--')) continue;
      else if (/^-[A-Za-z0-9#:]/.test(t)) {
        // A cluster of short options; a value-taking one takes the rest of the word, or the next word.
        for (let k = 1; k < t.length; k++) {
          const ch = t[k]!;
          if (!CURL_SHORT_VALUE.has(ch)) continue;
          const value = k + 1 < t.length ? t.slice(k + 1) : (args[++i]?.text ?? '');
          if (ch === 'X') method = value.toUpperCase();
          else if (ch === 'd' || ch === 'F') {
            implied ??= 'POST';
            bodies.push(value);
          } else if (ch === 'T') implied = 'PUT';
          break;
        }
      } else urls.push(w);
    } else {
      if (t.startsWith('--method=')) method = t.slice(9).toUpperCase();
      else if (t === '--method') method = (args[++i]?.text ?? '').toUpperCase();
      else if (/^--(post-data|body-data)=/.test(t)) {
        implied ??= 'POST';
        bodies.push(t.slice(t.indexOf('=') + 1));
      } else if (/^--(post-file|body-file)(=|$)/.test(t)) implied ??= 'POST';
      else if (!t.startsWith('-')) urls.push(w);
    }
  }
  classifyUrls(name, urls, method ?? implied ?? 'GET', bodies, acc, recover);
}

const HTTP_METHODS = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/i;

/** HTTPie and xh: `http [flags] [METHOD] URL [ITEM …]`; data items imply POST. */
function classifyHttpie(name: string, args: Word[], acc: Acc, recover: boolean): void {
  const ops = args.filter((a) => !a.text.startsWith('-'));
  let method: string | null = null;
  let k = 0;
  if (ops[0] && HTTP_METHODS.test(ops[0].text)) {
    method = ops[0].text.toUpperCase();
    k = 1;
  }
  const url = ops[k];
  if (!url) return;
  const items = ops.slice(k + 1).map((w) => w.text);
  const data = items.filter((t) => /^[^=:@]*(:=|=|@)/.test(t) && !/^[^=:]*:[^=]/.test(t));
  const implied = data.length || args.some((a) => /^(--form|-f|--raw|--multipart)(=|$)/.test(a.text)) ? 'POST' : 'GET';
  classifyUrls(name, [url], method ?? implied, data.map((d) => d.replace(/:=/, '=')), acc, recover);
}

const PS_WEB_SWITCHES = new Set(
  ['-usebasicparsing', '-usedefaultcredentials', '-skipcertificatecheck', '-disablekeepalive', '-passthru', '-resume', '-nonewline',
    '-allowunencryptedauthentication', '-skipheadervalidation', '-skiphttperrorcheck', '-noproxy', '-preserveauthorizationonredirect',
    '-allowinsecureredirect', '-followrellink'],
);

/** PowerShell `Invoke-RestMethod`/`Invoke-WebRequest` (`irm`, `iwr`): `-Method Post|Put|Patch`. */
function classifyPsWeb(name: string, args: Word[], acc: Acc, recover: boolean): void {
  let method: string | null = null;
  const urls: Word[] = [];
  const bodies: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    const t = w.text;
    const colon = /^(-[A-Za-z]+):(.+)$/.exec(t);
    const flag = (colon ? colon[1]! : t).toLowerCase();
    const value = (): Word | undefined => (colon ? { ...w, text: colon[2]! } : args[++i]);
    if (/^-me(t(h(o(d)?)?)?)?$/.test(flag)) method = (value()?.text ?? '').toUpperCase();
    else if (/^-u(r(i)?)?$/.test(flag)) {
      const u = value();
      if (u) urls.push(u);
    } else if (/^-b(o(d(y)?)?)?$/.test(flag)) bodies.push(value()?.text ?? '');
    else if (flag.startsWith('-')) {
      if (!colon && !PS_WEB_SWITCHES.has(flag) && i + 1 < args.length && !args[i + 1]!.text.startsWith('-')) i++;
    } else urls.push(w);
  }
  classifyUrls(name, urls, method ?? 'GET', bodies, acc, recover);
}
