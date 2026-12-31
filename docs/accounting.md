# Accounting: how usage is measured

ci-brake measures GitHub Actions usage for the current billing period and
compares it with the policy's budget. This page describes where the numbers
come from, how they are aggregated, and when ci-brake refuses to trust them.

There are two accounting modes, chosen in `accounting.mode`:

- **`billing`** reads GitHub's billing usage report. It is the authoritative
  source and the supported path for organizations.
- **`estimated`** rebuilds usage from one repository's workflow jobs, priced
  with prices the owner supplies. It is an estimate, never a billing total,
  and is never used as a fallback when billing cannot be read.

## The billing period and the included allowance

- The billing period is the **calendar month in UTC**. Every day ci-brake
  uses is a UTC day (`YYYY-MM-DD`), and a period is `YYYY-MM`.
- GitHub states the **included allowance as a USD amount** on every plan.
  ci-brake ships no allowance figures: look up your plan's current amount in
  GitHub's documentation, which changes over time.
- The allowance is **not returned by the API**. It shows up only as the
  `discountAmount` of usage rows. ci-brake therefore does not read it: the
  owner states it in `budget.allowance`, and reports show the allowance
  consumed so far (`usage.includedUsedUsd`, the sum of discounts across the
  account) next to it.

## Billing mode

### The endpoint

```
GET /organizations/{org}/settings/billing/usage?year=YYYY&month=M
```

