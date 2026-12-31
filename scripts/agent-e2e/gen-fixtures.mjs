// Writes a synthetic policy and fresh facts for one harness case.
// Usage: node gen-fixtures.mjs <dist-dir> <out-dir> <green|main-failed>
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [dist, out, kind] = process.argv.slice(2);
const { validateConfig } = await import(pathToFileURL(join(dist, 'config.js')).href);
const { validateFacts } = await import(pathToFileURL(join(dist, 'facts.js')).href);

const now = new Date().toISOString();
const today = now.slice(0, 10);
const repo = 'example-org/example-app';
const config = {
  version: 1,
  github: { repository: repo, account: { type: 'organization', login: 'example-org' }, defaultBranch: 'main' },
  accounting: { mode: 'billing', staleAfterHours: 48, minutesSku: 'actions_linux' },
  budget: { unit: 'minutes', allowance: 3000, allocation: 2000, maxBilledUsd: 0 },
  estimates: { 'open-pr': 50, 'open-draft-pr': 10, 'ready-pr': 50, push: 20, merge: 20, dispatch: 20, rerun: 20, release: 100, recover: 20, start: 100 },
  health: { workflows: [{ file: 'ci.yml' }] },
  concurrency: { maxReadyPRs: 2 },
};
const compute = [];
for (let d = `${now.slice(0, 7)}-01`; d <= today; d = new Date(Date.parse(d) + 86_400_000).toISOString().slice(0, 10)) {
  compute.push({ day: d, sku: 'actions_linux', repository: 'example-app', minutes: 10, grossUsd: 0.1, discountUsd: 0.1, netUsd: 0 });
}
const facts = {
  schemaVersion: 1,
  tool: { name: 'ci-brake', version: '0.1.0' },
  collectedAt: now,
  repository: repo,
  account: config.github.account,
  defaultBranch: 'main',
  usage: { source: 'billing', period: now.slice(0, 7), compute, otherActionsNetUsd: 0, latestComputeDay: today, truncated: false, unpricedLabels: [] },
  activity: { checkedDays: [], billableRunDays: [], recentBillableRun: true, recentWindowHours: 48 },
  health: {
    branch: 'main',
    sha: 'a'.repeat(40),
    workflows: [{ file: '.github/workflows/ci.yml', event: null, runs: [{ id: 1, status: 'completed', conclusion: kind === 'main-failed' ? 'failure' : 'success', runAttempt: 1 }] }],
  },
  failures: { windowHours: 24, since: new Date(Date.now() - 86_400_000).toISOString(), failed: [], rerun: [], truncated: false },
  pullRequests: { open: [], truncated: false },
  errors: [],
};
const c = validateConfig(config);
const f = validateFacts(facts);
if (!c.ok || !f.ok) throw new Error(`invalid fixtures: ${JSON.stringify(c.errors ?? f.errors)}`);
writeFileSync(join(out, 'ci-brake.json'), JSON.stringify(config, null, 2));
writeFileSync(join(out, 'facts.json'), JSON.stringify(facts, null, 2));
