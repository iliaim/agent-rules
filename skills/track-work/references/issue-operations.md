# Issue operations

## Working an issue

- **Find work and check admission:** `ready [--limit N] [--json]` lists issues you can start now, P0 then P1 then
  oldest (ties by number), skipping epic, owner-needed, waiting, blocked and claimed ones; a claim quiet for
  `staleClaimDays` stays held and is listed apart (`quietClaims`), not offered. Each listed issue says whether it
  was started before (`startedBefore`, with `startedBy`: an earlier `claim` and/or `merged PR #N` that references it;
  `null` when the pull-request read failed and no claim shows it), so started work can be taken first. `eligible N --json` snapshots the gate `claim N` applies (`issueEligible`, `claimable`,
  `claimStatus`); pass the same `--as` and `--owner-file` to both. Unknown state fails closed; `claim N` rechecks.
  Waiting labels/records, open native dependencies and unknown dependency state prevent a claim. A bare `Review by:` line outside a `## Review by` section does not clear
  an unspecified `waiting` label or an external wait (one naming an owner, provider, artifact, credential, or open `Needs: #N` dependency). A review date admits time-only work when due if (a) a canonical `track-work:wait` block has `condition: time` (or a scheduled/soak time reason without external/owner/dependency blockers), (b) `Review by:` is in a dedicated `## Review by` section per `deliver-change`, or (c) a `Waiting:` + `Review by:` pair records a time/cadence wait without naming an owner, external provider/artifact, or open dependency. Resolve an external
  wait by updating its canonical issue body/label after the artifact or prerequisite changes. An
  authorized agent observing resolution makes that update itself: re-read the issue, retain unrelated
  criteria/evidence, use `gh issue edit N --body-file <file>` and remove only the obsolete label/wait,
  then rerun `eligible`. The helper needs no separate body-edit command or desk acknowledgment.
  A future date, missing owner response or label removal alone never proves an external wait resolved.
  The shared evaluator at `scripts/eligibility.mjs --batch-json` in this skill accepts complete issue metadata and
  complete dependency-state arrays; missing or malformed fields remain unknown and fail closed.
  Date-only time waits use UTC midnight; timestamp waits compare the full instant.
- **Claim before you start:** `claim N` from your own worktree with its default identity, and with
  `--owner-file` when the host can name the session (that record is what lets anyone later show the
  session has ended). Exit 4 means the issue is ineligible or another agent holds the claim; do not continue.
  Another session's claim has no takeover override and never expires: however long it has been quiet,
  it moves only when its holder hands it off or someone records evidence that its session ended
  ([Helper audits: claims](helper-audits.md#claims) defines that evidence and the exact command). Post a
  coordination comment on the issue; the holder can answer with a `handoff`. Re-claiming your own issue is
  fine. Claims are bounded concurrency checks, not delivery ownership or locks. Read
  [Helper audits and reconciliation](helper-audits.md) for releasing a claim whose session ended,
  post-write confirmation and recovery; unproven ownership requires a re-read before further work.
  A matching, confirmed handoff releases the claim immediately: any eligible completing agent may
  claim it through the ordinary command. A re-check date in a handoff comment creates no new lease;
  actual prerequisites belong in the canonical issue wait/dependency record.
- **Several chats in one checkout:** `claim N --owner-file <file>` records which chat holds the claim.
  The file is a JSON object with non-empty string fields `provider`, `nativeId`, `host`, `cwd` (an
  absolute POSIX or Windows path) and optional `projectId`; supply the native identity explicitly. An
  optional `version` must be the number `1`; other versions and extra fields are rejected. The claim
  comment records the exact fields with `version: 1` on one `Claim owner:` line, which can be reused as
  an owner file. The same tuple resumes without another comment; a different tuple cannot reuse a fresh
  claim by matching its display name, and `eligible` gives the same answer when given the same file.
  An owner-less (legacy) claim is not adopted by an owner-file claimant: it needs the claimant's own
  matching handoff or an evidence handoff. A malformed or duplicate `Claim owner:` record is never anyone's
  own claim, and age does not free it; it moves by the same handoff routes. Owner metadata is only a
  correlation lead; the helper reads no provider cache. `lease N --json` returns it (`active.owner`,
  `active.ownerStatus`) with the token. `report --json` lists `activeClaims` with each owner
  record and `ownerStatus` (`valid`, `legacy` or `invalid`).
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
  to finish a validated PR or verified issue through `deliver-change`.
- **Resumed claims after a worktree change:** the helper's default claim identity records the branch,
  checkout name and checkout-path hash. `claim --as` replaces that identity with the supplied label, used exactly as given so
  `log`, handoff and `eligible` match from any checkout. The label does not prove a session or checkout, and like
  every claim it is never taken over on age: it moves only by a handoff. A handoff releases only its matching active claim
  token, and unrelated comments do not renew activity. Before handing off, inspect the active claim (`lease N --json`) and
  have the evidence that the session recorded on the claim has ended ([Helper audits: claims](helper-audits.md#claims));
  the checkout in the default identity alone does not show it. If a claim records no session or its session
  cannot be identified, do not infer ownership from a matching session label: the claim stays held until its
  holder hands off. If exit 4 reports a matching session label, run `lease N --json`, confirm the holder
  independently, then use the existing handoff from the original checkout before claiming here.
  A new session starts a new worktree and takes the work over through the issue, after a
  handoff. It does not resume another provider's `codex:` or `claude:` marker.
  Once the old session is shown to have ended, log the evidence `handoff` (with `--claim-token`) with what
  stopped, current state, next action and uncommitted-change status; the helper attaches the current token for its owner and
  confirms the comment and release with a post-write read. A successful handoff proves the old
  token is released; it does not prove a next claimant has claimed the issue. Check `lease N --json`
  for current state, then claim from the registered current checkout using the
  default identity so the new checkout is recorded. Do not invent a different label or treat a shared
  task/session identifier as proof of claim ownership.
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
  - `handoff` — you are stopping: where you stopped, what's next, any uncommitted changes; a next state
    can be recorded with `--state` (form and values: [SKILL.md](../SKILL.md#use-the-helper-within-scope));
    for an issue nobody holds, `state N "<value>"` records it without a claim (same section);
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
