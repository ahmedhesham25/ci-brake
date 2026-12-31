# Instructions for coding agents

Paste the section below into `AGENTS.md`, `CLAUDE.md` or your agent's system
instructions. It works with or without the hooks in this directory: the hooks
enforce the check for shell commands, the instructions make the agent ask
before it plans spending work at all.

---

## CI budget (ci-brake)

Before any action that starts GitHub Actions work — opening or readying a
pull request, pushing to a branch with CI, merging, dispatching or re-running
a workflow, cutting a release — run:

```sh
npx --no ci-brake check --intent <intent> --estimate <minutes> --json
```

`<intent>` is one of `start`, `open-pr`, `open-draft-pr`, `ready-pr`, `push`,
`dispatch`, `rerun`, `merge`, `release`, `recover`, `cancel`; `<minutes>` is
your estimate of the CI minutes the action will use. Obey the exit code:

- **0 — proceed.** Go ahead, before the report's `expiresAt`.
- **10 — wait.** Nothing is broken. Don't retry in a loop: continue local
  work, or end your turn and check again later.
- **20 — pause.** Stop all CI-spending work. Report the `reasons` to the user.
  Don't work around it — no `gh api`, `curl`, scripts, other tools or the web
  UI. Only the owner resumes it, by fixing the cause or, for some reasons,
  adding an expiring exception to the policy.
- **Any other exit code, output that is not valid JSON, a `decision` that
  doesn't match the exit code, or an `expiresAt` in the past: treat it as
  pause.**

Use `recover` (or prefix the command with `CI_BRAKE_INTENT=recover`) only
when the user has confirmed that the action is the fix for a failing default
branch. It does not help when the reasons are `collect.failed`,
`auth.insufficient`, `facts.stale` or `facts.invalid`: ci-brake cannot see
usage then, and nothing overrides that. Stop and report; don't retry in a
loop. Cancelling runs (`cancel`) is never blocked.

If every shell command is refused with a hook error, not a ci-brake reason,
the hook installation is broken. Stop and tell the user. Don't edit, disable
or remove the hook settings yourself.
