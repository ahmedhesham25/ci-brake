/**
 * The ci-brake command line. `main()` takes its I/O as a parameter so tests
 * drive it in-process. This module has no side effects: the process entry
 * is bin.ts, which always runs `main()`.
 *
 * Exit codes (EXIT in codes.ts): 0 proceed, 10 wait, 20 pause, 64 usage,
 * 69 GitHub unavailable (attribute only), 70 internal error, 78 invalid or
 * missing policy; `hook` uses only 0 and 2. Every refusal fails closed.
 */
import { EXIT } from '../codes.js';
import { ConfigError } from '../config.js';
import { UsageError } from '../run.js';
import { VERSION } from '../version.js';
import { bool, parseArgs, type FlagSpecs, type Parsed } from './args.js';
import { ATTRIBUTE_FLAGS, cmdAttribute } from './attribute.js';
import { createCtx, defaultCliDeps, json, scrub, scrubOutput, type CliDeps, type CliIO, type Ctx } from './context.js';
import { DECIDE_FLAGS, STATUS_FLAGS, cmdCheck, cmdReplay, cmdStatus } from './decide.js';
import { DEMO_FLAGS, cmdDemo } from './demo.js';
import { DOCTOR_FLAGS, cmdDoctor } from './doctor.js';
import { FACTS_FLAGS, cmdFacts } from './facts.js';
import { COMMAND_HELP, MAIN_HELP, USAGE_LINE } from './help.js';
import { plain } from './render.js';
import { debugError, unexpected } from '../hooks/index.js';
import { cmdHook } from './hook.js';
import { INIT_FLAGS, cmdInit } from './init.js';
import { VALIDATE_FLAGS, cmdValidate } from './validate.js';

export type { CliDeps, CliIO } from './context.js';

interface Command {
  flags: FlagSpecs;
  run: (ctx: Ctx, p: Parsed) => Promise<number>;
}

const { help: _h, ...REPLAY_FLAGS_BASE } = DECIDE_FLAGS;
const REPLAY_FLAGS: FlagSpecs = { ...REPLAY_FLAGS_BASE, help: { kind: 'bool', short: 'h' } };

const COMMANDS: Record<string, Command> = {
  check: { flags: DECIDE_FLAGS, run: cmdCheck },
  status: { flags: STATUS_FLAGS, run: cmdStatus },
  replay: { flags: REPLAY_FLAGS, run: cmdReplay },
  facts: { flags: FACTS_FLAGS, run: cmdFacts },
  init: { flags: INIT_FLAGS, run: cmdInit },
  validate: { flags: VALIDATE_FLAGS, run: cmdValidate },
  doctor: { flags: DOCTOR_FLAGS, run: cmdDoctor },
  attribute: { flags: ATTRIBUTE_FLAGS, run: cmdAttribute },
  demo: { flags: DEMO_FLAGS, run: cmdDemo },
};

function errorJson(code: string, message: string, errors: string[], exitCode: number): string {
  return json({ schemaVersion: 1, kind: 'error', error: { code, message, errors }, decision: 'pause', exitCode });
}

/** Runs one ci-brake command line; resolves to the process exit code. */
export async function main(argv: string[], io: CliIO, deps: Partial<CliDeps> = {}): Promise<number> {
  const d: CliDeps = { ...defaultCliDeps, ...deps };
  // Every byte out goes through the scrubber; `secrets` fills in as tokens resolve.
  const secrets = new Set<string>();
  let withheld = false;
  const onWithheld = (): void => void (withheld = true);
  // The hook's deny must stay a deny (exit 2), so its output is scrubbed as text, never withheld.
  const clean = argv[0] === 'hook' ? (s: string) => scrub(s, secrets) : (s: string) => scrubOutput(s, secrets, onWithheld);
  const out: CliIO = {
    ...io,
    stdout: (s) => io.stdout(clean(s)),
    stderr: (s) => io.stderr(clean(s)),
  };
  const ctx = createCtx(out, d, secrets);
  const code = await runCommand(argv, io, out, ctx);
  return withheld ? EXIT.internal : code;
}

async function runCommand(argv: string[], io: CliIO, out: CliIO, ctx: Ctx): Promise<number> {

  const asJson = argv.includes('--json');
  const [cmd, ...rest] = argv;
  try {
    if (cmd === undefined) throw new UsageError('no command given');
    if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
      const topic = cmd === 'help' ? rest[0] : undefined;
      if (topic !== undefined && !Object.hasOwn(COMMAND_HELP, topic)) throw new UsageError(`unknown command "${topic}"`);
      if (rest.length > 1) throw new UsageError('help takes at most one command name');
      out.stdout(topic ? COMMAND_HELP[topic]! : MAIN_HELP);
      return EXIT.proceed;
    }
    if (cmd === '--version' || cmd === '-V') {
      if (rest.length) throw new UsageError('--version takes no arguments');
      out.stdout(`${VERSION}\n`);
      return EXIT.proceed;
    }
    // `hook --help` is an unknown agent there: it denies (exit 2), like bin.js; `ci-brake help hook` prints the help.
    if (cmd === 'hook') return await cmdHook(ctx, rest);
    const command = Object.hasOwn(COMMANDS, cmd) ? COMMANDS[cmd] : undefined;
    if (!command) throw new UsageError(cmd.startsWith('-') ? `unknown option "${cmd}"` : `unknown command "${cmd}"`);
    const p = parseArgs(rest, command.flags);
    if (bool(p, 'help')) {
      // Alone, --help prints help (exit 0). With anything else it is a mistake, never a 0 a caller could read as proceed.
      if (rest.length !== 1) throw new UsageError(`--help cannot be combined with other arguments; run \`ci-brake ${cmd} --help\` on its own`);
      out.stdout(COMMAND_HELP[cmd]!);
      return EXIT.proceed;
    }
    return await command.run(ctx, p);
  } catch (err) {
    if (err instanceof UsageError) {
      out.stderr(`ci-brake: ${err.message}\n${USAGE_LINE}\n`);
      if (asJson) out.stdout(errorJson('usage', err.message, [], EXIT.usage));
      return EXIT.usage;
    }
    if (err instanceof ConfigError) {
      out.stderr(`ci-brake: ${plain(err.message)}\n${err.errors.map((e) => `  ${plain(e)}\n`).join('')}`);
      if (asJson) out.stdout(errorJson('config.invalid', err.message, err.errors, EXIT.config));
      return EXIT.config;
    }
    // Unexpected: its message could quote anything (a token, a path, source text), so only its name is shown.
    const message = unexpected(err);
    debugError(io.env, out, err);
    out.stderr(`ci-brake: ${message}\n`);
    if (asJson) out.stdout(errorJson('internal', message, [], EXIT.internal));
    return EXIT.internal;
  }
}
