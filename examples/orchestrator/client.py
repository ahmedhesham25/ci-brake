"""Ask ci-brake before a CI-spending step. Python 3.9+, standard library only.

Usage: d = ci_brake("merge", 8); if d["decision"] != "proceed": ...
Anything unexpected is a pause: an odd exit code, output that is not a live,
unexpired ci-brake report, or a decision that disagrees with the exit code.
"""
import json
import re
import subprocess
import sys
from datetime import datetime, timezone

BY_EXIT = {0: "proceed", 10: "wait", 20: "pause"}
# ci-brake writes UTC with a Z; anything else (no zone, an offset) is refused.
UTC_ISO = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$")


def ci_brake(intent: str, estimate_minutes: float, extra_args=()) -> dict:
    def pause(why, report=None):
        return {"decision": "pause", "why": why, "report": report}

    try:
        r = subprocess.run(
            ["npx", "--no", "ci-brake", "check", "--intent", intent,
             "--estimate", str(estimate_minutes), "--json", *extra_args],
            capture_output=True, text=True, timeout=60,
        )
    except (OSError, subprocess.TimeoutExpired) as e:
        return pause(f"could not run ci-brake: {e}")
    expected = BY_EXIT.get(r.returncode)
    if expected is None:
        return pause(f"unexpected exit {r.returncode}")
    try:
        report = json.loads(r.stdout)
    except ValueError:
        return pause("output is not JSON")
    if not isinstance(report, dict):
        return pause("output is not a ci-brake report")
    if report.get("decision") != expected:
        return pause(f"exit {r.returncode} but decision {report.get('decision')}", report)
    evaluation = report.get("evaluation")
    if not isinstance(evaluation, dict) or evaluation.get("mode") != "live":
        return pause("not a live decision (replay or demo)", report)
    expires_at = report.get("expiresAt")
    try:
        if not isinstance(expires_at, str) or not UTC_ISO.match(expires_at):
            raise ValueError(expires_at)
        expires = datetime.fromisoformat(expires_at[:-1] + "+00:00")
    except ValueError:
        return pause("decision has no valid expiry", report)
    if expires <= datetime.now(timezone.utc):
        return pause("decision expired", report)
    reasons = report.get("reasons")
    if not isinstance(reasons, list):
        return pause("output is not a ci-brake report", report)
    why = ", ".join(str(f.get("code")) if isinstance(f, dict) else "?" for f in reasons)
    return {"decision": expected, "why": why, "report": report}


if __name__ == "__main__":
    intent, estimate = (sys.argv[1:3] + ["merge", "5"][len(sys.argv[1:3]):])
    d = ci_brake(intent, float(estimate))
    print(d["decision"] + (f": {d['why']}" if d["why"] else ""))
    sys.exit({"proceed": 0, "wait": 10}.get(d["decision"], 20))
