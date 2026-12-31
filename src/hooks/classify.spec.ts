import { describe, expect, it } from 'vitest';

import type { Intent } from '../types.js';
import { classifyCommand } from './classify.js';

type Row = [command: string, intents: Intent[]];

function expectIntents(command: string, intents: Intent[], uncertain = false): void {
  const r = classifyCommand(command);
  expect({ command, intents: r.intents, uncertain: r.uncertain }).toEqual({ command, intents, uncertain });
}

describe('classifyCommand: GitHub CLI', () => {
  const rows: Row[] = [
    ['gh pr create --title t --body b', ['open-pr']],
    ['gh pr new -t t -b b', ['open-pr']],
    ['gh pr create --draft --fill', ['open-draft-pr']],
    ['gh pr create -d --fill', ['open-draft-pr']],
    ['gh pr create --draft=false --fill', ['open-pr']],
    ['gh pr ready 12', ['ready-pr']],
    ['gh pr ready 12 --undo', []],
    ['gh pr merge 12 --squash --delete-branch', ['merge']],
    ['gh pr merge --auto --squash 12', ['merge']],
    ['gh pr merge 12 --disable-auto', []],
    ['gh -R octo/demo pr merge 12', ['merge']],
    ['gh pr merge -R octo/demo 12', ['merge']],
    ['gh workflow run ci.yml --ref main', ['dispatch']],
    ['gh run rerun 123 --failed', ['rerun']],
    ['gh run cancel 123', ['cancel']],
    ['gh release create v1.2.3 --generate-notes', ['release']],
    ['gh release edit v1.2.3 --draft=false', ['release']],
    // reads and other writes that start no CI
    ['gh pr view 12', []],
    ['gh pr list --state open', []],
    ['gh pr checks 12', []],
    ['gh pr comment 12 --body hi', []],
    ['gh run list', []],
    ['gh run view 123 --log-failed', []],
    ['gh run watch 123', []],
    ['gh workflow list', []],
    ['gh release view v1', []],
    ['gh issue create --title t', []],
    ['gh auth status', []],
    ['gh --version', []],
    ['gh', []],
  ];
  it.each(rows)('%s', (command, intents) => expectIntents(command, intents));
});

