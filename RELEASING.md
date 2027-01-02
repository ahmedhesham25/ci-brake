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
   and provenance. The tarball's sha256 is in the run summary.
4. Approve the `npm` environment. The publish job then reads the registry
   itself, just before publishing: if the version is already on npm with
   this tarball's contents, it succeeds without publishing; if it is there
   with other contents, or the registry cannot be read, it fails and
   publishes nothing.

## Re-running a release

Either re-run button is safe: the publish job makes its own registry check
after the approval, so a re-run of failed jobs, which reuses the verify
job's outputs, cannot act on a stale answer. Two limits:

- A re-run uses the workflow file of the tagged commit, not of `main`. The
  `v0.1.0` run predates this check: re-run all of its jobs, not only the
  failed ones, so that its verify job reads the registry again.
- The tested tarball is kept for 7 days. After that, re-run all jobs.
- npm's CDN can serve a package's version list up to 5 minutes old. If a
  publish may have reached npm although the job failed, wait 5 minutes
  before re-running, or the re-run may try again and fail with
  "cannot publish over the previously published versions".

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
  the workflow runs its checks, and after the approval the publish job finds
  the same tarball on npm and publishes nothing.
- **After the first publish**: on npmjs.com, package Settings → Publishing
  access → "Require two-factor authentication and disallow tokens"; and,
  shortly before the next release (a new trusted-publisher configuration
  must publish within two days), Settings → Trusted publishing → GitHub
  Actions: user `ahmedhesham25`, repository `ci-brake`, workflow
  `release.yml`, environment `npm`, allowing `npm publish`.
