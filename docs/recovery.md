# Recovery, outages and broken hooks

ci-brake is deliberately conservative. When it pauses, it stays paused
until the cause is fixed. This page covers the situations where people most
often want to get past it, what ci-brake allows in each, and what the owner
does about the rest:

- [Recovering a failing default branch](#recovering-a-failing-default-branch):
  an authorized `recover` gets the fix through.
- [When accounting is unavailable or cannot be verified](#when-accounting-is-unavailable-or-cannot-be-verified):
  nothing gets through, `recover` included.
- [Urgent operations: the owner acts directly](#urgent-operations-the-owner-acts-directly).
- [Cancelling is always available](#cancelling-is-always-available).
- [A broken hook installation](#a-broken-hook-installation).

## Two different kinds of "recovery"

| | Known failing default branch | Accounting unavailable or unverifiable |
|---|---|---|
| What ci-brake knows | Usage, budget and failures are known; the tip of the default branch is red, unvalidated or still running. | It could not establish usage or repository state: a GitHub read failed, the credential cannot read a section, or the facts are stale, missing or invalid. |
| Reason codes | `main.failed`, `main.unvalidated`, `main.in_progress` | `collect.failed`, `auth.insufficient`, `facts.stale`, `facts.invalid` |
| Can `recover` get through? | **Yes**, when authorized: the default-branch health rules don't apply to `recover`. | **No.** These codes apply to every spending intent, `recover` included. |
| Can an owner exception override it? | Yes, with an expiring exception for named intents. | **No.** None of these codes can be overridden; `ci-brake validate` rejects an exception that names one. |
| What clears it | A successful run of every listed workflow on the tip (for `main.in_progress`, a `wait`: the running CI finishing). | A successful read: retry, fix the credential, or collect fresh facts. |

`main.unknown` sits between the two: the GitHub reads succeeded, but the
tip's CI state could not be established for a listed workflow (for example
a wrong workflow file name). `ci-brake check --intent recover` skips it like
the other default-branch rules, but no exception overrides it and the hook's
`recover` prefix does not lift it. Fix its cause. (When the read of the
default branch itself fails, the code is `collect.failed`, in the right-hand
column.)

## Recovering a failing default branch

When CI on the default branch fails, new work (`start`, `open-pr`,
`open-draft-pr`, `ready-pr`, `merge`, `release`) pauses with `main.failed`. Pushes, re-runs
and dispatches are not stopped by default-branch health in the first place,
because they are how a fix gets onto a branch and validated.

The fix itself usually also needs a pull request to be opened, readied and
merged through the red tip. That is what `recover` is for. Authorized
recovery:

- **skips** the default-branch health rules (`main.failed`,
  `main.unvalidated`, `main.unknown`, `main.in_progress`) and the PR-slot
  rule (`concurrency.slots_full`);
- **still applies** accounting integrity, budget, billed spend, runaway,
  failures and estimates. A fix that keeps failing can still trip
  `failures.window`; the owner can override that code with an exception
  limited to `intents: ["recover"]`.

How it is declared:

- **Orchestrators** pass `ci-brake check --intent recover` when the owner's
  process has decided that the step is the fix.
- **Agent hooks** recognise a `CI_BRAKE_INTENT=recover` prefix on the
  command. The hook evaluates the command both as itself (for example
  `merge`) and as `recover`, and uses the `recover` decision only when
  everything blocking the command is a default-branch reason (`main.failed`,
  `main.unvalidated`, `main.in_progress`). The prefix gets nothing past a
  budget, runaway, failure, accounting or slot pause.
- **An expiring owner exception** for `main.failed` or `main.unvalidated` on
  named intents is the alternative to a per-command declaration.

ci-brake records a `recover` declaration but cannot verify that the work
really is a fix. The deny message tells the agent to ask the user before
adding the prefix, and the agent instructions in
[examples/agents-md.md](../examples/agents-md.md) say the same. The exact
rules are in [decisions.md](decisions.md#recover).

## When accounting is unavailable or cannot be verified

If ci-brake cannot read GitHub (an outage, a rate limit, a network failure),
if the credential cannot read a section (401 or 403), or if the facts file
is stale, missing, unreadable or invalid, then **every spending intent
pauses, `recover` included**:

| Code | Typical cause | What clears it |
|---|---|---|
| `collect.failed` | GitHub unreachable, rate limited, or an unexpected response | A successful read. `ci-brake doctor` shows which read fails. |
| `auth.insufficient` | The token is missing, expired, or lacks a permission | A token that can read the section ([permissions.md](permissions.md)). |
| `facts.stale` | The trusted collector has not run recently enough | Fresh facts from `ci-brake facts --out <file>`. |
| `facts.invalid` | No facts file, an unreadable one, or one for another repository, period or policy | Facts collected with the current policy. |

No owner exception, `recover` declaration or hook option overrides these.
That is deliberate: while ci-brake cannot see usage, it cannot tell a
harmless fix from the run that exhausts the budget, and an override that
could be added in a hurry is exactly the kind an agent could be talked into.
When the read succeeds again, the next check decides normally.

## Urgent operations: the owner acts directly

Sometimes an operation cannot wait for GitHub or the facts to recover: a
production fix, a revert, a release. ci-brake offers no emergency
authorization for this, and agents must not try to get around it. The owner
does it themselves, outside the advisory guard:

- **Run it yourself**, in your own terminal or in the GitHub web interface.
  The agent hook only sees the agent's tool calls. Your own commands are not
  checked by it, and `ci-brake check` gates only the callers that choose to
  run it.
- **GitHub-side controls still apply** to you as to everyone: branch
  protection and rulesets, required status checks, and your account's
  budgets and spending limits.
- **Afterwards**, once reads succeed, ci-brake counts the usage the
  operation caused like any other.

Don't ask an agent to work around a pause (through `gh api`, `curl`, a
script, another tool or by editing the hook), and don't loosen the policy to
let one urgent command through. If the agent should carry on with the work
after the outage, it simply checks again.

## Cancelling is always available

`cancel` reduces spend, so no rule blocks it, in any state:

- **Decisions.** A `cancel` report always proceeds, with no reasons and the
  `intent.never_blocked` notice. That holds with an exhausted budget, a red
  default branch, failed GitHub reads, a credential that cannot read
  billing, and stale, missing or invalid facts.
- **Hooks.** A command that only cancels (`gh run cancel`, or the REST
  `cancel` and `force-cancel` endpoints through `gh api` or `curl` with a
  literal path) gets no opinion from the hook. A `gh api` write whose path
  is held in a variable is refused as `classify.uncertain` whatever it
  does; `gh run cancel <id>` always works. The hook does not load the policy or the facts for
  it, so a missing or broken policy doesn't block it either.
- **One exception: `ci-brake check` needs a policy it can load.** With a
  missing, invalid or incomplete policy, `check --intent cancel` exits 78
  like every other check, and a caller that treats 78 as pause won't cancel.
  An orchestrator doesn't need to ask before cancelling; if it does ask,
  keep the policy valid.
- **A broken hook in the strict configuration** (below) makes the agent
  refuse every shell command, cancels included. Cancel from your own
  terminal (`gh run cancel <run-id>`) or from the run's page on GitHub.

## A broken hook installation

The example hook settings set `onFailure: "block"`, the documented strict
configuration. If the hook process itself cannot run (ci-brake is not
installed, `node_modules` was removed, the command path is wrong, it
crashes or it exceeds the agent's `timeout`), the agent **refuses every
shell command the hook's matcher covers**, CI or not, until a human fixes or
removes the hook. That is the fail-closed trade-off: without `onFailure`, a
broken hook would let commands through unchecked.

This differs from ci-brake *denying* a command. When ci-brake runs and
refuses, the agent sees a reason naming ci-brake codes (see
[decisions.md](decisions.md#hook-refusal-codes)), and only CI-spending
commands are affected. A broken hook refuses every command, and the agent
reports a hook error instead. In Claude Code it looks like this:

```text
PreToolUse:Bash hook error: [...]: failed; blocking because onFailure is "block"
```

The agent cannot repair the hook through its shell, and it should not try
to edit its own hook settings. It should stop and tell you.

### Diagnose and repair

In your own terminal, in the repository:

1. `npm install` (or your package manager's install) so that
   `node_modules/.bin/ci-brake` exists again.
2. `npx ci-brake doctor`. It finds the hook entries in the project's
   `.claude/settings.json`, `.claude/settings.local.json` and
   `.codex/hooks.json` (not user-level settings or Codex's `config.toml`),
   checks them, and runs each hook command once against a simulated pause. A broken
   command shows as an error such as `self-test (claude-code,
   .claude/settings.json) failed: exit code 127`.
3. Fix what `doctor` reports (usually the command path), and run `doctor`
   again until the self-test passes. For Codex, an edited hook must be
   trusted again in `/hooks`.

### Disable or remove the hook: Claude Code

Confirmed in the [Claude Code hooks reference](https://code.claude.com/docs/en/hooks)
(`onFailure` needs Claude Code 2.1.295 or later):

- **Remove the entry.** Delete the ci-brake entry from the settings file
  that holds it (`.claude/settings.json`, `.claude/settings.local.json`, or
  `~/.claude/settings.json`). Edits to hooks in settings files are normally
  picked up automatically.
- **Disable all hooks** without removing them: set `"disableAllHooks": true`
  in a settings file. The value left after settings precedence is the one
  used: a `false` in the project's `.claude/settings.json` overrides a `true`
  in your user settings. For one run, whatever the project says, start
  Claude Code with `claude --settings '{"disableAllHooks": true}'`. There is
  no switch for one hook alone.
- **`/hooks`** shows every configured hook, what it runs and which file
  defines it. It is read-only: use it to find the file, then edit the file.
- **Managed hooks.** A hook installed through managed policy settings can
  only be disabled from managed settings; ask whoever administers them.

Disabling all hooks turns off every other hook too, ci-brake's included:
the agent's CI commands then run unchecked. Reinstall and run `doctor`
before turning hooks back on.

### Disable or remove the hook: Codex CLI

Confirmed in the [Codex hooks documentation](https://developers.openai.com/codex/hooks):

- **Remove the entry.** Delete the ci-brake entry from `.codex/hooks.json`
  (or from the `[hooks]` table in `config.toml`, wherever you put it).
- **Disable this hook.** In the Codex TUI, `/hooks` lists hook sources and
  can disable individual non-managed hooks.
- **Disable all hooks**: in `config.toml`, set

  ```toml
  [features]
  hooks = false
  ```

- **Managed hooks** (system, MDM, cloud or `requirements.toml` sources)
  cannot be disabled from the user hook browser.

Codex records trust against the hook's hash, and an edited project hook is
skipped until it is trusted again in `/hooks`. A hook skipped that way lets
commands through unchecked, so re-trust it once `doctor` passes.

## Related

- [decisions.md](decisions.md#recover): the `recover` intent, exactly.
- [decisions.md](decisions.md#unknown-states-fail-closed): every situation
  that fails closed.
- [integrations.md](integrations.md#failure-behaviour-fail-closed-inside-fail-open-outside):
  how the hook behaves when ci-brake cannot decide.
- [enforcement-model.md](enforcement-model.md): what ci-brake can and cannot
  enforce.
