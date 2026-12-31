# ci-brake with Claude Code

A `PreToolUse` hook that checks every shell command Claude Code is about to
run. Commands that spend CI (`gh pr create`, `gh pr ready`, `gh pr merge`,
`gh workflow run`, `gh run rerun`, `gh release create`, `git push`, and the
same actions through `gh api` or `curl`) are checked against your policy;
everything else passes straight through without loading the policy or
calling GitHub.

## Install

1. Add ci-brake to the repository: `npm install --save-dev ci-brake`.
2. Merge [`settings.json`](settings.json) into `.claude/settings.json` (shared
   with the team) or `.claude/settings.local.json` (just you).
3. Run `npx ci-brake doctor`. It finds the hook, checks the settings below and
   runs the hook once against a simulated pause to prove it blocks.

Requires **Claude Code 2.1.295 or later** (`onFailure`). Older versions
ignore `onFailure`, so a broken hook lets commands through.

## What the agent sees

| ci-brake decision | Hook output | Effect |
|---|---|---|
| not a CI command, or `proceed` | exit 0, nothing on stdout | Claude Code's normal permission flow continues. ci-brake never approves anything. |
| `wait` | deny JSON, reason on stderr, exit 2 | The command is blocked; the reason tells the agent nothing is broken and to retry later instead of looping. |
| `pause` | deny JSON, reason on stderr, exit 2 | The command is blocked; the reason tells the agent to stop, not to work around it, and to report to you. |
| bad input, missing policy, unreadable facts, timeout | deny, exit 2 | Fail closed for CI commands. |

The deny output also carries a one-line `systemMessage` naming the blocked
action and its reason codes, which Claude Code may show you. The block itself
does not depend on it: Claude Code documents that a hook exiting 2 blocks the
call and gives Claude the stderr text as the reason.

## Settings, and why

- **`matcher: "Bash|PowerShell|Monitor"`** — every tool that runs a shell
  command. On Windows without Git Bash, Claude Code has only a PowerShell
  tool; a Bash-only matcher never fires there. `Monitor` (a background
  watcher) runs a shell command too; `doctor` warns when it is missing.
- **No `if` filter.** It is bypassable (`bash -c '…'`, absolute paths). The
  adapter does its own matching and exits fast for non-CI commands.
- **`timeout: 30`** — must be above ci-brake's own limit (`--timeout-ms`,
  default 20000). ci-brake denies when its own limit runs out, so the host
  timeout never decides.
- **`onFailure: "block"`** — the deliberate fail-closed choice. If ci-brake is
  missing, crashes or hangs, Claude Code blocks the call instead of running
  it. The trade-off: **a broken install blocks every shell command**, not just
  CI ones, until you fix it (`npm install`, or `ci-brake doctor`). Removing
  `onFailure` makes breakage fail open instead: commands run unchecked.
- **The local binary, not `npx`.** `npx` costs about half a second on every
  shell command and, without `--no`, may download a package inside the hook.
  `${CLAUDE_PROJECT_DIR}` is substituted by Claude Code, so the path works from
  any working directory. If you must use npx, use `npx --no ci-brake hook
  claude-code`. On Windows with PowerShell, use
  `node "${CLAUDE_PROJECT_DIR}/node_modules/ci-brake/dist/cli/bin.js" hook claude-code`
  (`dist/cli/bin.js`: `dist/cli/main.js` is a library module and does
  nothing when run).
- **The hook root** is `CLAUDE_PROJECT_DIR`, the project Claude Code was
  started in: relative `--config` and `--facts` and the default
  `.github/ci-brake.json` resolve there, whatever directory the agent has
  `cd`ed into. The payload's `cwd` is never used. `--root <dir>` overrides
  it.

## Options

Append to the hook command:

- `--facts <file>` — read facts written by a trusted process
  (`ci-brake facts --out <file>`) instead of calling GitHub. No token is
  needed in the agent's environment. Relative paths resolve against the hook
  root.