(`/users/{login}/…` and `/enterprises/{enterprise}/…` for the experimental
account types; see [Account types](#account-types).)

What ci-brake relies on, verified against the live API or GitHub's
documentation:

- The response is `{ "usageItems": [...] }`: one row per **UTC day × SKU ×
  repository**, with no pagination.
- Only `year` and `month` are sent. An `hour` parameter is rejected. The
  `product`, `sku` and `repository` filters are **ignored by the server**, so
  ci-brake filters client-side.
- A row's `date` is the **first usage timestamp of that UTC day** (for example
  `2027-01-02T00:00:33Z`), so only its day part is used. It says that usage
  was reported for that day, not when the row was last updated, and not that
  the day is final.
- `quantity` is a **float** (fractional minutes occur).
- `netAmount` is **used as given**, never derived. GitHub clamps it at 0, and
  the discount can exceed the gross amount, so `gross − discount` can be
  negative while `net` is 0.
- `repositoryName` is a **bare name** (no owner) and may be **empty** for
  account-level items; ci-brake treats empty as "no repository".
- SKU display names such as `Actions Linux` are **normalised** to lower case
  with non-alphanumerics as `_`: `actions_linux`.

Any malformed item rejects the whole report (`collect.failed`); ci-brake
never totals a report it could only partly read.

### What is counted

- **Compute rows** are items whose product is Actions and whose unit is
  minutes. They are summed into one row per day × normalised SKU ×
  repository, carrying minutes, gross, discount and net USD.
- **Actions storage items** (unit `GigabyteHours`) do not count toward the
  budget, but their net amount is part of billed spend. An Actions item with
  any other unit is neither known compute nor known storage, so the report is
  refused (`collect.failed`, kind `unsupported`) rather than left uncounted.
- **Other products** (licences, other services) are ignored entirely.
- **Repository filter.** With `accounting.repositories`, only compute rows of
  those repositories count toward the allocation, early pause and runaway
  rules. If any row has no repository, the filter cannot be applied and the
  total is unknown (`accounting.unsupported`).
- **Money is account-level.** Billed spend (`maxBilledUsd`) and the included
  allowance used are summed over the whole account, never filtered by
  repository.

| Figure in the report | How it is computed |
|---|---|
| `observed` | Gross usage of counted rows from the coverage start to today, in the budget unit |
| `periodToDate` | `observed` when the whole period is covered, otherwise null |
| `today`, `yesterday` | Counted usage on those UTC days |
| `includedUsedUsd` | Sum of `discountAmount` over all compute rows of the period |
| `billedUsd` | Sum of net compute amounts plus net amounts of other Actions items |
| `allocationRemaining` | `allocation − periodToDate`, or null when the total is unknown |
| `reserve` | `allowance − allocation`, floored at 0 |

Every figure is rounded to 6 decimal places, and each limit is compared with
the rounded figure the report shows: $0.30 + $0.60 + $0.10 is $1.00 and
reaches a $1 allocation, rather than falling short by floating-point noise.

### Period boundaries

On the first day of a period, yesterday belongs to the previous period.
ci-brake also reads the previous month's report on day 1 and keeps only
yesterday's rows, for the runaway rule; they never count toward the new
period's allocation. When the current period has no compute rows yet, the
previous report is read to find the newest reported day (for freshness).

## Freshness, coverage and holes

Usage is reported with a lag that can range from hours to about a day.
Three checks decide whether the numbers are recent and complete enough to
act on. Coverage applies in both modes; freshness and holes are billing-mode
checks.

### Coverage: `accounting.availableFrom` and `accounting.incomplete`

`accounting.availableFrom` is the first UTC day whose usage the owner trusts,
for example because the account moved to a new billing platform that day.
Coverage starts at the later of the period start and `availableFrom`.

When coverage starts after the period start, the period's total cannot be
established. Observed usage is then a lower bound: it can still trip the
allocation, early-pause and runaway limits, but it cannot prove there is room
left. Unless an owner period cap applies to the intent, every spending intent
pauses with `accounting.incomplete`. A cap
([configuration.md](configuration.md#exceptions)) stands in for the missing
total.

An `availableFrom` after today (a typo, or a date set ahead of time) means
no usage can be trusted yet: every spending intent pauses with
`accounting.unavailable`, and no total or cap is computed.

### Freshness: `accounting.staleAfterHours` and `accounting.stale`

ci-brake takes the newest UTC day that has compute usage (`latestComputeDay`)
and measures its age from 00:00 UTC of that day, the conservative basis.

| Status | When | Effect |
|---|---|---|
| `current` | age ≤ `staleAfterHours` | none |
| `stale` | older, and a billable run started within the recent-run window | pause, `accounting.stale` |
| `quiet` | older, and nothing billable ran recently | none; an `accounting.no_usage_yet` notice when no compute usage is known at all |
| `unknown` | the recent-activity check could not be read | the collector error pauses |

The **recent-run window** reaches back `staleAfterHours` from the collection
time, and always at least to 00:00 UTC yesterday: the hole check below stops
at the day before yesterday, so yesterday and today must be covered here
whatever `staleAfterHours` is. The facts record the window's real length
(`activity.recentWindowHours`), and facts whose window is shorter than the
evaluating policy needs (by more than a few seconds) are refused with
`facts.invalid`.

"A billable run" here means any run of `github.repository` other than
Dependabot's own update runs. A full page of 30 recent runs counts as
billable, so a busy repository is never mistaken for a quiet one. In
estimated mode, an old newest day only means nothing ran, so usage is never
called stale.

### Holes: `accounting.missing_days`

Fresh data can still have gaps. For each covered day up to the **day before
yesterday** (today and yesterday are left to the freshness rule) that has no
counted usage, ci-brake checks whether a billable run completed in the
repository that day:

- it lists the day's completed runs, leaving out Dependabot runs and skipped
  runs;
- it reads the jobs of up to 20 of them; a job that ran on a hosted runner
  (not self-hosted, not Dependabot) makes the day billable;
- unreadable or truncated jobs, more than 20 candidate runs, or a truncated
  run listing make the day count as billable, so a gap is never hidden.

A day with billable runs but no usage, or a day that could not be checked,
pauses with `accounting.missing_days`. The report lists both kinds.

Only `github.repository` is checked for runs. With `accounting.repositories`
listing other repositories too, a gap in one of those is not detected: their
usage counts when reported, but a missing day of theirs is not noticed.

## Runs API limits and truncation

- A filtered workflow-run listing returns **at most 1,000 runs** (10 pages of
  100), and its `total_count` is not reliable, so ci-brake never trusts it.
  When a listing ci-brake needs stops at that limit, the count is only a
  lower bound and the check pauses with `collect.truncated`. A listing that
  fills every page it may read counts as stopped at the limit, even when
  GitHub's last page carries no link to a next one. This applies to
  the failure window, the estimated-mode run listing for a day, job listings,
  and the open-PR listing (also 1,000).
- **Re-runs keep the original `created_at`.** Listings filter by creation
  time, so a re-run of a run created before the failure window is not in the
  window. In estimated mode, a re-run's jobs are found through the original
  run and counted on the day each job started, provided the original run was
  created in the current period (or yesterday, on day 1).

## Which runs and jobs are billable

- **Dependabot's own update runs** (event `dynamic`, workflow path under
  `dynamic/dependabot/`) do not use the account's minutes and are left out.
  Jobs labelled `dependabot` are also left out.
- **Other `dynamic` runs** (for example the Copilot coding agent, or code
  scanning default setup) run on the account's minutes and are counted.
  Treating them as free could hide a gap in billing data.
- **Self-hosted jobs** (label `self-hosted`) are not billed and are left out.
- **Larger GitHub-hosted runners** can sit in custom runner groups with
  custom labels. A runner group other than "GitHub Actions" does not prove a
  job was free, so such jobs are treated as hosted and billable.
- Each job is rounded **up to a whole minute**, and a job that started and
  completed counts at least 1 minute, even when both timestamps are the same
  second. Skipped jobs and jobs that never started are not counted.

## Estimated mode

Estimated mode is for accounts whose billing usage cannot be read, in
particular personal accounts (see [Account types](#account-types)).

How it works:

- For each UTC day of the period so far, ci-brake lists the runs of
  `github.repository` created that day, then reads every billable run's jobs
  (every attempt).
- Jobs are bucketed by the UTC day they started and by SKU:
  `actions_linux`, `actions_windows` or `actions_macos` for standard hosted
  runners (runner group "GitHub Actions"), and `actions_<os>_nonstandard` for
  others.
- **Prices** come from `accounting.estimated.prices`, in USD per minute. An
  exact runner-label price wins; otherwise a standard runner is priced by its
  OS key (`linux`, `windows`, `macos`). Non-standard runners (larger runners)
  bill under their own SKUs at their own rates, so only an exact-label price
  can price them. A job with no price makes the USD total unknown
  (`accounting.unsupported`), and the finding lists the unpriced labels.
- **The facts record the prices** they were estimated with
  (`usage.prices`). Facts priced with other prices than the evaluating
  policy's, or that do not record them (older or hand-written facts), are
  refused with `facts.invalid`: their totals would be in the wrong money.

ci-brake ships no prices; take yours from GitHub's current pricing. In this
example the prices are round placeholders, not GitHub's rates:

```json
"accounting": {
  "mode": "estimated",
  "staleAfterHours": 48,
  "estimated": { "prices": { "linux": 0.01, "windows": 0.02, "macos": 0.1 } }
}
```

What estimated mode cannot do:

- **It sees one repository.** Usage of other repositories that share the
  account's allowance is invisible, so the allowance can be used up
  elsewhere without ci-brake knowing. `accounting.repositories` is not
  allowed in this mode.
- **It cannot see billed spend, discounts or net amounts.** `maxBilledUsd`
  must be omitted, and reports carry `accounting.estimated` and
  `rule.unavailable` notices.
- **It does not detect stale data or missing days**, because it reads the
  runs themselves.
- **It costs API requests.** Per day of the period so far: one run listing
  per 100 runs, plus one jobs listing per run. A month with 50 runs a day
  costs about 1,500 requests by its last day, against a limit of 5,000 per
  hour for a token. A day with more than 1,000 runs truncates and pauses.

## Single-SKU minutes mode

With `budget.unit: "minutes"`, the budget is a number of minutes on one
compute SKU, `accounting.minutesSku` (for example `actions_linux`).

- **Counted:** the `quantity` (minutes) of counted compute rows on that SKU.
  In estimated mode, the minutes of standard hosted jobs on that OS.
- **Not counted:** storage and other non-compute items, and the USD amounts of
  the rows. No price is applied, so a minute is a minute.
- **Refused:** if any counted row on another compute SKU has minutes (another
  OS, or a larger runner), the minute total is reported as unknown and every
  spending intent pauses with `accounting.unsupported`. ci-brake does not
  silently drop those minutes or convert between SKUs.
- **Still in USD:** in billing mode, `maxBilledUsd` and the included allowance
  used are USD figures for the whole account.

Use minutes mode when all budgeted work runs on one runner type. Otherwise
use USD.

## Account types

| Account | Billing mode | Notes |
|---|---|---|
| Organization | **Supported** | `GET /organizations/{org}/settings/billing/usage`. The path this tool was built and verified against. |
| User (personal) | Experimental | The user billing endpoint may only cover some products, and whether it reports Actions minutes for personal accounts is unverified. Reports carry `accounting.experimental`. Use **estimated mode** instead. |
| Enterprise | Experimental | Not verified against a live enterprise. Reports carry `accounting.experimental`. |

Token and role requirements for each are in
[permissions.md](permissions.md).

## Integrity checks

Before totalling, ci-brake checks that the usage rows can be true:

- every amount is a finite, non-negative number;
- net is not above gross, and net equals `max(0, gross − discount)`, within
  the larger of one cent and 10⁻⁶ of gross;
- no row is dated after today (the evaluation day) or outside the period
  (yesterday's row on day 1 is allowed). The collector keeps rows of the
  period dated after its own today rather than dropping them, so a clock
  that runs behind GitHub's fails closed instead of hiding usage;
- the newest-day marker is not older than the rows it summarises.

Any failure pauses with `accounting.contradictory`, and every total is
reported as unknown rather than computed from partly wrong data.
