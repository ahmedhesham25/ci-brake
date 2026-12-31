# CI Brake documentation

Start with the [project README](../README.md): what CI Brake does, the
quick start, and its limits.

- [cli.md](cli.md): every command, flag, default, exit code and JSON output
  shape.
- [decisions.md](decisions.md): the decision model, the intents, which rules
  apply to which intent, and every reason code.
- [configuration.md](configuration.md): every policy field, with worked
  examples.
- [accounting.md](accounting.md): how usage is read and totalled, and when
  ci-brake refuses to trust it.
- [integrations.md](integrations.md): agent hooks for Claude Code and Codex
  CLI, orchestrator scripts, and a GitHub Actions recipe.
- [permissions.md](permissions.md): what each GitHub read needs, where tokens
  come from, and how to keep the billing credential away from agents.
- [enforcement-model.md](enforcement-model.md): what ci-brake can and cannot
  enforce: advisory checks, agent hooks and GitHub-side controls, the known
  bypasses, and races.
- [recovery.md](recovery.md): recovering a failing default branch, what
  happens while GitHub or the facts are unavailable, how the owner handles
  an urgent operation, cancelling, and repairing or removing a broken hook.
- [support-matrix.md](support-matrix.md): supported, experimental and
  out-of-scope accounts, tokens, agents and platforms.

Elsewhere in the repository:

- [examples/](../examples/): hook settings, agent instructions, orchestrator
  clients and example policies.
- [schema/](../schema/): JSON schemas for the policy, facts and report
  formats, version 1.
- [SECURITY.md](../SECURITY.md), [CONTRIBUTING.md](../CONTRIBUTING.md),
  [CHANGELOG.md](../CHANGELOG.md).
