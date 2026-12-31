# CI Brake

**Keep coding agents from burning through your CI budget.**

CI Brake (`ci-brake`) is an open-source CLI for GitHub Actions. Before an
agent opens a pull request, pushes, merges, re-runs a workflow or starts a
new task, it answers one question: should this work begin now? It combines
observed usage, the projected cost of the action, the health of the default
branch, failure and re-run loops, and pull-request concurrency into a
deterministic decision (**proceed**, **wait** or **pause**) with stable
reason codes and an expiry time.

## Why

Coding agents start CI work quickly and in parallel, and they don't see the
bill. A stuck agent can re-run a failing workflow all afternoon; several
agents can each open a pull request against a red default branch.

GitHub's budgets and spending limits act on spend that has already been
recorded: they alert you at thresholds and, if you choose, stop further
usage once the limit is reached. They are the backstop, and you should keep
them. They don't account for work that is already running or about to
start, a failing default branch, a loop of failures and re-runs, or how many
pull requests are in flight, and they don't give an agent a yes or no before
it triggers more CI.

CI Brake gives that yes or no **before** the spending starts:

- `proceed`: no rule stops this action. Go ahead before the decision expires.
- `wait`: a temporary condition, such as default-branch CI still running or
  every pull-request slot taken. Do other work and check later.
- `pause`: a limit is reached, or CI Brake cannot establish that the action
  is safe. Stop and report to a human.

It runs where your agents run, reads GitHub and changes nothing there.
Node.js 22 or later, no runtime dependencies, Apache-2.0.

## See it

![Terminal recording: ci-brake check returns PROCEED (exit 0) for opening a pull request within budget; returns PAUSE (exit 20) with budget.estimate_exceeds_allocation for a job whose estimate does not fit what is left; then the Claude Code hook refuses gh pr ready 42 while main is red (main.failed, exit 2, permissionDecision deny)](assets/demo.gif)

The recording uses synthetic facts and a USD policy
([scripts/demo](scripts/demo/README.md)). You can run similar synthetic
scenarios yourself, offline and without a token, with
`npx ci-brake demo normal` and `npx ci-brake demo budget` (excerpts):

```text
$ ci-brake check --intent open-pr --estimate 50 --in-flight 0
PROCEED  open-pr
  DEMO: not a live decision
  decided 2027-03-21T12:00:00.000Z
  valid until 2027-03-21T12:05:00.000Z

This action: 50 min estimated (given 50 min, policy 50 min); in flight 0 min

Usage (minutes, billing, period 2027-03):
  used 1,000 min of 2,000 min allocation; 1,000 min left
…
(exit 0)
```

```text
$ ci-brake check --intent start --estimate 1200 --in-flight 100
PAUSE  start
  DEMO: not a live decision
  decided 2027-03-21T12:00:00.000Z
  valid until 2027-03-21T12:05:00.000Z

Blocking (1):
  budget.estimate_exceeds_allocation — The estimate plus in-flight work exceeds
  what is left of the allocation.
    This action needs 1,300 min but 1,000 min of the allocation is left.
    To clear: Split the work into smaller steps, wait for in-flight work to
    finish, or the owner raises the allocation.
…
(exit 20)
```