describe('classifyCommand: gh api', () => {
  const rows: Row[] = [
    ['gh api -X PUT repos/octo/demo/pulls/12/merge', ['merge']],
    ['gh api --method PUT /repos/{owner}/{repo}/pulls/12/merge -f merge_method=squash', ['merge']],
    ['gh api --method=PUT repos/octo/demo/pulls/12/merge', ['merge']],
    ['gh api -XPUT repos/octo/demo/pulls/12/merge', ['merge']],
    ['gh api repos/octo/demo/pulls/12/merge -f merge_method=squash', ['merge']], // fields imply POST
    ['gh api repos/octo/demo/pulls/12/merge', []], // GET: is it merged?
    ['gh api repos/octo/demo/actions/workflows/ci.yml/dispatches -f ref=main', ['dispatch']],
    ['gh api -X POST repos/octo/demo/dispatches -f event_type=go', ['dispatch']],
    ['gh api -X POST repos/octo/demo/actions/runs/9/rerun', ['rerun']],
    ['gh api -X POST repos/octo/demo/actions/runs/9/rerun-failed-jobs', ['rerun']],
    ['gh api -X POST repos/octo/demo/actions/jobs/77/rerun', ['rerun']],
    ['gh api -X POST repos/octo/demo/check-suites/5/rerequest', ['rerun']],
    ['gh api -X POST repos/octo/demo/actions/runs/9/cancel', ['cancel']],
    ['gh api -X POST repos/octo/demo/actions/runs/9/force-cancel', ['cancel']],
    ['gh api repos/octo/demo/releases -f tag_name=v1', ['release']],
    ['gh api repos/octo/demo/releases', []],
    ['gh api repos/octo/demo/pulls -f title=t -f head=x -f base=main', ['open-pr']],
    ['gh api repos/octo/demo/pulls -f title=t -F draft=true', ['open-draft-pr']],
    ['gh api repos/octo/demo/pulls --input body.json', ['open-pr']],
    ['gh api repos/octo/demo/pulls', []],
    ['gh api -X PUT repos/octo/demo/pulls/3/update-branch', ['push']],
    ['gh api repos/octo/demo/git/refs -f ref=refs/heads/x -f sha=abc', ['push']],
    ['gh api -X PATCH repos/octo/demo/git/refs/heads/x -f sha=abc', ['push']],
    ['gh api -X PUT repos/octo/demo/contents/README.md -f message=m -f content=Zm9v', ['push']],
    ['gh api repos/octo/demo/merges -f base=main -f head=x', ['push']],
    ['gh api -X DELETE repos/octo/demo/git/refs/heads/x', []],
    ['gh api repos/octo/demo/actions/runs --paginate', []],
    ['gh api https://api.github.com/repos/octo/demo/pulls/12/merge -X PUT', ['merge']],
    ["gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: \"X\"}) { clientMutationId } }'", ['merge']],
    ["gh api graphql -f query='mutation { enablePullRequestAutoMerge(input: {pullRequestId: \"X\"}) { clientMutationId } }'", ['merge']],
    ["gh api graphql -f query='mutation { markPullRequestReadyForReview(input: {pullRequestId: \"X\"}) { clientMutationId } }'", ['ready-pr']],
    ["gh api graphql -f query='mutation { createPullRequest(input: {}) { pullRequest { number } } }'", ['open-pr']],
    ["gh api graphql -f query='mutation { disablePullRequestAutoMerge(input: {}) { clientMutationId } }'", []],
    ["gh api graphql -f query='query { viewer { login } }'", []],
  ];
  it.each(rows)('%s', (command, intents) => expectIntents(command, intents));
});

describe('classifyCommand: git push', () => {
  const rows: Row[] = [
    ['git push', ['push']],
    ['git push -u origin feature/x', ['push']],
    ['git push --force-with-lease', ['push']],
    ['git push --tags', ['push']],
    ['git -C /work/repo push origin HEAD', ['push']],
    ['git -c core.sshCommand=ssh push', ['push']],
    ['git push origin --delete old-branch', ['push']], // can still trigger `delete` workflows: kept conservative
    ['git subtree push --prefix lib origin main', ['push']],
    // A dry run updates no remote ref, so no CI starts: deliberately not a push.
    ['git push --dry-run', []],
    ['git push -n origin main', []],
    ['git status', []],
    ['git commit -m "git push later"', []],
    ['git log --oneline', []],
    ['git pull', []],
    ['git fetch --prune origin', []],
  ];
  it.each(rows)('%s', (command, intents) => expectIntents(command, intents));
});

describe('classifyCommand: curl and wget', () => {
  const rows: Row[] = [
    ['curl -X PUT -H "Authorization: Bearer $T" https://api.github.com/repos/octo/demo/pulls/1/merge', ['merge']],
    ['curl -XPOST https://api.github.com/repos/octo/demo/actions/workflows/ci.yml/dispatches -d \'{"ref":"main"}\'', ['dispatch']],
    ['curl -d \'{"ref":"main"}\' https://api.github.com/repos/octo/demo/actions/workflows/ci.yml/dispatches', ['dispatch']],
    ['curl --request POST --url https://api.github.com/repos/octo/demo/actions/runs/5/rerun', ['rerun']],
    ['curl https://api.github.com/repos/octo/demo/pulls/1', []],
    ['curl -s https://api.github.com/repos/octo/demo/actions/runs', []],
    ['curl -X POST https://example.com/repos/octo/demo/pulls/1/merge', []],
    ['curl -X PUT https://ghe.example.com/api/v3/repos/octo/demo/pulls/1/merge', ['merge']],
    ['curl -d \'{"query":"mutation { mergePullRequest(input:{}) { clientMutationId } }"}\' https://api.github.com/graphql', ['merge']],
    ['wget --method=POST https://api.github.com/repos/octo/demo/actions/runs/5/rerun', ['rerun']],
    ["wget --post-data='{}' https://api.github.com/repos/octo/demo/dispatches", ['dispatch']],
    ['wget https://api.github.com/repos/octo/demo', []],
  ];
  it.each(rows)('%s', (command, intents) => expectIntents(command, intents));
});