- `--config-from default-branch --repository example-org/example-app` —
  read the policy from the default branch on GitHub; replace
  `example-org/example-app` with your repository (or set
  `GITHUB_REPOSITORY`). The `origin` remote is never used. Edits to the
  working-tree policy then have no effect; this does not stop an agent from
  editing `.claude/settings.json` or the installed ci-brake (see below).
- `--config <path>` — a policy file other than `.github/ci-brake.json`.
- `--root <dir>` — the hook root, instead of `CLAUDE_PROJECT_DIR`.
- `--timeout-ms <n>` — ci-brake's own limit on the whole run (keep it below
  `timeout`).

A hook cannot pass an estimate, so set `estimates` for each intent in the
policy; a missing one pauses with `estimate.missing`.

## Recovery and testing

- When the default branch is red, new work pauses (`main.failed`). If the
  command *is* the fix, you can authorize it as recovery by prefixing it:
  `CI_BRAKE_INTENT=recover git push`. The prefix is a caller declaration that
  ci-brake records, not something it can verify; the agent is told to ask you
  before using it. The command is evaluated as both `push` and `recover`, and
  `recover` counts only when the default branch's health (`main.failed`,
  `main.unvalidated`, `main.in_progress`) is all that blocks it: budget and
  other pauses still apply. An expiring exception in the policy is the
  alternative.
- The prefix does not help when GitHub cannot be read or the facts are
  unusable (`collect.failed`, `auth.insufficient`, `facts.stale`,
  `facts.invalid`): every spending command pauses, and no exception
  overrides that. If an operation can't wait, run it yourself, in your own
  terminal or on GitHub; the hook only sees Claude Code's tool calls. See
  [recovery.md](../../docs/recovery.md).
- `gh run cancel` is never blocked by the hook.
- `CI_BRAKE_SIMULATE=pause` (or `wait`) in the hook's environment forces at
  least that decision for CI commands. It can only tighten. `doctor` uses it.

## If the hook breaks

With `onFailure: "block"`, a hook that cannot run (ci-brake missing after a
clean checkout, a wrong path, a crash) makes Claude Code refuse **every**
shell command with an error like
`PreToolUse:Bash hook error: [...]: failed; blocking because onFailure is "block"`.
Claude can't fix this through its shell, and shouldn't edit its own hook
settings. In your own terminal:

1. `npm install`, then `npx ci-brake doctor`, and fix what it reports until
   the self-test passes.
2. To take the hook out instead, delete its entry from
   `.claude/settings.json` (or `.claude/settings.local.json`); edits to hook
   settings are normally picked up without a restart.
3. To turn off all hooks, set `"disableAllHooks": true` in a settings file,
   or start one session with `claude --settings '{"disableAllHooks": true}'`.
   CI commands then run unchecked.

`/hooks` in Claude Code lists the configured hooks and the file each comes
from; it is read-only. These mechanisms are from the
[Claude Code hooks reference](https://code.claude.com/docs/en/hooks); more in
[recovery.md](../../docs/recovery.md#a-broken-hook-installation).

## What this does not stop

A hook is a guardrail, not a sandbox. It cannot see:

- commands hidden from the text: `$X pr merge`, aliases, shell functions
  defined elsewhere, scripts, `npm run …`, `make …`, git aliases, other
  interpreters (`python -c`, `node -e`), encoded commands;
- non-shell paths: MCP tools (a GitHub MCP server), web fetches, processes
  started earlier;
- sessions where the hook is not loaded: an interactive session before you
  accept the workspace trust dialog, `disableAllHooks`, `--bare`, or managed
  settings with `allowManagedHooksOnly`;
- an agent that edits `.claude/settings.json` (edits apply live; writes to
  `.claude/` are allowed in `bypassPermissions` mode), or that overwrites the
  installed ci-brake in `node_modules` (the hook then runs the agent's code;
  install ci-brake outside the project to prevent this, see
  [enforcement-model.md](../../docs/enforcement-model.md));
- two agents racing for the same remaining budget, and humans.

The only server-side enforcement is GitHub itself: required checks,
rulesets and spending limits.
