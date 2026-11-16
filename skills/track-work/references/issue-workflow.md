# Issue workflow

Read for filing/editing issue requirements, choosing a type, splitting/linking work, claiming or
logging an issue, and repository setup/automation. For proof or closure, read
[evidence and closure](evidence-and-closure.md). Sections: types; authoring; fact ownership;
claims/logs; automation; settings. Start from the relevant section; templates are loaded per kind.

## Types and names

| Command | Label(s) | Use it for |
|---|---|---|
| `new bug` | `type:bug` | Something broken or wrong, including a live incident (choose priority from the evidence below) |
| `new change` | `type:change` | A change request: what and why, not how |
| `new task` | `type:task` | One independently verifiable outcome an agent can pick up cold |
| `new verify` | `type:task`, title `Verify:` | A check that can only happen later (next run, next event, real traffic) |
| `new decide` | `type:task` + `needs:owner`, title `Decide:` | A question only the owner can answer |
| `new investigate` | `type:task`, title `Investigate:` | A question answered with findings, no code |
| `new epic` | `type:epic` | A multi-issue initiative with a measurable outcome |

Use `task` for routine documentation corrections and similarly obvious small maintenance. Keep these
to one real acceptance criterion and the named check; use a bug report when reproduction or impact
needs that structure. Do not expand a typo into an incident investigation.

Priority: `--priority P0` = act now (users affected right now, wrong published data, exposed secret);
`--priority P1` = soon (the repo's `AGENTS.md` may define it, e.g. "before the next event"). No priority
label means normal. There is no "someday": close it as not planned instead, with the original purpose
and why it no longer applies.

Where GitHub native issue types and fields are available, use them for structured state, owner,
priority, target date and iteration. This helper still creates and classifies work using the listed
compatibility labels; retain them until the helper supports native classification. Repository-specific
facets and automation markers may coexist with these labels.

Titles state the outcome in plain words. Bugs say what is wrong and where; everything else starts with
a verb. No invented IDs, codes or bracket prefixes (`BUG-001`, `[PI-07]`, `[Change Request]`) and do not
invent alternative generic type/priority labels — the issue number is the only ID. Native issue types and structured fields
may coexist with compatibility labels.

## Writing the issue

`new <kind> "<title>"` without `--body-file` writes the template to a temp file and prints its path and
the exact line to re-run. Fill it in, then run that line. Keep each section to a few lines; link, don't
paste logs. Preserve required headings; omit inapplicable optional sections unless repository conventions
retain them. Replace every retained placeholder; completion-time fields may be explicitly pending at
filing. A required narrative field may say "n/a" with a reason, but numbered acceptance criteria must
contain real obligations: remove unused example criteria before filing and put inapplicable risk
cases with their reasons under Out of scope. Never add a numbered "n/a" criterion.
Mark anything you have not verified as
"(unverified)". When you are only writing commands down (not running the helper), start each body
from the repository's existing issue template, or `templates/<kind>.md` in this skill when no override exists, so no required section is lost.

**For a bug, check the report first when access and the task's network permissions allow it.** Find the exact page,
command or record the reporter means (match their literal wording, not the closest-looking page), check
it, and write down what you saw and when (`checked 14:05 UTC: page shows …`). A report you have not
reproduced is still worth filing, but open the Evidence section with "Not reproduced by me" so the next
agent does not start from a symptom that may no longer exist. Reading the code is not a substitute:
it tells you what *could* happen, not what users are seeing.

Priority follows the best evidence you have:
- you checked and it is broken for users → `--priority P0`;
- you checked and it works → no P0; say what you saw, and when it will be re-checked (the next job
  run, the next deploy) or who to tell if it comes back;
- you cannot check (no access to that system) and the report says users are affected now → trust it:
  `--priority P0`, with "Not reproduced by me: no access" in Evidence.

**Acceptance criteria** are numbered, atomic pass/fail claims. Each criterion states the material
precondition or input, actor or scope, trigger, observable result, and threshold or other pass/fail
oracle. Use prose or Given/When/Then, whichever is clearer; Given/When/Then is notation, not a
quality gate. Replace vague terms such as "works", "correct", "fast", "current", "all" and
"acceptable" with an observable result or named reference. A cold checker must know what to set up,
what to do, what counts as pass, and where to observe it without asking the author.

Write each criterion as a `- [ ] ACn: <text>` checkbox, all of them first under `## Acceptance criteria`
with any prose after them. `close --done` reads only those lines: it refuses a bug, change or task (or
any other issue with that section, except Verify, Decide and Investigate) with none, and any duplicate
number or other checkbox form. `new` names these cases as advisory gaps while
filing, so fix the body then rather than at closing.

Before filing or closing, consider only the risk dimensions that apply: nominal path, invalid or empty
input, boundaries, permissions, state transitions, retries, concurrency, migration/compatibility,
rollback or failure recovery, accessibility, localization, performance and observability. Record
important exclusions as `n/a` with a brief reason. Do not require exhaustive matrices for low-risk work.
Deferred cases must be explicit criteria or linked child issues. A parent cannot close while required
risk cases are unowned; unverified obligations need the explicit transfer allowed by the
[proof and closure contract](evidence-and-closure.md), rather than an inferred pass.

A bug normally keeps one criterion for catching its return — a regression test or check that reproduces
the reported failure or precise contract violation before the fix and passes after — or says why that
proof is not feasible and names the strongest alternative. Record the pre-fix revision/run when both
halves are required. Do not claim before/after proof when the test, fixture, environment or failure
signature changed.

**Success criteria** (change, epic) are the outcome the work exists for, often only visible later.
State the target or explicit decision rule, observation window, evidence source, and when it will be
checked. Time-sensitive claims need an `as of` timestamp, version, event or validity window. When the
check depends materially on production data/configuration, migrations, external services, traffic,
performance or monitoring, preserve its exact obligation and trigger on the existing issue unless it
needs its own owner or independently managed check; follow repository delivery rules for `Verify:` children. A `Verify:`
task's "Who checks" names who performs the check and its "Check when" is a date or an event anyone can recognise, never "TBD" (`sweep` lists the dated ones past due); define the target version,
observation window, expected signal, minimum sample when material, and what counts as fail or
inconclusive. Name the check owner or canonical assignment. When an event may not occur or a check
may be inconclusive, carry a concrete next check/review trigger and action; add a deadline or escalation
when material. Do not invent an owner or date to make the record look complete.
Its "What to confirm" names the exact missing criterion or concrete success target, and "How to
check" names an actionable check plus its concrete target (such as a command, URL, page, revision,
deployment, log or metric), not only the words pass/fail/inconclusive.