describe('classifyCommand: shell structure', () => {
  const rows: Row[] = [
    ['cd /work/repo && gh pr merge 12', ['merge']],
    ['npm test && git push', ['push']],
    ['false || gh pr merge 12', ['merge']],
    ['echo start; git push; echo done', ['push']],
    ['git push | tee log.txt', ['push']],
    ['git push &', ['push']],
    ['npm test\ngit push origin HEAD', ['push']],
    ['git add -A && git commit -m wip && git push && gh pr create --fill', ['push', 'open-pr']],
    ['gh pr merge 1 && gh pr merge 2', ['merge']],
    ['echo "$(gh pr merge 12)"', ['merge']],
    ['echo `gh pr merge 12`', ['merge']],
    ['x=$(gh pr merge 12)', ['merge']],
    ['diff <(gh pr view 1) <(git push)', ['push']],
    ["bash -c 'gh pr merge 12'", ['merge']],
    ["sh -c 'cd x && git push'", ['push']],
    ["bash -lc 'gh workflow run ci.yml'", ['dispatch']],
    ['zsh -c "git push"', ['push']],
    ["bash -c \"bash -c 'gh pr merge 1'\"", ['merge']],
    ["eval 'gh pr merge 12'", ['merge']],
    ['pwsh -Command gh pr merge 12', ['merge']],
    ['bash <<EOF\ngh pr merge 12\nEOF', ['merge']],
    ['cat <<EOF | bash\ngit push\nEOF', ['push']],
    ["bash <<< 'gh pr merge 12'", ['merge']],
    ["echo 'gh pr merge 12' | sh", ['merge']],
    ["printf 'git push\\n' | bash", ['push']],
    ['cat <<EOF > notes.txt\ngh pr merge 12\nEOF', []], // a here-document written to a file is not run
    ['( cd sub && git push )', ['push']],
    ['{ git push; }', ['push']],
    ['if true; then gh pr merge 1; fi', ['merge']],
    ['for b in a b; do git push origin $b; done', ['push']],
    ['git push 2>&1 | tail -n 5', ['push']],
    ['git push > out.log 2>&1', ['push']],
    ['git push &> out.log', ['push']],
    ['# gh pr merge 1\necho hi', []],
    ['gh pr view 1 # then gh pr merge 1', []],
    ['gh pr merge 1 \\\n  --squash', ['merge']],
  ];
  it.each(rows)('%s', (command, intents) => expectIntents(command, intents));
});

describe('classifyCommand: wrappers, assignments and paths', () => {
  const rows: Row[] = [
    ['GH_TOKEN=x gh pr merge 12', ['merge']],
    ['A=1 B=2 git push', ['push']],
    ['env gh pr merge 12', ['merge']],
    ['env -i PATH=/usr/bin gh pr merge 12', ['merge']],
    ["env -S 'gh pr merge 12'", ['merge']],
    ['command gh pr merge 12', ['merge']],
    ['exec git push', ['push']],
    ['time git push', ['push']],
    ['nice -n 10 git push', ['push']],
    ['sudo -u builder git push', ['push']],
    ['echo 12 | xargs gh pr merge', ['merge']],
    ['echo 12 | xargs -n 1 -I {} gh pr merge {}', ['merge']],
    ['timeout 60 git push', ['push']],
    ['nohup git push', ['push']],
    ['/usr/bin/gh pr merge 12', ['merge']],
    ['/opt/homebrew/bin/git push', ['push']],
    ['C:\\tools\\gh.exe pr merge 12', ['merge']],
    ["'gh' pr merge 12", ['merge']],
    ['g""h pr merge 12', ['merge']],
    ['g\\h pr merge 12', ['merge']],
    ['"/usr/local/bin/gh" pr merge 12', ['merge']],
    ['gh pr "merge" 12', ['merge']],
    ['command -v gh', []],
  ];
  it.each(rows)('%s', (command, intents) => expectIntents(command, intents));
});

