# Integrations

Three ways to put ci-brake in front of CI-spending actions:

- [Agent hooks](#agent-hooks) for Claude Code and Codex CLI: the agent's
  shell commands are checked before they run, and CI-spending ones are denied
  while the decision is `wait` or `pause`.
- [Orchestrators and scripts](#orchestrators-and-scripts): call
  `ci-brake check` before each step and obey the exit code.
- [A GitHub Actions recipe](#github-actions-recipe): run the check as a
  pre-step in a workflow.

None of these is a security boundary; see
[enforcement-model.md](enforcement-model.md).

## Agent hooks

`ci-brake hook claude-code` and `ci-brake hook codex` are `PreToolUse`
command hooks on the agent's shell tool. The protocol facts below were
verified with Claude Code 2.1.358 and Codex 0.180.0.

### What the adapter does

1. It reads the hook payload on stdin (at most 1 MiB; a larger payload is
   denied as `hook.input_invalid`). Events other than `PreToolUse`, and tools
   other than the shell tools (`Bash`, `Monitor`, and `PowerShell` in Claude
   Code on Windows), get no opinion. For a shell tool, a missing, non-string
   or unreadable `command` is denied as `hook.input_invalid`; a `Monitor` call
   that watches a WebSocket (`ws`, no `command`) runs no shell command and
   gets no opinion.
2. It classifies the command text. **Most commands are not CI actions:** for
   those it exits 0 at once, without loading the policy or calling GitHub.
3. For a recognised CI-spending command it loads the policy and the facts,
   evaluates every intent the command contains, and takes the worst decision.
4. `proceed` gives no opinion (exit 0). `wait` and `pause` deny the command.

Recognised commands ([`src/hooks/classify.spec.ts`](../src/hooks/classify.spec.ts)
lists the exact coverage):

| Command | Intent |
|---|---|
| `gh pr create` / `gh pr new`, `gh pr reopen`, `gh pr revert` | `open-pr`, or `open-draft-pr` with `--draft` |
| `gh pr ready` (not `--undo`) | `ready-pr` |
| `gh pr merge` (not `--disable-auto`) | `merge` |
| `gh pr update-branch`, `gh repo sync` | `push` |
| `gh workflow run` | `dispatch` |
| `gh run rerun` | `rerun` |
| `gh run cancel` | `cancel`: never checked, never blocked |
| `gh release create` / `new`, `gh release edit --draft=false` | `release` |
| `git push`, `git subtree push`, `git send-pack` (not `--dry-run`) | `push` |
| `jj git push`, `sl push`, `git town sync` | `push` |
| `gt submit` / `ss`, `sl pr submit`, `git town propose` | `push` and `open-pr` |
| `gt merge`; `git town ship` | `merge`; `push` and `merge` |
| `gh api`, `curl`, `wget`, `http`/`xh` (HTTPie), PowerShell `Invoke-RestMethod` / `Invoke-WebRequest` writes to the matching REST endpoints (merge, update-branch, merge-upstream, dispatches, re-run, approve, releases, pulls, reopening a pull request, refs, contents, merges) and GraphQL mutations (`mergePullRequest`, `enqueuePullRequest`, `createPullRequest`, `reopenPullRequest`, `createRef`, `updateRefs`, …) | as listed; approving a waiting run is `rerun` |

The classifier understands quoting, `;`, `&&`, pipes, `$(…)`, backticks,
here-documents (also inside `$(…)`, quoted or not, `<<-`, several on a
line), arithmetic `((…))` and `$((…))`, `sh -c '…'`, `bash -s`, `eval`,
process substitution fed to a shell, `find -exec`, `xargs`, `parallel`,
`watch`, `cmd /c`, `iex` / `Start-Process`, and wrappers (`env`, `sudo`,
`time`, `setsid`, `stdbuf`, `flock`, `ionice`, `chrt`, `taskset`, `su -c`,
…), including their value-taking flags. A command that cannot be read
reliably but looks like it reaches GitHub is denied as `classify.uncertain`
([hook refusal codes](decisions.md#hook-refusal-codes)):
unbalanced quotes, a `gh` subcommand or URL held in a variable, GraphQL read
from a file or variable, a program found by `$(command -v gh)` or an
obscured name, an inline `git -c alias.…`. `start` is never produced by a
hook; it is for orchestrators.

### The wire protocol

| Outcome | stdout | stderr | Exit |
|---|---|---|---|
| No opinion (not a CI command, or `proceed`) | empty | empty | 0 |
| Deny (`wait`, `pause`, or ci-brake could not decide) | `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"…"}}`, plus a short `systemMessage` for Claude Code | the same reason, never empty | 2 |

- ci-brake never prints `allow`, `ask`, `defer` or `updatedInput`. It never
  grants permission; it only withholds it. With no opinion, the agent's own
  permission flow decides as usual.
- The reason is written for the agent: each blocking code with its message,
  then what to do. For `wait`: nothing is broken, don't retry in a loop. For
  `pause`: stop, don't work around it, report to the user. Hints follow for
  codes the agent can act on (for example `estimate.missing`).
- **Codex reads stderr and ignores stdout on a non-zero exit, and treats exit
  2 with empty stderr as fail-open.** That is why stderr always carries the
  reason.

### Failure behaviour: fail closed inside, fail open outside

Inside the adapter, anything that goes wrong while checking a CI command
denies it: invalid hook input, a missing or invalid policy, an unreadable
facts file, a run that does not finish within the adapter's own limit
(`--timeout-ms`, default 20,000 ms, which bounds the whole run: git, `gh
auth token` and every GitHub read), or an internal error. The adapter's
process only ever exits 0 or 2. An internal error is reported by its name
only; `CI_BRAKE_DEBUG=1` prints the details to stderr
([cli.md](cli.md#environment-variables)).

### Where the adapter looks: the hook root

Relative `--config` and `--facts` paths, and the default
`.github/ci-brake.json`, resolve against the hook root, chosen in this order:

1. `--root <dir>` on the hook command;
2. `CLAUDE_PROJECT_DIR` (Claude Code only; Claude Code sets it to the project
   it was started in);
3. the hook process's own working directory (for Codex, the project root it
   starts hooks in).

The payload's `cwd` is never used, and the adapter never asks git for the
repository: an agent that `cd`s into a nested repository, or into a
directory with its own `.github/ci-brake.json`, does not change which policy
is read. With `--config-from default-branch` the repository comes from
`--repository owner/name` or `GITHUB_REPOSITORY`, never from the `origin`
remote (which the agent can change); without either, the hook denies.

Outside the adapter, the agent decides. If the hook process **exits 1, times
out at the agent's limit, crashes or is missing**, both agents **fail open**
and run the command, unless the hook entry sets `onFailure: "block"`
(Claude Code ≥ 2.1.295, Codex ≥ 0.173.0; older versions ignore the field).

The example configurations set `onFailure: "block"` deliberately. That is the
fail-closed trade-off: **a broken ci-brake install then blocks every shell
command the hook sees, CI or not, until it is fixed** (`npm install`, or see
`ci-brake doctor`). Without `onFailure: "block"`, a broken install lets
commands through unchecked. Choose knowingly. How a human diagnoses a broken
hook, and disables or removes the entry in Claude Code and Codex:
[recovery.md](recovery.md#a-broken-hook-installation).

Set the hook's `timeout` (seconds) above ci-brake's own `--timeout-ms`, so
ci-brake's own deny decides and the agent's timeout never fires. The
examples use 30 seconds against the 20-second default.

### Claude Code

`.claude/settings.json` (shared) or `.claude/settings.local.json` (just you);
the example is [`examples/claude-code/settings.json`](../examples/claude-code/settings.json):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|PowerShell|Monitor",
        "hooks": [
          {
            "type": "command",
            "command": "\"${CLAUDE_PROJECT_DIR}/node_modules/.bin/ci-brake\" hook claude-code",
            "timeout": 30,
            "onFailure": "block",
            "statusMessage": "ci-brake: checking CI budget"
          }
        ]
      }
    ]
  }
}
```

- `matcher: "Bash|PowerShell|Monitor"`: every tool that runs a shell
  command. On Windows without Git Bash, Claude Code has only a PowerShell
  tool, and a Bash-only matcher never fires there. `Monitor` runs a shell
  command too (a background watcher); `doctor` warns when the matcher leaves
  it out.
- **No `if` filter.** It is bypassable (`bash -c '…'`, absolute paths), so the
  example does not rely on it; the adapter does its own matching and exits
  fast for non-CI commands.
- `${CLAUDE_PROJECT_DIR}` is substituted by Claude Code, so the path works
  from any working directory.

More in [`examples/claude-code/README.md`](../examples/claude-code/README.md).

### Codex CLI

`.codex/hooks.json`; the example is
[`examples/codex/hooks.json`](../examples/codex/hooks.json):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "\"$(git rev-parse --show-toplevel)/node_modules/.bin/ci-brake\" hook codex --root \"$(git rev-parse --show-toplevel)\"",
            "timeout": 30,
            "onFailure": "block",
            "statusMessage": "ci-brake: checking CI budget"
          }
        ]
      }
    ]
  }
}
```

- Codex reports every shell path as `Bash`.
- `--root "$(git rev-parse --show-toplevel)"`: Codex starts the hook in the
  session's working directory, which may be a subdirectory. The hook root
  must be the repository root, where `.github/ci-brake.json` is; it is
  computed when the hook starts, not from the agent's later `cd`.
- **Codex runs a project hook only when the project and the hook are
  trusted**, and trust is recorded against the hook's hash, so it must be
  re-trusted after every edit. **`codex exec` silently skips hooks from
  untrusted project config**, and the commands then run unchecked. Trust the
  hook in the TUI (`/hooks`) before relying on it in `exec` or automation.
  `ci-brake doctor` cannot see Codex's trust state.
- Don't combine `onFailure` with `async: true`.

More in [`examples/codex/README.md`](../examples/codex/README.md).

### Use the local binary, not `npx`

Install ci-brake as a dev dependency and call
`node_modules/.bin/ci-brake` directly, as the examples do. The hook runs on
every shell command, and `npx` adds roughly half a second or more to each
one; without `--no` it may also download a package inside the hook. If you
must use it, use `npx --no ci-brake hook …`.

### Hook options

Append to the hook command:

| Option | Effect |
|---|---|
| `--facts <file>` | Read facts written by a trusted process instead of calling GitHub; no token needed in the agent's environment. Relative paths resolve against the repository root. See [permissions.md](permissions.md#credential-separation-the-recommended-pattern). |
| `--config-from default-branch --repository example-org/example-app` | Read the policy from the default branch on GitHub instead of the working tree. Replace `example-org/example-app` with your repository (or rely on `GITHUB_REPOSITORY`). An edit to the working-tree policy then has no effect, but this is not a boundary: see below. |
| `--config <path>` | A policy file other than `.github/ci-brake.json`. Relative paths resolve against the hook root. |
| `--root <dir>` | The hook root ([above](#where-the-adapter-looks-the-hook-root)). |
| `--timeout-ms <n>` | ci-brake's own limit on the whole run, 1–600,000 ms (default 20,000). Keep it below the hook `timeout`. |

A default-branch policy stops an agent from loosening the policy by editing
`.github/ci-brake.json`. It does not stop an agent from editing the hook
entry itself, the installed ci-brake in `node_modules`, or the facts file if
it can write there; see
[enforcement-model.md](enforcement-model.md#what-the-agent-can-still-change).

**A hook cannot pass an estimate.** Every intent a hook can produce needs an
entry in the policy's `estimates`, or it pauses with `estimate.missing`.
Likewise a hook cannot pass `--in-flight`, so `budget.requireInFlight: true`
pauses every hooked CI command; use it only with orchestrators.

### Recovery and testing

- `CI_BRAKE_INTENT=recover <command>` declares the command a fix for a red
  default branch ([decisions.md](decisions.md#recover)). ci-brake records the
  declaration and cannot verify it; the deny message tells the agent to ask
  the user before adding it. In a hook the command is evaluated both as what
  it is (for example `push`) and as `recover`, and `recover` is used only
  when every reason the original intent is blocked for is a default-branch
  health reason (`main.failed`, `main.unvalidated`, `main.in_progress`).
  The prefix cannot get a command past a budget, runaway, failure or
  concurrency pause. (`ci-brake check --intent recover` is unchanged: it
  evaluates `recover` alone.)
- Neither the prefix nor `--intent recover` gets past a failed GitHub read
  or unusable facts (`collect.failed`, `auth.insufficient`, `facts.stale`,
  `facts.invalid`); no exception does either. During an outage the owner
  acts directly, outside the hook: see [recovery.md](recovery.md).
- A command that only cancels runs (`gh run cancel`, or the REST `cancel`
  and `force-cancel` endpoints with a literal path) is never checked or
  blocked by the hook,
  which doesn't even load the policy for it. Chained with a CI-spending
  command, the whole command is decided by the spending part.
- `CI_BRAKE_SIMULATE=pause` (or `wait`) in the hook's environment forces at
  least that decision for CI commands. It can only tighten.

### Checking the installation: `ci-brake doctor`

`doctor` finds the ci-brake entries in the project's Claude Code and Codex
settings and checks them:

- registered for `PreToolUse`, with a matcher that selects the shell tool
  (for Claude Code also `Monitor`, and `PowerShell` on Windows);
- `onFailure: "block"` set, `timeout` set and above ci-brake's own limit, no
  `if` filter, not `async`, no `npx` without `--no`;
- the installed agent versions against the minimum that supports
  `onFailure`.

It then runs each configured hook command once, the way the agent would,
with a synthetic `gh pr merge 1` payload and `CI_BRAKE_SIMULATE=pause`, and
passes only if the hook exits 2 with a deny JSON on stdout and a non-empty
stderr. It runs only plain ci-brake invocations (the forms in `examples/`:
the ci-brake binary, `node …/ci-brake/dist/cli/bin.js` or `npx --no
ci-brake`, then `hook <agent>` and plain arguments), never through a shell,
and with a minimal environment (`PATH`, `HOME`, and on Windows `SystemRoot`,
`ComSpec`, `PATHEXT`): no token variable reaches it. Any other command is
reported as not self-tested. A hook that runs `dist/cli/main.js`, a library
module that does nothing when run, is an error. It also probes the GitHub
permissions the policy needs ([permissions.md](permissions.md)).

### Instructions for the agent

[`examples/agents-md.md`](../examples/agents-md.md) is a section to paste
into `AGENTS.md`, `CLAUDE.md` or a system prompt. It tells the agent to check
before planning spending work and how to read the result. It is guidance,
not enforcement.

## Orchestrators and scripts

An orchestrator, a scheduled loop or a script that drives agents should call
ci-brake **immediately before each CI-spending step**:

```sh
ci-brake check --intent merge --estimate 8 --in-flight 30 --json
```

- `--intent`: one of the [intents](decisions.md#intents).
- `--estimate`: minutes this step is expected to use. It can raise the
  policy's estimate, never lower it.
- `--in-flight`: minutes still expected from work already running.
- `--prs`: a ready-PR count the orchestrator knows about; it can raise the
  measured count, never lower it.
- `--facts`, `--config`, `--config-from default-branch`: as for hooks.

Obey the exit code: 0 proceed, 10 wait, 20 pause. **Treat anything else as
pause**: another exit code (64 usage, 70 internal error, 78 configuration;
see [cli.md](cli.md#exit-codes)), output that is not a JSON object, a
`decision` that does not match the exit code, an `evaluation.mode` other
than `live` (a `replay` or `demo` report is never a decision to act on), or
an `expiresAt` that is missing, not UTC ISO 8601 with a `Z`, or in the past.

Examples:

- [`examples/orchestrator/loop.sh`](../examples/orchestrator/loop.sh): POSIX
  shell with `jq`; runs the command only on proceed.
- [`examples/orchestrator/client.mjs`](../examples/orchestrator/client.mjs):
  Node, no dependencies; runs `npx` without a shell, also on Windows.
- [`examples/orchestrator/client.py`](../examples/orchestrator/client.py):
  Python.

All three apply every rule above; `test/e2e/orchestrator-examples.spec.ts`
feeds them each malformed case.

Since a `proceed` reserves nothing, an orchestrator that runs several agents
should serialise its checks or leave room in the policy for races; see
[enforcement-model.md](enforcement-model.md#races-and-the-decision-ttl).

## GitHub Actions recipe

This is a recipe, not a published Action. Read the warning first.

> **Running agent-branch code with the billing secret gives the agent that
> credential.** A workflow that checks out a branch an agent (or any
> contributor) can push to, and then runs anything from it (`npm ci`
> lifecycle scripts, a `node_modules` it can change, a test, a script) in a
> job that has `CI_BRAKE_BILLING_TOKEN`, hands the token to that code. Never
> put the billing token in a `pull_request` workflow, or in any job that runs
> code from a branch you have not reviewed.

So the recipe has two halves:

1. **A trusted collector** on the default branch, triggered only by
   `schedule` or `workflow_dispatch`, behind an environment with required
   reviewers. It is the only job with the billing token. It installs a pinned
   ci-brake outside the checkout, with no install scripts, writes facts with
   `ci-brake facts --out`, and uploads them as an artifact.
2. **Gates** in pull-request and agent workflows that only run
   `ci-brake check --facts` on the latest collected facts. They have no
   billing token (the default `GITHUB_TOKEN` with read permissions is enough
   to download the artifact).

```yaml
# .github/workflows/ci-brake-facts.yml (on the default branch)
name: ci-brake facts
on:
  schedule:
    - cron: "*/10 * * * *"
  workflow_dispatch:
permissions:
  contents: read
jobs:
  collect:
    runs-on: ubuntu-latest
    environment: ci-brake-billing   # required reviewers; holds CI_BRAKE_BILLING_TOKEN
    permissions:
      actions: read
      contents: read
      pull-requests: read
      checks: read
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      # Pinned, outside the workspace, no lifecycle scripts. Use the version
      # you reviewed (once ci-brake is published).
      - run: npm install --ignore-scripts --no-save --prefix "$RUNNER_TEMP/ci-brake" ci-brake@<version>
      - name: collect facts
        env:
          GITHUB_TOKEN: ${{ github.token }}
          CI_BRAKE_BILLING_TOKEN: ${{ secrets.CI_BRAKE_BILLING_TOKEN }}
        run: |
          "$RUNNER_TEMP/ci-brake/node_modules/.bin/ci-brake" facts \
            --config-from default-branch --out "$RUNNER_TEMP/facts.json"
      - uses: actions/upload-artifact@v4
        with:
          name: ci-brake-facts
          path: ${{ runner.temp }}/facts.json
          retention-days: 1
```

```yaml
# In a pull-request or agent workflow: no billing token here.
jobs:
  budget-gate:
    runs-on: ubuntu-latest
    permissions:
      actions: read
      contents: read
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm install --ignore-scripts --no-save --prefix "$RUNNER_TEMP/ci-brake" ci-brake@<version>
      - name: download the latest facts
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          run_id=$(gh run list -R "$GITHUB_REPOSITORY" --workflow ci-brake-facts.yml \
            --branch "${{ github.event.repository.default_branch }}" --status success \
            --limit 1 --json databaseId --jq '.[0].databaseId')
          gh run download "$run_id" -R "$GITHUB_REPOSITORY" -n ci-brake-facts -D "$RUNNER_TEMP"
      - name: ci-brake
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          code=0
          "$RUNNER_TEMP/ci-brake/node_modules/.bin/ci-brake" check --intent dispatch \
            --config-from default-branch --facts "$RUNNER_TEMP/facts.json" || code=$?
          if [ "$code" -ne 0 ]; then echo "::error::ci-brake: exit $code"; exit 1; fi

  e2e:
    needs: budget-gate
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      # expensive steps follow
```

Notes:

- The gate checks out nothing and installs ci-brake outside the workspace,
  so nothing from the pull request runs in it. The `GITHUB_TOKEN` it has is
  read-only and only reads the default-branch policy and the artifact.
- `GITHUB_TOKEN` cannot read billing; in billing mode only the collector
  needs the billing-capable secret. The environment's required reviewers
  decide when it runs; any step in that job can read the secret, so it runs
  nothing but the pinned ci-brake.
- `GITHUB_REPOSITORY` is set in Actions, so `--config-from default-branch`
  knows which repository to read. Outside Actions pass `--repository`.
- Facts older than `decision.maxFactsAgeSeconds` (default 600 s) pause with
  `facts.stale`, so schedule the collector at least that often, or raise the
  limit knowingly. A gate that finds no facts pauses (`facts.invalid`).
- A `wait` or `pause` fails the gate job, which makes the run a failed run,
  and failed runs count toward `failures.window`. To keep the gate's own
  refusals out of the counts, add an
  [ignore rule](configuration.md#ignore-rules) with
  `onlyFailedJob: "budget-gate"` and `annotationPrefix: "ci-brake:"`. A gate
  that fails for another reason carries no `ci-brake:` annotation and still
  counts.
- The gate and the collector use runner minutes. They reduce spend only when
  the jobs they guard cost more than they do.
