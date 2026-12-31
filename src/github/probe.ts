/** Permission probes for `doctor`. */
import type { AccountType, Config, Transport, TransportResponse } from '../types.js';
import { periodOf } from '../time.js';
import { usagePath } from './billing.js';
import { NetworkError, classifyError, encodeSegments, repoPath } from './http.js';
import { basename } from './model.js';
import type { ResolvedTokens } from './transport.js';

export interface ProbeResult {
  name: string;
  /** What the decision uses it for. */
  purpose: string;
  credential: 'billing' | 'repo';
  ok: boolean;
  status: number | null;
  /** Actionable, never contains a token. */
  hint: string | null;
  /** Classic-token scopes reported by GitHub, when present. */
  tokenScopes: string[] | null;
}

/**
 * Every permission statement doctor makes, kept together so it can be
 * corrected in one place. Statements marked unverified come from GitHub's
 * documentation and were not confirmed against the live API.
 */
export const HINTS = {
  billing: {
    organization:
      'Organization billing usage needs an organization owner or billing manager. A classic token with the `repo` or `admin:org` scope is known to work. Fine-grained tokens: GitHub\'s REST reference lists organization "Administration: read", but its usage guide says fine-grained tokens are not supported (unverified); GitHub Apps: see docs/permissions.md.',
    user: 'User billing usage needs a token of that user: a classic token with the `user` scope, or a fine-grained token with "Plan: read". Experimental: whether it reports Actions minutes for personal accounts is unverified.',
    enterprise:
      'Enterprise billing usage needs an enterprise owner or billing manager: a classic token with `manage_billing:enterprise`, or a GitHub App with "Enterprise billing: read". Experimental: not verified against a live enterprise.',
  } satisfies Record<AccountType, string>,
  githubToken:
    'The workflow GITHUB_TOKEN cannot read any billing endpoint: set CI_BRAKE_BILLING_TOKEN to a token that can.',
  repository: 'Needs read access to the repository ("Metadata: read" for fine-grained tokens).',
  runs: 'Needs "Actions: read" on the repository (classic tokens: `repo` for private repositories).',
  jobs: 'Needs "Actions: read" on the repository to list jobs.',
  workflow: 'Needs "Actions: read"; a 404 usually means the workflow file name is wrong.',
  ref: 'Needs "Contents: read" on the repository; a 404 means the branch does not exist or is not visible.',
  pulls: 'Needs "Pull requests: read" on the repository.',
  annotations:
    'Check-run annotations need "Checks: read", which only GitHub App tokens and the workflow GITHUB_TOKEN can have (fine-grained personal tokens cannot). Without them ignore rules never apply: failed runs keep counting.',
  noRun: 'No workflow run exists yet, so this permission could not be probed.',
  writeScopes: (scopes: string[]) =>
    `The token has write scopes (${scopes.join(', ')}). ci-brake only reads; prefer a token without them. Organization billing on a classic token currently needs \`repo\` or \`admin:org\`: keep such a token as CI_BRAKE_BILLING_TOKEN only.`,
} as const;

/** Scopes that grant writes, which ci-brake never needs beyond what billing forces. */
export function writeScopes(scopes: string[]): string[] {
  return scopes.filter(
    (s) =>
      s === 'repo' ||
      s === 'public_repo' ||
      s === 'workflow' ||
      s === 'delete_repo' ||
      s.startsWith('admin:') ||
      s.startsWith('write:') ||
      s.startsWith('delete:'),
  );
}

