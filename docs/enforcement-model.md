# Enforcement model

This page is an honest account of what ci-brake can and cannot do. Read it
before relying on ci-brake to keep an agent within a budget.

## What ci-brake is

ci-brake is an **advisory check**. Given a proposed action, the policy and
facts read from GitHub, it returns `proceed`, `wait` or `pause` with reasons.
It reads from GitHub and changes nothing there.

It is **not a security boundary**. It cannot force an agent, a script or a
person to obey a decision. Anything that can run commands with a GitHub
credential can also skip the check.

What it offers is a clear, consistent answer that cooperative callers can
act on, and adapters that make the answer hard to ignore by accident.

## What actually blocks

| Mechanism | What it stops | Limits |
|---|---|---|
| **Agent hook adapters** (`ci-brake hook claude-code`, `ci-brake hook codex`) | Shell commands the agent is about to run that ci-brake recognises as CI-spending, while the decision is `wait` or `pause`. The agent receives a deny and the command does not run. | Only commands the classifier recognises, only in sessions where the hook is loaded, only through the shell tool. See [integrations.md](integrations.md). |
| **Orchestrators and scripts** that call `ci-brake check` before each step and obey the exit code | The steps they gate. | Only as reliable as the orchestrator's own code. |
| **GitHub-side controls the owner configures separately** | Whatever they cover, for every caller | Not part of ci-brake. Examples: branch protection or rulesets (required reviews, required status checks), Actions permissions, and the account's own spending limits or budgets in GitHub billing. |

GitHub-side controls are the only enforcement that holds no matter how the
action is attempted. ci-brake is meant to stop runaway spend early and
explain why; the account's own spending limit remains the backstop.

## What doesn't block

**Instructions in agent memory files are guidance, not enforcement.** A
section in `CLAUDE.md`, `AGENTS.md` or a system prompt that says "run
`ci-brake check` first and obey it" makes a cooperative agent more likely to
ask before it plans spending work. It does not stop an agent that forgets,
misreads the output, or decides the instruction does not apply.

**A `config.untrusted` notice does not block either.** It tells the reader
the policy came from an editable file; the decision is computed the same
way.

## Known bypasses

An agent (or anyone with the same access) can get around ci-brake by:

- **Calling GitHub some other way**: `gh api` or `curl` against an endpoint
  the classifier does not list, an HTTP library in another language, a
  GitHub MCP server or other non-shell tool, the web UI, or a process started
  earlier.
- **Hiding the command from the classifier**: a variable or alias as the
  command name, a shell function defined elsewhere, a script, a Makefile or
  package script (`npm run …`, `make …`), a git alias, another interpreter
  (`python -c`, `node -e`), an encoded command. The hook denies commands it
  cannot parse but that look like they reach GitHub
  (`classify.uncertain`); it cannot see through indirection that looks
  harmless.
- **Turning the hook off**: editing the agent's settings file, starting a
  session in which hooks are not loaded (for example an untrusted Codex
  project, where `codex exec` skips the hook silently), or disabling hooks.
