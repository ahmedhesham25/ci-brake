# Contributing

Thank you for helping. This page covers setup and the rules that keep
ci-brake small and predictable.

## Setup

Requires Node.js 22 or later.

```sh
npm ci
npm run check   # typecheck, build, tests
```

`npm test` runs the tests alone; `npm run typecheck` the type check alone.

## Rules

### Zero runtime dependencies

ci-brake has no `dependencies`, only `devDependencies`. It runs next to
credentials and inside agent hooks, so every runtime dependency would be
supply-chain surface and start-up time. Use the Node standard library. If
something seems to need a package, open an issue first.

### No lifecycle scripts

`package.json` has no `preinstall`, `install`, `postinstall` or `prepare`
scripts, and must not gain any. Installing ci-brake runs no code.

### Schema versioning

Three formats cross process boundaries, each at version 1:

| Format | Schema | Version field |
|---|---|---|
| Policy (config) | [`schema/config.v1.json`](schema/config.v1.json) | `version` |
| Facts | [`schema/facts.v1.json`](schema/facts.v1.json) | `schemaVersion` |
| Report | [`schema/report.v1.json`](schema/report.v1.json) | `schemaVersion` |

- **Within v1, changes are additive only**: new optional fields, new reason
  codes, new enum values that older readers can ignore. Renaming or removing
  a field, or changing what a field means, needs a new version.
- The facts validator accepts unknown keys, so facts from a newer ci-brake
  still read. The policy validator rejects unknown keys, so a policy that
  uses a new field needs a ci-brake version that knows it; say so in the
  changelog.
- The validators and the JSON schemas must agree. Tests check this
  (`src/schema.spec.ts`, and the facts tests); update both together.

### Reason codes are stable API

Callers act on reason codes. A code is never renamed, and its severity never
changes within a major version. Adding a code is an additive change: add it
to `src/codes.ts`, the report schema and
[docs/decisions.md](docs/decisions.md) in the same change.

### Synthetic fixtures only

Tests and examples use synthetic data: names like `example-org`,
`example-app` and `example-owner`, made-up numbers and IDs. Never commit real
tokens, real billing figures, real organization or repository names, or
captured API responses from a real account.

### Commits

Use [Conventional Commits](https://www.conventionalcommits.org/):
`feat: …`, `fix: …`, `docs: …`, `test: …`, `chore: …`, with a scope where
it helps (`fix(policy): …`).

No Developer Certificate of Origin sign-off is required. By opening a pull
request you agree that your contribution is licensed under the project's
licence, Apache-2.0 (section 5 of the [licence](LICENSE)).

### Documentation

Behaviour changes update the matching page under [`docs/`](docs/) in the
same change. The docs describe what the code does; if the two disagree, that
is a bug in one of them.