function scopesOf(res: TransportResponse | null): string[] | null {
  const h = res?.headers['x-oauth-scopes'];
  if (h === undefined) return null;
  return h
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

interface Spec {
  name: string;
  purpose: string;
  credential: 'billing' | 'repo';
  path: string;
  hint: string;
}

async function run(t: Transport, s: Spec, extra: (res: TransportResponse | null) => string[] = () => []) {
  let res: TransportResponse | null = null;
  let failure: string | null = null;
  try {
    res = await t.get(s.path, { credential: s.credential });
  } catch (e) {
    failure = e instanceof NetworkError ? `Could not reach GitHub: ${e.message}.` : 'Could not reach GitHub.';
  }
  const ok = res !== null && res.status >= 200 && res.status < 300;
  const parts: string[] = [];
  if (!ok) {
    parts.push(failure ?? classifyError(res!, s.purpose.charAt(0).toLowerCase() + s.purpose.slice(1)).message, s.hint);
    const accepted = res?.headers['x-accepted-oauth-scopes'];
    if (accepted) parts.push(`GitHub accepts these classic-token scopes here: ${accepted}.`);
  }
  parts.push(...extra(res));
  const result: ProbeResult = {
    name: s.name,
    purpose: s.purpose,
    credential: s.credential,
    ok,
    status: res?.status ?? null,
    hint: parts.length ? parts.join(' ') : null,
    tokenScopes: scopesOf(res),
  };
  return { result, res };
}

const firstId = (body: unknown, key: string): number | null => {
  const list = body && typeof body === 'object' ? (body as Record<string, unknown>)[key] : undefined;
  const id = Array.isArray(list) ? (list[0] as { id?: unknown } | undefined)?.id : undefined;
  return typeof id === 'number' ? id : null;
};

/**
 * One read per endpoint the configuration needs. Never writes. `tokens`
 * (sources only are used) sharpens the hints.
 */
export async function probe(
  config: Config,
  transport: Transport,
  opts: { tokens?: ResolvedTokens; now?: Date } = {},
): Promise<ProbeResult[]> {
  const repo = config.github.repository;
  const rp = repoPath(repo);
  const out: ProbeResult[] = [];
  const warn = (res: TransportResponse | null) => {
    const w = writeScopes(scopesOf(res) ?? []);
    return w.length ? [HINTS.writeScopes(w)] : [];
  };

  if (config.accounting.mode === 'billing') {
    const { type, login } = config.github.account;
    const viaGithubToken = opts.tokens?.billing?.source === 'GITHUB_TOKEN';
    const { result } = await run(
      transport,
      {
        name: 'billing-usage',
        purpose: `Reading the ${type} billing usage of ${login}`,
        credential: 'billing',
        path: usagePath(type, login, periodOf(opts.now ?? new Date())),
        hint: viaGithubToken ? `${HINTS.githubToken} ${HINTS.billing[type]}` : HINTS.billing[type],
      },
      (res) => {
        const notes = warn(res);
        const ok = res !== null && res.status >= 200 && res.status < 300;
        if (ok && type !== 'organization') notes.push(HINTS.billing[type]);
        return notes;
      },
    );
    out.push(result);
  }

  const repoProbe = await run(
    transport,
    { name: 'repository', purpose: `Reading repository ${repo}`, credential: 'repo', path: rp, hint: HINTS.repository },
    warn,
  );
  out.push(repoProbe.result);

  const runs = await run(transport, {
    name: 'runs',
    purpose: `Listing workflow runs of ${repo}`,
    credential: 'repo',
    path: `${rp}/actions/runs?per_page=1`,
    hint: HINTS.runs,
  });
  out.push(runs.result);

  // Jobs: billing-mode gap detection, estimated usage and failure detail all read them.
  let jobId: number | null = null;
  let jobsOk = runs.result.ok;
  const runId = runs.res ? firstId(runs.res.body, 'workflow_runs') : null;
  const jobsPurpose = `Listing jobs of a workflow run in ${repo}`;
  if (runId === null) {
    out.push({ name: 'jobs', purpose: jobsPurpose, credential: 'repo', ok: runs.result.ok, status: null, hint: runs.result.ok ? HINTS.noRun : HINTS.jobs, tokenScopes: null });
  } else {
    const jobs = await run(transport, {
      name: 'jobs',
      purpose: jobsPurpose,
      credential: 'repo',
      path: `${rp}/actions/runs/${runId}/jobs?per_page=1`,
      hint: HINTS.jobs,
    });
    out.push(jobs.result);
    jobsOk = jobs.result.ok;
    jobId = jobs.res ? firstId(jobs.res.body, 'jobs') : null;
  }

  if (config.failures?.ignore?.length) {
    const purpose = `Reading check-run annotations in ${repo} (ignore rules)`;
    if (jobId === null) {
      out.push({ name: 'annotations', purpose, credential: 'repo', ok: jobsOk, status: null, hint: `${HINTS.noRun} ${HINTS.annotations}`, tokenScopes: null });
    } else {
      out.push(
        (
          await run(transport, {
            name: 'annotations',
            purpose,
            credential: 'repo',
            path: `${rp}/check-runs/${jobId}/annotations?per_page=1`,
            hint: HINTS.annotations,
          })
        ).result,
      );
    }
  }

  if (config.health) {
    const branch =
      config.github.defaultBranch ??
      ((repoProbe.res?.body as { default_branch?: unknown } | null)?.default_branch as string | undefined);
    if (typeof branch === 'string') {
      out.push(
        (
          await run(transport, {
            name: 'branch-ref',
            purpose: `Reading the tip of ${branch} in ${repo}`,
            credential: 'repo',
            path: `${rp}/git/ref/heads/${encodeSegments(branch)}`,
            hint: HINTS.ref,
          })
        ).result,
      );
    }
    for (const wf of config.health.workflows) {
      const file = basename(wf.file);
      out.push(
        (
          await run(transport, {
            name: `workflow:${file}`,
            purpose: `Reading workflow ${file} in ${repo}`,
            credential: 'repo',
            path: `${rp}/actions/workflows/${encodeURIComponent(file)}`,
            hint: HINTS.workflow,
          })
        ).result,
      );
    }
  }

  if (config.concurrency) {
    out.push(
      (
        await run(transport, {
          name: 'pulls',
          purpose: `Listing open pull requests of ${repo}`,
          credential: 'repo',
          path: `${rp}/pulls?state=open&per_page=1`,
          hint: HINTS.pulls,
        })
      ).result,
    );
  }
  return out;
}
