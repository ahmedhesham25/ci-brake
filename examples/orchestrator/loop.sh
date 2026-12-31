#!/bin/sh
# Ask ci-brake before each CI-spending step of an automated loop.
# Usage: loop.sh <intent> <estimate-minutes> -- <command...>
# Needs: ci-brake (local devDependency) and jq. Anything unexpected is a pause.
set -u
intent=$1; estimate=$2; shift 2; [ "${1:-}" = "--" ] && shift

report=$(npx --no ci-brake check --intent "$intent" --estimate "$estimate" --json)
code=$?

# Only an object report counts; jq errors (not JSON, null, an array) leave these empty.
decision=$(printf '%s' "$report" | jq -r 'if type == "object" and (.reasons | type) == "array" then (.decision // empty) else empty end' 2>/dev/null)
mode=$(printf '%s' "$report" | jq -r 'if type == "object" then (.evaluation.mode? // empty) else empty end' 2>/dev/null)
# "true" only for an ISO 8601 UTC expiresAt (with a Z) that is a real date still in the future.
unexpired=$(printf '%s' "$report" | jq -r '
  if type == "object" and (.expiresAt | type) == "string"
     and (.expiresAt | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?Z$"))
  then ((.expiresAt | sub("[.][0-9]+Z$"; "Z") | fromdateiso8601) > now)
  else false end' 2>/dev/null)
expected=pause
case $code in 0) expected=proceed ;; 10) expected=wait ;; 20) expected=pause ;; esac

# Fail closed: unknown exit code, unparseable JSON, or a mismatch.
if [ "$code" -ne 0 ] && [ "$code" -ne 10 ] && [ "$code" -ne 20 ]; then decision=pause; fi
if [ "$decision" != "$expected" ]; then decision=pause; fi
# Only a live decision counts: a replay or a demo is a pause.
if [ "$mode" != "live" ]; then decision=pause; fi
# An expired, missing or malformed expiry is a pause.
if [ "$unexpired" != "true" ]; then decision=pause; fi

case $decision in
  proceed) exec "$@" ;;
  wait) echo "ci-brake: wait — not starting '$intent' now; retry later" >&2; exit 10 ;;
  *)
    echo "ci-brake: pause — stopping the loop. Reasons:" >&2
    printf '%s' "$report" | jq -r '.reasons[]? | "  \(.code): \(.message)"' >&2 2>/dev/null
    exit 20 ;;
esac
