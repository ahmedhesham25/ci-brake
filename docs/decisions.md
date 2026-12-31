# Decisions

ci-brake answers one question for one proposed action: may it proceed now?
This page describes the decision model, the intents, which rules apply to
which intent, and every reason code. The codes are defined in
[`src/codes.ts`](../src/codes.ts), and the tables below follow it.

## The decision model

Every check names an **intent** (the action about to happen) and returns one
of three decisions:

| Decision | Exit code | Meaning | What the caller does |
|---|---|---|---|
| `proceed` | 0 | No rule stops this action. | Go ahead before the report's `expiresAt`. |
| `wait` | 10 | A temporary condition that clears without anyone intervening (CI on the default branch is still running, all PR slots are taken). Nothing is broken. | Don't retry in a loop. Do other work, or check again later. |
| `pause` | 20 | A limit is reached, or ci-brake cannot establish that the action is safe. | Stop CI-spending work and report the reasons. The owner resumes it by fixing the cause or adding an exception. |

The CLI also uses exit 64 for a bad command line, 69 when `attribute`
cannot read GitHub, 70 for an internal error and 78 for an invalid or missing
policy; the agent hook adapter uses only 0 and 2. A caller treats every code
other than 0, and any exit code it does not recognise, as `pause`. See
[cli.md](cli.md#exit-codes).

How the decision is reached:

1. Every rule produces **findings**. Each finding has a reason code, and the
   code fixes its severity: `pause`, `wait` or `notice`.
2. Findings whose rule group does not apply to the intent are dropped (see
   [Applicability](#applicability)).
3. Active owner exceptions move the overridable codes they name to the
   report's `overridden` list. Those stay visible but do not count.
4. **The worst remaining finding wins**: any `pause` gives `pause`, otherwise
   any `wait` gives `wait`, otherwise `proceed`. Notices never change the
   decision.

The evaluation is pure: the same facts, policy, request and evaluation time
always give the same report. A report lists `reasons` (pause and wait
findings), `overridden`, `notices`, the status of each rule group
(`applied`, `not-applicable` or `disabled`), and the figures behind them
(usage, health, failures, concurrency, estimate, exceptions).

`evaluation.mode` says what kind of decision a report is: `live` (evaluated
at the current time), `replay` (evaluated at the facts' `collectedAt`, as
`ci-brake replay` and a library call without `now` do) or `demo`. Only a
`live` report answers "may I proceed now"; the example orchestrator clients
treat anything else as pause. When the facts are unusable, the report's
facts view has `status: "unusable"` for every intent, `cancel` included.

Caller inputs can only make a decision stricter. An estimate can raise the
policy's estimate but not lower it, and a PR count can raise the measured
count but not lower it.

## Intents

| Intent | Meaning |
|---|---|
| `start` | Begin new implementation work (a task, or a batch of tasks). |
| `open-pr` | Open a pull request ready for review. |
| `open-draft-pr` | Open a draft pull request. |
| `ready-pr` | Mark a draft pull request ready for review. |
| `push` | Push commits that trigger CI on an existing branch or PR. |
| `dispatch` | Manually dispatch a workflow. |
| `rerun` | Re-run failed jobs or runs. |
| `merge` | Merge a pull request. |
| `release` | Cut a release or deploy. |
| `recover` | Work whose purpose is restoring a failing default branch. See [`recover`](#recover). |
| `cancel` | Cancel runs. Reduces spend, so it is never blocked. |

Every intent except `cancel` is a *spending intent*.

## Applicability

Rules apply per intent. A rule group marked `—` is not checked for that
intent, and its findings are dropped.

| Rule group | `start` | `open-pr` | `open-draft-pr` | `ready-pr` | `push` | `dispatch` | `rerun` | `merge` | `release` | `recover` | `cancel` |
|---|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|
| `accounting` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — |
| `budget` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — |
| `runaway` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — |
| `failures` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — |
| `estimate` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — |
| `health` (red, unvalidated or unknown tip) | ✓ | ✓ | ✓ | ✓ | — | — | — | ✓ | ✓ | — | — |
| `health.in_progress` (running tip) | ✓ | ✓ | — | ✓ | — | — | — | ✓ | ✓ | — | — |
| `concurrency` | ✓ | ✓ | — | ✓ | — | — | — | — | — | — | — |

Notices have no rule group and appear for every intent (for `cancel`, see
below).

Reading the table:

- A red default branch stops new work and merges onto it, but not pushes,
  re-runs, dispatches or recovery: those are how a fix gets onto the branch
  and validated.
- A running default branch makes `merge`, `ready-pr`, `open-pr`, `start` and
  `release` wait, but not drafts or pushes.
- Full PR slots stop new ready PRs and new work, not `merge`, which frees a
  slot.
- Budget, accounting, failure and estimate rules apply to every spending
  intent.
- `cancel` is never blocked. Its report has no reasons and carries only the
  `intent.never_blocked` notice (and `config.untrusted` when it applies).

## Why decisions are action-aware

A guard that blocks every action when the default branch is red deadlocks the
fix. Restoring the branch needs a push, CI on that push, often a pull request
and a merge. If all of those were blocked, the only way out would be to turn
the guard off. The same holds for PR slots (blocking the merge that frees a
slot keeps the slots full) and for a spent budget (blocking a cancel keeps
the spending going).

So each rule applies only to the intents it should stop, and the
[`recover`](#recover) intent lets an authorized fix through a red tip. The
deadlock cases are pinned by tests: with a red tip, `start` pauses while
`recover` and `push` proceed; with full slots, `merge` proceeds while
`ready-pr` waits; with the budget spent, every spending intent pauses and
`cancel` proceeds.

## `recover`

`recover` is for work whose purpose is restoring a **known failing default
branch**: pushing the fix, opening and merging its pull request, re-running
the workflow. It is not a way past missing or unverifiable accounting.

- **What it skips:** the default-branch health rules (`main.failed`,
  `main.unvalidated`, `main.unknown`, `main.in_progress`) and the PR-slot
  rule (`concurrency.slots_full`). Its applicability is the same as
  `push`, `dispatch` and `rerun`. What it adds is the ability to merge or
  ready a PR through a red tip.
- **What still applies:** accounting integrity, budget, billed spend,
  runaway, failures and estimates. A broken branch that keeps failing can
  still trip `failures.window`; the owner can override that code with an
  exception limited to `intents: ["recover"]`.
- **What it never gets past:** the codes that mean ci-brake cannot see
  usage or repository state: `collect.failed` (a GitHub read failed, for
  example during an outage), `auth.insufficient`, `facts.stale` and
  `facts.invalid` (including a missing or unreadable facts file). They pause
  `recover` like every other spending intent, and they are not overridable:
  `ci-brake validate` rejects an exception that names one. The same holds
  for the other accounting codes and for `budget.cap_reached`,
  `budget.estimate_exceeds_cap` and `budget.billed_limit`. Recovery during
  an outage is the owner's to do directly, outside ci-brake; see
  [recovery.md](recovery.md#urgent-operations-the-owner-acts-directly).
- **Authorization is the owner's.** ci-brake cannot tell whether an action
  really is a fix. An orchestrator passes `--intent recover` only when the
  owner's process says so. With agent hooks the command is prefixed with
  `CI_BRAKE_INTENT=recover`, which turns `merge`, `push`, `ready-pr`,
  `open-pr`, `open-draft-pr`, `dispatch` and `rerun` into `recover` (not
  `release`). The hook then evaluates both the declared intent and `recover`,
  and uses the `recover` decision only when every reason blocking the
  declared intent is a default-branch reason (`main.failed`,
  `main.unvalidated`, `main.in_progress`). On a green branch, or when the
  block is budget, slots or failures, the prefix changes nothing. The prefix
  is a declaration that ci-brake records, not one it verifies; the deny
  message tells the agent to ask the user before adding it. `ci-brake check
  --intent recover` is not limited this way. See
  [enforcement-model.md](enforcement-model.md).
- **The alternative** is an exception that overrides `main.failed` or
  `main.unvalidated` for named intents until a set time. `main.unknown` cannot
  be overridden.
- **`cancel` needs no recovery.** It is never blocked, in any of the states
  above.

How recovery, outages and a broken hook installation are handled in
practice: [recovery.md](recovery.md).

## Unknown states fail closed

When ci-brake cannot establish a fact a rule needs, the spending intent
pauses. It never guesses a total or treats missing data as zero.

| Situation | Result |
|---|---|
| A GitHub read failed (network, rate limit, unexpected response, unsupported) | `collect.failed` for every spending intent, whichever section failed |
| The credential cannot read a section (401, 403) | `auth.insufficient` for every spending intent |
| No usage in the facts and no error explains why | `accounting.unavailable` |
| `accounting.availableFrom` is after today, so no usage is trusted yet | `accounting.unavailable` |
| Billed spend unknown (no net amounts) in billing mode | `accounting.unavailable` |
| A listing stopped at an API limit (runs, PRs, jobs) | `collect.truncated`: the count is only a lower bound |
| Usage is not recent although billable runs happened | `accounting.stale` |
| Billable runs on days with no reported usage, or days that could not be checked | `accounting.missing_days` |
| The period is only partly covered and no owner cap applies | `accounting.incomplete` |
| Usage cannot be totalled in the configured unit | `accounting.unsupported` |
| Usage rows that cannot be true (negative, net above gross, outside the period) | `accounting.contradictory` |
| The default branch state could not be read | `main.unknown` |
| Facts older than `maxFactsAgeSeconds` | `facts.stale` |
| Facts that are malformed, for another repository, account, period, mode, failure window or branch, with a recent-run window shorter than the policy needs, estimated with other prices than the policy's (or not recording them), or that lack a section without an error | `facts.invalid` |
| No estimate supplied or configured | `estimate.missing`. An explicit `0` is an estimate and does not pause. |
| A supplied estimate or PR count that is negative, not finite or (for the PR count) not a whole number | `estimate.missing` (in-flight: `estimate.in_flight_missing`), even when the policy configures an estimate |
| `requireInFlight` and no in-flight estimate | `estimate.in_flight_missing` |

Two more properties follow from this:

- **A lower bound can trip a limit but never clear one.** In a partly covered
  period, or with a truncated listing, observed usage can reach the
  allocation or the runaway limit, but a low observed value is never taken as
  proof that there is room left.
- **An unknown intent is a programming error.** The library's `evaluate`
  throws a `TypeError` for an intent outside the list above rather than
  return a report: no rule applies to an unknown intent, so the report could
  only say `proceed`. The CLI rejects one with exit 64.
- **The CLI and hooks treat their own failures as pause.** An unreadable or
  invalid policy (exit 78), a bad command line (exit 64), an unreadable facts
  file, a timeout or an internal error is not a `proceed`. See
  [integrations.md](integrations.md) for what agent hooks do when ci-brake
  itself cannot run.

## Reason codes

Reason codes are stable API: a code is never renamed and its severity never
changes within a major version. A caller acts on `decision` and `severity`;
codes say why.

"Overridable" means an owner exception may list the code in `overrides`.

### Pause and wait codes

| Code | Severity | Group | Overridable | Summary | What clears it |
|---|---|---|---|---|---|
| `budget.allocation_reached` | pause | budget | yes | Usage this period has reached the engineering allocation. | The next period (UTC month), a higher allocation, or an exception. An exception overrides it only together with `budget.estimate_exceeds_allocation`; to allow consumption past the allocation, pair the overrides with a period cap. |
| `budget.early_pause` | pause | budget | yes | Usage reached the early-pause amount before the configured day. | Reaching `beforeDay`, or an exception. |
| `budget.estimate_exceeds_allocation` | pause | budget | yes | The estimate plus in-flight work exceeds what is left of the allocation. | A smaller action or less in-flight work, the next period, or an exception (together with `budget.allocation_reached`). Also reported once the allocation is reached. |
| `budget.cap_reached` | pause | budget | no | The owner's period cap is used up. | The owner raises the cap or ends it; the next period. |
| `budget.estimate_exceeds_cap` | pause | budget | no | The estimate plus in-flight work exceeds what is left of the owner's period cap. | A smaller action, or the owner raises the cap. |
| `budget.billed_limit` | pause | budget | no | Actual billed Actions spend exceeded the configured limit. | The next period, or the owner raises `maxBilledUsd`. |
| `runaway.daily` | pause | runaway | yes | Usage today or yesterday is above the daily runaway limit. | Two UTC day boundaries (the day leaves "today" and then "yesterday"), or an exception. |
| `failures.window` | pause | failures | yes | More failed runs in the window than allowed. | Failures age out of the window, an ignore rule for failures that are expected, or an exception. |
| `failures.per_commit` | pause | failures | yes | More failed runs on one commit than allowed. | As above. |
| `failures.reruns` | pause | failures | yes | A run was re-run more often than allowed. | The run ages out of the window, or an exception. |
| `main.failed` | pause | health | yes | CI on the default branch tip did not succeed. | A successful run of every listed workflow on the tip; `recover` for the fix itself; or an exception. |
| `main.unvalidated` | pause | health | yes | No CI run validates the default branch tip. | A run for the tip (for example a push or a dispatch), or an exception. |
| `main.unknown` | pause | health | no | The default branch CI state could not be read. | Fix the cause: a wrong workflow file name, missing permissions, or an unreadable branch. |
| `main.in_progress` | wait | health | yes | CI on the default branch tip is still running. | CI on the tip finishes. |
| `concurrency.slots_full` | wait | concurrency | yes | All ready-PR slots are taken. | A counted PR merges, closes, or goes back to draft; or an exception. |
| `accounting.incomplete` | pause | accounting | no | Usage data does not cover the whole period and no owner cap applies. | An owner period cap for the period, or the next period. |
| `accounting.missing_days` | pause | accounting | no | Billable runs ran on days with no reported usage. | GitHub reports usage for those days, or the days are checked and show no billable runs. |
| `accounting.unavailable` | pause | accounting | no | Usage could not be read. | Usage, including net amounts in billing mode, becomes readable. |
| `accounting.stale` | pause | accounting | no | No recent compute usage is reported although billable runs happened. | GitHub reports newer usage. |
| `accounting.unsupported` | pause | accounting | no | The usage cannot be totalled in the configured unit. | Fix the policy: a price for each runner label, the right `minutesSku` or unit, or no repository filter when rows carry no repository. |
| `accounting.contradictory` | pause | accounting | no | The usage data is internally inconsistent. | Correct data on collection (or a facts file regenerated by `ci-brake facts`). |
| `collect.failed` | pause | accounting | no | A GitHub read the decision needs failed. | A successful read: retry after a rate limit or network failure. `ci-brake doctor` shows which read fails. |
| `collect.truncated` | pause | accounting | no | A GitHub listing hit an API limit, so a count is only a lower bound. | A listing that fits: fewer runs in the failure window (a shorter window), fewer open PRs, or billing mode instead of estimated mode for busy repositories. |
| `auth.insufficient` | pause | accounting | no | The credential cannot read data the decision needs. | A token with the missing permission. See [permissions.md](permissions.md). |
| `facts.stale` | pause | accounting | no | The facts are older than the configured maximum age. | Fresh facts (`ci-brake facts --out …`). |
| `facts.invalid` | pause | accounting | no | The facts are malformed or lack a section the decision needs. | Facts collected with the current policy. |
| `estimate.missing` | pause | estimate | no | A spending action needs an estimate and none was supplied or configured. | `--estimate`, or `estimates.<intent>` in the policy. |
| `estimate.in_flight_missing` | pause | estimate | no | The policy requires an in-flight estimate and none was supplied. | `--in-flight`. |

### Notices

Notices never change the decision. They say what was not checked, what was
assumed, or what an exception did.

| Code | Summary | When |
|---|---|---|
| `rule.disabled` | A rule is not configured, so it was not checked. | `runaway`, `failures`, `health` or `concurrency` is absent and the group applies to the intent. |
| `rule.unavailable` | A rule cannot be checked in this accounting mode. | Estimated mode: the billed-spend limit cannot be checked. |
| `exception.applied` | An owner exception changed the outcome of named rules. | An active exception overrode a code or supplied the period cap. |
| `exception.expired` | An owner exception has expired and has no effect. | Its `expires` has passed. |
| `failures.ignored` | Failed runs matched an ignore rule and were not counted. | At least one run was ignored. |
| `ignore_rule.expired` | A failure ignore rule has expired and has no effect. | Its `expires` has passed. |
| `accounting.estimated` | Usage is estimated from workflow jobs, not read from billing. | Estimated mode. |
| `accounting.experimental` | Billing usage for this account type is not yet verified end to end; organization billing is the supported path. | Billing mode with a `user` or `enterprise` account. |
| `accounting.no_usage_yet` | No compute usage is reported yet and nothing billable ran recently. | Billing mode, early in a quiet period. |
| `estimate.in_flight_assumed_zero` | No in-flight estimate was supplied; in-flight work was counted as zero. | No `--in-flight`, `requireInFlight` off, and PRs (drafts included) are open. |
| `config.untrusted` | The configuration was read from the working tree, which the caller can edit. | The policy was not read with `--config-from default-branch`. |
| `intent.never_blocked` | This intent reduces spend and is never blocked. | `cancel`. |

## Hook refusal codes

When an agent hook (`ci-brake hook claude-code|codex`) cannot give a policy
decision for a CI command, it denies the command with one of these codes.
They are not reason codes: no report carries them, and an exception cannot
override them. Each one is a pause: the command is denied (exit 2), never
let through. A hook also denies with the reason code `facts.invalid` when a
`--facts` file is unusable.

The code appears in the same place in every refusal: the first line of the
deny reason, which is also what the hook writes to stderr, reads
`ci-brake PAUSE (<intent>): <code> — <detail>` (`unknown` when no intent is
known yet). The hook output has no other fields; see
[integrations.md](integrations.md#agent-hooks) for the wire format. Like
reason codes, these are stable API, never renamed within a major version,
and exported by the library as `HOOK_CODES`.

| Code | Meaning | What clears it |
|---|---|---|
| `hook.usage` | The hook command is wrong: an unknown agent name or a bad adapter flag. | Fix the hook command in the agent settings. `ci-brake doctor` runs each configured hook command. |
| `hook.input_invalid` | The hook payload could not be read: not a JSON object, larger than 1 MiB, no tool name, or a shell tool call without a readable `command`. | Use an agent version from the support matrix; `ci-brake doctor` runs a deny self-test. |
| `hook.timeout` | No decision was reached within `--timeout-ms` (default 20000). | Check that GitHub is reachable and the token works (`ci-brake doctor`). Raise `--timeout-ms`, keeping it below the agent's hook timeout, or evaluate a facts file (`--facts`). |
| `hook.error` | ci-brake failed while deciding: a GitHub, network or subprocess error, an unexpected internal error (shown by name only), or no decision produced. | Retry once the cause is fixed. `ci-brake doctor` shows which GitHub read fails; to see an unexpected error, run the hook by hand, with the payload on stdin and `CI_BRAKE_DEBUG=1`; never set it in agent settings, because the stderr of a hook goes to the model. |
| `classify.uncertain` | The command could not be read reliably (unbalanced quotes, deep nesting, a `gh` or `git` subcommand or API endpoint held in a variable or substitution) and may call GitHub. | Rewrite it as plain commands with literal `gh` and `git` subcommands so ci-brake can check it. |
| `config.invalid` | The policy is missing, unreadable or invalid; with `--config-from default-branch`, also no repository to read it from. The same code as the CLI's `--json` error. | The owner fixes the policy (`ci-brake validate` lists each error), or passes `--repository` or sets `GITHUB_REPOSITORY`. |

## Related

- [configuration.md](configuration.md): the fields behind each rule.
- [accounting.md](accounting.md): how usage, freshness and coverage are
  measured.
- [enforcement-model.md](enforcement-model.md): what a decision can and
  cannot enforce.
