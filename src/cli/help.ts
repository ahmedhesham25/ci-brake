/** Help text. Plain, narrow, one screen per command. */
import { INTENTS } from '../codes.js';
import { VERSION } from '../version.js';

export const USAGE_LINE = 'usage: ci-brake <command> [options]   (ci-brake --help for the list)';

export const MAIN_HELP = `ci-brake ${VERSION}: ask before you spend.

Answers one question: may this engineering action (an agent opening a PR,
merging, re-running CI, ...) proceed within the configured GitHub Actions
budget and repository health? It is advisory: it reports a decision, and
callers choose to honour it. It is not a security boundary.

usage: ci-brake <command> [options]

Commands:
  check     Decide one or more intents now          (exit 0/10/20)
  status    Every intent's decision, plus usage     (exit 0)
  replay    Re-evaluate recorded facts exactly      (exit 0/10/20)
  facts     Collect facts from GitHub into a file   (exit 0)
  init      Write a starting policy file
  validate  Check a policy file                     (exit 0/78)
  doctor    Diagnose policy, tokens, GitHub, hooks  (exit 0/78)
  attribute Approximate minutes by workflow and PR
  demo      Offline synthetic scenarios
  hook      Agent PreToolUse adapter (claude-code, codex; exit 0/2)

Exit codes: 0 proceed, 10 wait, 20 pause, 64 usage error, 69 GitHub
unavailable (attribute), 70 internal error, 78 invalid or missing policy.
Treat anything but 0 as "do not proceed".

Run \`ci-brake <command> --help\` for a command's options (for \`hook\`, \`ci-brake help hook\`).
`;

const POLICY_OPTIONS = `  --config <path>              Policy file (default .github/ci-brake.json at the
                               repository root)
  --config-from default-branch Read the policy from the default branch on GitHub
                               (the reviewed copy); --config is then the path
  --repository owner/name      Repository for --config-from (default:
                               GITHUB_REPOSITORY; the git remote is never
                               used)`;

const decideOptions = (facts: string) => `  --intent <intent>            Required; repeat it for several (the worst wins)
  --estimate <minutes>         Minutes this action is expected to use
  --in-flight <minutes>        Minutes still expected from work already running
  --prs <n>                    Ready PRs you know of (can only raise the count)
${facts}${POLICY_OPTIONS}
  --json                       Print the report JSON only

Numbers are non-negative decimals. An empty value, or a flag after a space
where the value should be, means "not supplied" (never 0); anything else
invalid (--estimate=-x, --estimate --) is exit 64.
Intents: ${INTENTS.slice(0, 6).join(', ')},
${INTENTS.slice(6).join(', ')}.`;
const DECIDE_OPTIONS = decideOptions('');

export const COMMAND_HELP: Record<string, string> = {
  check: `usage: ci-brake check --intent <intent> [options]

Decides now. Facts come from GitHub with your token, or from --facts.

${decideOptions(`  --facts <file>               Evaluate facts written by \`ci-brake facts\`
                               (no token needed); they must be fresh
`)}

--json prints one Report, with kind "report", for one intent. For several
it prints { schemaVersion, kind: "reports", decision, exitCode, expiresAt,
reports: [...] }, where decision is the most restrictive and expiresAt the
earliest. Exit code: the decision (0 proceed, 10 wait, 20 pause). Unusable
facts are a pause (facts.invalid); a missing or invalid policy is exit 78.
`,
  status: `usage: ci-brake status [options]

Every intent's decision and top reason, plus the usage summary. Exit 0
unless the policy is missing or invalid (78).

  --in-flight <minutes>, --prs <n>   As for check
  --facts <file>                     Evaluate a facts file instead of GitHub
${POLICY_OPTIONS}
  --json                             { schemaVersion, kind: "status",
                                       decidedAt, expiresAt, usage,
                                       intents: [...], reports: [...] }
`,
  replay: `usage: ci-brake replay <facts.json> --intent <intent> [options]

Evaluates recorded facts at their own collectedAt: the decision a check made
then, exactly. Exit code: the decision.

