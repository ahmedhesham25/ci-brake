# Configuration

The policy is one JSON file, by default `.github/ci-brake.json`. Its formal
definition is [`schema/config.v1.json`](../schema/config.v1.json); this page
explains what each field does and how the fields interact.

> **ci-brake never invents spending limits.** There are no default budgets,
> caps or thresholds. Every number in a policy is the owner's choice, and the
> validator rejects a required number that is missing or left as `null`.
> The numbers in the examples on this page and in
> [`examples/config`](../examples/config/) are illustrations, not
> recommendations and not GitHub's prices.

Contents:

- [How the file is validated](#how-the-file-is-validated)
- [Field reference](#field-reference)
- [Budget units: USD or minutes](#budget-units-usd-or-minutes)
- [Allowance, allocation and reserve](#allowance-allocation-and-reserve)
- [Early pause](#early-pause)
- [Billed spend: `maxBilledUsd`](#billed-spend-maxbilledusd)
- [Estimates and in-flight work](#estimates-and-in-flight-work)
- [Runaway guard](#runaway-guard)
- [Failure rules and ignore rules](#failure-rules-and-ignore-rules)
- [Default branch health](#default-branch-health)
- [Concurrency (ready-PR slots)](#concurrency-ready-pr-slots)
- [Decision lifetime and facts age](#decision-lifetime-and-facts-age)
- [Exceptions](#exceptions)
- [Worked examples](#worked-examples)

## How the file is validated

- **Strict.** Unknown keys are errors at every level, so the file carries no
  comments. Every error is reported in one pass as `path: problem`.
- **`null` is never a value.** A `null` (for example in a skeleton written by
  `ci-brake init`) is reported as a choice the owner still has to make.
- **Absent optional sections disable their rule.** `runaway`, `failures`,
  `health` and `concurrency` are optional. When one is absent its rule is not
  checked, and every report that the rule would apply to says so with a
  `rule.disabled` notice.
- **Warnings do not reject the file.** The only warning today is an
  allocation above the allowance (see
  [Allowance, allocation and reserve](#allowance-allocation-and-reserve)).
- **Where the file comes from matters.** A working-tree file can be edited by
  whoever runs the check, so a report built from one carries a
  `config.untrusted` notice. Only a policy read from the default branch
  (`--config-from default-branch`) is marked trusted. That mode needs the
  repository named explicitly, with `--repository owner/name` or
  `GITHUB_REPOSITORY`; it never falls back to the git `origin` remote, which
  the agent can change. The policy path must be relative, with no `.` or `..`
  segments and no backslashes. See
  [permissions.md](permissions.md#trusted-configuration).
- **`ci-brake validate` warns about example values.** A policy that still has
  an `example-…` owner, `approvedBy: "example-owner"` or an exception reason
  mentioning "Example" validates, but with a warning, so copied example
  numbers aren't mistaken for the owner's choices.

`ci-brake validate` checks a policy file against these rules.

## Field reference

"Required" means the validator rejects the file without it. "When" lists the
conditions under which a field is required or forbidden.

### `version`, `$schema`

| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `version` | `1` | yes | — | Policy format version. Only `1` exists. |
| `$schema` | string | no | — | Path or URL of the schema, for editors. Ignored by ci-brake. `ci-brake init` writes a path relative to the policy file. |

### `github`

| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `github.repository` | string `owner/name` | yes | — | Repository whose runs, pull requests and default branch are read. |
| `github.account.type` | `organization` \| `user` \| `enterprise` | yes | — | Account whose billing usage is read in billing mode. Organization is the supported path; the others are experimental (see [accounting.md](accounting.md#account-types)). |
| `github.account.login` | string | yes | — | Account login (no spaces or `/`). |
| `github.defaultBranch` | string | no | the repository's default branch, read from GitHub | Branch whose tip CI is the health signal. |

### `accounting`

| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `accounting.mode` | `billing` \| `estimated` | yes | — | `billing` reads GitHub's billing usage report. `estimated` rebuilds usage from this repository's workflow jobs. Estimated mode is chosen explicitly and is never used as a fallback. |
| `accounting.staleAfterHours` | number > 0 | yes | — | Usage whose newest reported day is older than this, while billable runs happen, is stale and pauses (`accounting.stale`). Also the window for "a billable run happened recently", which always reaches back at least to 00:00 UTC yesterday (see [accounting.md](accounting.md#freshness-accountingstaleafterhours-and-accountingstale)). |
| `accounting.availableFrom` | `YYYY-MM-DD` | no | — | First UTC day usage data can be trusted. A period that starts earlier is only partly covered and pauses unless an owner period cap applies (`accounting.incomplete`). A day after today pauses every spending intent (`accounting.unavailable`). |
| `accounting.repositories` | non-empty string array | no (billing mode only) | every repository of the account | Count only usage rows of these repositories (bare names, no owner) toward the budget. Billed spend is always account-wide. Forbidden in estimated mode. |
| `accounting.minutesSku` | string, e.g. `actions_linux` | **when** `budget.unit` is `minutes` | — | The single normalized compute SKU the minute budget covers. Forbidden in USD mode. |
| `accounting.estimated.prices` | object: key → number ≥ 0 | **when** estimated mode with `budget.unit: "usd"` | — | USD per minute, keyed by runner OS (`linux`, `windows`, `macos`) or by an exact runner label. Forbidden in billing mode. |

How usage is measured, and what each accounting reason code means, is in
[accounting.md](accounting.md).

### `budget`

All amounts are in `budget.unit` unless the name says USD.

| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `budget.unit` | `usd` \| `minutes` | yes | — | Unit of every budget amount. `ci-brake init` writes `usd`; `minutes` is an explicit choice (`init --unit minutes`). See [Budget units](#budget-units-usd-or-minutes). |
| `budget.allowance` | number ≥ 0 | yes | — | Included allowance per period. Used for the reported reserve; no rule pauses on it directly. |
| `budget.allocation` | number ≥ 0 | yes | — | The most automated work may consume per period (gross usage). Reaching it pauses (`budget.allocation_reached`). |
| `budget.earlyPause.amount` | number ≥ 0, ≤ `allocation` | when `earlyPause` is set | — | Usage that pauses before `beforeDay`. |
| `budget.earlyPause.beforeDay` | integer 2–28 | when `earlyPause` is set | — | Day of the month (UTC) from which the early pause no longer applies. |
| `budget.maxBilledUsd` | number ≥ 0 | **when** billing mode; forbidden in estimated mode | — | Largest allowed actual billed (net) Actions spend this period, in USD. `0` means any billed spend pauses. |
| `budget.pricePerMinute` | number > 0 | **when** `unit` is `usd`; forbidden in minutes mode | — | Converts minute estimates to USD. |
| `budget.requireInFlight` | boolean | no | `false` | When `true`, a spending intent without an in-flight estimate pauses (`estimate.in_flight_missing`). |

### `estimates`

| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `estimates.<intent>` | number ≥ 0 (minutes) | no | — | Owner-set minutes for each spending intent. A caller's estimate can raise it, never lower it. `estimates.cancel` is rejected: cancelling never spends. |

### `runaway`

| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `runaway.maxDaily` | number ≥ 0 | when `runaway` is set | — | Most usage allowed on today or on yesterday (UTC). |

### `failures`

| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `failures.windowHours` | number > 0 | when `failures` is set | — | Length of the sliding window. |
| `failures.maxInWindow` | integer ≥ 0 | when `failures` is set | — | Largest allowed number of failed runs in the window. |
| `failures.maxPerCommit` | integer ≥ 0 | when `failures` is set | — | Largest allowed number of failed runs on one commit in the window. |
| `failures.maxRerunsPerRun` | integer ≥ 0 | no | not checked | Largest allowed re-runs of one run (`run_attempt - 1`) in the window. |
| `failures.ignore[]` | array of ignore rules | no | — | See [ignore rules](#ignore-rules). |

### `health`

| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `health.workflows[]` | non-empty array | when `health` is set | — | Workflows whose runs on the default branch tip decide its health. |
| `health.workflows[].file` | string | yes | — | Workflow file as a basename (`ci.yml`) or a path. |
| `health.workflows[].event` | string | no | any event | Only runs for this event count, e.g. `push`. See [Default branch health](#default-branch-health). |

### `concurrency`

| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `concurrency.maxReadyPRs` | integer ≥ 0 | when `concurrency` is set | — | Largest allowed number of open, ready (non-draft) PRs that count as slots. |
| `concurrency.excludeBots` | boolean | no | `false` | Leave PRs whose author type is `Bot` out of the count. `ci-brake init` also writes `false`, and lists every default it chose. |
| `concurrency.excludeAuthors` | string array | no | — | Logins whose PRs do not count (case-insensitive). |
| `concurrency.onlyLabels` | non-empty string array | no | every PR counts | Only PRs carrying one of these labels count. |
| `concurrency.excludeLabels` | string array | no | — | PRs carrying one of these labels do not count. |

### `decision`

| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `decision.ttlSeconds` | integer 1–3600 | no | `300` | How long a decision stays valid after `decidedAt` (the report's `expiresAt`). |
| `decision.maxFactsAgeSeconds` | number ≥ 1 | no | `600` | Facts older than this at evaluation time pause (`facts.stale`). |

### `exceptions[]`

| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `id` | string, unique | yes | — | Shown in reports. |
| `approvedBy` | string | yes | — | Who approved it. |
| `approvedOn` | `YYYY-MM-DD` | yes | — | When it was approved. |
| `reason` | string | yes | — | Why it is needed. |
| `expires` | `YYYY-MM-DD` or zoned ISO timestamp | yes | — | Inclusive UTC end (see [expiry](#expiry)). |
| `intents` | non-empty array of intents | no | every intent | Intents it applies to. |
| `overrides` | non-empty array of overridable reason codes | one of `overrides` / `periodCap` | — | Codes it overrides. |
| `periodCap.period` | `YYYY-MM` | when `periodCap` is set | — | The period the cap authorizes. The whole exception, overrides included, applies only in this period. |
| `periodCap.amount` | number > 0 | when `periodCap` is set | — | Consumption authorized above the baseline, in the budget unit. |
| `periodCap.baseline` | number ≥ 0 | when `periodCap` is set | — | Observed usage that predates the cap and does not count against it. |

## Budget units: USD or minutes

`budget.unit` decides how usage is totalled and what every budget amount means.

| | `usd` (what `init` writes by default) | `minutes` (single-SKU, explicit) |
|---|---|---|
| What is summed | Gross USD of every counted compute row, across all compute SKUs | Minutes of rows whose SKU is `accounting.minutesSku` |
| Extra required fields | `budget.pricePerMinute`; in estimated mode, `accounting.estimated.prices` | `accounting.minutesSku` |
| When totals become unknown | A counted row has no USD amount, or (estimated mode) a job ran on a runner label with no price | Any counted row on another compute SKU has minutes |
| How estimates convert | minutes × `pricePerMinute` | used as minutes |

USD is the default: `ci-brake init` writes a USD budget for every account
type. Minutes mode is a choice the owner makes explicitly, with
`ci-brake init --unit minutes` (which writes `accounting.minutesSku:
"actions_linux"`) or by editing the policy. Use it only when all of the
budgeted work runs on one SKU (for example, only standard Linux runners). If another SKU shows minutes, the
total is reported as unknown and every spending intent pauses
(`accounting.unsupported`) rather than silently leaving those minutes out.

GitHub states the included allowance as a USD amount on every plan, so in
minutes mode the owner converts it to minutes when choosing
`budget.allowance`. `budget.maxBilledUsd` stays in USD in both units. See
[accounting.md](accounting.md#single-sku-minutes-mode).

## Allowance, allocation and reserve

- **Allowance** (`budget.allowance`): what the account's plan includes per
  period, in the budget unit. It is informational: no rule pauses on it.
- **Allocation** (`budget.allocation`): the share of the period that
  automated work may consume, as gross usage. When observed usage reaches it
  (`observed ≥ allocation`), every spending intent pauses with
  `budget.allocation_reached`. When the period is fully covered and the
  current estimate plus in-flight work is larger than what is left
  (`need > allocation − observed`), the intent pauses with
  `budget.estimate_exceeds_allocation`. An estimate that exactly uses up the
  remainder proceeds. This comparison is made on its own, also once the
  allocation is reached, so more usage never gives a looser decision.
- **Reserve**: `allowance − allocation`, floored at 0, shown in every report
  as `usage.reserve`. It is the headroom between the point where ci-brake
  pauses and the point where usage starts being billed. Usage keeps arriving
  after a pause (runs already in flight, two agents that both got proceed,
  reporting lag), and the reserve is what absorbs it. See
  [enforcement-model.md](enforcement-model.md#races-and-the-decision-ttl).

An allocation above the allowance is accepted with a warning, because
reaching it means billed usage. Whether that is acceptable is the owner's
decision; `budget.maxBilledUsd` bounds the actual billed amount separately.

In a partly covered period (see `accounting.availableFrom`), observed usage is
a lower bound: it can still trip `budget.allocation_reached`, but the
estimate is not compared with the allocation, because the remainder is
unknown. Without an owner period cap such a period pauses with
`accounting.incomplete`.

## Early pause

`budget.earlyPause` pauses with `budget.early_pause` when observed usage has
reached `amount` while the UTC day of the month is still before `beforeDay`.
From `beforeDay` on, only the allocation applies. It stops a period from
being spent in its first days. `amount` must not exceed the allocation, and
`beforeDay` is between 2 and 28 so it exists in every month.

## Billed spend: `maxBilledUsd`

In billing mode, `budget.maxBilledUsd` is required. It compares the period's
actual billed Actions spend in USD (the net amount of compute rows plus the
net amount of other Actions items such as storage, across the whole account,
never filtered by `accounting.repositories`) with the limit. Spend above the
limit pauses every spending intent with `budget.billed_limit`, which no
exception can override. `0` means any billed spend pauses.

If the net amounts are unknown, the intent pauses with
`accounting.unavailable`. In estimated mode billed spend cannot be seen at
all, so the field must be omitted and reports carry a `rule.unavailable`
notice instead.

## Estimates and in-flight work

Each check carries the minutes the action is expected to use.

- **The estimate used** is the larger of the caller's `--estimate` and the
  policy's `estimates.<intent>`. A caller can make a check stricter, never
  looser.
- **Missing and 0 are different.** With neither a caller estimate nor a
  configured one, a spending intent pauses with `estimate.missing`. An
  explicit `0` is an estimate. A supplied estimate that is negative or not a
  number also pauses with `estimate.missing`, even when the policy configures
  one: an invalid input is never silently replaced. The same goes for a PR
  count (`prsInFlight`) that is not a whole number ≥ 0. (The CLI rejects such
  numbers on the command line, exit 64; this matters for library callers.)
- **Agent hooks cannot pass an estimate**, so policies used with hooks need
  an `estimates` entry for every intent the hooks can produce.
- **In-flight work** (`--in-flight`) is minutes still expected from work
  already running. It is added to the estimate before comparing with what is
  left of the allocation or cap. When it is missing:
  - with `budget.requireInFlight: true`, the intent pauses
    (`estimate.in_flight_missing`);
  - otherwise it counts as 0, and if pull requests are open the report says
    so with an `estimate.in_flight_assumed_zero` notice.
- In USD mode, minutes convert at `budget.pricePerMinute`, one flat rate. In
  estimated mode, `accounting.estimated.prices` prices observed jobs; it is
  not used for estimates.

## Runaway guard

`runaway.maxDaily` pauses with `runaway.daily` when usage on today or on
yesterday (UTC) is strictly above the limit. Yesterday is included because
usage is reported with a lag. On the first day of a period, yesterday is the
last day of the previous period: its rows are read for this rule only and
never count toward the new period's allocation.

## Failure rules and ignore rules

`failures` counts completed runs in the repository created in the last
`windowHours` hours that concluded `failure`, `timed_out` or
`startup_failure`.

| Rule | Pauses with | When |
|---|---|---|
| Window | `failures.window` | counted failed runs > `maxInWindow` |
| Per commit | `failures.per_commit` | failed runs on one head commit > `maxPerCommit` (one finding per commit) |
| Re-runs | `failures.reruns` | some run in the window has `run_attempt − 1` > `maxRerunsPerRun` |

The listing reads at most 1,000 runs. If it is cut short, the counts are a
lower bound and the check pauses with `collect.truncated`.

### Ignore rules

Some workflows fail by design, for example a gate that fails on every draft
pull request. An ignore rule keeps such runs out of the failure counts. A
failed run is ignored only when **all** of these hold:

- the run's workflow matches `workflow` (a path such as
  `.github/workflows/ci.yml`, or a basename such as `ci.yml`);
- `event`, if set, equals the run's event;
- the run has **exactly one** failed job (latest attempt), named
  `onlyFailedJob`;
- if `annotationPrefix` is set: every failure annotation on that job, apart
  from the runner's generic "Process completed with exit code N" line, starts
  with the prefix, and there is at least one such annotation.

Anything else keeps counting: two failed jobs, a different error on the gate,
or job detail that could not be read. Reading annotations needs a GitHub App
token or the workflow `GITHUB_TOKEN`; with a fine-grained personal token the
detail is unreadable and ignore rules with `annotationPrefix` never apply (see
[permissions.md](permissions.md#check-run-annotations)).

Ignore rules are attributed and expiring, like exceptions: `id` (unique),
`approvedBy`, `approvedOn` (`YYYY-MM-DD`), `reason` and `expires` are all
required. Ignored runs are listed in the report with a `failures.ignored`
notice. An expired rule has no effect and produces an `ignore_rule.expired`
notice.

## Default branch health

`health.workflows` lists the workflows whose runs on the default branch tip
decide whether the tip is healthy. For each listed workflow, ci-brake reads
up to 20 of its runs for the tip commit:

| Workflow state | When |
|---|---|
| success | any run for the tip completed with conclusion `success` |
| in progress | otherwise, some run has not completed |
| failure | otherwise, some run completed (any other conclusion, including `cancelled`) |
| unvalidated | no run exists for the tip |
| unknown | the workflow is missing from the facts |

The overall state is the worst across workflows (unknown, then failure, then
unvalidated, then in progress) and maps to `main.unknown`, `main.failed`,
`main.unvalidated` or `main.in_progress`. Which intents each one stops is in
[decisions.md](decisions.md#applicability).

With `event` set, only runs triggered by that event count: a successful
`workflow_dispatch` run on the tip does not make an `event: "push"` workflow
green. Hand-written facts whose runs carry no `event` are counted as they are.
The collector reads the 20 newest runs of the workflow for the tip commit.

## Concurrency (ready-PR slots)

`concurrency` limits how many ready pull requests are in flight at once.
ci-brake counts open, non-draft PRs, then removes bot-authored ones (with
`excludeBots`), those by `excludeAuthors`, those without one of `onlyLabels`
(when set) and those with one of `excludeLabels`. Label and login matching is
case-insensitive.

The count used is the larger of the measured count and the caller's `--prs`.
When it is at or above `maxReadyPRs`, `start`, `open-pr` and `ready-pr` wait
with `concurrency.slots_full`. `merge` is not affected, because merging frees
a slot. The PR listing reads at most 1,000 open PRs; a cut-short listing
pauses with `collect.truncated`.

## Decision lifetime and facts age

- **`decision.ttlSeconds`** (default 300, at most 3600): every report has
  `expiresAt = decidedAt + ttlSeconds`. A consumer must not act on a decision
  after it. It bounds how old a decision can be; it is not a reservation.
- **`decision.maxFactsAgeSeconds`** (default 600): when a check evaluates
  facts that were collected earlier (`--facts`), facts older than this at
  evaluation time pause with `facts.stale`. Facts dated more than 60 seconds
  in the future are invalid (`facts.invalid`). An evaluation without an
  explicit time, such as a replay of saved facts, is dated at the facts' own
  collection time, so age never trips it.

## Exceptions

An exception is the owner's explicit, machine-readable decision to let work
continue past a rule. It never silently disables a rule it does not name.

### What an exception can do

- **`overrides`**: list reason codes that the exception overrides. Only codes
  marked overridable can be listed; the validator rejects the others (see the
  table in [decisions.md](decisions.md#reason-codes)). An overridden finding
  moves from `reasons` to the report's `overridden` list, with the
  exception's id. It stays visible but no longer affects the decision.
- **`periodCap`**: authorize consumption in one period. `used = observed −
  baseline` (floored at 0); when `used` reaches `amount` the intent pauses
  with `budget.cap_reached`, and when the estimate plus in-flight work is
  larger than what is left of the cap it pauses with
  `budget.estimate_exceeds_cap`. Neither code is overridable. In a partly
  covered period (see `accounting.availableFrom`) the cap stands in for the
  unknown month total, so the period is no longer `accounting.incomplete`. In
  a fully covered period the cap tightens the budget; the allocation still
  applies.
- **An exception with a `periodCap` applies only in that period.** Its
  overrides were approved together with the cap, so in any other period,
  before or after, neither the cap nor the overrides have any effect, even
  while the exception has not expired. The report lists it with status
  `out-of-period`. An exception without a `periodCap` applies in every period
  until it expires.
- **`intents`**: restrict the exception, including its cap, to some intents.
  For any other intent it is `not-applicable` and has no effect.

An exception must have `overrides`, `periodCap` or both. When an active
exception changes an outcome, the report carries an `exception.applied`
notice naming it and its approver. If two active exceptions name the same
code, the first in the file is credited.

### Rules the validator enforces

- `id` is unique; `approvedBy`, `approvedOn`, `reason` and `expires` are
  required.
- `overrides` contains only known, overridable reason codes.
- At most one `periodCap` per period across all exceptions.
- **The two allocation overrides go together.** An exception that lists
  `budget.allocation_reached` must also list
  `budget.estimate_exceeds_allocation`, and the reverse. Overriding only one
  of them would make the decision depend on usage the wrong way round: just
  below the allocation a large estimate pauses, just above it anything
  proceeds.
- **A cap above the allocation needs both allocation overrides.** If
  `periodCap.amount + periodCap.baseline` is above `budget.allocation`, the
  same exception must also list `budget.allocation_reached` **and**
  `budget.estimate_exceeds_allocation` in `overrides`. Otherwise the cap would
  appear to authorize consumption that the allocation rules still block, and
  the file is rejected with a message saying which codes are missing. Such an
  exception applies only in the cap's period (see above).

### Expiry

`expires` is either a UTC day, `YYYY-MM-DD`, which covers that whole day and
ends at the next 00:00 UTC, or an ISO timestamp with an explicit zone (`Z` or
`±hh:mm`), which ends exactly then. A timestamp without a zone is rejected, so
expiry never depends on the local clock. An expiry that ends before
`approvedOn` is a validation error. An expired exception has no effect;
the report lists it with status `expired` and an `exception.expired` notice.

### Why exceptions expire

An exception is a decision made for a situation: a partly covered month, a
known-broken workflow, a release that needs more minutes than usual. When the
situation ends, the exception should too. A required end date means a
temporary allowance cannot quietly become standing policy; continuing past
it takes a new, dated approval, and every report shows who approved what and
until when. ci-brake does not limit how far ahead `expires` can be; choosing
a short horizon is up to the owner.

## Worked examples

The numbers below are illustrations only. Replace every one of them.

### A personal account, budget in USD (estimated mode)

Adapted from [`examples/config/solo-usd.json`](../examples/config/solo-usd.json).

```json
{
  "$schema": "../../schema/config.v1.json",
  "version": 1,
  "github": {
    "repository": "example-owner/example-app",
    "account": { "type": "user", "login": "example-owner" }
  },
  "accounting": {
    "mode": "estimated",
    "staleAfterHours": 48,
    "estimated": { "prices": { "linux": 0.01, "windows": 0.02, "macos": 0.1 } }
  },
  "budget": {
    "unit": "usd",
    "allowance": 10,
    "allocation": 8,
    "earlyPause": { "amount": 6, "beforeDay": 15 },
    "pricePerMinute": 0.01
  },
  "estimates": {
    "start": 30, "open-pr": 15, "open-draft-pr": 5, "ready-pr": 15, "push": 10,
    "dispatch": 10, "rerun": 10, "merge": 10, "release": 30, "recover": 10
  },
  "runaway": { "maxDaily": 2 },
  "failures": { "windowHours": 24, "maxInWindow": 5, "maxPerCommit": 2, "maxRerunsPerRun": 1 },
  "health": { "workflows": [{ "file": "ci.yml", "event": "push" }] },
  "concurrency": { "maxReadyPRs": 2, "excludeBots": true }
}
```

What it does:

- Usage is rebuilt from this repository's jobs and priced with the owner's
  per-OS prices. There is no `maxBilledUsd`: estimated mode cannot see billed
  spend. Usage from other repositories of the same account is not seen (see
  [accounting.md](accounting.md#estimated-mode)).
- Automated work pauses once 8 (USD) of gross usage is observed this month,
  or once 6 is observed before the 15th. The reserve is 2.
- A check for `merge` needs at least 10 minutes × 0.01 = 0.10 left of the
  allocation.
- Health is decided by `ci.yml` on the default branch tip; at most 2
  non-bot ready PRs count as slots.

### An organization, budget in minutes (billing mode)

Adapted from [`examples/config/org-minutes.json`](../examples/config/org-minutes.json).
Minutes are the explicit single-SKU choice here (`init --unit minutes` starts
from this shape); a plain `ci-brake init` for an organization budgets in USD,
with `budget.pricePerMinute` and `budget.maxBilledUsd` to fill in.

```json
{
  "version": 1,
  "github": {
    "repository": "example-org/example-app",
    "account": { "type": "organization", "login": "example-org" },
    "defaultBranch": "main"
  },
  "accounting": {
    "mode": "billing",
    "availableFrom": "2027-01-12",
    "staleAfterHours": 48,
    "repositories": ["example-app"],
    "minutesSku": "actions_linux"
  },
  "budget": {
    "unit": "minutes",
    "allowance": 3000,
    "allocation": 2000,
    "earlyPause": { "amount": 1200, "beforeDay": 16 },
    "maxBilledUsd": 0,
    "requireInFlight": true
  },
  "estimates": {
    "start": 200, "open-pr": 100, "open-draft-pr": 20, "ready-pr": 100, "push": 40,
    "dispatch": 40, "rerun": 40, "merge": 60, "release": 150, "recover": 60
  },
  "runaway": { "maxDaily": 400 },
  "failures": {
    "windowHours": 24, "maxInWindow": 6, "maxPerCommit": 2, "maxRerunsPerRun": 1,
    "ignore": [
      {
        "id": "draft-ready-gate",
        "workflow": ".github/workflows/ci.yml",
        "event": "pull_request",
        "onlyFailedJob": "Ready gate",
        "annotationPrefix": "ready-gate:",
        "expires": "2027-02-28",
        "approvedBy": "example-owner",
        "approvedOn": "2027-01-05",
        "reason": "The ready gate fails by design on draft pull requests."
      }
    ]
  },
  "health": { "workflows": [{ "file": "ci.yml", "event": "push" }] },
  "concurrency": { "maxReadyPRs": 3, "excludeBots": true, "excludeLabels": ["no-ci"] },
  "decision": { "ttlSeconds": 300, "maxFactsAgeSeconds": 600 },
  "exceptions": [
    {
      "id": "january-partial-month-cap",
      "approvedBy": "example-owner",
      "approvedOn": "2027-01-12",
      "reason": "Billing usage starts on 12 January, so January has no complete total.",
      "expires": "2027-01-31",
      "intents": ["start", "open-pr", "ready-pr", "push", "merge"],
      "overrides": ["budget.early_pause"],
      "periodCap": { "period": "2027-01", "amount": 1500, "baseline": 200 }
    }
  ]
}
```

What it does:

- Billing usage for `example-org` is read; only rows for `example-app` count
  toward the minute budget, and only minutes on `actions_linux`. Minutes on
  any other SKU in `example-app` make the total unknown and pause.
- Any billed Actions spend anywhere in the organization pauses everything
  (`maxBilledUsd: 0`).
- Callers must pass `--in-flight`; without it every spending intent pauses.
- January is only covered from the 12th. For the five listed intents the
  owner cap applies: work may use 1,500 minutes above the 200 already
  observed, and the early pause is overridden. For `release`, `dispatch` and
  the other intents not listed, January pauses with `accounting.incomplete`.
  From 1 February the exception has expired and the normal allocation
  governs.
- 1,500 + 200 = 1,700 is below the 2,000 allocation, so the cap needs no
  allocation overrides.

### A cap above the allocation

To authorize a period that goes past the allocation, the exception must say
so explicitly:

```json
{
  "id": "release-month-2027-03",
  "approvedBy": "example-owner",
  "approvedOn": "2027-03-01",
  "reason": "Release month: allow up to 2,500 minutes of automated work.",
  "expires": "2027-03-31",
  "overrides": ["budget.allocation_reached", "budget.estimate_exceeds_allocation"],
  "periodCap": { "period": "2027-03", "amount": 2500, "baseline": 0 }
}
```

With a 2,000-minute allocation, leaving either override out is a validation
error. With both, the allocation findings show up under `overridden` and the
cap decides: work pauses when 2,500 minutes are used (`budget.cap_reached`).
`budget.maxBilledUsd` still applies and cannot be overridden.

### Letting a merge through a red default branch

When a known flaky workflow keeps the tip red and the owner wants merges to
continue for a day:

```json
{
  "id": "flaky-e2e-2027-03-04",
  "approvedBy": "example-owner",
  "approvedOn": "2027-03-04",
  "reason": "The e2e workflow is red on main because of a known outage; merges may continue today.",
  "expires": "2027-03-04T23:59:59Z",
  "intents": ["merge"],
  "overrides": ["main.failed"]
}
```

`main.unknown` cannot be overridden: if the state of the tip cannot be read,
nothing that the health rule applies to proceeds. For fixing a red default
branch, the `recover` intent is usually the better tool; see
[decisions.md](decisions.md#recover).
