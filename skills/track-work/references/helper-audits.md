# Helper audits and reconciliation

Read for releasing a claim whose session ended, claim confirmation, running `report`, interpreting deferred success, or reconciling
an ambiguous mutation or closure audit.

## Claims

- A confirmed matching handoff ends its lease immediately. Recheck canonical eligibility and claim
  released work; there is no cooldown or override flag. Comment dates do not create waits;
  unresolved prerequisites remain enforced through the canonical issue body, labels and dependencies.
- For the ordinary claim/handoff workflow, see [Working an issue](issue-operations.md#working-an-issue).
- **Unleased claims do not move on age.** A foreign unleased claim changes hands when its holder hands it off,
  or someone holding evidence that the holding session has ended records a handoff for it (below). `claim N`
  exits 4 and `eligible` reports `claimable: false`, `claimStatus: active-claim` until then. No evidence and an
  unknown answer both mean hold, and the case is reported. The helper never reads provider or host session
  records and cannot verify evidence: it records the evidence with the release, and whoever writes the handoff
  answers for it.
- **Leased claims use progress age.** Renew progress with `renew N` or matching token-bearing `Log ·` activity
  before the TTL. At the escalation time the lease is `lease-stale`; `eligible` reports
  `claimable: false` with status `lease-stale`, and `claim --take-over` can claim it. At the TTL it is
  `lease-expired`; `eligible` reports `claimable: true` and a plain `claim N` can claim it. A fresh leased
  claim and an unleased claim both report `active-claim` while held. Lease age does not alter unleased claims.
- **What counts as evidence that an unleased session ended:**
  - a provider or host record that the session recorded on the claim has stopped and cannot carry on: a
    stopped, killed or exited worker-lifecycle record, or a provider record that the session ended, re-checked
    immediately before the handoff (a resumable session that ended can be resumed);
  - the session must be the one recorded on the claim: the `Claim owner:` record (`provider`, `nativeId`,
    `host`, `cwd`, written by `claim --owner-file`) or the `Claim session:` label. The checkout in the default
    identity is not enough, because a new session in the same checkout can resume the claim;
  - a statement from a person with first-hand knowledge that the session is closed, quoted in the handoff.

  **Not evidence:** age or quiet time; no comments; no commits; a branch that was never pushed; a matching
  `--as` label; a session listing that does not show it ("not found"); a lookup that failed, timed out or
  could not reach the host; a process list from a different host. A claim with no recorded session (made
  with `--as` or by an older helper, without an owner record) moves only by its holder's handoff or a
  person's first-hand statement.
- **How a repository supplies the evidence:** its own session checker (or an orchestrator, or a person)
  decides the session has ended, then, per claim:
  1. `lease N --json` — read `active.identity`, `active.token`, and the session to check: `active.owner` /
     `active.ownerStatus` (from `--owner-file`) or `active.fields.session` (the `Claim session:` label; `fields`
     is present only when the claim has labels);
  2. `log N handoff "stopped (session gone): <session id> <observed state> per <source> at <time>; next: ...;
     uncommitted: ..." --as "<active.identity>" --claim-token "<active.token>"`.

  Always pass `--claim-token`: without it the identity alone selects the claim, so a newer claim with the same
  identity could be released. The helper refuses a handoff whose identity or token is not the current active
  claim and confirms the release with a post-write read. Then any eligible agent claims normally. A repository
  that wants automated evidence should have its agents claim with `--owner-file`, so its checker can find each
  claim's session. A session that resumes work re-runs `claim N` first: exit 4, or a fresh claim, means its
  earlier claim was released.
- **Merged PR after a claim (library helper for lease watchers):** `mergedPrForClaim(timeline, active, { repo })`
  in `scripts/lease.mjs` has no CLI. It takes the issue timeline API response and an `activeClaimStatus()` result
  and returns `{ number, mergedAt }` for the first cross-referencing PR, in timeline order, merged at or after
  the claim opened (with `repo`, only on case-insensitive same-repo proof), else `null`. It is an advisory signal
  of post-claim merged activity, not closure evidence: a cross-reference is not a closing relationship, and the
  merge proves integration of that PR only.
- **Quiet is a label.** `claims`, `ready`, `report`, `report --claims-only` and `sweep` mark a claim with no
  claim activity for the repository's `staleClaimDays` (default 3) as quiet (`claims` also marks `idle` after 6
  hours). They read no branch. Quiet labels never release or take over anything; leased claims use their
  separate TTL and escalation state from `lease --json`. `ready` lists quiet claims as held (`quietClaims`),
  not as work to start.
