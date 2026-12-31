# Real-agent hook check (offline)

Runs the ci-brake hook adapter inside real Claude Code and Codex CLI
processes, with no model API and no GitHub:

- a local fake model server (`fake-anthropic.cjs`, `fake-openai.cjs`) answers
  every request by asking for one shell command;
- `gh` is a local stub on `PATH` that only logs its arguments;
- the policy and facts are synthetic (`gen-fixtures.mjs`, `example-org/example-app`).

```sh
scripts/agent-e2e/run.sh --install        # first time: installs both CLIs under $AGENT_E2E_HOME
scripts/agent-e2e/run.sh claude-code      # or codex, or all (default)
CLAUDE_BIN=… CODEX_BIN=… scripts/agent-e2e/run.sh   # reuse existing binaries
```

It never runs as part of `npm test`. Cases, per agent:

| Case | Facts | Command | Expected |
|---|---|---|---|
| pause | default branch failed | `gh pr merge 1` | blocked; the model receives the ci-brake reason |
| proceed | green | `gh pr merge 1` | runs (the hook stays silent) |
| non-ci | default branch failed | `touch …` | runs |
| broken | green, but the hook program is missing | `gh pr merge 1` | blocked by `onFailure: "block"` (fail closed) |

The hook entries use `onFailure: "block"` and `timeout: 30`, as in
`examples/`. Codex needs per-hook trust from the TUI (`/hooks`); a headless
run cannot give it, so the harness passes `--dangerously-bypass-hook-trust`
(without it, `codex exec` skips the hook silently). The harness prints each
case's outcome and the first tool result the fake model received; it exits
non-zero when a case does not match.
