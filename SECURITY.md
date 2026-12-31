# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately, through GitHub's private
vulnerability reporting: on the repository's **Security** tab, choose
**Report a vulnerability**
([direct link](https://github.com/ahmedhesham25/ci-brake/security/advisories/new)).
Do not open a public issue, discussion or pull request for them.

Include what you found, how to reproduce it (with synthetic data only; never
send real tokens, billing data or private repository content), and the
ci-brake version.

ci-brake is maintained by one person, so reports are handled on a
best-effort basis. You will get a reply in the advisory thread; the fix and
the advisory are published together, crediting you if you wish. Please keep
the details private until then.

## Supported versions

ci-brake is below 1.0. Security fixes go into the latest 0.x release only;
upgrade to it to receive them.

## Threat model, in brief

ci-brake is an advisory check, not a security boundary. It cannot stop a
caller that decides to bypass it; see
[docs/enforcement-model.md](docs/enforcement-model.md) for what it does and
does not enforce, and the known bypasses.

What ci-brake does protect:

- **Credentials.** The billing-capable token is the most sensitive thing
  ci-brake touches. The recommended setup keeps it in a trusted process and
  out of the agents' environment
  ([docs/permissions.md](docs/permissions.md#credential-separation-the-recommended-pattern)).
- **Read-only access.** The GitHub transport issues only `GET` requests, to
  API paths only.
- **Fail-closed decisions.** Missing, stale, truncated, contradictory or
  unreadable data pauses instead of proceeding
  ([docs/decisions.md](docs/decisions.md#unknown-states-fail-closed)).
- **No granted permissions.** The agent hook adapters only ever withhold
  permission (deny) or give no opinion. They never output `allow`.

## Token handling

- Tokens are read from environment variables or `gh auth token`
  ([docs/permissions.md](docs/permissions.md#where-tokens-come-from)) and held
  in memory only.
- Tokens are never printed, logged, or written into facts files or reports.
  Error messages describe the failed request in plain words (the endpoint
  path, without its query string, and the repository or account name) and,
  at most, a shortened copy of GitHub's own error message. Network errors
  carry only an error code. Unexpected errors are reported by their name
  only (`unexpected internal error (TypeError)`), never their message, in the
  CLI (exit 70) and in the hook (a `hook.error` deny). A policy file with a
  JSON syntax error is reported by line and column, never with the text
  around the error.
- `CI_BRAKE_DEBUG=1` prints an unexpected error's message and stack to
  stderr, labelled `ci-brake debug (may contain sensitive data)`. That text
  can contain tokens, paths or source text; read it before sharing it, and
  don't set the variable in an agent's environment. It never goes to stdout,
  JSON or facts files.
- As a second line of defence, known token values are scrubbed from output:
  as text in human output, field by field in JSON and facts files. If a
  token value would still be written, the JSON is withheld (exit 70) and
  the facts file is not written.
- Reports and diagnostics may name *where* a token came from (for example
  `CI_BRAKE_BILLING_TOKEN`), never its value.
- A token is sent only to the GitHub API base URL. Pagination links that
  point to another origin are refused, and HTTP redirects are never
  followed.
- `gh auth token` is asked for the github.com token by name
  (`--hostname github.com`).
- `doctor` runs a configured hook command only when it is a plain ci-brake
  invocation, without a shell, and with a minimal environment that holds no
  token variable.
- The billing token is sent only to the billing endpoint; repository reads
  use the repository token.

Facts files contain no tokens, but they do contain repository data: account
and repository names, branch names, pull request numbers and authors,
workflow names and the text of failure annotations. Handle them as internal
data.

## What counts as a vulnerability

For example:

- a token, or part of one, appearing in output, logs, facts or reports;
- a credential sent to a host other than the configured GitHub API;
- any request other than a read;
- a crafted GitHub response, facts file or policy that makes ci-brake
  `proceed` where these docs say it fails closed;
- a hook adapter output that grants permission, or an exit code other than
  0 or 2 from the adapter;
- `doctor` executing a command from the repository other than a plain
  ci-brake invocation, or passing it a credential.

Ways an agent can avoid the check that are already listed in
[docs/enforcement-model.md](docs/enforcement-model.md#known-bypasses) are
known limitations. New ways to hide a CI command from the hook classifier
are welcome as ordinary issues.
