# CLI reference

```
ci-brake <command> [options]
ci-brake --help | -h | help [command]
ci-brake --version | -V
```

This page lists every command, flag, default and exit code. `ci-brake --help`
and `ci-brake <command> --help` print the same information in short form.
What the decisions and reason codes mean is in [decisions.md](decisions.md);
the policy fields are in [configuration.md](configuration.md).

Contents:

- [Exit codes](#exit-codes)
- [Argument rules](#argument-rules)
- [Numeric flags: missing is not 0](#numeric-flags-missing-is-not-0)
- [Policy flags](#policy-flags), shared by most commands
- Commands: [`check`](#check), [`status`](#status), [`replay`](#replay),
  [`facts`](#facts), [`init`](#init), [`validate`](#validate),
  [`doctor`](#doctor), [`attribute`](#attribute), [`demo`](#demo),
  [`hook`](#hook)
- [JSON output](#json-output)
- [Errors](#errors)
- [Environment variables](#environment-variables)
- [Output and credentials](#output-and-credentials)

## Exit codes

| Code | Meaning | Used by |
|---|---|---|
| 0 | `proceed`, or the command succeeded | every command |
| 10 | `wait` | `check`, `replay`, `demo` |
| 20 | `pause` | `check`, `replay`, `demo` |
| 2 | deny | `hook` only (and the `hook` demo scenario) |
| 64 | bad command line: unknown command or flag, malformed value, `--help` combined with other arguments | every command except `hook` |
| 69 | GitHub could not be read | `attribute` only |
| 70 | internal error; also `facts` when it cannot write its file (or would write invalid facts or a credential), JSON output withheld because it would contain a credential, and `demo` when a scenario misses its expected outcome | every command except `hook` |
| 78 | invalid or missing policy; for `doctor`, any check at error level | every command that loads a policy |

A caller that gates work on ci-brake **treats every code other than 0 as "do
not proceed"**, and any code it does not recognise as `pause`. `hook` only
ever exits 0 (no opinion) or 2 (deny), because those are the codes the
agents' hook protocols define.

## Argument rules

- Flags are spelled out in full; there are no abbreviations. `--flag value`
  and `--flag=value` are equivalent. The only one-letter aliases are `-h`
  (`--help`, every command) and `-o` (`--out`, `facts`).
- An unknown flag, a flag given twice, a value on a boolean flag
  (`--json=1`) or a missing value on a string flag is a usage error (exit
  64). `--intent` is the only flag that may be repeated.
- `--` ends the options; everything after it is a positional argument.
- Flag and command names are looked up as the program's own names only:
  `--constructor`, `--toString`, `help __proto__` and the like are usage
  errors.
- `--help` (or `-h`) alone prints the command's help and exits 0. Combined
  with any other argument it is a usage error (64), so it can never turn a
  decision command into an exit 0. `ci-brake hook --help` denies (exit 2),
  as any bad hook command line does; use `ci-brake help hook`.
- Only `replay` (one facts file) and `demo` (one scenario name) take
  positional arguments. Every other command refuses them.
- `hook` parses its own, smaller set of flags; see [`hook`](#hook).

## Numeric flags: missing is not 0

`--estimate`, `--in-flight` and `--hours` take a non-negative decimal (`12`,
`0`, `2.5`, `.5`); `--prs` takes a whole number. Anything else, such as `-1`,
`1e3`, `0x10` or `abc`, is a usage error (exit 64).

There is one deliberate leniency. An empty or blank value, or, in the
space-separated form only, a next token that looks like a flag, means **not
supplied**, never 0. An inline value (`--estimate=…`) is what the caller
wrote, so it must be a number:

| Command line | Result |
|---|---|
| `--estimate 0` | an estimate of 0 minutes |
| `--estimate ""`, `--estimate=` | not supplied |
| `--estimate --in-flight 0` | `--estimate` not supplied; `--in-flight` is 0 |
| `--estimate` at the end of the line | not supplied |
| `--estimate -1`, `--estimate=-x`, `--estimate=--prs` | exit 64 |
| `--estimate --` | exit 64 |

This keeps `--estimate "$EST"` with `EST` unset from becoming a free pass.
Without a supplied estimate, the policy's `estimates.<intent>` is used; with
neither, the intent pauses with `estimate.missing`. An explicit `0` is an
estimate, and the larger of it and the policy's estimate is used. A missing
`--in-flight` counts as 0 unless `budget.requireInFlight` is set, in which
case the intent pauses with `estimate.in_flight_missing`. See
[configuration.md](configuration.md#estimates-and-in-flight-work).

## Policy flags

Every command that reads the policy (`check`, `status`, `replay`, `facts`,
`validate`, `doctor`, `attribute`) takes these:

| Flag | Default | Effect |
|---|---|---|
| `--config <path>` | `.github/ci-brake.json` at the repository root | The policy file. A relative path resolves against the current directory. With `--config-from default-branch` it is the path inside the repository instead. |
| `--config-from default-branch` | off: read the working tree | Read the policy from the tip of the default branch on GitHub, pinned to the commit it resolved. `default-branch` is the only accepted value. Needs a repository token unless the repository is public. Reports built from it have `config.trusted: true`; see [permissions.md](permissions.md#trusted-configuration). |
| `--repository owner/name` | `GITHUB_REPOSITORY` | Which repository `--config-from` reads. Allowed only together with `--config-from default-branch`. The `origin` remote is never used: without `--repository` or `GITHUB_REPOSITORY` the command exits 78. |

With `--config-from default-branch`, `--config` must be a plain
repository-relative path: an absolute path, a backslash, or an empty, `.` or
`..` segment is a configuration error (78).

The repository root is what `git rev-parse --show-toplevel` reports for the
current directory, or the current directory itself outside a git checkout.

A policy read from the working tree adds a `config.untrusted` notice to every
report. The notice does not change the decision.

## `check`

```
ci-brake check --intent <intent> [--intent <intent> ...] [options]
```

Decides now. Facts come from GitHub, read with your token, or from a facts
file written by [`facts`](#facts).

| Flag | Default | Effect |
|---|---|---|
| `--intent <intent>` | required | One of `start`, `open-pr`, `open-draft-pr`, `ready-pr`, `push`, `dispatch`, `rerun`, `merge`, `release`, `recover`, `cancel` ([intents](decisions.md#intents)). Repeat it to decide several intents over the same facts; duplicates are dropped. The most restrictive decision is the result. |
| `--estimate <minutes>` | not supplied | Minutes this action is expected to use. It can raise the policy's estimate, never lower it. |
| `--in-flight <minutes>` | not supplied | Minutes still expected from work already running. |
| `--prs <n>` | not supplied | Ready PRs the caller knows of. It can raise the measured count, never lower it. |
| `--facts <file>` | read GitHub | Evaluate this facts file instead of reading GitHub; no token is needed for the facts. A relative path resolves against the current directory. Facts older than `decision.maxFactsAgeSeconds` (default 600) pause with `facts.stale`. Only a regular file of at most 64 MiB is read; anything else (a FIFO, a device, a directory, a larger file) is `facts.invalid` at once, without blocking. |
| policy flags | | See [Policy flags](#policy-flags). |
| `--json` | off | Print only JSON on stdout: one [Report](#a-report) for one intent, the [envelope](#several-intents-the-envelope) for several. |

Exit code: the decision, 0, 10 or 20. A facts file that is missing,
unreadable or invalid does not stop the command: every spending intent
pauses with `facts.invalid` (exit 20), and the report says why: its
`facts.status` is `unusable`, and the text says "Facts: not usable" for
every intent, `cancel` included. Failed
GitHub reads likewise become pause codes (`collect.failed`,
`auth.insufficient` and so on), not errors. A missing or invalid policy is
exit 78.

Without `--json`, policy warnings go to stderr as
`ci-brake: policy warning: …` and the human-readable report goes to stdout.

## `status`

```
ci-brake status [options]
```

Decides every intent over the same facts and prints one line per intent with
its top reason, then the usage summary.

| Flag | Default | Effect |
|---|---|---|
| `--in-flight <minutes>` | not supplied | As for `check`, applied to every intent. |
| `--prs <n>` | not supplied | As for `check`. |
| `--facts <file>` | read GitHub | As for `check`. |
| policy flags | | See [Policy flags](#policy-flags). |
| `--json` | off | Print the [status JSON](#status-json). |

`status` takes no `--estimate`: each intent uses the policy's
`estimates.<intent>`, so an intent without one shows `estimate.missing`.

Exit code: **0 whatever the decisions are**, unless the policy is missing or
invalid (78). `status` is for people reading the state; gate actions on
`check`.

## `replay`

```
ci-brake replay <facts.json> --intent <intent> [options]
```

Evaluates a saved facts file at its own `collectedAt`, which reproduces the
decision a check made at that time. Because the evaluation time is the
collection time, `facts.stale` never trips. **A replay is not a live
decision**: its report has `evaluation.mode: "replay"`, and the text prints
`REPLAY: … not a live decision` under the decision. Never act on one.

It takes the same flags as `check` except `--facts`: the facts file is the
positional argument, and passing `--facts` is a usage error. Exactly one
facts file is required.

The policy is the one the policy flags point to now, not a copy stored with
the facts. To confirm a replay used the same policy as the original check,
compare `config.sha256` in the two reports.

Exit code: the decision, 0, 10 or 20, as for `check`.

## `facts`

```
ci-brake facts --out <file> [policy flags]
```

Collects facts from GitHub with your token and writes them to a file. This is
the trusted half of
[credential separation](permissions.md#credential-separation-the-recommended-pattern):
run it in the process that holds the token, and let workers run
`ci-brake check --facts <file>` with no token.

| Flag | Default | Effect |
|---|---|---|
| `--out <file>`, `-o <file>` | required | Where to write the facts JSON. A relative path resolves against the current directory. Missing parent directories are created. |
| `--group-readable` | off | Write the file mode 0640 instead of 0600, for workers that run as another user in the file's group. |
| policy flags | | See [Policy flags](#policy-flags). The policy decides what is collected. |

How the file is written:

- **Atomically.** The JSON goes to a temporary file in the same directory
  (`.<name>.<pid>.<random>.tmp`), is flushed to disk and is then renamed
  over the target. A reader sees the old file or the new one, never part of
  one. If the write fails, the temporary file is removed.
- **Mode 0600**, set explicitly whatever the umask, so only the file's owner
  can read it; **0640 with `--group-readable`**, so members of the file's
  group can read it too (give the directory the group the workers run in).
  The directory's own permissions are not changed.
- **Scrubbed and checked.** Facts never contain tokens. As a second line of
  defence, any token value ci-brake knows of is replaced with `***` in the
  facts' error messages, in case GitHub echoed one. Only those text fields
  are scrubbed, never states or numbers, and the result is validated again
  before it is written. If the facts would then be invalid, or a token value
  still appears anywhere in them, nothing is written and the command exits
  70. The file still
  holds repository data (account and repository names, branches, PR numbers
  and authors, workflow names, failure annotation text); treat it as
  internal.

GitHub read failures do not fail the command. They are recorded in the
file's `errors` list and printed on stderr, and a `check` against the file
pauses on them. With no repository token, `facts` warns and reads
anonymously, so most reads fail and are recorded. On success it prints
`Wrote facts for <repository> (collected <time>) to <path>`.

Exit code: 0 when the file was written, recorded read failures included; 70
when it could not be written, or would be invalid or hold a credential; 78
for a missing or invalid policy.

The file format is [`schema/facts.v1.json`](../schema/facts.v1.json).

## `init`

```
ci-brake init [options]
```

Writes a starting policy to `.github/ci-brake.json` at the repository root.

| Flag | Default | Effect |
|---|---|---|
| `--config <path>` | `.github/ci-brake.json` at the repository root | Write here instead. A relative path resolves against the current directory. |
| `--force` | off | Overwrite an existing file. Without it, an existing file is a usage error (exit 64). A symbolic link is never written through, even with `--force`. |
| `--example solo-usd` or `--example org-minutes` | none | Copy a labelled example from [`examples/config`](../examples/config/) instead of the detected template. Every value in it is an illustration to replace. Cannot be combined with `--account-type` or `--unit`. |
| `--account-type organization`, `user` or `enterprise` | detected | Skip account-type detection. |
| `--unit usd` or `--unit minutes` | `usd` | The budget unit. `minutes` is the explicit [single-SKU choice](configuration.md#budget-units-usd-or-minutes): a minute budget on `actions_linux`, in billing or estimated mode. Any other value is a usage error (exit 64). |
| `--offline` | off | Don't ask GitHub for the account type. |

What it detects:

- the repository, from the `origin` remote;
- the default branch, from `origin/HEAD`, or from GitHub when it asks;
- the account type: from `--account-type`; otherwise, when the `origin`
  remote is on `github.com`, a repository token is available and `--offline`
  is not set, from one read-only request for the repository (an
  organization owner gives `organization`, a user owner gives `user`).
  `enterprise` is never detected, and no token is sent for a remote on
  another host;
- the health workflow: `ci.yml` or `ci.yaml` in `.github/workflows`. If there
  is no such file, `init` lists the workflow files it found and leaves the
  choice to you.

**Every owner number is written as `null`:** the allowance, the allocation,
the billed-spend limit (billing mode), the price per minute (USD), the
runner prices (estimated mode with USD), every per-intent estimate, the daily runaway
limit, the failure limits and the ready-PR limit. ci-brake sets no spending
limits for you. A `null` is not a valid value, so the file does not validate
until you replace each one. `init` lists them, and `ci-brake validate` lists
whatever is still missing.

The values `init` does choose are structural, not spending amounts:

| Field | Written as | Note |
|---|---|---|
| `$schema` | the installed `node_modules/ci-brake/schema/config.v1.json`, relative to the written file (`../node_modules/…` for the default path) | For editors; ignored by ci-brake. |
| `github.account.login` | the repository owner | |
| `accounting.mode` | `billing`; `estimated` for a `user` account | Personal accounts use estimated mode; see the [support matrix](support-matrix.md). |
| `budget.unit` | `usd` | In every mode. Billing mode adds `budget.maxBilledUsd` and `budget.pricePerMinute` to fill in; estimated mode adds `budget.pricePerMinute` and a `linux` runner price. |
| `accounting.minutesSku`, `budget.unit` | `actions_linux` and `minutes`, only with `--unit minutes` | No `pricePerMinute` or runner prices. Billing mode still has `budget.maxBilledUsd` to fill in. |
| `accounting.staleAfterHours` | `48` | |
| `failures.windowHours` | `24` | |
| `concurrency.excludeBots` | `false` | The schema default: bot pull requests count toward `maxReadyPRs`. |
| `runaway`, `failures`, `health`, `concurrency` | present | Each section switches its rule on. Delete a section to switch its rule off; reports then carry `rule.disabled`. |

Change any of them. They are starting points, not recommendations. `init`
prints the non-spending defaults it chose (`accounting.mode billing` when
the account type was not detected, `budget.unit` when no `--unit` is given,
`staleAfterHours`, `windowHours`, `excludeBots`) under "Defaults chosen
(not spending limits)". With
`--example` it lists the example values the file still carries, which
`validate` keeps warning about until they are replaced.

The file is written atomically (a temporary file, then a rename; without
`--force`, a hard link, so a file that appears meanwhile is not replaced),
mode 0644. `init` refuses (exit 64) when the target, or a directory between
the repository root and it, is a symbolic link.

Exit code: 0 once the file is written, even though it does not validate yet;
64 for a bad flag (checked before anything else), a symbolic link, or an
existing file without `--force`.

## `validate`

```
ci-brake validate [policy flags] [--json]
```

Checks the policy against the schema and the semantic rules (for example,
that a period cap above the allocation also overrides the allocation codes)
and lists every problem with its path.

| Flag | Default | Effect |
|---|---|---|
| policy flags | | See [Policy flags](#policy-flags). |
| `--json` | off | Print the result as JSON (below). |

Human output: `valid: <location>` and any warnings on stdout, or
`invalid: <message>` and one line per problem on stderr.

Warnings include values only the shipped examples use: an `example-…`
repository owner, `approvedBy: "example-owner"`, or an exception reason that
says `Example`. A policy copied from an example and not finished then says
so. They are warnings, not errors.

JSON output, valid and invalid:

```json
{ "schemaVersion": 1, "kind": "validate", "ok": true, "location": "…/.github/ci-brake.json", "sha256": "…", "message": null, "errors": [], "warnings": [] }
```

```json
{ "schemaVersion": 1, "kind": "validate", "ok": false, "location": "…/.github/ci-brake.json", "sha256": null, "message": "…/.github/ci-brake.json: 18 configuration errors", "errors": ["budget.allowance: not set — this is the owner's choice (see docs/configuration.md)", "…"], "warnings": [] }
```

`location` is where the policy was read from, or null when no location was
reached. A JSON syntax error is reported by line and column only (`config:
not valid JSON at line 3, column 55`), never with the text around it.

Exit code: 0 when valid (warnings do not fail), 78 when not.

## `doctor`

```
ci-brake doctor [options]
```

Read-only diagnostics. It checks, in order:

1. **Node.js**: version 22 or later.
2. **Tokens**: which sources are present, by name only (for example
   `repository token from GH_TOKEN`), never their values.
3. **Policy**: that it loads and validates, its warnings, and whether it was
   read from the editable working tree.
4. **GitHub permission probes**: one read for each permission the policy
   needs, naming the likely missing permission when one fails
   ([permissions.md](permissions.md)). Skipped with `--offline`, without a
   valid policy, or without a token.
5. **Hooks**: the ci-brake entries in the project's `.claude/settings.json`,
   `.claude/settings.local.json` and `.codex/hooks.json`, and whether their
   settings are sound
   ([integrations.md](integrations.md#checking-the-installation-ci-brake-doctor)),
   including a Claude Code matcher that leaves out `Monitor` (a warning) and
   a hook that runs `dist/cli/main.js` (an error: it does nothing when run);
   the installed Claude Code and Codex versions against the minimum that
   supports `onFailure`; an in-process self-test of both adapters on a
   synthetic `gh pr merge` with `CI_BRAKE_SIMULATE=pause`; and then each
   configured hook command that is a plain ci-brake invocation, run once
   without a shell and with a minimal environment (no token variables),
   which must deny with exit 2. Other commands are reported as not
   self-tested and are never run. Hooks in a Codex `config.toml` are not
   inspected.
6. **Facts**, with `--facts`: that the file parses and validates, its age
   against `decision.maxFactsAgeSeconds`, recorded read errors, and that it
   describes the policy's repository. Facts that `check` would refuse are
   errors: dated in the future, or any other `facts.invalid` finding (such
   as a usage period that is not the current one).

| Flag | Default | Effect |
|---|---|---|
| policy flags | | See [Policy flags](#policy-flags). |
| `--facts <file>` | none | Also check this facts file. |
| `--offline` | off | Skip the GitHub probes and running the configured hook commands. The in-process self-test still runs. Cannot be combined with `--config-from default-branch` (64). |
| `--no-selftest` | off | Skip running the configured hook commands only. |
| `--json` | off | Print the result as JSON (below). |

Each finding has a level: `ok`, `info`, `warn`, `error` or `skipped`.
Without `--offline`, `doctor` makes GitHub requests (all `GET`) and runs the
hook commands it finds in the project's agent settings.

JSON output: `{ "schemaVersion": 1, "kind": "doctor", "ok": boolean,
"version": string, "errorCount": number, "warningCount": number, "errors":
[string], "warnings": [string], "checks": [{ "area", "level", "message" }]
}`. `errors` and `warnings` list the messages of the checks at those levels
(`"<area>: <message>"`); `area` is one of `node`, `config`, `tokens`,
`probes`, `hooks` or `facts`.

Exit code: 0 when no check is at error level (warnings do not fail),
otherwise 78, whichever area the error is in.

## `attribute`

```
ci-brake attribute [--hours <n>] [policy flags] [--json]
```

Approximate minutes by workflow and by pull request over recent runs of
`github.repository`, to show where minutes go. It is informational: it never
feeds a decision and is never a bill. Per-job minutes are rounded up, and
self-hosted and free runs are left out.

| Flag | Default | Effect |
|---|---|---|
| `--hours <n>` | `24` | Window in hours, above 0 and at most 744. An empty value means the default. |
| policy flags | | See [Policy flags](#policy-flags). |
| `--json` | off | Print the attribution JSON (below). |

JSON output (the numbers are placeholders):

```json
{
  "schemaVersion": 1,
  "kind": "attribute",
  "approximate": true,
  "windowHours": 24,
  "runs": 3,
  "minutesByWorkflow": { "ci.yml": 12 },
  "minutesByPullRequest": { "#42": 8, "push:main": 4 },
  "truncated": false,
  "unreadRuns": 0
}
```

`minutesByPullRequest` keys are `#<number>`, `push:<branch>` or
`unattributed:<event>`. When `truncated` is true, the run listing hit its
limit or `unreadRuns` runs could not be read, and the totals are a lower
bound.

Exit code: 0; 69 when GitHub cannot be read; 78 for a missing or invalid
policy.

## `demo`

```
ci-brake demo [scenario | all] [--json]
```

Runs synthetic scenarios through the real policy step and the real hook
adapter. It uses no token, network or policy file, and the dates are fixed
(2027-03-21 12:00 UTC), so the output is the same every time. With no
argument, it lists the scenarios.

| Scenario | What it shows | Exit |
|---|---|---|
| `normal` | 1,000 of 2,000 minutes used; a 50-minute PR fits: proceed. | 0 |
| `budget` | 1,000 minutes left; the caller expects 1,200 plus 100 in flight: pause. | 20 |
| `slots` | Two ready PRs open and the policy allows two: opening a third waits. | 10 |
| `main-failing` | CI failed on main: `merge` and `ready-pr` both pause. | 20 |
| `recovery` | The same red main, but the work is the fix: `recover` proceeds. | 0 |
| `stale` | No usage reported after 17 March while runs continue: pause. | 20 |
| `expired-exception` | The owner exception for red-main merges has expired: a notice, and pause. | 20 |
| `hook` | Claude Code tries `gh pr merge` while main is red: a deny JSON, the reason on stderr, exit 2. | 2 |

The numbers belong to the synthetic scenarios. They are not suggested
limits.

Exit code: 0 for the listing. One scenario exits with its own code (above)
when it reaches its expected outcome, otherwise 70. `demo all` exits 0 when
every scenario reaches its expected outcome, otherwise 70.

JSON output:

Every demo JSON output starts with `"schemaVersion": 1, "kind": "demo"`, and
every report in it has `evaluation.mode: "demo"`; the text prints `DEMO: not
a live decision` under each decision. Never act on a demo report.

- the listing: `{ "scenarios": [{ "name", "title", "explanation" }] }`;
- a policy scenario: `{ "scenario", "title", "explanation", "command",
  "exitCode", "ok", "expected", "decision", "reports": [Report, …] }`;
- the hook scenario: the same first six fields, then
  `"expected": { "exitCode": 2 }` and
  `"hook": { "stdin", "stdout", "stderr", "exitCode" }`, with `stdin` and
  `stdout` parsed as JSON;
- `all`: `{ "ok": boolean, "scenarios": [ … ] }`.

The text output wraps at the terminal width (`COLUMNS`); the hook scenario's
payload and deny JSON lines are cut to it, and `--json` shows them in full.

## `hook`

```
ci-brake hook <claude-code|codex> [--root <dir>] [--config <path>]
              [--config-from default-branch [--repository owner/name]]
              [--facts <file>] [--timeout-ms <n>]
```

The `PreToolUse` adapter for Claude Code and Codex CLI. It reads the hook
payload on stdin and answers in the agent's protocol. Setup, the recognised
commands and the wire format are in
[integrations.md](integrations.md#agent-hooks).

| Flag | Default | Effect |
|---|---|---|
| `--root <dir>` | `CLAUDE_PROJECT_DIR` (claude-code), else the hook process's working directory | The hook root: relative `--config` and `--facts`, and the default policy path, resolve here. The payload's `cwd` is never used, and git is not asked. |
| `--config <path>` | `.github/ci-brake.json` | As in [Policy flags](#policy-flags), except that a relative path resolves against the hook root. |
| `--config-from default-branch` | off | As in [Policy flags](#policy-flags). |
| `--repository owner/name` | `GITHUB_REPOSITORY` | Only with `--config-from default-branch` (otherwise `hook.usage`). Without either, the hook denies (`config.invalid`); the `origin` remote is never used. |
| `--facts <file>` | read GitHub | Evaluate a facts file. A relative path resolves against the hook root. |
| `--timeout-ms <n>` | `20000` | ci-brake's own limit on the whole run (git, `gh auth token`, GitHub reads), 1 to 600,000 ms. When it runs out, the command is denied (`hook.timeout`). Keep it below the agent's hook `timeout`. |

Behaviour:

- The payload is read up to 1 MiB; a larger one is denied
  (`hook.input_invalid`) without being read in full. For a shell tool
  (`Bash`, `PowerShell`, `Monitor`), a missing, non-string or unreadable
  `command` is denied (`hook.input_invalid`); a `Monitor` call with `ws`
  and no `command` runs no shell command and gets no opinion.
- Tools other than the shell tools, and commands that are not CI actions,
  get no opinion: exit 0, no output. Events other than `PreToolUse` get the same,
  plus a one-line note on stderr. These return before the flags are read,
  the policy is loaded or GitHub is called.
- A recognised CI-spending command is checked for every intent it contains.
  `proceed` gives no opinion (exit 0). `wait` and `pause` deny: a deny JSON
  on stdout, the reason on stderr, exit 2.
- `gh run cancel` (intent `cancel`) is never blocked.
- The adapter never outputs `allow`.
- Anything that goes wrong while checking a CI command denies it, with one
  of these codes in the reason: `hook.usage` (a bad hook flag),
  `hook.input_invalid` (an unreadable payload), `hook.timeout`,
  `config.invalid`, `facts.invalid`, `classify.uncertain` (a command that
  cannot be read reliably but looks like it reaches GitHub) or `hook.error`.
  An unknown agent name also denies with exit 2 (`hook.usage`), never 64.
  The first line of the reason, also written to stderr, is
  `ci-brake PAUSE (<intent>): <code> — <detail>`; each code's meaning and
  remedy are in [Hook refusal codes](decisions.md#hook-refusal-codes).
- A command prefixed `CI_BRAKE_INTENT=recover` is evaluated both as its own
  intents and as `recover`. `recover` is used only when every reason the
  others are blocked for is `main.failed`, `main.unvalidated` or
  `main.in_progress`; otherwise the original decision stands.
- A hook cannot pass `--estimate`, `--in-flight` or `--prs`, so every intent
  a hook can produce needs an entry in the policy's `estimates`.
- An internal error is reported as `unexpected internal error (<Name>)`,
  never with its message; `CI_BRAKE_DEBUG=1` prints the details to stderr.

`ci-brake hook --help` denies like any bad hook command line; `ci-brake help
hook` prints the usage.

## JSON output

The formal definition of a report is
[`schema/report.v1.json`](../schema/report.v1.json) (`$id`
`urn:ci-brake:schema:report:v1`); the policy's is
[`schema/config.v1.json`](../schema/config.v1.json)
(`urn:ci-brake:schema:config:v1`; the library exports its version as
`CONFIG_VERSION`). JSON goes to stdout; messages for people go to stderr.

Every `--json` output is one JSON object that starts with `schemaVersion`
(1) and `kind`, which says which shape it is:

| `kind` | Printed by |
|---|---|
| `report` | `check` and `replay` with one intent: the Report, with `kind` added (an additive field; `evaluate()` in the library does not set it) |
| `reports` | `check` and `replay` with several intents: the [envelope](#several-intents-the-envelope) |
| `status` | `status` |
| `error` | any command that fails before it can decide ([Errors](#errors)) |
| `validate`, `doctor`, `attribute`, `demo` | those commands |

Reports inside an envelope, status or demo output carry no `kind`.

### A report

`check` and `replay` with one intent print one Report:

| Field | Meaning |
|---|---|
| `schemaVersion` | `1` |
| `tool` | `{ "name": "ci-brake", "version" }` |
| `decision`, `exitCode` | `proceed` and 0, `wait` and 10, or `pause` and 20 |
| `intent` | the intent decided |
| `decidedAt`, `expiresAt` | ISO timestamps; don't act on the decision after `expiresAt` |
| `reasons` | pause and wait findings: `{ "code", "severity", "message", "data"? }` |
| `overridden` | findings an active exception overrode, each with its `exceptionId` |
| `notices` | findings that never change the decision |
| `rules` | each rule group's status: `applied`, `not-applicable` or `disabled` |
| `usage` | the usage figures ([accounting.md](accounting.md#what-is-counted)), or null |
| `health` | `{ "branch", "sha", "state" }`, or null |
| `failures`, `concurrency` | the counts behind those rules, or null |
| `estimate` | supplied, configured and used minutes, the amount in the budget unit, and in-flight work |
| `exceptions` | each exception with its status (`active`, `expired`, `out-of-period` or `not-applicable`) and the codes it applied to |
| `config` | where the policy came from: `kind`, `location`, `trusted`, `sha256`, and `ref` for a default-branch policy |
| `facts` | `collectedAt`, `ageSeconds`, `sha256`; and `status: "unusable"` when the facts could not be used (then `collectedAt` and `ageSeconds` are placeholders) |
| `evaluation` | `{ "mode" }`: `live` (decided at the real time), `replay` (at `facts.collectedAt`) or `demo` (synthetic facts). Only a `live` report is a decision to act on; treat anything else, or a missing field, as not live |
| `kind` | `report`, in `--json` output for one intent only |

The start of one, from the synthetic `normal` scenario:

```json
{
  "schemaVersion": 1,
  "kind": "report",
  "tool": { "name": "ci-brake", "version": "0.1.0" },
  "decision": "proceed",
  "exitCode": 0,
  "intent": "open-pr",
  "decidedAt": "2027-03-21T12:00:00.000Z",
  "expiresAt": "2027-03-21T12:05:00.000Z",
  "reasons": [],
  "overridden": [],
  "notices": [],
  "rules": { "accounting": "applied", "budget": "applied", "runaway": "applied", "failures": "applied", "health": "applied", "concurrency": "applied", "estimate": "applied" }
}
```

### Several intents: the envelope

`check` and `replay` with more than one `--intent` print:

```json
{
  "schemaVersion": 1,
  "kind": "reports",
  "decision": "pause",
  "exitCode": 20,
  "expiresAt": "2027-03-21T12:05:00.000Z",
  "reports": [{ "intent": "merge", "…": "…" }, { "intent": "ready-pr", "…": "…" }]
}
```

`decision` and `exitCode` are the most restrictive of the reports, and
`expiresAt` is the earliest. A caller that may receive either shape can test
`kind`.

### Status JSON

```json
{
  "schemaVersion": 1,
  "kind": "status",
  "decidedAt": "…",
  "expiresAt": "…",
  "usage": { "…": "…" },
  "intents": [
    { "intent": "start", "decision": "proceed", "top": null },
    { "intent": "merge", "decision": "pause", "top": { "code": "main.failed", "message": "…" } }
  ],
  "reports": ["one Report per intent"]
}
```

`usage` is the first non-null usage view among the reports. `top` is an
intent's first reason, or null.

## Errors

When a command fails before it can decide, it writes `ci-brake: <message>` to
stderr and exits 64, 70 or 78. If `--json` appears anywhere on the command
line, it also prints this on stdout:

```json
{
  "schemaVersion": 1,
  "kind": "error",
  "error": { "code": "usage", "message": "--intent is required (one of start, …)", "errors": [] },
  "decision": "pause",
  "exitCode": 64
}
```

| `error.code` | Exit | Cause |
|---|---|---|
| `usage` | 64 | A bad command line. stderr also shows the usage line. |
| `config.invalid` | 78 | The policy is missing, unreadable or invalid; `errors` lists each problem. |
| `internal` | 70 | An unexpected error. Only its name is shown (`unexpected internal error (TypeError); rerun it by hand with CI_BRAKE_DEBUG=1 …`): its message could quote a token, a path or source text. Also: output withheld because it would have contained a credential. |

`decision` is always `pause`, so a caller that reads only `decision` still
stops. `validate --json` reports an invalid policy in its own shape
([above](#validate)), and `doctor` reports it as a check.

## Environment variables

| Variable | Read by | Effect |
|---|---|---|
| `CI_BRAKE_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN` | every command that reads GitHub | The repository token: the first one that is set and non-empty, in this order. If none is, the output of `gh auth token` is tried, with a 5-second limit. |
| `CI_BRAKE_BILLING_TOKEN` | the billing usage read | The billing token, sent only to the billing endpoint. Without it, billing reads use the repository token. |
| `GITHUB_REPOSITORY` | `--config-from default-branch` | The repository to read the policy from when `--repository` is not given. GitHub Actions sets it. |
| `CI_BRAKE_SIMULATE` | `hook` | `wait` or `pause` forces at least that decision for CI commands. It can only tighten; other values are ignored. `doctor` uses it for the self-test; `check` ignores it. |
| `NO_COLOR`, `TERM` | human output | Colour is used only when stdout is a terminal, `NO_COLOR` is unset and `TERM` is not `dumb`. |
| `COLUMNS` | human output | The wrap width, when it is a whole number (at least 60 is used). Default 78. |
| `CLAUDE_PROJECT_DIR` | `hook claude-code` | The hook root when `--root` is not given. Claude Code sets it. |
| `CI_BRAKE_DEBUG` | every command, `hook` | `1` writes an unexpected error's details (message and stack) to stderr, marked `ci-brake debug (may contain sensitive data)`. They can contain tokens, paths or source text: don't paste them publicly without reading them. Never written to stdout or JSON. In a hook, stderr goes to the model: set it only when running the hook by hand, never in agent settings. |

`CI_BRAKE_INTENT=recover` is not read from the environment. It is a prefix
the hook looks for in the command text (`CI_BRAKE_INTENT=recover git push`)
to treat the command as [`recover`](decisions.md#recover).

Which permissions each token needs: [permissions.md](permissions.md).

## Output and credentials

- Token values are never printed. The CLI collects the values of the four
  token variables above and of any token it resolves (4 characters or
  longer). Nothing is meant to print a token; scrubbing is a second line of
  defence:
  - human output (stdout and stderr) has each value replaced with `***`;
  - JSON output and facts files are scrubbed field by field, only in text
    that can come from outside (messages, error and warning lists), so a
    decision, a state or a number is never rewritten and the JSON stays
    valid. If a token value still appears anywhere, the JSON is withheld
    (an `error` JSON instead, exit 70) and a facts file is not written;
  - the hook's deny output is scrubbed as text, so a deny stays a deny.
- Text from facts files, GitHub, the policy and repository files is printed
  without control, C1, bidi-override or zero-width characters, so it cannot
  move the cursor, rewrite the terminal title or reorder what you read.
- Output names where a token came from (`GH_TOKEN`, `` `gh auth token` ``),
  never the token itself.
- Every GitHub request is a `GET` to the GitHub API.
