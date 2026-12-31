# ci-brake with OpenAI Codex CLI

A `PreToolUse` hook on Codex's shell tool (every shell path is reported as
`Bash`). Commands that spend CI are checked against your policy; everything
else passes straight through without loading the policy or calling GitHub.

## Install

1. Add ci-brake to the repository: `npm install --save-dev ci-brake`.
2. Copy [`hooks.json`](hooks.json) to `.codex/hooks.json` (or merge it into an
   existing one, or into a `[hooks]` table in `config.toml` — not both in the
   same layer).
3. **Trust it.** Codex runs a project hook only when
   - the project is trusted (`trust_level = "trusted"`), and
   - you have reviewed and trusted this exact hook in `/hooks` in the TUI.
     Trust is recorded against the hook's hash: after you edit the hook,
     trust it again.

   **`codex exec` skips an untrusted hook silently**, and the command then runs
   unchecked. Run the TUI once and trust the hook before relying on it in
   `exec` or automation.
4. Run `npx ci-brake doctor`. It finds the hook, checks the settings below and
   runs the hook once against a simulated pause to prove it blocks. It cannot
   see Codex's trust state.

Requires **Codex 0.173.0 or later** (`onFailure`). Older versions ignore it,
so a broken hook lets commands through.

## What the agent sees

| ci-brake decision | Hook output | Effect |
|---|---|---|
| not a CI command, or `proceed` | exit 0, nothing on stdout | Codex continues with its normal approval flow. ci-brake never approves anything. |
| `wait` / `pause` | reason on stderr (and a deny JSON on stdout), exit 2 | Codex blocks the command and gives the model the stderr reason. |
| bad input, missing policy, unreadable facts, timeout | deny, exit 2 | Fail closed for CI commands. |

Codex ignores stdout on exit 2 and **fails open when stderr is empty**; the
adapter always writes the reason to stderr.

## Settings, and why

- **`matcher: "Bash"`** — every shell command. Codex has no argument filter;
  the adapter does its own matching and exits fast for non-CI commands.
- **`timeout: 30`** — must be above ci-brake's own limit (`--timeout-ms`,
  default 20000). ci-brake denies when its own limit runs out.
- **`onFailure: "block"`** — the deliberate fail-closed choice: if ci-brake is
  missing, crashes or hangs, Codex blocks the call. The trade-off: **a broken
  install blocks every shell command** until you fix it. Without `onFailure`,
  breakage fails open: commands run unchecked. Don't combine it with
  `async: true` (Codex rejects that).
- **The local binary, not `npx`.** Codex runs the command through
  `$SHELL -lc` in the session's working directory, so
  `$(git rev-parse --show-toplevel)` finds the repository root from any
  subdirectory. `npx` costs about half a second per shell command; if you use
  it, use `npx --no ci-brake hook codex`. On Windows, set `commandWindows` to
  `node <repo>\node_modules\ci-brake\dist\cli\bin.js hook codex --root <repo>`
  (`dist/cli/bin.js`: `dist/cli/main.js` is a library module and does
  nothing when run).
- **`--root`** — the hook root, where relative `--config` and `--facts` and
  the default `.github/ci-brake.json` resolve. Without it the hook uses its
  own working directory, which in a subdirectory session has no policy (the
  hook then denies CI commands). The payload's `cwd` is never used.

## Options

Append to the hook command (each change needs re-trusting in `/hooks`):

- `--facts <file>` — read facts written by a trusted process
  (`ci-brake facts --out <file>`) instead of calling GitHub; no token in the
  agent's environment. Relative paths resolve against the hook root.
- `--config-from default-branch --repository example-org/example-app` —
  read the policy from the default branch on GitHub; replace
  `example-org/example-app` with your repository (or set
  `GITHUB_REPOSITORY`). The `origin` remote is never used. This makes edits
  to the working-tree policy ineffective; it does not stop an agent from
  editing `.codex/hooks.json` or the installed ci-brake (see below).
- `--config <path>` — a policy file other than `.github/ci-brake.json`.
- `--timeout-ms <n>` — ci-brake's own limit on the whole run.

A hook cannot pass an estimate, so set `estimates` for each intent in the
policy; a missing one pauses with `estimate.missing`.

## Recovery and testing

- `CI_BRAKE_INTENT=recover <command>` declares the command as a fix for a red
  default branch. ci-brake records the declaration; it cannot verify it. The
  agent is told to ask you first. The command is evaluated as both its own
  intent and `recover`, and `recover` counts only when the default branch's
  health (`main.failed`, `main.unvalidated`, `main.in_progress`) is all that
  blocks it; budget and other pauses still apply. An expiring exception is
  the alternative.
- The prefix does not help when GitHub cannot be read or the facts are
  unusable (`collect.failed`, `auth.insufficient`, `facts.stale`,
  `facts.invalid`): every spending command pauses, and no exception
  overrides that. If an operation can't wait, run it yourself, in your own
  terminal or on GitHub; the hook only sees Codex's tool calls. See
  [recovery.md](../../docs/recovery.md).
- `gh run cancel` is never blocked by the hook.
- `CI_BRAKE_SIMULATE=pause` (or `wait`) forces at least that decision for CI
  commands; it can only tighten.

## If the hook breaks

With `onFailure: "block"`, a hook that cannot run (ci-brake missing after a
clean checkout, a wrong path, a crash) makes Codex refuse every shell
command. Codex can't fix this through its shell, and shouldn't edit its own
hook settings. In your own terminal:

1. `npm install`, then `npx ci-brake doctor`, and fix what it reports until
   the self-test passes. Trust the edited hook again in `/hooks`.
2. To take the hook out, delete its entry from `.codex/hooks.json` (or from
   the `[hooks]` table in `config.toml`), or disable it in `/hooks`, which
   can disable individual non-managed hooks.
3. To turn off all hooks, set `hooks = false` under `[features]` in
   `config.toml`. CI commands then run unchecked.

These mechanisms are from the
[Codex hooks documentation](https://developers.openai.com/codex/hooks); more
in [recovery.md](../../docs/recovery.md#a-broken-hook-installation).

## What this does not stop

- hooks that are not loaded: an untrusted project or hook (silently, in
  `exec`), `[features] hooks = false`, `allow_managed_hooks_only`, cloud
  orchestration that runs only MCP hooks;
- commands hidden from the text: variables as command names, aliases,
  scripts, `npm run …`, `make …`, other interpreters, encoded commands;
- `write_stdin` into a shell session that is already running (no new
  PreToolUse), MCP tools, hosted tools;
- an agent that edits `.codex/hooks.json` (the edited hook is then skipped
  until trusted — which also fails open), or that overwrites the installed
  ci-brake in `node_modules` (the trusted hook then runs the agent's code;
  install ci-brake outside the project to prevent this, see
  [enforcement-model.md](../../docs/enforcement-model.md));
- two agents racing for the same remaining budget, and humans.

The only server-side enforcement is GitHub itself: required checks,
rulesets and spending limits.
