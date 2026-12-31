# Changelog

All notable changes to this project are documented here. The format is based
on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
follows [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-31

The first release. Requires Node.js 22 or later; no runtime dependencies.

### Added

- **Policy engine.** A pure evaluation of facts, policy and request into a
  `proceed`, `wait` or `pause` decision, with stable reason codes, per-intent
  rule applicability and a decision expiry (`decision.ttlSeconds`, default
  300 seconds).
- **Intents:** `start`, `open-pr`, `open-draft-pr`, `ready-pr`, `push`,
  `dispatch`, `rerun`, `merge`, `release`, `recover` and `cancel`. `cancel` is
  never blocked; `recover` lets a fix through a red default branch.
- **Budget rules:** allocation, early pause, owner period caps, estimates and
  in-flight work, a billed-spend limit (`maxBilledUsd`), and a daily runaway
  guard. Budgets are in USD, or in minutes on a single compute SKU.
- **Repository health rules:** failed runs in a window, per commit and
  re-runs, with expiring, attributed ignore rules; the default branch's CI
  state; ready-PR slots.
- **Owner exceptions:** machine-readable, attributed and expiring. They
  override only codes marked overridable, and can carry a per-period cap.
- **Fail-closed checks:** unavailable, stale, incomplete, missing-day,
  unsupported and contradictory usage; failed and truncated GitHub reads;
  insufficient permissions; stale or invalid facts.
- **GitHub collector:** organization billing usage (supported); user and
  enterprise billing usage (experimental); estimated mode, which rebuilds
  usage from one repository's workflow jobs with owner-supplied prices.
  Read-only (`GET` only), with separate repository and billing credentials
  (`CI_BRAKE_BILLING_TOKEN`).
- **Policy from the default branch** (`--config-from default-branch`), pinned
  to the commit it resolved and marked trusted. A working-tree policy adds a
  `config.untrusted` notice.
- **Command-line interface:**
  - `check`: decide one or more intents, from GitHub or a facts file;
  - `status`: every intent's decision and the usage summary;
  - `replay`: re-evaluate a saved facts file at its collection time;
  - `facts`: collect facts into a file, written atomically with mode 0600
    (0640 with `--group-readable`), scrubbed of token values field by field
    and re-validated before writing, so agents can check without a token;
  - `init`: write a starting policy with every owner number left `null`,
    budgeted in USD for every account type (`--unit minutes` for an explicit
    single-SKU minute budget), or copy a labelled example
    (`--example solo-usd|org-minutes`); it never
    follows a symbolic link, never overwrites without `--force`, and lists
    the defaults it chose;
  - `validate`: schema and semantic validation of the policy, with the
    error location in `--json` and a warning for values still copied from
    an example;
  - `doctor`: Node version, token sources, GitHub permission probes, agent
    hook settings and versions, an in-process deny self-test, a run of each
    configured hook command that is a plain ci-brake invocation (no shell,
    no token in its environment), and the age, validity and timestamp of a
    facts file;
  - `attribute`: approximate minutes by workflow and by pull request
    (informational only);
  - `demo`: eight offline synthetic scenarios (`normal`, `budget`, `slots`,
    `main-failing`, `recovery`, `stale`, `expired-exception`, `hook`), or
    `demo all`;
  - `hook claude-code|codex`: the agent adapter (below).
  - Exit codes: 0 proceed, 10 wait, 20 pause, 64 usage error, 69 GitHub
    unavailable (`attribute`), 70 internal error, 78 invalid or missing
    policy; `hook` uses only 0 and 2. Every `--json` output carries
    `schemaVersion` and `kind`; a report says whether it was evaluated
    `live`, as a `replay` or as a `demo` (`evaluation.mode`).
- **Agent hook adapters** for Claude Code and Codex CLI (`PreToolUse` on the
  shell tools: `Bash`, `PowerShell` and `Monitor` for Claude Code). A command
  classifier recognises CI-spending `gh`, `git`, `gh api`, `curl` and `wget`
  commands, including inside `$(...)`, heredocs fed to a shell, `env`,
  `command`, `exec`, `xargs` and similar wrappers. The adapters only deny,
  never allow; they fail closed inside the adapter, with a time limit on the
  whole run (`--timeout-ms`, default 20000), and deny a shell tool call
  whose input is invalid. The hook root is `--root`, then
  `CLAUDE_PROJECT_DIR` (Claude Code), then the working directory; a
  default-branch policy needs `--repository` or `GITHUB_REPOSITORY`.
  `CI_BRAKE_INTENT=recover` and `CI_BRAKE_SIMULATE` are supported; a
  recover command passes only when the default branch's state is the sole
  reason to stop it. A deny without a policy decision carries a stable hook
  refusal code (`hook.usage`, `hook.input_invalid`, `hook.timeout`,
  `hook.error`, `classify.uncertain`, `config.invalid`), documented in
  [`docs/decisions.md`](docs/decisions.md#hook-refusal-codes).
- **Library API** (ES modules with type definitions): `evaluate`,
  `evaluateAll`, `decide`, `obtainConfig`, `obtainFacts`, `collectFacts`,
  `validateConfig`, `validateFacts`, `parseConfigText`, `loadConfigFile`,
  `createTransport`, `resolveTokens`, `runHook`, `worst`, `worstDecision`,
  `codeApplies`, the error classes `ConfigError` and `FactsError`, the
  constants (deeply frozen) `INTENTS`, `SPENDING_INTENTS`, `REASON_CODES`,
  `HOOK_CODES`, `APPLICABILITY`, `EXIT`, `DEFAULT_CONFIG_PATH`, `DEFAULT_TTL_SECONDS`,
  `DEFAULT_MAX_FACTS_AGE_SECONDS`, `FACTS_SCHEMA_VERSION`,
  `REPORT_SCHEMA_VERSION`, `CONFIG_VERSION` and `VERSION`, and the types
  (including `HookDeps`). The type definitions need no `@types/node`.
- **JSON schemas**, version 1, for the policy, facts and report
  ([`schema/`](schema/)).
- **Examples:** Claude Code and Codex hook settings, an instructions section
  for `AGENTS.md` / `CLAUDE.md`, orchestrator clients in shell, Node and
  Python, and two example policies in which every value is an illustration.
- **Documentation** under [`docs/`](docs/README.md), included in the
  package.

### Security

- Unexpected errors are reported by name only; `CI_BRAKE_DEBUG=1` prints
  the details to stderr. A policy JSON syntax error is reported by line and
  column only.
- HTTP redirects are refused; `gh auth token` is asked for github.com by
  name.
- Text from GitHub, facts files and policies is stripped of control and
  bidirectional-override characters before it is printed.
- Hook input is capped at 1 MiB, facts files at 64 MiB and must be regular
  files; a default-branch `--config` path must be a plain relative path.
- The GitHub Actions recipe keeps the billing token out of pull-request
  jobs.

[0.1.0]: https://github.com/ahmedhesham25/ci-brake/releases/tag/v0.1.0
