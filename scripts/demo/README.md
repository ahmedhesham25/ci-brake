# The README terminal demo

`assets/demo.gif` is rendered from `assets/demo.cast`, a recording of the real
CLI. Neither file ships in the npm package (`package.json` `files` does not
list `assets/` or `scripts/`).

## What it shows

Three real invocations of the CLI built from this checkout, on synthetic
inputs only:

1. `ci-brake check --intent open-pr --facts facts.json`: within budget, main
   green, so `proceed` (exit 0).
2. `ci-brake check --intent start --estimate 2000 --facts facts.json`: the
   estimate does not fit what is left of the allocation, so `pause` with
   `budget.estimate_exceeds_allocation` (exit 20).
3. `ci-brake hook claude-code --facts facts-main-red.json < payload.json > deny.json`:
   a Claude Code `PreToolUse` payload for `gh pr ready 42` while main is red.
   The reason goes to stderr, the deny JSON to `deny.json`, exit 2.

The inputs:

- `assets/demo/ci-brake.json`: the policy, for the made-up `demo-org/demo-app`
  (an organization, billing mode, a USD budget).
- `assets/demo/payload.json`: the hook payload.
- the facts, built by `facts.mjs` when the recording starts. `check` and
  `hook` refuse facts older than ten minutes or from another billing month,
  so they cannot be stored with fixed dates: they describe the current UTC
  month, $12.00 used, nothing billed, with main green or red.

Nothing reads a token or the network. Each run decides at the real time, so
the dates in the recording are the recording's own.

## Regenerate

Linux, with Node 22 or later, bash and util-linux `script` (the recorder
needs a pseudo-terminal), plus [agg](https://github.com/asciinema/agg) for the
GIF:

```bash
node scripts/demo/record.mjs --agg /path/to/agg
```

That builds `dist/`, records `assets/demo.cast` and renders `assets/demo.gif`.
Commit both. `--no-build` reuses the current `dist/`, `--no-gif` stops after
the cast, `AGG=/path/to/agg` works instead of `--agg`, and `agg` on `PATH` is
found on its own. Not on the 1st of a month (UTC): the facts need a reported
day before today.

To install agg without touching the system, download the release binary for
your platform from <https://github.com/asciinema/agg/releases> into a scratch
directory, compare its SHA-256 with the digest shown for the asset on the
release page (`sha256sum agg`), and `chmod +x` it. The GIF uses DejaVu Sans
Mono (`fc-list | grep "DejaVu Sans Mono"`), 16 px, the `github-dark` theme,
96×32.

### How it records

`record.mjs` starts `bash --norc --noprofile -i` with the prompt `$ ` inside
`script`, in a fresh working directory at `/tmp/demo-app` (a fixed, neutral
path, because the policy path appears in the output; `--workdir` changes it).
`ci-brake` on `PATH` is a shim for `node dist/cli/bin.js`, so the command line
reads as it would after `npm install -g`. It types each line key by key and
records everything the terminal prints, with its real timing. The captions
are bash comments. Between scenes it presses Ctrl-L, which clears the screen.

Before writing anything it checks that the run shows the expected decisions
and exit codes (0, 20, 2) and that the output contains no username, hostname,
home directory or other local path. If the CLI's wording changes, edit the
`EXPECT` patterns at the top of `record.mjs`; to change the scenes, edit
`SCRIPT`.