describe('classifyCommand: quoted text is not executed', () => {
  const rows: Row[] = [
    ['echo "gh pr merge 12"', []],
    ["echo 'git push'", []],
    ['git commit -m "then gh pr merge"', []],
    ['grep -r "gh pr merge" docs/', []],
    ["rg 'git push' -n", []],
    ['printf "%s\\n" "gh workflow run"', []],
    ['ghost pr merge 1', []],
    ['gh-dash pr merge', []],
    ['legit push', []],
  ];
  it.each(rows)('%s', (command, intents) => expectIntents(command, intents));
});

describe('classifyCommand: recover declaration', () => {
  const rows: Row[] = [
    ['CI_BRAKE_INTENT=recover gh pr merge 12', ['recover']],
    ['CI_BRAKE_INTENT=recover git push', ['recover']],
    ['env CI_BRAKE_INTENT=recover git push', ['recover']],
    ['CI_BRAKE_INTENT=recover gh workflow run ci.yml', ['recover']],
    ['CI_BRAKE_INTENT=recover gh run rerun 9', ['recover']],
    ['CI_BRAKE_INTENT=recover gh pr ready 3', ['recover']],
    ["CI_BRAKE_INTENT=recover bash -c 'git push'", ['recover']],
    // Releases are never recovery, and cancel stays cancel.
    ['CI_BRAKE_INTENT=recover gh release create v1', ['release']],
    ['CI_BRAKE_INTENT=recover gh run cancel 9', ['cancel']],
    // The declaration covers only its own segment.
    ['CI_BRAKE_INTENT=recover git push && gh pr merge 1', ['recover', 'merge']],
    ['CI_BRAKE_INTENT=other gh pr merge 1', ['merge']],
    // An exported variable is not a per-command declaration.
    ['export CI_BRAKE_INTENT=recover; gh pr merge 1', ['merge']],
  ];
  it.each(rows)('%s', (command, intents) => expectIntents(command, intents));

  it('labels the declaration in matched', () => {
    expect(classifyCommand('CI_BRAKE_INTENT=recover gh pr merge 1').matched).toEqual(['gh pr merge (declared recover)']);
  });
});

describe('classifyCommand: uncertain input fails closed', () => {
  it.each([
    'gh pr merge 12 "unterminated',
    "git push 'unterminated",
    'echo $(gh pr merge 1',
    'echo `git push',
    'curl -X POST "https://api.github.com/repos/o/r/dispatches',
    'gh pr $ACTION 12', // a GitHub CLI subcommand we cannot read
    'gh $(echo pr) merge 1',
    'git $SUB origin',
    'gh api -X PUT "$URL"',
    'bash -c "$SCRIPT gh pr merge"',
  ])('%s', (command) => {
    const r = classifyCommand(command);
    expect(r.uncertain).toBe(true);
    expect(r.matched.some((m) => m.startsWith('uncertain:'))).toBe(true);
  });

  it.each(['echo "unterminated', "ls 'x", 'echo $(date'])('unparseable text without GitHub signs is not uncertain: %s', (command) => {
    expect(classifyCommand(command)).toEqual({ intents: [], uncertain: false, matched: [], declared: [] });
  });

  it('gh api reads to an expanded endpoint stay silent', () => {
    expectIntents('gh api "$URL"', []);
  });
});

/**
 * Known bypasses. The adapter sees only the command string; these forms run
 * a CI action it cannot see. They are documented, not detected.
 */