- `sweep` never releases a claim, with or without `--apply`: it lists quiet claims as held (`heldClaims`, youngest
  first, each with the reason and the handoff route; `releasedClaims` stays empty), and lists each open parent
  whose children are all closed and which `close` would pass, with its command; a parent whose own body still
  has unticked `- [ ]` items is reported apart with their count, not as finished. It never closes anything. It also
  lists each open `Verify:` issue whose `Check when` date has passed (`overdueVerifies`: due date, `Who checks`
  line or none, and the `claim` command to start the check); event-only and future dates are not listed.
- A claim comment the helper cannot parse (for example `Log · claimed` with no identity) cannot be handed off
  by `--as`. Last resort: a maintainer edits or deletes that comment on GitHub and records why on the issue.
- **Long history corroboration.** For claim replay with at least 500 comments or REST timeline events,
  compare the number and latest identity of reopen events with GitHub GraphQL before trusting the
  open period, including before a first claim on a long discussion. This is an empirical threshold
  for high-volume histories. A missing witness,
  disagreement or ambiguous same-second comment returns unknown. Compare both sources before
  retrying the claim, and reconcile any earlier post before submitting another.

- **The first unreleased claim holds.** Every claim the helper writes carries the line `Claim rule: first-holds`,
  and such a claim written while another claim is active never becomes the active claim, for `claim` and for every
  reader (`lease`, `eligible`, `claims`, `ready`, `report`, `sweep`). `claim` re-reads comments after posting and
  carries on only if its own claim is the active one; otherwise it exits 4, so of two sessions racing for an
  unclaimed issue at most one is told it holds it. After exit 4, do not continue work or post another claim
  automatically. If confirmation is unavailable, ownership is unproven and the helper exits 7; re-read before any
  retry or further work.
- Claims written before that line existed read as they always did: a later one replaces the active claim. Their
  records rely on it. Older helpers wrote releases without a token, which the next claim superseded, and
  takeovers from before age-based takeovers were removed replaced the claim on purpose.
- **What the check cannot rule out.** GitHub comments have no compare-and-swap, so the check relies on the final
  read listing every earlier comment, ordered by GitHub's `created_at` (comment id within the same second). If
  GitHub serves a list that does not yet show a claim posted just before yours, or stamps a later claim with an
  earlier time, both sessions can be told they hold the issue; the claim GitHub orders first is the holder, and
  the other session's next `claim` exits 4. Two sessions with the same claim identity and no owner
  record are one claimant to the helper: a session that reads the other's claim is told it already holds the issue.
  A claim written without the first-holds line (by an older helper copy or by hand) still replaces the active one,
  so a race involving one can still end with both sessions told they hold the issue, or neither.

## Structured closure records

- A deferred success transfer is authoritative only when the current post-reopen `Done:` closure
  record is the newest structurally valid closure, carries a deterministic `Closure key:` for its
  exact mode/result/target, exactly one durable `Evidence:` line (or exactly `Evidence: none recorded`
  when the durable `Verification deferred to #N` transfer is present), and that transfer marker. The
  Verify issue must identify the parent by a canonical URL/object in this repository;
  matching issue numbers alone are not sufficient. Direct success evidence uses the same rule, so an
  older pass, a forged key, duplicate or mixed-case markers, missing `closed_at`, or conditional wording
  cannot make a closed issue appear clean.

- For a live reading recorded on a Verify issue, put the reading in a comment on a merged PR whose
  title or body references that Verify issue or its parent, then use the exact PR-comment URL on the
  closure's `Evidence:` line. A pointer to the Verify issue itself, including its own comment, is not
  accepted as durable evidence. If no such merged-PR comment exists, use a durable check URL or leave
  the Verify open. The helper validates the PR merge and issue reference; it does not inspect the
  comment's contents.

## Backlog health