`npx ci-brake demo all` runs every scenario: full PR slots, a failing
default branch, recovery, stale accounting, an expired exception and the
agent hook. With `--json`, a decision is a machine-readable report
([docs/cli.md](docs/cli.md#json-output)).

## Quick start

```sh
npm install --save-dev ci-brake
npx ci-brake init        # writes .github/ci-brake.json with a USD budget
npx ci-brake validate    # lists every value you still have to choose
npx ci-brake doctor      # tokens, GitHub permissions, hook installation
npx ci-brake check --intent start --estimate 30
```

`init` detects the repository, the default branch and, with a token, the
account type. The budget is in **USD** for every account type. To budget in
minutes of a single compute SKU instead, choose it explicitly with
`npx ci-brake init --unit minutes`.

`init` leaves **every owner number empty**: allowance, allocation,
billed-spend limit, prices, estimates and limits. CI Brake sets no spending
limits for you. `validate` lists what is missing, and `check` refuses to
decide (exit 78, treated as pause) until the policy is complete. Estimates
are in minutes (the `30` above is an illustration); in USD mode they are
converted at your `budget.pricePerMinute`.

`check` reads GitHub with a token from `CI_BRAKE_TOKEN`, `GH_TOKEN`,
`GITHUB_TOKEN` or `gh auth token`. Every policy field is described in
[docs/configuration.md](docs/configuration.md); labelled example policies
are in [examples/config](examples/config/).

## What it checks

- **Budget**: usage this billing period against your allocation, the
  action's estimate plus work already in flight, an early-pause threshold, an
  owner-approved period cap and, in billing mode, actual billed spend.
- **Runaway usage**: a daily limit for today and yesterday.
- **Failure loops**: failed runs in a window, failures per commit and
  re-runs of one run.
- **Default-branch health**: a red, unvalidated, unknown or still-running
  tip.
- **Concurrency**: a cap on ready pull requests, and so on full CI runs.
- **Accounting integrity**: missing, stale, truncated, incomplete or
  contradictory data pauses rather than proceeds.
- **Owner exceptions**: expiring, attributed overrides for named reason
  codes.

Rules apply per intent. A red default branch stops new work but not the push
that fixes it, and no rule ever refuses cancelling runs
([docs/decisions.md](docs/decisions.md#applicability)).

## Integrations

**Claude Code and Codex CLI.** `ci-brake hook claude-code` and
`ci-brake hook codex` run as `PreToolUse` hooks on the agent's shell tool.
While the decision is `wait` or `pause` they deny recognised CI-spending
commands (`gh pr create`, `gh pr merge`, `git push`, `gh workflow run`,
`gh run rerun`, the same actions through `gh api` or `curl`, and more).
Other commands pass straight through without loading the policy or calling
GitHub. The hooks never grant permission. Ready-made settings are in
[examples/claude-code](examples/claude-code/README.md) and
[examples/codex](examples/codex/README.md), and
[examples/agents-md.md](examples/agents-md.md) is matching guidance for
`AGENTS.md` or `CLAUDE.md`.

**Custom orchestrators and scripts.** Call `ci-brake check --json`
immediately before each CI-spending step and obey the exit code:

| Exit | Decision | What the caller does |
|---|---|---|
| 0 | `proceed` | Go ahead before `expiresAt`. |
| 10 | `wait` | Don't retry in a loop; do other work and check later. |
| 20 | `pause` | Stop CI-spending work and report the reasons. |
| anything else | | Treat as pause: a bad command line, an invalid policy, an internal error. |

Examples in shell, Node and Python are in
[examples/orchestrator](examples/orchestrator/), and a GitHub Actions gate
recipe (not a published Action) is in
[docs/integrations.md](docs/integrations.md#github-actions-recipe).

## Configuration and accounting

- **USD by default.** Budget amounts are in USD, and minute estimates convert
  at `budget.pricePerMinute`.
- **Minutes on one SKU**, chosen explicitly with `init --unit minutes`: the
  budget counts minutes of a single compute SKU (`accounting.minutesSku`,
  for example `actions_linux`).
- **Billing mode** reads GitHub's billing usage API. It is the verified path
  for organizations, and the only mode that can check billed spend.
- **Estimated mode** rebuilds usage from one repository's workflow jobs with
  prices you supply. It is the documented path for personal accounts.
- **Credential separation.** Keep the billing-capable token in a trusted
  process that runs `ci-brake facts --out <file>` on a schedule, and let
  agents run `ci-brake check --facts <file>` with no token. Don't give
  organization-owner or admin credentials to agents
  ([docs/permissions.md](docs/permissions.md)).

How usage is read, and when CI Brake refuses to trust it:
[docs/accounting.md](docs/accounting.md).

## Supported environments

CI Brake works with GitHub Actions on GitHub.com and needs Node.js 22 or
later. Organization billing usage is the supported, verified accounting
path; personal accounts use estimated mode; user and enterprise billing
usage are experimental. The Claude Code and Codex CLI hooks are supported.
Linux is tested; macOS and Windows are expected to work but are not tested.
GitHub Enterprise Server is out of scope. Tokens, agent versions and the
details: [docs/support-matrix.md](docs/support-matrix.md).

## Limitations and security model

CI Brake is **advisory, not a security boundary**. Keep three layers apart:

| Layer | What it does | What it does not do |
|---|---|---|
| **Advisory check** (`ci-brake check`) | Gives cooperative callers a consistent decision with reasons. | Force anyone to obey it. |
| **Agent hooks** | Deny recognised CI-spending shell commands inside the agent. | Stop commands hidden behind scripts or aliases, non-shell tools, other ways of calling GitHub, or an agent that can edit its hook settings or the installed ci-brake. Hooks can be bypassed. |
| **GitHub-side enforcement**: budgets and spending limits, branch protection and rulesets, required checks | Holds however an action is attempted. | It is not part of CI Brake; you configure it in GitHub. |

Before relying on it, know these limits too:

- **No reservations in v0.1.** A `proceed` sets nothing aside, so two agents
  can both take the last of the room. Keep a reserve below your allowance and
  cap concurrency ([races and the TTL](docs/enforcement-model.md#races-and-the-decision-ttl)).
- **GitHub reports usage with a delay**, so observed usage trails reality.
- **When accounting cannot be verified, every spending action pauses.** A
  failed GitHub read, a credential that cannot read usage, or stale or
  invalid facts pause every spending intent, `recover` included, and no
  exception overrides them. Cancelling runs stays available. A human owner
  who must act during an outage does so directly, outside the advisory
  guard: see [docs/recovery.md](docs/recovery.md).
- **The documented hook setup fails closed.** If the hook itself breaks,
  the agent refuses every shell command until a human repairs or removes the
  hook: see [a broken hook installation](docs/recovery.md#a-broken-hook-installation).

[docs/enforcement-model.md](docs/enforcement-model.md) lists the known
bypasses and a stronger setup.

## Library

The package exports the pipeline the CLI uses, as ES modules with type
definitions. This evaluates one intent from a facts file and treats any
failure to load the policy or the facts as a pause:

```ts
import { ConfigError, EXIT, FactsError, decide, obtainConfig, obtainFacts, worst, type Intent } from 'ci-brake';

export async function gate(intent: Intent, estimateMinutes: number, factsPath: string): Promise<number> {
  try {
    const { config, source } = await obtainConfig({ cwd: process.cwd() });
    const { facts, sha256 } = await obtainFacts({ config, factsPath });
    const report = worst(
      decide({
        config,
        configSource: source,
        facts,
        factsSha256: sha256,
        requests: [{ intent, estimateMinutes, inFlightMinutes: 0 }],
        now: new Date(), // without `now`, facts are evaluated at their collectedAt and never go stale
      }),
    );
    for (const r of report.reasons) console.error(`${r.code}: ${r.message}`);
    return report.exitCode; // 0 proceed, 10 wait, 20 pause
  } catch (err) {
    if (err instanceof ConfigError || err instanceof FactsError) return EXIT.pause;
    throw err;
  }
}
```

`evaluate({ config, facts, request, now })` is the pure step underneath.
The exported names are pinned by a test and stable within a major version;
the JSON formats are in [schema/](schema/).

## Documentation

- [Documentation index](docs/README.md)
- [CLI reference](docs/cli.md); [decisions and reason codes](docs/decisions.md)
- [Configuration](docs/configuration.md); [accounting](docs/accounting.md)
- [Integrations](docs/integrations.md); [permissions](docs/permissions.md)
- [Enforcement model](docs/enforcement-model.md); [recovery, outages and broken hooks](docs/recovery.md)
- [Support matrix](docs/support-matrix.md)
- [Contributing](CONTRIBUTING.md), [security policy](SECURITY.md),
  [changelog](CHANGELOG.md)

## Origin

CI Brake started as the CI budget guard for the coding agents that build
[SourceFrame](https://sourceframe.app). It is licensed under
[Apache-2.0](LICENSE).