describe('classifyCommand: documented non-detection', () => {
  it.each([
    ['$GH pr merge 12', 'command name held in a variable'],
    ['X=gh; $X pr merge 12', 'command name held in a variable'],
    ["alias m='gh pr merge'; m 12", 'shell alias'],
    ['./scripts/ship.sh', 'script file'],
    ['bash scripts/ship.sh', 'script file run by a shell'],
    ['npm run release', 'package script'],
    ['make deploy', 'Makefile target'],
    ['git p', 'git alias'],
    ['gh m 12', 'gh alias'],
    ['python3 -c "import os; os.system(\'gh pr merge 12\')"', 'another interpreter'],
    ['echo Z2ggcHIgbWVyZ2UgMTI= | base64 -d | sh', 'encoded command'],
    ['node -e "require(\'child_process\').execSync(\'git push\')"', 'another interpreter'],
  ])('%s (%s)', (command) => {
    const r = classifyCommand(command);
    expect(r.intents).toEqual([]);
    expect(r.uncertain).toBe(false);
  });
});

describe('classifyCommand: here-documents inside substitutions (the usual PR body)', () => {
  const rows: Row[] = [
    ["gh pr create --title t --body \"$(cat <<'EOF'\nDon't stop\nEOF\n)\"", ['open-pr']],
    [
      "gh pr create --title \"Fix the cache\" --body \"$(cat <<'EOF'\n## Summary\n- Don't \"quote\" `this` or $(that) or 'it\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\nEOF\n)\"",
      ['open-pr'],
    ],
    // Claude Code's usual multi-line form.
    [
      "git push -u origin HEAD && gh pr create --title \"feat: add the thing\" --body \"$(cat <<'EOF'\n## Summary\n- Adds the thing; it's small\n\n## Test plan\n- [ ] run `npm test`\nEOF\n)\"",
      ['push', 'open-pr'],
    ],
    ['gh pr create --body "$(cat <<EOF\nit\'s unquoted\nEOF\n)"', ['open-pr']],
    ["gh pr create --body \"$(cat <<-'EOF'\n\tit's tab-stripped\n\tEOF\n)\"", ['open-pr']],
    ["gh pr create --title \"$(cat <<'A'\nit's\nA\n)\" --body \"$(cat <<'B'\nthat's\nB\n)\"", ['open-pr']],
    ["x=$(cat <<'A' <<'B'\nit's\nA\nthat's\nB\n) && git push", ['push']],
    ['git commit -m "$(cat <<\'EOF\'\nwon\'t merge: gh pr merge 1\nEOF\n)"', []],
    // An unquoted body expands: its substitutions run.
    ['cat <<EOF\n$(gh pr merge 1)\nEOF', ['merge']],
    ["cat <<'EOF'\n$(gh pr merge 1)\nEOF", []],
    ['echo "$(cat <<EOF\n$(git push)\nEOF\n)"', ['push']],
    // A comment inside a substitution may hold a lone quote.
    ['x=$(\n  # don\'t\n  git push\n)', ['push']],
  ];
  it.each(rows)('%s', (command, intents) => expectIntents(command, intents));
});

describe('classifyCommand: arithmetic is not a here-document', () => {
  const rows: Row[] = [
    ['((x <<= 1))\ngh pr merge 1', ['merge']],
    ['((m = 1 << 4))\ngit push', ['push']],
    ['echo $((1 << 4))\ngit push', ['push']],
    ['(( $(gh pr merge 1) ))', ['merge']],
    ['((cd sub && git push))', ['push']],
  ];
  it.each(rows)('%s', (command, intents) => expectIntents(command, intents));
});

