# Permissions and credentials

ci-brake only reads from GitHub: its transport issues `GET` requests and
nothing else. The hard part is that reading organization billing needs a
powerful credential, and that credential should not sit next to an
autonomous agent. This page lists what each read needs and describes the
recommended way to keep the billing credential away from agents.

> **Don't hand organization-owner or admin credentials to autonomous agents.**
> A token that can read organization billing can usually do much more.
> Use the [credential separation](#credential-separation-the-recommended-pattern)
> pattern below.

## Where tokens come from

ci-brake resolves two credentials, in this order:

| Credential | Used for | Sources, first match wins |
|---|---|---|
| Repository token | Every read except billing usage: runs, jobs, branches, workflows, pull requests, annotations, the policy file | `CI_BRAKE_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`, then the output of `gh auth token` |
| Billing token | The billing usage endpoint only | `CI_BRAKE_BILLING_TOKEN`, otherwise the repository token |

Details:

- Empty variables are skipped.
- `gh auth token --hostname github.com` is tried only when none of
  `CI_BRAKE_TOKEN`, `GH_TOKEN` and `GITHUB_TOKEN` is set, with a 5-second
  limit (less when a hook's `--timeout-ms` runs out first). `--hostname`
  makes sure the token is the one for github.com even when `GH_HOST` or a
  GitHub Enterprise login is set. Its output is used only if it is a single
  line without whitespace. If `gh` is missing or logged out, there is no
  repository token.
- `CI_BRAKE_BILLING_TOKEN` is sent only to the billing endpoint; it is never
  used for repository reads. Setting it alone, with no repository variable
  and no `gh` login, leaves repository reads unauthenticated, which works
  only for public repositories and at GitHub's low anonymous rate limit.
- Credentials are sent only to the GitHub API base URL. A pagination link
  that points to another origin is refused, not followed, and so is every
  HTTP redirect (`redirect refused`); the error names only the request path,
  never its query string or a token.

## What each read needs

Two kinds of statement below: **documented** means GitHub's REST reference
says so; **tested** means it was seen to work against the live API. Sources:
GitHub's permission references for
[fine-grained personal access tokens](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens)
and [GitHub Apps](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps).

| Read | Needed when | Fine-grained personal token | GitHub App installation token | Classic or OAuth token |
|---|---|---|---|---|
| Organization billing usage | billing mode, organization | Organization "Administration: read", resource owner the organization, and the token's user an owner or billing manager. **Documented inconsistently**: the REST reference lists it, GitHub's [usage-reporting tutorial](https://docs.github.com/en/billing/tutorials/automate-usage-reporting) says fine-grained tokens are not supported. Not tested. | Organization "Administration: read" (documented; GitHub does not say whether a role applies to apps). Not tested. | `repo` or `admin:org`, **and** the token's user is an organization owner or billing manager. **Tested.** |
| User billing usage | billing mode, user (experimental) | "Plan: read", resource owner that user (documented, not tested) | Not available | `user` (not tested) |
| Enterprise billing usage | billing mode, enterprise (experimental) | Not available | "Enterprise billing: read", installed on the enterprise (documented in the Enterprise Cloud docs, not tested) | `manage_billing:enterprise`, enterprise owner or billing manager (documented, not tested) |
| Repository (default branch name) | always, unless `github.defaultBranch` is set | "Metadata: read" (documented) | "Metadata: read" (documented) | `repo` for private repositories (tested) |
| Workflow runs and jobs, a workflow by file name | always (failures, activity, estimated usage), `health` | "Actions: read" (documented) | "Actions: read" (documented) | `repo` for private repositories (tested) |
| Branch tip and file contents | `health`, and `--config-from default-branch` | "Contents: read" (documented) | "Contents: read" (documented) | `repo` for private repositories (tested) |
| Pull requests | `concurrency` | "Pull requests: read" (documented) | "Pull requests: read" (documented) | `repo` for private repositories (tested) |
| Check-run annotations | ignore rules | **Not available**: GitHub lists the Checks API as a fine-grained token limitation | "Checks: read" (documented); the workflow `GITHUB_TOKEN` also has it | Not documented |

A fine-grained token for organization billing must have the organization as
its **resource owner**, and organizations require an owner's approval for
fine-grained tokens by default (a pending token reads only public data).
Organization "Administration: read" is read-only but covers much more than
billing: Actions settings, runners, security configurations, Copilot seats
and installed apps among others. For a GitHub App the minimum is repository
"Actions", "Checks", "Contents", "Metadata" and "Pull requests" at read and
organization "Administration" at read, with no write permission. A GitHub App
owned by a personal account can be installed on an organization only if it
allows installation on any account; registering it under the organization
keeps it private.

If the organization uses SAML single sign-on, the token must also be
authorized for it; ci-brake says so when GitHub signals it.

`ci-brake doctor` probes each read the policy needs, once, and reports which
one fails and the likely missing permission. It also warns when a token
carries write scopes (`repo`, `workflow`, `admin:*`, …): ci-brake never needs
them, except that organization billing on a classic token currently requires
`repo` or `admin:org`. Keep such a token as `CI_BRAKE_BILLING_TOKEN` only, in
the trusted process.

### `GITHUB_TOKEN` inside Actions

The workflow `GITHUB_TOKEN` cannot read any billing endpoint. A workflow that
runs ci-brake in billing mode needs a separate billing-capable secret in
`CI_BRAKE_BILLING_TOKEN`. `GITHUB_TOKEN` is fine for every repository read,
including check-run annotations.

Keep that secret out of any job that runs code from a branch an agent can
push to: such a job hands the credential to the agent. The
[Actions recipe](integrations.md#github-actions-recipe) collects facts in a
separate default-branch workflow behind a reviewed environment, and the
pull-request gates only run `check --facts` without it.

### Check-run annotations

Ignore rules with `annotationPrefix` read the failure annotations of a failed
job (`GET /repos/{owner}/{repo}/check-runs/{id}/annotations`). That needs
"Checks: read", which GitHub App installation tokens and the workflow
`GITHUB_TOKEN` can have and fine-grained personal access tokens cannot. When
the annotations cannot be read, the run's detail is left out and the run
keeps counting as a failure: an ignore rule then never applies, which errs
toward pausing.

## Credential separation (the recommended pattern)

Split the work between two kinds of process:

1. **A trusted process** holds the billing-capable credential and collects
   facts on a schedule:

   ```sh
   CI_BRAKE_BILLING_TOKEN=… CI_BRAKE_TOKEN=… \
     ci-brake facts --out /srv/ci-brake/facts.json
   ```

   This can be a scheduled job on a machine the agents cannot reach, or a
   supervisor process that starts the agents. It must refresh the file more
   often than `decision.maxFactsAgeSeconds` (default 600 seconds).

2. **Worker agents** check against that file and hold no billing token:

   ```sh
   ci-brake check --intent merge --facts /srv/ci-brake/facts.json --json
   ```

   Agent hooks take the same option (`ci-brake hook claude-code --facts …`).
   Facts older than `decision.maxFactsAgeSeconds` at evaluation time pause
   with `facts.stale`, so a collector that stops running stops the agents
   rather than leaving them on old numbers.

Things to get right:

- **The workers must not be able to write the facts file.** Facts are plain
  JSON and are not signed. A worker that can write the file can write any
  facts it likes. Put it where the workers' user can only read it.
  `ci-brake facts` writes the file with mode 0600, readable by its owner
  only. For workers running as another user, put them in a group, give the
  directory that group (and no write permission for it), and use
  `ci-brake facts --out <file> --group-readable`, which writes mode 0640;
  see [cli.md](cli.md#facts).
- **The workers must not be able to write ci-brake either.** A hook that
  runs `node_modules/.bin/ci-brake` from a project the agent can write runs
  whatever the agent puts there; see
  [enforcement-model.md](enforcement-model.md#the-stronger-setup-ci-brake-outside-the-project).
- **The policy still has to come from somewhere.** With `--facts`, ci-brake
  reads no GitHub data for the decision, but it still loads the policy. From
  the working tree it is untrusted (see below). Reading it from the default
  branch needs a repository token with "Contents: read" (unless the
  repository is public). That token can be read-only and has nothing to do
  with billing.
- A facts file contains no tokens, but it does contain repository data:
  account and repository names, branch names, PR numbers and authors,
  workflow names and the text of failure annotations. Treat it as internal.

## Trusted configuration

The policy decides every limit, so where it is read from matters.

- **Working tree** (`--config <path>`, or the default
  `.github/ci-brake.json` in the checkout): whoever runs the check can edit
  the file. An agent could raise the allocation or add an exception, then
  check against its own policy. Reports built from such a file carry a
  `config.untrusted` notice.
- **Default branch** (`--config-from default-branch`): ci-brake reads the
  policy file from the tip of the repository's default branch, pinned to the
  commit SHA it resolved, so the branch cannot move between lookup and read.
  The repository comes from `--repository owner/name` or
  `GITHUB_REPOSITORY`, never from the `origin` remote (which whoever runs
  the check can repoint); without either, the check refuses (exit 78; a hook
  denies). A policy whose `github.repository` names a different repository
  is rejected, and the path must be a plain repository-relative path (no
  `.` or `..` segments, absolute paths or backslashes). This is the only source ci-brake marks as trusted
  (`report.config.trusted: true`, with the branch and commit in
  `report.config.ref`).

A default-branch policy is only as protected as the default branch. It helps
when changes to the branch go through review (branch protection or rulesets
requiring an approving review), so an agent cannot change the policy on its
own.

`config.untrusted` is a notice: it does not change the decision. An
orchestrator that should act only on a trusted policy checks
`report.config.trusted` itself.

## Related

- [enforcement-model.md](enforcement-model.md): what ci-brake does and does
  not enforce.
- [integrations.md](integrations.md): running the check from agent hooks and
  orchestrators.
- [support-matrix.md](support-matrix.md): which account and token types are
  supported.
