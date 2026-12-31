# Support matrix

What ci-brake v0.1 supports, what is experimental, and what is out of scope.

- **Supported**: built for and tested against; problems are bugs.
- **Experimental**: implemented but not verified end to end. Reports say so
  where it matters.
- **Unsupported**: not implemented, or known not to work.

## Accounts and accounting

| Account | Accounting | Status | Notes |
|---|---|---|---|
| Organization | Billing usage API | **Supported** | The verified path. See [accounting.md](accounting.md). |
| Organization | Estimated mode | Supported | One repository only; no billed-spend check. |
| Personal (user) | Estimated mode | **Supported, documented path** | Usage rebuilt from the repository's jobs with owner-supplied prices. |
| Personal (user) | Billing usage API | Experimental | The user endpoint may cover only some products; reports carry `accounting.experimental`. |
| Enterprise | Billing usage API | Experimental | Not verified against a live enterprise; reports carry `accounting.experimental`. |
| Enterprise | Estimated mode | Supported | As for organizations. |

## Tokens

**Tested** means seen to work against the live API; **documented** means
GitHub's documentation says so but it has not been tested.

| Token | Organization billing | Repository reads | Annotations | Notes |
|---|---|---|---|---|
| Classic personal token, `repo` or `admin:org`, owner or billing manager | **Tested** | Tested | Not documented | Keep it in the trusted process only. |
| OAuth token with the same scopes (for example from `gh auth token`) | **Tested** | Tested | Not documented | Same requirements as a classic token. |
| Fine-grained personal token, resource owner the organization | **Documented inconsistently**, not tested: GitHub's REST reference lists organization "Administration: read", its usage-reporting tutorial says fine-grained tokens are not supported | Documented | **Not available**: ignore rules with `annotationPrefix` never apply | The organization may require approval first. |
| GitHub App installation token | Documented (organization "Administration: read"), not tested | Documented | Documented ("Checks: read") | User billing is not available to installation tokens. |
| Workflow `GITHUB_TOKEN` | **Cannot read billing usage** | Supported | Supported | |

Details: [permissions.md](permissions.md).

## Agents

| Agent | Minimum version | Status | Notes |
|---|---|---|---|
| Claude Code | 2.1.295 (for `onFailure: "block"`) | **Supported** | Protocol verified with 2.1.358. `onFailure` is documented on Claude Code's hooks page; blocking on a broken hook (a missing hook program) was tested end to end with 2.1.358. Older versions ignore `onFailure`, so a broken hook fails open. The matcher must cover `Bash`, `PowerShell` and `Monitor` (each can run a shell command); `doctor` warns when one is missing. |
| Codex CLI | 0.173.0 (for `onFailure: "block"`) | **Supported** | Protocol verified with 0.180.0. `codex exec` silently skips untrusted project hooks. `onFailure` is documented in the Codex 0.173.0 release notes, not on its hooks page; blocking on a broken hook (a missing hook program) was tested end to end with 0.180.0. |
| Other agents, scripted orchestrators | — | Supported through `ci-brake check` | No hook adapter; the caller obeys the exit code. |

Details: [integrations.md](integrations.md).

## Runtime

| | Status | Notes |
|---|---|---|
| Node.js ≥ 22 | **Supported** | `engines.node` is `>=22`. No runtime dependencies. |
| Node.js < 22 | Unsupported | |
| Linux | **Supported** | The hook adapter's end-to-end tests run on Linux. |
| macOS, Windows | Expected to work, not tested | Anything Node runs on. Beyond running `git` and `gh` as subprocesses, the code has no platform-specific paths. |
| Windows hooks | Not tested | Claude Code's `PowerShell` tool is accepted by the adapter, and `doctor` warns when the matcher leaves it out on Windows. Command text is parsed with POSIX shell rules, so PowerShell-specific syntax is not understood. The example READMEs show a `node …/dist/cli/bin.js` command form for Windows. |

## Out of scope for v0.1

- GitHub Enterprise Server: ci-brake reads `api.github.com`.
- CI providers other than GitHub Actions.
- Reservations or leases: a `proceed` sets nothing aside
  ([enforcement-model.md](enforcement-model.md#races-and-the-decision-ttl)).
- A hosted service, dashboards or notifications.
- Plugins, custom rules or a policy language: the rules are fixed and
  configured by JSON.
- A published GitHub Action (a [recipe](integrations.md#github-actions-recipe)
  exists).
- Worktree or branch management.
- Release locks or deployment coordination.
