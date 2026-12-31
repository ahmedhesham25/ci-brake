# Example policies

Every value in these files is an **example to replace**. Names
(`example-org`, `example-app`, `example-user`, `example-owner`), budgets,
prices, estimates, dates and limits are illustrative round numbers, not
recommendations and not GitHub's prices. ci-brake has no default spending
limits: each number is the owner's choice.

The policy format rejects unknown keys, so the files carry no comments. This
page explains them instead. The full reference is the schema,
[`schema/config.v1.json`](../../schema/config.v1.json).

## `solo-usd.json`: a personal account, budget in US dollars

- `accounting.mode: "estimated"`: usage is rebuilt from this repository's
  workflow jobs. This is the documented path for personal accounts; it is an
  estimate, never a billing total, and it cannot see billed spend (so there is
  no `budget.maxBilledUsd`).
- `accounting.estimated.prices`: USD per minute by runner OS. Replace them with
  the rates that apply to you.
- `budget.unit: "usd"` with `allowance` 10, `allocation` 8 (the most automated
  work may use per month) and an early pause at 6 before the 15th.
- `budget.pricePerMinute`: converts minute estimates to USD.
- `estimates`: minutes each kind of action is expected to use. A caller can
  raise an estimate, never lower it.
- `runaway.maxDaily`: the most usage allowed on one UTC day.
- `failures`, `health`, `concurrency`: at most 5 failed runs a day, 2 on one
  commit, one re-run per run; `ci.yml` push runs on the default branch decide
  its health; at most 2 ready PRs count as slots, bots excluded.

## `org-minutes.json`: an organization, budget in minutes

Minutes are the explicit, single-SKU choice. `ci-brake init` budgets in USD
by default for every account type; `ci-brake init --unit minutes` starts from
this shape instead (with every number left `null`).

- `accounting.mode: "billing"`: GitHub's billing usage for `example-org`, the
  supported path. `repositories` counts only `example-app` toward the budget
  (billed spend is always account-wide). `minutesSku` names the one compute
  SKU the minute budget covers.
- `accounting.availableFrom`: usage exists from 12 January, so January is a
  partly covered month: without an owner cap it pauses.
- `budget.maxBilledUsd: 0`: any billed Actions spend pauses everything.
- `budget.requireInFlight: true`: callers must say how many minutes are still
  expected from work already running.
- `failures.ignore`: an expiring, attributed rule that leaves failed runs out of
  the counts when their only failed job is the draft "Ready gate" and every
  annotation on it starts with `ready-gate:`.
- `exceptions`: January's owner cap. It authorizes 1,500 minutes above a
  200-minute baseline for the listed intents, lifts the early pause for them,
  and expires at the end of 31 January (UTC). A cap whose amount plus baseline
  exceeds the allocation must also override `budget.allocation_reached` and
  `budget.estimate_exceeds_allocation`, or the policy is rejected.