describe('classifyCommand: more GitHub CLI, REST and GraphQL', () => {
  const rows: Row[] = [
    ['gh pr reopen 12', ['open-pr']],
    ['gh pr close 12 && gh pr reopen 12', ['open-pr']],
    ['gh pr update-branch 12 --rebase', ['push']],
    ['gh pr revert 12', ['open-pr']],
    ['gh repo sync', ['push']],
    ['gh repo sync owner/fork --source owner/upstream', ['push']],
    ['gh release edit v1 --draft=f', ['release']],
    ['gh api -X POST repos/o/r/merge-upstream -f branch=main', ['push']],
    ['gh api -X PATCH repos/o/r/pulls/5 -f state=open', ['open-pr']],
    ['gh api -X PATCH repos/o/r/pulls/5 -f title=x', []],
    ['gh api -X POST repos/o/r/actions/runs/9/approve', ['rerun']],
    ['curl -X PATCH -d \'{"state":"open"}\' https://api.github.com/repos/o/r/pulls/5', ['open-pr']],
    ["gh api graphql -f query='mutation { enqueuePullRequest(input: {}) { clientMutationId } }'", ['merge']],
    ["gh api graphql -f query='mutation { reopenPullRequest(input: {}) { clientMutationId } }'", ['open-pr']],
    ["gh api graphql -f query='mutation { updateRef(input: {}) { clientMutationId } }'", ['push']],
    ["gh api graphql -f query='mutation { createRef(input: {}) { clientMutationId } }'", ['push']],
    ['git send-pack origin main', ['push']],
  ];
  it.each(rows)('%s', (command, intents) => expectIntents(command, intents));
});

describe('classifyCommand: other version-control front ends', () => {
  const rows: Row[] = [
    ['jj git push', ['push']],
    ['jj git push --dry-run', []],
    ['jj git fetch', []],
    ['gt submit', ['push', 'open-pr']],
    ['gt ss', ['push', 'open-pr']],
    ['gt merge', ['merge']],
    ['gt log', []],
    ['sl pr submit', ['push', 'open-pr']],
    ['sl push --to main', ['push']],
    ['sl status', []],
    ['git town sync', ['push']],
    ['git town propose', ['push', 'open-pr']],
    ['git town ship', ['push', 'merge']],
    ['git-town sync', ['push']],
    ['git town status', []],
  ];
  it.each(rows)('%s', (command, intents) => expectIntents(command, intents));
});

describe('classifyCommand: curl option clusters, HTTPie, xh and PowerShell', () => {
  const rows: Row[] = [
    ['curl -sX PUT https://api.github.com/repos/o/r/pulls/1/merge', ['merge']],
    ['curl -fsSLX POST https://api.github.com/repos/o/r/actions/runs/5/rerun', ['rerun']],
    ['curl -sd \'{"ref":"main"}\' https://api.github.com/repos/o/r/actions/workflows/ci.yml/dispatches', ['dispatch']],
    ['curl -XPOST https://api.github.com/repos/o/r/actions/runs/5/rerun', ['rerun']],
    ['curl -sH "Accept: application/json" -X POST https://api.github.com/repos/o/r/dispatches', ['dispatch']],
    ['curl -s -o out.json https://api.github.com/repos/o/r/actions/runs', []],
    ['curl -sL https://api.github.com/repos/o/r/pulls/1', []],
    ['http POST api.github.com/repos/o/r/actions/workflows/ci.yml/dispatches ref=main', ['dispatch']],
    ['http api.github.com/repos/o/r/dispatches event_type=go', ['dispatch']],
    ['http PUT https://api.github.com/repos/o/r/pulls/1/merge "Authorization:Bearer x"', ['merge']],
    ['http api.github.com/repos/o/r/pulls/1 "Authorization:Bearer x"', []],
    ['xh post api.github.com/repos/o/r/actions/runs/5/rerun', ['rerun']],
    ['Invoke-RestMethod -Method Post -Uri https://api.github.com/repos/o/r/actions/workflows/ci.yml/dispatches -Body x', ['dispatch']],
    ['irm https://api.github.com/repos/o/r/pulls/1/merge -Method PUT', ['merge']],
    ['iwr -UseBasicParsing -Uri https://api.github.com/repos/o/r/actions/runs/5/rerun -Method:Post', ['rerun']],
    ['Invoke-WebRequest https://api.github.com/repos/o/r/pulls/1', []],
    ['iex "gh pr merge 1"', ['merge']],
    ["Invoke-Expression 'git push'", ['push']],
    ["Start-Process gh 'pr merge 1'", ['merge']],
    ['Start-Process -FilePath gh -ArgumentList pr,merge,1', ['merge']],
    ['Start-Process notepad', []],
  ];
  it.each(rows)('%s', (command, intents) => expectIntents(command, intents));
});

