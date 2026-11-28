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
