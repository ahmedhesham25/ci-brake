/**
 * `demo [scenario|all]`: fully offline synthetic runs of the real policy step
 * and the real hook adapter. No token, network or config file; fixed dates,
 * so the output is the same every time.
 */
import { EXIT } from '../codes.js';
import { DEMO_NAMES, DEMO_NOW, DEMO_ROOT, demos, findDemo, type Demo, type HookDemo, type PolicyDemo } from '../demo/scenarios.js';
import { runHook } from '../hooks/index.js';
import { evaluate } from '../policy.js';
import { UsageError, worstDecision } from '../run.js';
import type { Report } from '../types.js';
import { bool, type FlagSpecs, type Parsed } from './args.js';
import { json, type Ctx } from './context.js';
import { renderReports, terminalWidth, truncate, useColor, wrap } from './render.js';

export const DEMO_FLAGS: FlagSpecs = {
  json: { kind: 'bool' },
  help: { kind: 'bool', short: 'h' },
};

interface Outcome {
  demo: Demo;
  /** Exit code the equivalent command would return. */
  exitCode: number;
  ok: boolean;
  reports?: Report[];
  hook?: { stdin: string; stdout: string; stderr: string; exitCode: number };
}

/** Marks a report as a demo: synthetic facts, never a decision to act on. */
const asDemo = (r: Report): Report => ({ ...r, evaluation: { mode: 'demo' } });

async function runDemo(d: Demo): Promise<Outcome> {
  if (d.kind === 'policy') return runPolicyDemo(d);
  return runHookDemo(d);
}

function runPolicyDemo(d: PolicyDemo): Outcome {
  // No `now`: evaluated at facts.collectedAt, the fixed demo time.
  const reports = d.requests.map((request) => asDemo(evaluate({ facts: d.facts, config: d.config, request })));
  const decision = worstDecision(reports.map((r) => r.decision));
  return { demo: d, exitCode: EXIT[decision], ok: decision === d.expect, reports };
}

async function runHookDemo(d: HookDemo): Promise<Outcome> {
  let stdout = '';
  let stderr = '';
  const exitCode = await runHook(
    'claude-code',
    [],
    { stdin: d.payload, stdout: (s) => (stdout += s), stderr: (s) => (stderr += s) },
    {
      env: {},
      processCwd: () => DEMO_ROOT,
      now: () => new Date(DEMO_NOW),
      run: { git: async () => DEMO_ROOT },
      // The real adapter; only the policy and facts are synthetic.
      evaluateIntents: async (args) =>
        args.intents.map((intent) => asDemo(evaluate({ facts: d.facts, config: d.config, request: { intent }, now: args.now }))),
    },
  );
  let deny = false;
  try {
    deny = (JSON.parse(stdout) as { hookSpecificOutput?: { permissionDecision?: unknown } }).hookSpecificOutput?.permissionDecision === 'deny';
  } catch {
    deny = false;
  }
  return {
    demo: d,
    exitCode,
    ok: exitCode === d.expectExit && deny && stderr.trim() !== '',
    hook: { stdin: d.payload, stdout, stderr, exitCode },
  };
}

function human(o: Outcome, color: boolean, width: number): string {
  const d = o.demo;
  const out = [...wrap(`=== ${d.name}: ${d.title} ===`, '', width), ...wrap(d.explanation, '', width), '', ...wrap(`$ ${d.command}`, '', width)];
  if (o.reports) {
    const decision = worstDecision(o.reports.map((r) => r.decision));
    out.push(renderReports(o.reports, decision, { color, width }).trimEnd(), `(exit ${o.exitCode})`);
  } else if (o.hook) {
    out.push(
      'stdin (PreToolUse payload; --json shows it in full):',
      truncate(`  ${o.hook.stdin.trim()}`, width),
      'stdout (deny JSON; --json shows it in full):',
      truncate(`  ${o.hook.stdout.trim()}`, width),
      'stderr:',
      ...o.hook.stderr.trimEnd().split('\n').flatMap((l) => wrap(l, '  ', width)),
      `exit code: ${o.hook.exitCode}`,
    );
  }
  if (!o.ok) out.push('!! this scenario did not reach its expected outcome');
  return out.join('\n') + '\n';
}

function asJson(o: Outcome): Record<string, unknown> {
  const d = o.demo;
  const base = { scenario: d.name, title: d.title, explanation: d.explanation, command: d.command, exitCode: o.exitCode, ok: o.ok };
  if (o.reports) {
    const decision = worstDecision(o.reports.map((r) => r.decision));
    return { ...base, expected: (d as PolicyDemo).expect, decision, reports: o.reports };
  }
  const h = o.hook!;
  let stdout: unknown = h.stdout;
  try {
    stdout = JSON.parse(h.stdout);
  } catch {
    // keep the raw text
  }
  return { ...base, expected: { exitCode: (d as HookDemo).expectExit }, hook: { stdin: JSON.parse(h.stdin), stdout, stderr: h.stderr, exitCode: h.exitCode } };
}

export async function cmdDemo(ctx: Ctx, p: Parsed): Promise<number> {
  if (p.positionals.length > 1) throw new UsageError('demo takes at most one scenario name');
  const name = p.positionals[0];
  const color = useColor(ctx.io.isTTY, ctx.io.env);
  const asJsonFlag = bool(p, 'json');
  const width = terminalWidth(ctx.io.env);

  if (name === undefined) {
    const list = demos();
    if (asJsonFlag) {
      ctx.io.stdout(json({ schemaVersion: 1, kind: 'demo', scenarios: list.map((d) => ({ name: d.name, title: d.title, explanation: d.explanation })) }));
    } else {
      const w = Math.max(...DEMO_NAMES.map((n) => n.length)) + 2;
      const indent = ' '.repeat(w + 2);
      ctx.io.stdout(
        [
          ...wrap('Offline synthetic scenarios (no token, network or config file):', '', width),
          ...list.flatMap((d) => {
            const lines = wrap(d.explanation, indent, width);
            lines[0] = `  ${d.name.padEnd(w)}${lines[0]!.slice(indent.length)}`;
            return lines;
          }),
          '',
          ...wrap('Run one with `ci-brake demo <scenario>`, or all of them with `ci-brake demo all`.', '', width),
        ].join('\n') + '\n',
      );
    }
    return EXIT.proceed;
  }

  if (name === 'all') {
    const outcomes: Outcome[] = [];
    for (const d of demos()) outcomes.push(await runDemo(d));
    const ok = outcomes.every((o) => o.ok);
    if (asJsonFlag) ctx.io.stdout(json({ schemaVersion: 1, kind: 'demo', ok, scenarios: outcomes.map(asJson) }));
    else ctx.io.stdout(outcomes.map((o) => human(o, color, width)).join('\n'));
    return ok ? EXIT.proceed : EXIT.internal;
  }

  const d = findDemo(name);
  if (!d) throw new UsageError(`unknown demo scenario "${name}" (one of ${DEMO_NAMES.join(', ')}, or all)`);
  const o = await runDemo(d);
  ctx.io.stdout(asJsonFlag ? json({ schemaVersion: 1, kind: 'demo', ...asJson(o) }) : human(o, color, width));
  return o.ok ? o.exitCode : EXIT.internal;
}
