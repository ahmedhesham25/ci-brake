// Ask ci-brake before a CI-spending step. Node 22+, no dependencies.
// Usage: const d = await ciBrake('merge', 8); if (d.decision !== 'proceed') ...
// Anything unexpected is a pause: an odd exit code, output that is not a
// live, unexpired ci-brake report, or a decision that disagrees with the exit.
import { spawnSync } from 'node:child_process';

const BY_EXIT = { 0: 'proceed', 10: 'wait', 20: 'pause' };
// ci-brake writes UTC with a Z; anything else (no zone, an offset) is refused.
const UTC_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
// npx is npx.cmd on Windows; run it by name, never through a shell.
const NPX = process.platform === 'win32' ? 'npx.cmd' : 'npx';

export function ciBrake(intent, estimateMinutes, extraArgs = []) {
  const r = spawnSync(
    NPX,
    ['--no', 'ci-brake', 'check', '--intent', intent, '--estimate', String(estimateMinutes), '--json', ...extraArgs],
    { encoding: 'utf8', timeout: 60_000 },
  );
  const pause = (why, report = null) => ({ decision: 'pause', why, report });
  const expected = Object.hasOwn(BY_EXIT, String(r.status)) ? BY_EXIT[r.status] : undefined;
  if (!expected) return pause(`unexpected exit ${r.status ?? r.signal ?? r.error?.code}`);
  let report;
  try {
    report = JSON.parse(r.stdout);
  } catch {
    return pause('output is not JSON');
  }
  if (report === null || typeof report !== 'object' || Array.isArray(report)) return pause('output is not a ci-brake report');
  if (report.decision !== expected) return pause(`exit ${r.status} but decision ${String(report.decision)}`, report);
  if (report.evaluation?.mode !== 'live') return pause('not a live decision (replay or demo)', report);
  const expires = typeof report.expiresAt === 'string' && UTC_ISO.test(report.expiresAt) ? Date.parse(report.expiresAt) : NaN;
  if (!(expires > Date.now())) return pause('decision expired or has no valid expiry', report);
  if (!Array.isArray(report.reasons)) return pause('output is not a ci-brake report', report);
  return { decision: report.decision, why: report.reasons.map((f) => String(f?.code)).join(', '), report };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [intent = 'merge', estimate = '5'] = process.argv.slice(2);
  const d = ciBrake(intent, Number(estimate));
  console.log(`${d.decision}${d.why ? `: ${d.why}` : ''}`);
  process.exit({ proceed: 0, wait: 10 }[d.decision] ?? 20);
}
