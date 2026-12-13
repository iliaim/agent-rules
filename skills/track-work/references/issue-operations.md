# Issue operations

## Working an issue

- **Find work:** `ready [--limit N] [--json]` orders eligible work by P0, P1, then oldest (ties by
  number). It excludes epics, owner decisions, waits, blockers and claims. It shows quiet claims
  separately and reports prior starts from claim or merged-PR evidence. A failed PR read without
  claim evidence gives unknown prior-start status.
- **Check admission:** `eligible N --json` snapshots `issueEligible`, `claimable` and `claimStatus`
  with the same `--as` and `--owner-file` as `claim N`. The claim rechecks. Waits, open dependencies and
  incomplete state hold admission, including in `scripts/eligibility.mjs --batch-json`.
  A due UTC date admits time-only work when recorded in a time `track-work:wait` block, a dedicated
  `## Review by` section, or a time-only `Waiting:` and `Review by:` pair. Date-only means UTC midnight.
  Due dates and removed labels alone cannot clear an external wait. On verified resolution, re-read
  the issue, clear the obsolete body wait and its corresponding label when present, preserve unrelated
  criteria and evidence, and rerun `eligible`.
- **Read routine claim identity or host metadata:** `lease N --json --metadata` returns the current
  open-period claim identity and allowlisted provider, host, session and orchestrator fields, plus
  its winning claim comment time when valid. It omits the handoff token, owner record and raw comment
  data. `claimStatus` is `active`, `inactive` or `closed`; an unknown claim time is `null` with
  `claimedAtStatus: "unknown"`. An incomplete issue, comment or reopen-history read keeps the
  ordinary `lease` incomplete exit. Use `eligible` when only admission or claim status is needed.
  The unprojected `lease N --json` remains the exact token and owner-record read for an authorized
  handoff; do not use it for routine status or identity inspection.

