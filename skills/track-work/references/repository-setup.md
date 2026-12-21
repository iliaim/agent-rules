# Repository setup and filing automation

## Repository setup

`setup` (once per repo) creates the missing labels and copies the templates into
`.github/ISSUE_TEMPLATE/`; it never renames, deletes or overwrites anything. The copied files are new
and untracked, so run it on a branch and deliver them through the repo's normal PR process. From then
on the repo's copies are the templates — edit them there; the helper reads their `required:` headings.
That field is a helper extension with advisory authoring checks, not GitHub UI validation. GitHub
[issue forms](https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/syntax-for-issue-forms)
use a separate YAML schema. When maintaining bundled templates, compare intentional changes against
this repository's overrides and update applicable guidance deliberately; do not overwrite other
repositories' customized copies.

## Preview an existing repository

Run from anywhere with authenticated GitHub read access. Use the repository's Node wrapper where
applicable and resolve the script relative to the installed skill.

```sh
node <track-work-directory>/scripts/queue.mjs --repo owner/name
```

This JSON report covers all open GitHub issues observed during the scan, including unlabeled issues,
except those matching the repository's `automationTitlePrefixes` (see below).
It uses Track Work's issue-level rules and current-period claim replay. Each row shows eligibility,
custody, lease state, prior-start evidence, and advisory `ready`. An unreleased expired claim stays
out of `ready`, matching the existing ready list's conservative treatment. The exact claim command
applies lease availability, repository scope and ownership checks before any work starts. Run from
the target repository's checkout, the report also applies its `automationTitlePrefixes`: issues with
those titles are left out of `rows` and `open`, as they are from `claims` and the backlog counts.
Elsewhere no prefixes apply. Invalid settings yield `population-unknown`. Other custom queue
policies are evaluated by the consuming repository.

`coverage: "complete"` means all observed rows were resolved over the recorded scan interval.
`partial` exposes unknown row dimensions and exits 6. `population-unknown` exits 6 without candidate
rows. GitHub cursor pagination observes a changing repository. The result is an advisory observation
with begin, evaluation and end times. The request counters distinguish GraphQL requests and reported
points from paginated REST invocations, which can each fetch multiple HTTP pages.

For current custody, the report includes pickup time, last claim activity, lease expiry or the
release-only activity deadline, and the claim comment link. It also links the most recent matching
handoff in the current open period. Age, expiry and confirmed handoff are distinct observations.
The report omits tokens, owner records and comment text. GitHub retains the complete historical
audit, including previous open periods. Use `lease N --json --metadata` to recheck one issue.

Adopt without migrating existing issues. Run the preview first, resolve unknowns only where they
affect planned work, and run the existing `setup` command on a branch when the team needs labels and
templates for new work. Existing issue numbers, labels, templates, dependencies and claims stay in
place. Apply any stricter intake policy explicitly. Keep issue-level decisions and dependency proof
on the existing work record. For a wait, record what must happen, which action advances it and what
event or time prompts the next check. Routine recovery uses the existing claim and handoff contracts.
A deadline can prompt inspection or alter lease availability under policy. It never proves a
release-only claim was released.

## Connect a goal or planning workflow

For work that needs shared tracking, reuse the canonical issue or create one through Track Work instead of maintaining a second local action list. Put the approved-to-share outcome, scope, ownership, acceptance checks and current next action in the issue. Link it from the existing checkpoint; leave drafts, exact-plan approvals, execution cursors, private evidence and resume state with the planning workflow that owns them. An issue or claim is not approval to run a protected plan.

Start with a manual handoff using the existing issue authoring and operations guides. Check destination visibility before posting, review the payload, and keep only the minimum shareable evidence or source pointers. Verify the exact issue after a write. If the tracker is unavailable, keep the existing checkpoint and reconcile when access returns rather than creating a replacement issue blindly. Keep a small or private task local unless repository policy or genuine coordination warrants a work record.

## Automation that files issues

Any script or workflow that files issues must find and update its own open issue by a stable key
(prefer an event fingerprint or marker, not only a mutable title) instead of filing a new one each run,
and close or reopen it on state transitions. Updates must be retry-safe: treat an already-applied
mutation as success, check postconditions, and expose partial failure. Otherwise it floods the tracker
with identical, never-closed issues. Keep its title prefix stable and list it in the repo's
`.github/track-work.json` (`automationTitlePrefixes`) so the backlog count and report leave those
issues to their owner.

For a live incident or P0 automation failure, the issue is an index and follow-up record, not the
runtime authority. Include impact, incident owner, mitigation, communications, linked deployment or
runtime receipt, recovery evidence and follow-ups. Rollback must name the trigger, mechanism, data
implications and forward-fix path; "revert the PR" is not universal.

## Repo settings

Optional `.github/track-work.json`: `openIssueBudget` (default 100), `automationTitlePrefixes`
(default none), `staleClaimDays` (default 3; only the age at which read-only output labels a claim quiet;
quiet reporting never releases or takes over a claim), `claimLeasePolicy` (optional `labels` and `default` TTL/escalate policy
for claims), `domainLabels` (optional allowed `domain:<name>` labels for `new --domain`), `openIssueBudgetCounts` (default absent: every non-automation
open issue counts). Set it to a list of lanes, e.g. `["now", "decisions"]`, to count only those. Lanes, first
match wins: `alerts` (automation prefix or `[bot-alert]`), `waiting` (`Verify:` title or `waiting` label),
`decisions` (`needs:owner`), `now` (the rest); the pinned `Backlog health` issue never counts. `report`
prints which basis is in use. A lease policy can look like `{"claimLeasePolicy":{"labels":{"priority:P0":{"ttlMinutes":30,"escalateMinutes":20}}}}`.
Anything else specific to a repo — priority meanings, labels other tools depend on, a pinned launch line — belongs in that repo's `AGENTS.md`, not here.

### Release-only claims

Managed callers can use `claim N --owner-file <path> --release-only` when they can retain the
executor identity and verify its release. `--lease-ttl`, `--lease-escalate` and the matching
repository policy still select timing. It is stored as advisory activity and reported under
`activity` in `lease --json` and `lease --json --metadata`. `custody` is `release-only` and
`lease` is null. An overdue activity deadline supports inspection and escalation.

If a claim already exists, the caller establishes exact incumbent release before acquiring
release-only custody. An exact same-owner repeat preserves an existing release-only claim.
Handoff uses the releasing generation's recorded identity and token. Prove that the executor
can no longer write, or that the target excludes it, and reconcile any in-flight effect.

Existing first-holds readers see an unleased claim. Before enabling this mode at a mutation
boundary, drain or fence any older writer that can post unmarked claims or release without the
incumbent token. Require the protected mode at every successor admission. Issue close and reopen
retain their current epoch semantics. A consumer must prove the previous writer's release before
closing or reopening a protected issue, or independently enforce writer exclusion across epochs.
Any missing custody evidence holds the mutation and names the exact route to reconcile it.