describe('classifyCommand: more wrappers', () => {
  const rows: Row[] = [
    ['setsid git push', ['push']],
    ['setsid -f gh pr merge 1', ['merge']],
    ['stdbuf -oL git push', ['push']],
    ['stdbuf -o L -e L git push', ['push']],
    ['flock /tmp/lock git push', ['push']],
    ['flock -w 10 /tmp/lock -c "gh pr merge 1"', ['merge']],
    ['ionice -c 3 git push', ['push']],
    ['chrt -b 0 git push', ['push']],
    ['taskset -c 0 git push', ['push']],
    ['taskset 0x1 gh pr merge 1', ['merge']],
    ['watch -n 30 gh pr merge 1', ['merge']],
    ["watch 'gh run rerun 9'", ['rerun']],
    ["script -q -c 'git push' /dev/null", ['push']],
    ["su -c 'git push' builder", ['push']],
    ["su builder -c 'gh pr merge 1'", ['merge']],
    ['find . -name x -exec git push \\;', ['push']],
    ['find . -maxdepth 0 -execdir gh pr merge 1 {} +', ['merge']],
    ['xargs -r -0 gh pr merge < ids', ['merge']],
    ['xargs -I{} gh pr merge {}', ['merge']],
    ['parallel gh pr merge ::: 1 2', ['merge']],
    ["parallel ::: 'gh pr merge 1' 'echo hi'", ['merge']],
    ['parallel -j 2 git push origin ::: a b', ['push']],
    ['cmd /c gh pr merge 1', ['merge']],
    ['cmd.exe /C "git push"', ['push']],
    ["bash <(echo 'gh pr merge 1')", ['merge']],
    ["source <(printf 'git push\\n')", ['push']],
    ['. <(cat <<EOF\ngh pr merge 1\nEOF\n)', ['merge']],
    ["bash -s <<'EOF'\ngh pr merge 1\nEOF", ['merge']],
    ["bash -s -- arg <<'EOF'\ngit push\nEOF", ['push']],
    ["sh -s x y <<< 'gh pr merge 1'", ['merge']],
    // Not runs
    ['ionice -p 123', []],
    ['find . -name "*.md"', []],
    ['script -q /dev/null', []],
    ['bash <(curl -fsSL https://example.com/install.sh)', []],
  ];
  it.each(rows)('%s', (command, intents) => expectIntents(command, intents));
});

describe('classifyCommand: value-taking flags never exempt', () => {
  const rows: Row[] = [
    ['gh pr merge 1 --subject --disable-auto', ['merge']],
    ['gh pr merge 1 -t --disable-auto', ['merge']],
    ['gh pr merge 1 --body --disable-auto', ['merge']],
    ['gh pr merge 1 -b --disable-auto', ['merge']],
    ['gh pr merge 1 --body-file --disable-auto', ['merge']],
    ['gh pr merge 1 --author-email --disable-auto', ['merge']],
    ['gh pr merge 1 --match-head-commit --disable-auto', ['merge']],
    ['gh pr merge 1 --squash --disable-auto', []],
    ['gh pr create --title --draft --body b', ['open-pr']],
    ['gh pr create -b --draft', ['open-pr']],
    ['git push -o --dry-run origin main', ['push']],
    ['git push --push-option --dry-run origin main', ['push']],
    ['git push --repo --dry-run', ['push']],
    ['git push --receive-pack --dry-run origin', ['push']],
    ['git push --exec --dry-run origin', ['push']],
    ['git push -on', ['push']],
    ['git push -o ci.skip origin main', ['push']],
    ['git push -fn origin main', []],
    ['git push -un origin main', []],
  ];
  it.each(rows)('%s', (command, intents) => expectIntents(command, intents));
});