- **Claim before you start:** `claim N` from your own worktree with its default identity, and with
  `--owner-file` when the host can name the session (that record is what lets anyone later show the
  session has ended). Exit 4 means the issue is ineligible or another agent holds the claim; do not continue.
  Unleased claims keep first-holds behaviour: quiet age never releases or replaces them. Leased claims
  (opted into with `--lease-ttl`, capped by `TRACK_WORK_WAKE_CLAIM_LEASE_MINUTES`, or supplied by matching
  `claimLeasePolicy` labels) must be renewed with
  `renew N --as IDENTITY --claim-token TOKEN` or any matching token `Log ·` activity before the TTL.
  At the escalation interval, `claim N --take-over` may name the active token; after TTL, plain `claim N`
  may take the expired claim. An expired holder can renew if nobody has replaced it. For unleased claims,
  handoff or recorded evidence that the session ended remains the release route
  ([Helper audits: claims](helper-audits.md#claims) defines that evidence and the exact command). Post a
  coordination comment on the issue; the holder can answer with a `handoff`. Re-claiming your own issue is
  fine. Claims are bounded concurrency checks, not delivery ownership or locks. Read
  [Helper audits and reconciliation](helper-audits.md) for releasing a claim whose session ended,
  post-write confirmation and recovery; unproven ownership requires a re-read before further work.
  A matching, confirmed handoff releases the claim immediately: any eligible completing agent may
  claim it through the ordinary command. A re-check date in a handoff comment creates no new lease;
  actual prerequisites belong in the canonical issue wait/dependency record.
- **Renew progress:** use `renew N --as IDENTITY --claim-token TOKEN [--note TEXT]` to record progress
  and extend a leased claim. A `log N finding|verified|blocked` written with the current token and
  identity also renews it. Renewal is refused after another claim becomes active.
- **Lease flags:** `claim N --lease-ttl MINUTES [--lease-escalate MINUTES]` opts into a renewable lease.
  Without explicit flags, `TRACK_WORK_WAKE_CLAIM_LEASE_MINUTES` (1 to 1440) caps the lease for automated
  wake runs (never lengthening a shorter matching label policy), and `.github/track-work.json`
  `claimLeasePolicy` picks the minimum `ttlMinutes` across matching `labels` (or `default` when none
  match); without any of these sources, the claim stays unleased.
  `lease N --json` exposes lease progress and fresh/stale/expired state.
- **Several chats in one checkout:** `claim N --owner-file <file>` records which chat holds the claim.
  The file is a JSON object with non-empty string fields `provider`, `nativeId`, `host`, `cwd` (an
  absolute POSIX or Windows path), with optional `projectId` and `model`. Supply the native identity explicitly. An
  optional `version` must be the number `1`; other versions and extra fields are rejected. The claim
  comment records the exact fields with `version: 1` on one `Claim owner:` line, which can be reused as
  an owner file. A supplied model is a claim-time label from a known source, or `unknown`. It is
  written on a separate `Claim model:` line and returned in `active.owner.model`; it never changes
  which session holds the claim. A launcher can set `TRACK_WORK_CLAIM_MODEL` to the current
  selection or `unknown`. That value supersedes file metadata on a fresh owner-backed claim, and
  an invalid value records `unknown`. Repeating an owned claim preserves its existing model.
  The same tuple resumes without another comment; a different tuple cannot reuse a fresh
  claim by matching its display name, and `eligible` gives the same answer when given the same file.
  An owner-less (legacy) claim is not adopted by an owner-file claimant: it needs the claimant's own
  matching handoff or an evidence handoff. A malformed or duplicate `Claim owner:` record is never anyone's
  own claim, and age does not free it; it moves by the same handoff routes. Owner metadata is only a
  correlation lead, distinct from current native routing, liveness and authorization. The helper reads
  no provider cache. `lease N --json` returns it (`active.owner`,
  `active.ownerStatus`) with the token. `report --json` lists `activeClaims` with each owner
  record and `ownerStatus` (`valid`, `legacy` or `invalid`), scoped to `coverage.quietClaims`.
- **Optional claim labels:** `claim N` accepts `--provider`, `--host`, `--session` and `--orchestrator` (or
  `TRACK_WORK_PROVIDER`, `TRACK_WORK_HOST`, `TRACK_WORK_SESSION`, `TRACK_WORK_ORCHESTRATOR`; a flag wins, and an
  invalid environment value makes every `claim` fail until it is fixed). Each is
  one line of at most 200 characters with no control characters or line separators, otherwise the claim is
  refused before any GitHub call. They are recorded as `Claim provider: …`-style lines on the claim comment and
  shown by `lease --json` (`active.fields`) and `claims`; absent fields are omitted and old claims without them
  read the same as before. They are informational only: no claim or eligibility decision reads them, though a
  `Claim session:` label can name the session that evidence of an ended session must refer to.
- **See every active claim:** `claims [--json] [--repo O/R]` is read-only and lists each active claim with issue
  number and title, identity, claimed-at, last activity, age in hours and a label by age only: `live` (under 6h),
  `idle` (6h or more) or `stale` (`staleClaimDays` or more). The label never moves a claim: an `idle` or `stale`
  claim is held exactly like a `live` one. It never refuses on a quiet claim.
  It looks at the same issues as the quiet-claim audit (open issues except the pinned report issue and
  automation-prefixed ones). Cost: one search plus one comments call per candidate (an open issue that has ever carried a claim comment) and no
  per-issue state or branch call. `--within-hours N` adds `updated:>=` to that one search so only issues touched in the
  last N hours are read; `coverage.scope` says `all-open` or `updated-within-Nh`. The narrowed list does not miss a claim
  with activity inside the window (a claim comment bumps the issue's update time; give or take clock skew and search-index lag) but cannot show older, quiet claims, and `complete` then means complete within that scope. A failed read
  exits 6 with `coverage.complete: false` and the failing issues in `failedCandidates`, never as "no claim".
- **Keep delivery ownership durable:** the executor is accountable unless a different delivery owner
  is needed. When it differs or transfers, use `owner N --owner NAME --next ACTION --acknowledged RECEIPT`
  to record that owner in the issue body, separately from the temporary claim.
  The helper writes only this field and preserves acceptance criteria and evidence. A transfer's
  receipt must point to the recipient's acknowledgement; a completing agent may record its own
  acceptance and become that recipient without waiting for its predecessor or portfolio owner.
  A parked or handed-off execution claim does not silently transfer or clear this owner, or erase
  unchecked criteria and existing evidence. Delivery ownership is accountability, not exclusive permission
  to finish a validated PR or verified issue through the repository's delivery workflow.
- **Resumed claims after a worktree change:** the default identity records the branch, checkout name
  and checkout-path hash. An explicit `--as` label replaces that identity and must match exactly.
  A label match helps locate the held claim. Confirm the holder using independent session and checkout
  evidence. If the holder wants to move work, inspect `lease N --json`, then use `log N handoff` from
  the original checkout under its confirmed identity with the inspected `--claim-token`. Record what
  stopped, the next action and any uncommitted changes. A third party also needs evidence that the
  recorded session ended ([Helper audits: claims](helper-audits.md#claims)).
  After a verified release, run `claim N` from the current checkout with its real identity.
  A new session uses its own worktree and provider identity.
- Milestone logs from the current claimant automatically carry its active token and identity. A
  foreign worker may record a separate finding/decision but that comment does not renew the lease;
  automation may pass `--claim-token` explicitly when needed.
- **Inspect or explicitly migrate a legacy lease:** `lease N --json` reads the current identity and
  token from the complete comment history. If transferring, use
  `log N handoff "stopped; next: ...; uncommitted: ..." --as "<identity>" --claim-token "<token>"`.
  For a legacy claim, this read returns a deterministic synthetic token; only the current owner may
  explicitly pass it to migrate/release that lease. A stale/foreign token never releases a newer claim.
- **Log milestones only** with `log N <event> "<text>"`:
  - `finding` — something that changes the understanding (and update the description to match);
  - `handoff` — release a claim and record done, left, checkout/revision, checks and next action.
    Record the location of any preserved uncommitted work. Expect `Your claim on #N is released.`
    Give `--state "<value>"` one existing state: `ready`, `waiting #N` (recorded dependency),
    `waiting until YYYY-MM-DD` (recorded review date), `owner` (`needs:owner`), or `verify #N` (existing child).
    It writes the final `Next state:` line. A missing/invalid state emits an advisory.
    `state N "<value>"` logs the same state without taking a claim. It leaves held issues alone.
    Revisit waiting work when its dependency, date or check trigger occurs.

  - `verified` — one line per criterion: `AC1 ✔ scenario/result/context <link>`;
  - `blocked` — only for blockers outside GitHub (a third party, an owner action). When the same
    blocker is rechecked or reworded, pass the same `--blocker-key` so the helper deduplicates its
    public comment. Include a real dependency/evidence state version in that key; only a changed input permits a new
    version, never a new worker name or clock time.
  No "still working" updates: long threads make issues harder for the next agent to use. Record the
  executor and initial approach/next action with the claim or one compact comment when not already
  present; no separate acknowledgement or timestamp entry is needed.
- **Progress is the issue body:** tick completed `## Steps` boxes and satisfied acceptance boxes, and
  retain the next action. A `handoff` records done/remaining work, branch and revision, checks, next
  action and any uncommitted changes with their preserved location. A ticked box is progress;
  the `verified` comment is still the proof. Follow the entrypoint's temporary-unavailability fallback
  if the checkpoint cannot yet be published; no new tracker or heartbeat is needed.
- **Keep the PR's scope and issue linkage current:** follow
  [Pull requests and issues](pull-requests.md). A merged PR is an implementation fact;
  verify each applicable criterion before recording completion.
- **Need an owner decision?** Use `new decide` and mark waiting work `--blocked-by` it. The template
  records the brief; follow the applicable user-question guidance for whether/how to ask and whether
  the evidence supports a recommendation. Follow the repository's `AGENTS.md`; do not force a
  recommended option.
