# Releasing

Maintainer notes. Not shipped in the npm package.

## Every release

1. On `main`, set `version` in `package.json`, move the `Unreleased` entry of
   `CHANGELOG.md` under the new version with today's date, and wait for CI to
   pass on that commit.
2. Check the package locally: `npm ci --ignore-scripts && npm run check &&
   npm pack`, and note the tarball's sha256.
3. Push one tag, `vX.Y.Z`, on that commit. `.github/workflows/release.yml`
   checks that the repository is public, the tag matches `package.json` and
   the commit is on `main`; runs the full check; installs and runs the packed
   tarball; then publishes exactly that tarball with npm trusted publishing
   and provenance. The tarball's sha256 is in the run summary. If the version
   is already on npm, the run checks but does not publish.

## One-time setup (before the first release)

- **Repository public**, then **private vulnerability reporting** on:
  Settings → Security → Advanced Security → Private vulnerability
  reporting → Enable. `SECURITY.md` links to it.
- **Environment `npm`**: Settings → Environments → New environment `npm`;
  deployment rule: tags `v*` only; optionally a required reviewer (leave
  "Prevent self-review" off if you release alone).
- **Tag ruleset** restricting who can create `v*` tags: Settings → Rules →
  Rulesets → New tag ruleset.
- **npm account** with two-factor authentication.
- **First publish is manual.** npm lets you configure a trusted publisher
  only for a package that already exists, so the first version is published
  from your machine: build the tarball from the tagged commit as in step 2,
  check its sha256, `npm publish ./ci-brake-X.Y.Z.tgz` and answer the 2FA
  prompt. That version carries no provenance attestation. Then push the tag:
  the workflow runs its checks and skips publishing.
- **After the first publish**: on npmjs.com, package Settings → Publishing
  access → "Require two-factor authentication and disallow tokens"; and,
  shortly before the next release (a new trusted-publisher configuration
  must publish within two days), Settings → Trusted publishing → GitHub
  Actions: user `ahmedhesham25`, repository `ci-brake`, workflow
  `release.yml`, environment `npm`, allowing `npm publish`.