- **Editing the policy**, when it is read from the working tree rather than
  from the default branch. Use `--config-from default-branch`
  ([permissions.md](permissions.md#trusted-configuration)).
- **Editing the facts file**, when the agent can write to it. Facts are not
  signed ([permissions.md](permissions.md#credential-separation-the-recommended-pattern)).
- **Replacing ci-brake itself.** The example hooks run
  `node_modules/.bin/ci-brake` from the project. An agent that can write the
  project can overwrite that file, or anything under
  `node_modules/ci-brake/`, and the hook then runs the agent's code. See
  [the stronger setup](#the-stronger-setup-ci-brake-outside-the-project).
- **Declaring `recover`** with `CI_BRAKE_INTENT=recover` or
  `--intent recover`. ci-brake records the declaration but cannot verify it;
  the deny message tells the agent to ask the user first, and that is all.
  In a hook the prefix only lifts a default-branch health pause
  (`main.failed`, `main.unvalidated`, `main.in_progress`): the command is
  also evaluated as its own intent, and any other reason (budget, runaway,
  failures, concurrency) still blocks it.
- **Omitting `--in-flight`.** Passing smaller inputs does not work: caller
  estimates and PR counts can only tighten a decision. But a caller can omit
  `--in-flight`, which counts as 0 unless `budget.requireInFlight` is set.

## What the agent can still change

The hook decides which policy and facts to read from its own command line
and environment, never from the payload:

- **The hook root** is `--root`, else `CLAUDE_PROJECT_DIR` (Claude Code),
  else the hook's own working directory. The payload's `cwd` is ignored and
  git is not asked, so an agent that `cd`s into a nested repository or a
  directory with its own `.github/ci-brake.json` does not change which
  policy or facts file is read. What remains: the hook's own working
  directory is where the agent host starts it (for Codex, the session's
  directory), so pass `--root` when that can differ from the repository
  root, as the Codex example does.
- **The repository** for `--config-from default-branch` is `--repository`
  or `GITHUB_REPOSITORY`, never the `origin` remote, which the agent can
  repoint at a repository it controls.
- **Everything the agent can write** is still in play: the agent settings
  file with the hook entry, a working-tree policy, a facts file in the
  project, and the installed ci-brake.

### The stronger setup: ci-brake outside the project

To take the hook binary out of the agent's reach, install ci-brake where the
agent cannot write, and point the hook there instead of at `node_modules`:

```sh
# As a user the agent does not run as, or in a read-only location:
npm install --ignore-scripts --prefix /opt/ci-brake ci-brake@<version>
```

```json
"command": "/opt/ci-brake/node_modules/.bin/ci-brake hook claude-code --config-from default-branch --repository example-org/example-app --facts /var/lib/ci-brake/facts.json"
```

Replace `example-org/example-app` with your repository. Put the hook entry
in settings the agent cannot edit (for Claude Code, managed settings; for
Codex, a hook the user trusts after review), write the facts file from a
trusted process into a directory the agent can read but not write
([`facts --out --group-readable`](cli.md#facts)), and keep the billing token
out of the agent's environment. ci-brake is still advisory in this setup:
it narrows what an agent can change, and GitHub-side controls remain the
only enforcement.

The practical defence is layered: hooks for agents, `--config-from
default-branch` for the policy, a facts file the agents cannot write, no
billing or admin credentials in the agents' environment, and GitHub-side
controls for the things that must never happen.

## Races and the decision TTL

Each report has an `expiresAt`, `decision.ttlSeconds` (default 300 seconds)
after `decidedAt`. A caller must not act on a decision after it. The TTL
bounds how old a decision can be when it is acted on.

**There are no reservations or leases in v0.1.** A `proceed` does not set
aside any budget or any PR slot. Two agents that check at the same moment
against the same facts both get `proceed` for the last remaining room, and
both go ahead. Usage also keeps arriving after a decision: runs already in
flight finish, and GitHub reports usage hours later.

The consequence is that the allocation can be overshot. The policy has to
leave room for that:

- **Keep a reserve.** Set `budget.allocation` below `budget.allowance`. The
  difference is the reserve, reported as `usage.reserve`: it absorbs
  overshoot from races, in-flight runs and reporting lag before usage turns
  into billed spend. How big it should be depends on how many agents run at
  once and how much CI each action triggers; that is the owner's call.
- **Limit parallelism with slots.** `concurrency.maxReadyPRs` caps how many
  ready PRs (and so how many full CI runs) are in flight. Two agents can
  still race for the last slot, so the overshoot is bounded by the number of
  agents, not unbounded.
- **Account for in-flight work.** Pass `--in-flight`, and set
  `budget.requireInFlight` so a caller that does not is paused.
- **Use conservative estimates** in `estimates`, since callers can raise but
  not lower them.
- **Keep the TTL short**, and have orchestrators check immediately before
  each step rather than once per batch.
- **Set `budget.maxBilledUsd`** (billing mode) so that billed spend, once it
  shows up, pauses everything, and keep GitHub's own spending limit as the
  hard stop.

## Recovery, outages and the human owner

Failing closed has consequences the owner should plan for. The details are
in [recovery.md](recovery.md); in short:

- **A failing default branch** is recoverable inside ci-brake: an
  authorized `recover` gets the fix past the default-branch health rules
  ([decisions.md](decisions.md#recover)).
- **Unavailable or unverifiable accounting is not.** `collect.failed`,
  `auth.insufficient`, `facts.stale` and missing or invalid facts
  (`facts.invalid`) pause every spending intent, `recover` included. No
  exception overrides them, and there is no emergency switch.
- **The owner acts directly** when an operation cannot wait: in their own
  terminal or the GitHub web interface. The agent hook only sees the agent's
  tool calls, and GitHub-side budgets, rulesets and required checks still
  apply to the owner.
- **A command that only cancels runs is never blocked** by a decision or by
  the hook.
- **A broken hook in the strict configuration** (`onFailure: "block"`)
  makes the agent refuse every shell command until a human runs
  `ci-brake doctor`, repairs the installation, or disables or removes the
  hook entry ([recovery.md](recovery.md#a-broken-hook-installation)).

## Summary

| ci-brake does | ci-brake does not |
|---|---|
| Decide per action, with stable reason codes | Enforce anything on GitHub |
| Fail closed when data is missing, stale, truncated or contradictory | Stop an agent that calls GitHub another way |
| Deny recognised CI commands through agent hooks | See commands hidden behind scripts, aliases or variables |
| Mark a policy read from the working tree as untrusted | Refuse an untrusted policy on its own |
| Bound decision age with a TTL | Reserve budget or slots for a decision |
| Read only, never print tokens | Protect a billing credential you hand to an agent |
| Read its policy and facts from the hook's own root, not the payload | Stop an agent that can write the installed ci-brake or the hook entry |
| Pause every spending intent while accounting cannot be verified | Offer an override or emergency switch for that state |
| Leave cancelling runs unblocked | Stop the owner acting directly in their own terminal or on GitHub |