${DECIDE_OPTIONS}
`,
  facts: `usage: ci-brake facts --out <file> [options]

Collects facts from GitHub with your token and writes them atomically, mode
0600 (0640 with --group-readable). Run it in the trusted process that holds
the token; workers then run \`ci-brake check --facts <file>\` with no token.
Token values are never printed or written. GitHub read failures are recorded
in the file (check pauses on them); the command still exits 0. Facts that
fail validation, or would hold a credential, are not written (exit 70).

  --out, -o <file>             Where to write the facts JSON
  --group-readable             Mode 0640 instead of 0600, for a worker that
                               runs as another user in the file's group
${POLICY_OPTIONS}
`,
  init: `usage: ci-brake init [options]

Writes .github/ci-brake.json. Detects the repository (git remote), default
branch and, with a token, the account type. The budget is in USD unless
--unit minutes is given. Every owner number (allowance, allocation,
billed-spend limit, prices, estimates, limits) is left null: you must choose
them; \`ci-brake validate\` lists what is still missing.

  --config <path>              Write here instead
  --force                      Overwrite an existing file
  --example solo-usd|org-minutes  Copy a labelled example (every value in it
                               is an example to replace)
  --account-type organization|user|enterprise  Skip detection
  --unit usd|minutes           Budget unit (default usd); minutes budgets
                               one SKU, actions_linux
  --offline                    Do not ask GitHub for the account type
`,
  validate: `usage: ci-brake validate [options]

Schema and semantic validation of the policy. Lists every error with its
path. Exit 0 when valid, 78 when not.

${POLICY_OPTIONS}
  --json                       { schemaVersion, kind: "validate", ok,
                               location, sha256, message, errors,
                               warnings }; location is null when unknown
`,
  doctor: `usage: ci-brake doctor [options]

Read-only diagnostics: Node version, the policy, which token sources are
present (names only), GitHub permission probes, agent hook settings and
versions, an in-process synthetic deny self-test, the configured hook
commands run once against a synthetic \`gh pr merge\`, and the age of a facts
file. Exit 0 when nothing is an error (warnings do not fail), else 78.

${POLICY_OPTIONS}
  --facts <file>               Also check this facts file and its age
  --offline                    Skip GitHub probes and running configured hooks
  --no-selftest                Skip running the configured hook commands
  --json                       { schemaVersion, kind: "doctor", ok, version,
                               errorCount, warningCount, errors: [...],
                               warnings: [...], checks: [...] }
`,
  attribute: `usage: ci-brake attribute [options]

Approximate minutes by workflow and by pull request over recent runs.
Informational: it never feeds a decision and is never a bill. Exit 69 when
GitHub cannot be read.

  --hours <n>                  Window in hours (default 24)
${POLICY_OPTIONS}
  --json                       { schemaVersion, kind: "attribute", ... }
`,
  demo: `usage: ci-brake demo [scenario|all] [--json]

Offline synthetic scenarios: no token, network or config file. With no
scenario, lists them. Exit code: the scenario's own (a decision code, or 2
for the hook); \`demo all\` exits 0 when every scenario reached its expected
outcome.
`,
  hook: `usage: ci-brake hook <claude-code|codex> [--root <dir>] [--config <path>]
                     [--config-from default-branch [--repository owner/name]]
                     [--facts <file>] [--timeout-ms <n>]

Reads an agent PreToolUse payload on stdin. A CI-spending shell command
(gh pr merge, git push, ...) that may not proceed gets a deny JSON on stdout,
the reason on stderr, and exit 2; anything else exits 0 with no output (never
an "allow"). Errors deny: it fails closed. See examples/claude-code and
examples/codex.

The root (where relative --config and --facts resolve) is --root, else
CLAUDE_PROJECT_DIR (claude-code only), else the hook's own working directory;
the payload's cwd is never used. --config-from default-branch needs
--repository or GITHUB_REPOSITORY. --timeout-ms bounds the whole run (default
20000); running out denies. \`hook --help\` denies too: use
\`ci-brake help hook\`.
`,
};
