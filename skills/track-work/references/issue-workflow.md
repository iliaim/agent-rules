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
performance or monitoring, file it as a `new verify` child rather than an ordinary task. A `Verify:`
task's "Check when" is a date or an event anyone can recognise, never "TBD"; define the target version,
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
  from stale copies overwrite each other. GitHub timestamps the update and keeps earlier versions.
- **Comments are the log**, dated by GitHub, never edited afterwards.
- **Status must not be inferred from unrelated signals.** Use the repository's existing native/project
  status field when available, with separate owner, dependency, priority and verification signals. Do
  not add a status field or taxonomy. Without one, keep the optional `Working` section to concise
  current progress and next action; do not maintain a free-text `Status:` line.
- **No duplicate report files.** Plans, findings and summaries belong in the issue unless the result is
  reusable operational knowledge, an ADR, a runbook, or a versioned research artifact; then create the
  canonical document and link it from the issue.
- **No requirement lives only in a comment.** A new ask goes into the acceptance criteria (and gets a
  `log finding` line) or into a new linked issue.
- Decisions that shape the system go in the repo's decision records (ADRs); the issue links to them.

Why: file-based trackers and parallel status fields drift apart — IDs collide, copies fork per branch,
"done" lists go stale. One home per fact is what prevents it.

## Working an issue

- **Claim before the first edit:** `claim N` (use `--as "<session name>"` for a readable display name and
  `--owner-file <file>` to distinguish chats sharing a checkout). Exit 4 means another agent holds the claim; do not continue. Re-claiming your own issue
  is fine; `handoff` ends a claim. Claims are bounded concurrency checks, not locks. Read
  [Helper audits and reconciliation](helper-audits.md) for stale takeover, post-write
  confirmation and recovery; unproven ownership requires a re-read before further work.
  The owner file is a JSON object with non-empty string fields `provider`, `nativeId`, `host`,
  `cwd` (an absolute POSIX or Windows path), and optional `projectId`; supply the native identity
  explicitly. Optional `version` must be the number `1`; other versions and extra fields are rejected.
  The comment
  records these exact fields with `version: 1` on one `Claim owner:` line, which can be reused as
  an owner file without removing its version.
  Matching tuples can resume without another comment; different tuples cannot reuse a fresh claim
  merely by matching its display name. Legacy claims remain readable, but adopting one with native
  metadata requires explicit ownership reconciliation and a `log N handoff` release, or the existing
  documented stale/idle takeover. Invalid or conflicting owner records require reconciliation and
  handoff before any claim write. No provider cache is read.
- Before an issue-backed implementation edit, follow the entrypoint's [announcement rule](../SKILL.md#announce-before-editing).
  Put scope, approach and next action in the optional `Working` section. The claim supplies only the
  executor identity and timestamp fields it actually records; include any missing provider/session/host
  details in `Working` or use the existing `--owner-file` option. Record a separate accountable owner
  only when different from the executor.
- **Log milestones only** with `log N <event> "<text>"`:
  - `finding` — something that changes the understanding (and update the description to match);
  - `handoff` — you are stopping: where you stopped, what's next, any uncommitted changes;
  - `verified` — one line per criterion: `AC1 ✔ scenario/result/context <link>`;
  - `blocked` — only for blockers outside GitHub (a third party, an owner action).
  No heartbeat, percentage, or unchanged "still working" updates: long threads make issues harder for
  the next agent to use. Keep current progress and next action in `Working` when they change materially.
- **Keep the PR's scope and issue linkage current:** follow
  [Pull requests and issues](pull-requests.md). A merged PR is an implementation fact;
  verify each applicable criterion before recording completion.
- **Need an owner decision?** Use `new decide` and mark waiting work `--blocked-by` it. The template
  records the brief; [ask-smart-questions](../../ask-smart-questions/SKILL.md) owns whether/how to ask
  the user and whether the evidence supports a recommendation. Do not force a recommended option.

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
(default none), `staleClaimDays` (default 3), `openIssueBudgetCounts` (default absent: every non-automation
open issue counts). Set it to a list of lanes, e.g. `["now", "decisions"]`, to count only those. Lanes, first
match wins: `alerts` (automation prefix or `[bot-alert]`), `waiting` (`Verify:` title or `waiting` label),
`decisions` (`needs:owner`), `now` (the rest); the pinned `Backlog health` issue never counts. `report`
prints which basis is in use. Anything else specific to a repo — priority meanings,
labels other tools depend on, a pinned launch line — belongs in that repo's `AGENTS.md`, not here.
