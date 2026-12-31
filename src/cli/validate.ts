/** `validate`: schema and semantic validation of the policy. Exit 0 or 78. */
import { ConfigError } from '../config.js';
import { EXIT } from '../codes.js';
import { UsageError, configErrorLocation } from '../run.js';
import { bool, type FlagSpecs, type Parsed } from './args.js';
import { json, type Ctx } from './context.js';
import { exampleMarkers } from './examples.js';
import { plain } from './render.js';
import { POLICY_FLAGS, loadPolicy } from './decide.js';

export const VALIDATE_FLAGS: FlagSpecs = {
  ...POLICY_FLAGS,
  json: { kind: 'bool' },
  help: { kind: 'bool', short: 'h' },
};

export async function cmdValidate(ctx: Ctx, p: Parsed): Promise<number> {
  if (p.positionals.length) throw new UsageError(`validate takes no arguments (got "${p.positionals[0]}"); use --config <path>`);
  const asJson = bool(p, 'json');
  try {
    const loaded = await loadPolicy(ctx, p);
    const warnings = [...loaded.warnings, ...exampleMarkers(loaded.config)];
    if (asJson) {
      ctx.io.stdout(
        json({ schemaVersion: 1, kind: 'validate', ok: true, location: loaded.source.location, sha256: loaded.source.sha256, message: null, errors: [], warnings }),
      );
    } else {
      ctx.io.stdout(`valid: ${loaded.source.location}\n`);
      for (const w of warnings) ctx.io.stdout(`  warning: ${plain(w)}\n`);
    }
    return EXIT.proceed;
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    const errors = err.errors.length ? err.errors : [err.message];
    if (asJson) {
      ctx.io.stdout(
        json({ schemaVersion: 1, kind: 'validate', ok: false, location: configErrorLocation(err), sha256: null, message: err.message, errors, warnings: [] }),
      );
    } else {
      ctx.io.stderr(`invalid: ${plain(err.message)}\n`);
      for (const e of errors) ctx.io.stderr(`  ${plain(e)}\n`);
    }
    return EXIT.config;
  }
}