`report` (read-only) prints the backlog against its budget, what waits on the owner, P0s older than a
day, claims gone quiet, the oldest and quietest issues, overdue `Verify:` checks, possible duplicates,
parents whose children are all closed, closures lacking evidence, leftover file-based trackers and a `Flow`
line (finished per day, claim to close, reopened, open age, owner wait; never a gate). It reads every
complete JSON document from paginated GitHub issue-search and REST array responses, including gh 2.46's
merged-array output, so open pull requests cannot poison the issue backlog; it must report malformed, truncated, partial, oversized or failed nested coverage as exit
6/non-success rather than silently
presenting an incomplete audit or an empty successful backlog. The quiet-claim audit narrows its
comment reads through a complete `in:comments "Log · claimed:"` issue search; the closed-as-done
window defaults to seven days and can be narrowed with `report --since YYYY-MM-DD`. The report prints
coverage counts for both audits and advisory `Repair` routes only for sections that completed;
incomplete sections are not actionable evidence. Search validation rejects incomplete
populations and results exceeding GitHub's 1000-result search ceiling. Nested reads follow finite
returned comments and evidence pointers, with at most one deferred Verify child per closed issue;
there is no recursive crawl or retry loop.

`coverage.*.callsUsed` counts the `gh` invocations of that audit, failed ones included (not HTTP requests, and not
a runtime limit). `examined` counts issues whose comments (and, for closures, reopen timeline) were read;
`complete` also needs valid responses from every nested evidence read. Failures, throttling and malformed
responses mark the section incomplete, exit 6 and withhold its repair routes; independent complete sections keep
theirs. Retry after the GitHub failure is resolved; incomplete counts are not proof of a clean audit.

Use `report --claims-only [--json] [--repo O/R]` to run only the quiet-claim section. It rejects
`--since` before repository lookup because that option narrows only closed-issue coverage. The mode
uses the complete validated quiet-claim search and attempts every candidate once with at most four
concurrent comment reads; `callsUsed` is one search plus one invocation per candidate. It emits
action/repair rows only when every candidate response is complete and has canonical issue/comment
identity. Search, candidate-response, pagination, identity, process or cleanup failures during the
audit exit 6, report a finite safe failure code, and withhold all partial rows. If quiet-claim
repository inference fails before the audit starts, the helper instead prints a fixed sanitized
message and exits 6 before emitting report JSON; pass `--repo owner/name` to bypass that lookup.
This result is not a full backlog or closure audit. Plain `report` and mutation commands retain their
existing synchronous behavior.

Run `report` when you triage or need an audited backlog count. `report` and `report --json` also surface advisory-only `touchSurfaceCollisions` and `proseDependencies` without changing exit codes (`new` and `report` never block on these signals). A parent whose
children are all closed is a prompt to check it, not a reason to close it: its own criteria often reach
beyond the children that were filed, so close it only when those criteria are met.

`new` and `close` report the outcome of the issue operation. The repository-wide count lives in
the strict `report` audit. Exit 7 is only `claim`'s unconfirmed ownership: the claim
was posted but the final read could not confirm it; re-read the issue before any retry. Exit 8
means the remote mutation outcome is ambiguous or a multi-write close is partially applied; re-read
and reconcile the issue before any retry. The helper applies the same open-state preflight to every
close mode, so an externally closed issue receives no new closure comment.

For an ambiguous `new`, retry only with the exact printed `--reconcile-key`; the helper searches for
that hidden submission marker first and returns the existing issue without filing another one when it
is found. It then re-reads the canonical issue and requires the exact marker plus matching repository
and issue identity before returning success. Issue-list and duplicate-search records must be canonical
issue records (not pull requests), and every supplied GitHub identity URL must agree; pull-request
identity is validated separately when PR evidence is consumed. If the key matches more than one
distinct canonical issue, reconciliation is ambiguous and returns incomplete rather than choosing one.
If the key is not found, the reconciliation attempt stops without filing; confirm the original create
did not land, then start a fresh `new` command without the key. A failed reconciliation read is
incomplete and files nothing; a search response whose `total_count` exceeds its returned item count is
also incomplete, because a truncated result cannot establish a unique match.

Closure retries use the exact structured closure record for the same mode, target and key in the
current reopen epoch; an incidental comment or an older closure marker is not enough. `close
--duplicate-of` first validates that the duplicate target is a real, identity-matching issue in
the same repository, then records a closure marker before the remote close so an ambiguous close can
be reconciled by the exact duplicate target. If the issue is already closed without that marker, the
helper fails closed rather than assuming the duplicate close succeeded.