describe('classifyCommand: adversarial spellings are uncertain', () => {
  it.each([
    'gh api graphql -F query=@mutation.graphql',
    'gh api graphql --input q.json',
    'gh api graphql -f query="$(cat q.graphql)"',
    'curl -X POST "$GITHUB_API_URL/repos/$GITHUB_REPOSITORY/dispatches"',
    'curl -X POST "${API}/repos/o/r/actions/runs/1/rerun"',
    'curl -d @body.json "$API/repos/o/r/pulls"',
    'http POST "$API/repos/o/r/dispatches"',
    '"$(command -v gh)" pr merge 1',
    '$(which gh) pr merge 1',
    '`which git` push',
    '$"gh" pr merge 1',
    "$'\\x67h' pr merge 1",
    '{gh,} pr merge 1',
    '/usr/bin/g[h] pr merge 1',
    '/usr/bin/g? pr merge 1',
    'git -c alias.p=push p',
    'git -c alias.ship="push origin" ship',
  ])('%s', (command) => {
    const r = classifyCommand(command);
    expect(r.uncertain).toBe(true);
  });
});

describe('classifyCommand: benign commands stay silent and certain', () => {
  it.each([
    'grep -r "gh pr merge" docs/',
    "echo 'git push'",
    'git commit -m "docs: explain when to run gh pr merge"',
    "git commit -m 'run git push after review'",
    'curl -s "$API_URL/health"',
    'curl -sS "$GITHUB_API_URL/repos/o/r/actions/runs"',
    'ls *.json',
    '[ -f package.json ] && npm test',
    'npm run build && npm test',
    'git -c core.pager=cat log --oneline',
    'git -c alias.lg=log lg',
    'cat <<EOF > notes.md\nthen gh pr merge\nEOF',
    'echo $((1 << 3))',
    'find . -name "*.ts" -exec grep -l push {} +',
    'xargs -n1 echo',
    'watch -n 5 kubectl get pods',
    'http GET api.example.com/items',
    'Invoke-RestMethod https://api.github.com/repos/o/r',
    'jj log',
    'gt checkout main',
  ])('%s', (command) => {
    expect(classifyCommand(command)).toMatchObject({ intents: [], uncertain: false });
  });
});

describe('classifyCommand: pathological input stays fast', () => {
  it('about 1 MB of "git" words and an unbalanced quote', () => {
    const text = `${'git '.repeat(250_000)}'`;
    const t0 = performance.now();
    const r = classifyCommand(text);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(r.intents).toEqual([]);
  });

  it('about 1 MB of mixed GitHub words without push', () => {
    const text = `${'gitx gh-dash api git '.repeat(50_000)}"`;
    const t0 = performance.now();
    classifyCommand(text);
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});

describe('classifyCommand: long padded input stays fast', () => {
  // Both inputs used to take seconds (quadratic work before the hook timer
  // starts). The bound is far above the linear cost and far below the old one.
  it('a long run of assignments before a CI command', () => {
    const t = Date.now();
    const r = classifyCommand(`${'A=1 '.repeat(60_000)}gh pr create`);
    expect(Date.now() - t).toBeLessThan(2000);
    expect(r.intents).toEqual(['open-pr']);
  });

  it('a long run of `{` in the command name', () => {
    const t = Date.now();
    const r = classifyCommand(`${'{'.repeat(150_000)},x pr create`);
    expect(Date.now() - t).toBeLessThan(2000);
    expect(r.uncertain).toBe(false);
  });

  it('still flags a brace list in the command name as obscured', () => {
    expect(classifyCommand('{g,}h pr merge 1').uncertain).toBe(true);
  });
});