For material uncertainty, add a compact epistemic-status block (only non-empty lines):

```text
Verified: <fact, source and observation time>
Assumed: <assumption, owner and consequence if false>
Decided: <chosen interpretation, decider/date/link>
Open: <question or blocker and resolution trigger>
Evidence limits: <what the current evidence cannot establish>
```

An open item that can change an AC's pass/fail result must be resolved, explicitly deferred, or routed
to `Decide:` / `Investigate:` / `Verify:`. Do not silently convert an assumption into a fact. For
derived claims, name the input population, denominator, exclusions, transformation/formula and `as of`
time when they affect the result. When requirements conflict, record both sources, the authority or
precedence used, the decision and the requirement explicitly displaced.

**Splitting:** split by independently verifiable outcome. Outcome-oriented slices are the default,
but technical, security, migration, infrastructure and observability work is valid when its own
contract and proof are clear. Do not force every task to be user-visible or every outcome into one PR.
For a new page feature, the first task is usually the thinnest version that shows on the page for one
real case end to end; later tasks add applicable cases such as fewer than five results, no results or
keyboard access. Self-check before filing: if a task hides several outcomes, split it or state the
explicit scope and exclusions.

**Links:** `--parent N` makes a sub-issue; `--blocked-by N,M` records a real dependency; `link N
--parent M --blocked-by K` adds either to an issue that already exists. Don't list children or "Part
of #N" in the body or a comment — the sub-issue panel and the blocked badge are the record. Likewise,
whenever one task can only start after another ("depends on", "after", "follows", "builds on"),
record it with `--blocked-by` instead of in the text. Loose relations get
one `Related: #N` line.

## One home per fact class

- **The issue description is the current work truth.** Edit it when understanding changes (root cause found,
  criterion refined) so a cold reader gets the current state from one short text. Re-read it right
  before you edit (`gh issue view N`), then `gh issue edit N --body-file <file>` — two writers editing
  from stale copies overwrite each other. GitHub keeps every earlier version.
- **Comments are the log**, dated by GitHub, never edited afterwards.
- **Keep current progress and next action visible.** Use the existing native/project status field when
  available; otherwise keep a short progress/next-action note in the issue body. Do not introduce a
  parallel status system or infer progress from bot activity, a push or a live process. Distinguish
  implementation, deployment and verified acceptance when relevant. GitHub supplies event timestamps.
- **No duplicate report files.** Plans, findings and summaries belong in the issue unless the result is
  reusable operational knowledge, an ADR, a runbook, or a versioned research artifact; then create the
  canonical document and link it from the issue.
- **No requirement lives only in a comment.** A new ask goes into the acceptance criteria (and gets a
  `log finding` line) or into a new linked issue.
- Decisions that shape the system go in the repo's decision records (ADRs); the issue links to them.

Why: file-based trackers and parallel status fields drift apart — IDs collide, copies fork per branch,
"done" lists go stale. One home per fact is what prevents it.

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
  holder hands off. A new session starts a new worktree and takes the work over through the issue, after a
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
  - `handoff` — you are stopping: where you stopped, what's next, any uncommitted changes; add
    `--state ready|waiting #N|waiting until YYYY-MM-DD|owner|verify #N` to record the one next state as a
    `Next state:` line (checked as an exact value, never read from prose; omitting it only prints an advisory);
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
(default none), `staleClaimDays` (default 3; only the age at which read-only output labels a claim quiet; it never
releases or takes over a claim), `openIssueBudgetCounts` (default absent: every non-automation
open issue counts). Set it to a list of lanes, e.g. `["now", "decisions"]`, to count only those. Lanes, first
match wins: `alerts` (automation prefix or `[bot-alert]`), `waiting` (`Verify:` title or `waiting` label),
`decisions` (`needs:owner`), `now` (the rest); the pinned `Backlog health` issue never counts. `report`
prints which basis is in use. Anything else specific to a repo — priority meanings,
labels other tools depend on, a pinned launch line — belongs in that repo's `AGENTS.md`, not here.
