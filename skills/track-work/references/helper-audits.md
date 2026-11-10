# Helper audits and reconciliation

Read for claim takeover/confirmation, running `report`, interpreting deferred success, or reconciling
an ambiguous mutation or closure audit.

## Claims

- A confirmed matching handoff ends its lease immediately. Recheck canonical eligibility and claim
  released work directly; there is no cooldown or override flag. Comment dates do not create waits;
  unresolved prerequisites remain enforced through the canonical issue body, labels and dependencies.
- For the ordinary claim/handoff workflow, see [Working an issue](issue-workflow.md#working-an-issue).
  A claim that has been quiet for several days (the repo's `staleClaimDays`, default 3) may be taken over.
  So may a younger claim with no activity for 6 hours: no comment on the issue and no commit on the
  claimant's branch (read from GitHub, so push or comment to keep a claim). The 6-hour takeover needs
  proof: the claimant's identity must be the default `<branch> · <checkout> · checkout-<hash>` form on
  a non-reserved branch, and GitHub must answer that the branch has no recent commit. A `--as` label,
  a never-pushed branch (404) or any failed lookup holds the claim until the stale window instead, and
  `claim` then exits 4 naming the exit. The exit for a claimant whose session is proven stopped (the
  lifecycle owner/active marker, or `exit-worker.sh` for a registered worker, which hands off by itself):
  read `lease N --json`, then `log N handoff "stopped; next: ...; uncommitted: ..." --as "<identity>"
  --claim-token "<token>"`, and claim normally. The helper writes the takeover note in the claim
  comment itself, and re-reads comments after posting. If that final read names a
  different latest claimant, it exits 4; do not continue work or post another claim automatically.
  GitHub comments do not provide compare-and-swap ownership, so this post-write read is a bounded
  concurrency check rather than a lock: simultaneous hosts may both leave comments, but only the
  latest observed claimant may continue. If confirmation is unavailable, ownership is unproven and
  the helper exits 7; re-read before any retry or further work.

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
parents whose children are all closed, closures lacking evidence, and leftover file-based trackers. It
reads every complete JSON document from paginated GitHub issue-search (`repo:… is:issue`) and REST
array responses, including gh 2.46's merged-array output, so open pull requests cannot poison the issue
backlog; it must report malformed, truncated, partial, oversized or failed nested coverage as exit
6/non-success rather than silently
presenting an incomplete audit or an empty successful backlog. The quiet-claim audit narrows its
comment reads through a complete `in:comments "Log · claimed:"` issue search; the closed-as-done
window defaults to seven days and can be narrowed with `report --since YYYY-MM-DD`. The report prints
coverage counts for both audits and advisory `Repair` routes only for sections that completed;
incomplete sections are not actionable evidence. It traverses the full validated candidate sets,
without a shared invocation cap or a 30-closure cutoff. Existing search validation rejects incomplete
populations and results exceeding GitHub's 1000-result search ceiling. Nested reads follow finite
returned comments and evidence pointers, with at most one deferred Verify child per closed issue;
there is no recursive crawl or retry loop. Narrow `--since` to reduce a large closed audit.

`coverage.*.callsUsed` counts actual `gh` invocations within that audit, including its candidate search
and nested reads, even failed invocations. It excludes the initial open-backlog search and repository
inference/settings reads. A paginated invocation may make several HTTP requests, so these counts do
not measure HTTP requests or establish a runtime limit. For example, 59 quiet-claim candidates and no
closed candidates require 62 audit invocations: three searches plus 59 comment reads; quiet coverage
reports 59/59 examined and 60 invocations. `examined` counts issues whose comments (and, for closures,
reopen timeline) were read successfully; `complete` additionally requires valid responses from every
required nested evidence read. API failures, throttling and malformed responses mark the affected section incomplete,
return exit 6 and suppress that section's repair routes, while independently complete sections retain
their routes. Retry after the GitHub failure is resolved; incomplete counts are not proof of a clean
audit.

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

Run it when you triage, and read its first line — `new` and `close` print it too. A parent whose
children are all closed is a prompt to check it, not a reason to close it: its own criteria often reach
beyond the children that were filed, so close it only when those criteria are met.

After a real `new` or `close` mutation the helper prints a backlog line. If the count cannot be read it
prints a one-line "backlog count unavailable" warning and still exits 0: the mutation applied, so do not
retry it. `report` keeps the strict audit. Exit 7 is now only `claim`'s unconfirmed ownership: the claim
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
