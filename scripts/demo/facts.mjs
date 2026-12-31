/**
 * Synthetic facts for the README recording. Everything is made up: the
 * demo-org/demo-app repository, the round usage figures, the repeated-letter
 * SHAs, the run ids. Nothing here reads a token, the network or GitHub.
 *
 * `check` and `hook` decide at the current time and refuse facts older than
 * ten minutes or from another billing month, so the facts are built for the
 * moment of recording rather than stored with fixed dates: the current UTC
 * month, 1,200 minutes ($12.00 at the demo's $0.01 a minute) spread over the
 * days before today, nothing billed.
 */

const DAY_MS = 86_400_000;
const SHA_GREEN = 'a'.repeat(40);
const SHA_RED = 'b'.repeat(40);
const USED_MINUTES = 1200;
const PRICE = 0.01;

const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const round2 = (n) => Math.round(n * 100) / 100;

/** Compute rows for day 1 .. yesterday of `now`'s UTC month. Throws on the 1st (no earlier day to report). */
function computeRows(now) {
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const days = Math.round((today - start) / DAY_MS);
  if (days < 1) throw new Error('record on any day but the 1st of a month (UTC): the demo facts need a reported day before today');
  const per = Math.floor(USED_MINUTES / days);
  const rows = [];
  for (let i = 0; i < days; i++) {
    const minutes = i === days - 1 ? USED_MINUTES - per * (days - 1) : per;
    const gross = round2(minutes * PRICE);
    rows.push({ day: isoDay(start + i * DAY_MS), sku: 'actions_linux', repository: 'demo-app', minutes, grossUsd: gross, discountUsd: gross, netUsd: 0 });
  }
  return rows;
}

/** Facts for `now`. `mainRed`: the last CI run on main failed. */
export function buildFacts(now, { mainRed = false } = {}) {
  const compute = computeRows(now);
  const collectedAt = now.toISOString();
  return {
    schemaVersion: 1,
    tool: { name: 'ci-brake', version: '0.0.0-demo' },
    collectedAt,
    repository: 'demo-org/demo-app',
    account: { type: 'organization', login: 'demo-org' },
    defaultBranch: 'main',
    usage: {
      source: 'billing',
      period: collectedAt.slice(0, 7),
      compute,
      otherActionsNetUsd: 0,
      latestComputeDay: compute[compute.length - 1].day,
      truncated: false,
      unpricedLabels: [],
    },
    activity: { checkedDays: [], billableRunDays: [], recentBillableRun: true, recentWindowHours: 48 },
    health: {
      branch: 'main',
      sha: mainRed ? SHA_RED : SHA_GREEN,
      workflows: [
        {
          file: '.github/workflows/ci.yml',
          event: 'push',
          runs: [
            mainRed
              ? { id: 2002, status: 'completed', conclusion: 'failure', runAttempt: 1, event: 'push' }
              : { id: 2001, status: 'completed', conclusion: 'success', runAttempt: 1, event: 'push' },
          ],
        },
      ],
    },
    failures: { windowHours: 24, since: new Date(now.getTime() - DAY_MS).toISOString(), failed: [], rerun: [], truncated: false },
    pullRequests: { open: [], truncated: false },
    errors: [],
  };
}
