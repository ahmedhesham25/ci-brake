/** `attribute`: approximate minutes by workflow and by pull request. Informational; never feeds a decision. */
import { EXIT } from '../codes.js';
import { GitHubFailure, NetworkError } from '../github/http.js';
import { UsageError } from '../run.js';
import { bool, num, type FlagSpecs, type Parsed } from './args.js';
import { json, type Ctx } from './context.js';
import { POLICY_FLAGS, loadPolicy } from './decide.js';
import { plain, plainDeep } from './render.js';

export const ATTRIBUTE_FLAGS: FlagSpecs = {
  ...POLICY_FLAGS,
  hours: { kind: 'decimal' },
  json: { kind: 'bool' },
  help: { kind: 'bool', short: 'h' },
};

function table(title: string, m: Record<string, number>): string[] {
  const entries = Object.entries(m).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (!entries.length) return [`${title}: none`];
  const w = Math.min(48, Math.max(...entries.map(([k]) => k.length)));
  return [`${title}:`, ...entries.map(([k, v]) => `  ${k.padEnd(w)}  ${String(v).padStart(6)} min`)];
}

export async function cmdAttribute(ctx: Ctx, p: Parsed): Promise<number> {
  if (p.positionals.length) throw new UsageError(`attribute takes no arguments (got "${p.positionals[0]}")`);
  const hours = num(p, 'hours') ?? 24;
  if (hours <= 0 || hours > 24 * 31) throw new UsageError('--hours must be above 0 and at most 744');
  const loaded = await loadPolicy(ctx, p);
  let result;
  try {
    result = await ctx.deps.attribute(loaded.config, { transport: await ctx.transport(), hours, now: ctx.now() });
  } catch (err) {
    if (!(err instanceof GitHubFailure || err instanceof NetworkError)) throw err;
    ctx.io.stderr(`ci-brake: attribution failed: ${plain(err.message)}\n`);
    return EXIT.unavailable;
  }
  if (bool(p, 'json')) {
    ctx.io.stdout(json({ schemaVersion: 1, kind: 'attribute', ...result }));
    return EXIT.proceed;
  }
  const out = [
    `Approximate minutes in the last ${hours} h for ${loaded.config.github.repository} (${result.runs} runs).`,
    'Informational only: per-job minutes rounded up, self-hosted and free runs left out; never a bill.',
    ...(result.truncated ? [`Lower bound: the listing was truncated or ${result.unreadRuns} run(s) could not be read.`] : []),
    '',
    ...table('By workflow', plainDeep(result.minutesByWorkflow)),
    '',
    ...table('By pull request', plainDeep(result.minutesByPullRequest)),
  ];
  ctx.io.stdout(out.join('\n') + '\n');
  return EXIT.proceed;
}
