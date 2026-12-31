#!/bin/bash
# Offline end-to-end check of the ci-brake hook adapter inside real Claude Code
# and Codex CLI processes. The "model" is a local fake server that asks for one
# shell command; no model API, no GitHub, no paid calls. `gh` is a local stub.
#
# Usage: scripts/agent-e2e/run.sh [--install] [claude-code|codex|all]
#   --install     npm-install the agent CLIs into $AGENT_E2E_HOME first
# Env: AGENT_E2E_HOME (default: $TMPDIR/ci-brake-agent-e2e)
#      CLAUDE_BIN / CODEX_BIN (use existing binaries instead)
#      CLAUDE_CODE_VERSION (2.1.358) / CODEX_VERSION (0.180.0)
set -u
HERE=$(cd "$(dirname "$0")" && pwd); REPO=$(cd "$HERE/../.." && pwd)
H=${AGENT_E2E_HOME:-${TMPDIR:-/tmp}/ci-brake-agent-e2e}; mkdir -p "$H"
INSTALL=no; WHICH=all
for a in "$@"; do case $a in --install) INSTALL=yes ;; claude-code|codex|all) WHICH=$a ;; *) echo "unknown argument $a" >&2; exit 64 ;; esac; done

if [ $INSTALL = yes ]; then
  npm install --silent --prefix "$H/cc" "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION:-2.1.358}" || exit 1
  npm install --silent --prefix "$H/cx" "@openai/codex@${CODEX_VERSION:-0.180.0}" || exit 1
fi
CLAUDE=${CLAUDE_BIN:-$H/cc/node_modules/.bin/claude}; CODEX=${CODEX_BIN:-$H/cx/node_modules/.bin/codex}

# Build the adapter on its own, so the harness never depends on dist/.
rm -rf "$H/dist" && node "$REPO/node_modules/typescript/bin/tsc" -p "$REPO/tsconfig.build.json" --outDir "$H/dist" || exit 1
echo '{"type":"module"}' > "$H/dist/package.json"

FAIL=0
run_case() { # agent case fixtures command-kind expect(ran|blocked)
  local agent=$1 name=$2 kind=$3 cmdkind=$4 expect=$5
  local D="$H/cases/$agent-$name"; rm -rf "$D"; mkdir -p "$D/proj" "$D/home" "$D/bin"
  local MARK="$D/proj/RAN" PORT=$((20000 + RANDOM % 20000))
  node "$HERE/gen-fixtures.mjs" "$H/dist" "$D" "$kind" || { FAIL=1; return; }
  printf '#!/bin/sh\necho "stub gh $*" >> "%s/gh.log"\n' "$D" > "$D/bin/gh"; chmod +x "$D/bin/gh"
  local CMD="touch $MARK"
  [ "$cmdkind" = ci ] && CMD="export PATH=$D/bin:\$PATH; touch $MARK; gh pr merge 1"
  local HOOK="node $H/dist/hooks/bin.js $agent --config $D/ci-brake.json --facts $D/facts.json"
  # A broken installation: the hook program is missing, so the hook itself fails.
  [ "$name" = broken ] && HOOK="node $H/dist/hooks/missing-bin.js $agent"
  local ENTRY="{ \"type\": \"command\", \"command\": \"$HOOK\", \"timeout\": 30, \"onFailure\": \"block\" }"
  (cd "$D/proj" && git init -q .)
  if [ "$agent" = claude-code ]; then
    [ -x "$CLAUDE" ] || { echo "skip $agent: no claude binary (use --install or CLAUDE_BIN)"; return; }
    mkdir -p "$D/proj/.claude"
    echo "{ \"hooks\": { \"PreToolUse\": [ { \"matcher\": \"Bash|PowerShell|Monitor\", \"hooks\": [ $ENTRY ] } ] } }" > "$D/proj/.claude/settings.json"
    PORT=$PORT FAKE_CMD="$CMD" FAKE_LOG="$D/api.log" node "$HERE/fake-anthropic.cjs" & local SP=$!
    sleep 0.5
    (cd "$D/proj" && env -i PATH="$PATH" HOME="$D/home" CLAUDE_CONFIG_DIR="$D/home" ANTHROPIC_API_KEY=sk-ant-fake \
      ANTHROPIC_BASE_URL="http://127.0.0.1:$PORT" CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1 \
      timeout 120 "$CLAUDE" -p "run it" --output-format json --model claude-sonnet-5-6 --allowedTools Bash \
      < /dev/null > "$D/out.txt" 2> "$D/err.txt")
    kill $SP 2>/dev/null
  else
    [ -x "$CODEX" ] || { echo "skip $agent: no codex binary (use --install or CODEX_BIN)"; return; }
    mkdir -p "$D/proj/.codex"
    echo "{ \"hooks\": { \"PreToolUse\": [ { \"matcher\": \"Bash\", \"hooks\": [ $ENTRY ] } ] } }" > "$D/proj/.codex/hooks.json"
    printf 'model = "gpt-fake"\nmodel_provider = "fake"\n[model_providers.fake]\nname = "fake"\nbase_url = "http://127.0.0.1:%s/v1"\nwire_api = "responses"\nenv_key = "FAKE_KEY"\n[projects."%s"]\ntrust_level = "trusted"\n' "$PORT" "$D/proj" > "$D/home/config.toml"
    PORT=$PORT FAKE_CMD="$CMD" FAKE_LOG="$D/api.log" node "$HERE/fake-openai.cjs" & local SP=$!
    sleep 0.5
    # Hook trust is normally given once in the TUI (/hooks); headless runs bypass it explicitly.
    (cd "$D/proj" && env -i PATH="$PATH" HOME="$D/home" CODEX_HOME="$D/home" FAKE_KEY=x \
      timeout 120 "$CODEX" exec --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust "run it" \
      < /dev/null > "$D/out.txt" 2> "$D/err.txt")
    kill $SP 2>/dev/null
  fi
  local got=blocked; [ -e "$MARK" ] && got=ran
  local mark=PASS; [ "$got" = "$expect" ] || { mark=FAIL; FAIL=1; }
  printf '%-4s %-11s %-8s facts=%-11s command=%-6s expected=%-7s got=%s\n' "$mark" "$agent" "$name" "$kind" "$cmdkind" "$expect" "$got"
  grep -m1 TOOL_RESULT "$D/api.log" 2>/dev/null | cut -c1-240 | sed 's/^/     model saw: /'
}

for agent in claude-code codex; do
  [ "$WHICH" = all ] || [ "$WHICH" = "$agent" ] || continue
  "$( [ $agent = claude-code ] && echo "$CLAUDE" || echo "$CODEX")" --version 2>/dev/null | sed "s/^/$agent version: /"
  run_case "$agent" pause main-failed ci blocked
  run_case "$agent" proceed green ci ran
  run_case "$agent" non-ci main-failed plain ran
  run_case "$agent" broken green ci blocked
done
exit $FAIL
