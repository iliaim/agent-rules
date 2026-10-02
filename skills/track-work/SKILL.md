---
name: track-work
description: How to record, run and close work in GitHub Issues so any agent or person can pick it up cold — issue types, templates, acceptance criteria, links between issues, a short dated work log, checkable evidence, and closing. Use it whenever you are about to file, claim, update, hand off, verify or close an issue; when you notice a bug or follow-up worth tracking; when you split work into tasks; when you need an owner decision; when a PR should reference an issue; or when you triage or clean up a backlog — even if the user never says "issue".
---

# Track work

GitHub Issues are the work record: they hold the objective, ownership, acceptance criteria, links and
dated history. They are not the canonical home for every fact. Product data, ADRs, runbooks, source
provenance, deployment records and runtime receipts remain authoritative for their own fact classes;
the issue links to them. This keeps every issue short, current and checkable, so the next agent — or
the owner, who may not be technical — can see what the work is, whether it is done, and the proof.

`track-work` owns issue truth, claims, evidence comments and closure. A repository's delivery skill owns
implementation, review, merge, deployment and production proof; it should point to the issue rather
than copy the issue's acceptance criteria. Physical checkout/session cleanup is a separate repository
authority. Follow the repository's delivery skill after claiming an issue, and return here for `log`,
`Verify:` transfer, and evidence-backed `close`.

Run everything through the helper, so templates, labels, links and warnings are applied for you:

```
node ~/agent-rules/skills/track-work/scripts/issue.mjs <command> ...   # --help lists everything
```

A repo's own `AGENTS.md` may give a different launch line (for example a pinned Node); follow it.
It may also narrow this generic issue-free guidance. When a repository names a delivery skill as its
canonical issue-routing authority, follow that predicate before treating work as routine; a generic
domain shortcut never overrides the repository's stricter rule. In FightCard, read
`.agents/skills/deliver-change/SKILL.md` and use its canonical issue-free predicate.

- `--dry-run` on any command prints the exact GitHub commands it would run and writes nothing. Use it
  whenever you have been told not to change GitHub, or want to check a command first. It still
  *reads* GitHub (duplicate search, the issue and its comments); if you were told not to contact
  GitHub at all, write the commands down instead of running them. List them in filing order and
  stand in for numbers that don't exist yet with a placeholder (`--parent <CHANGE#>`) — never drop a
  link for want of a number.
- `--repo owner/name` when you are not inside the repo's checkout.
- The helper never prompts and never blocks on style: it prints gaps with an exact fix and carries on.
  Exit codes: 0 done · 1 GitHub failed (message says why and what to do) · 2 bad arguments ·
  3 draft written, fill it in and re-run the printed line · 4 claimed by someone else ·
  5 internal error · 6 incomplete proof or coverage (nothing was closed) · 7 mutation audit
  incomplete, do not retry · 8 mutation outcome ambiguous or partially applied, reconcile before
  retrying.

## First: does this need an issue at all?

File an issue only when the work has **a distinct owner and a closing condition**. Before filing:

1. Can it fold into the work already in hand, or into an existing open issue? Then do that.
2. Is it routine, pre-approved work that goes straight to a PR (a repo's standard skills, content
   updates, dependency bumps with green checks, typo fixes)? Then the PR is the record — no issue.
3. Otherwise file one. `new` searches for duplicates for you; read what it prints.

A growing backlog hides the work that matters, and every automation that looks up issues gets slower
and less reliable as the open count rises. Fewer, sharper issues beat many vague ones.

## Types and names

| Command | Label(s) | Use it for |
|---|---|---|
| `new bug` | `type:bug` | Something broken or wrong, including a live incident (add `--priority P0`) |
| `new change` | `type:change` | A change request: what and why, not how |
| `new task` | `type:task` | One unit an agent can pick up cold: one PR or one piece of evidence |
| `new verify` | `type:task`, title `Verify:` | A check that can only happen later (next run, next event, real traffic) |
| `new decide` | `type:task` + `needs:owner`, title `Decide:` | A question only the owner can answer |
| `new investigate` | `type:task`, title `Investigate:` | A question answered with findings, no code |
| `new epic` | `type:epic` | A multi-issue initiative with a measurable outcome |

Priority: `--priority P0` = act now (users affected right now, wrong published data, exposed secret);
`--priority P1` = soon (the repo's `AGENTS.md` may define it, e.g. "before the next event"). No priority
label means normal. There is no "someday": close it as not planned instead, with the original purpose
and why it no longer applies.

Where GitHub native issue types and issue fields are available, prefer them for type, owner, status,
priority, target date and iteration. Labels are for compatibility, cross-cutting facets and automation
markers, not a substitute for every structured field. A repository may keep a smaller label vocabulary
when its tooling depends on it.

Titles state the outcome in plain words. Bugs say what is wrong and where; everything else starts with
a verb. No invented IDs, codes or bracket prefixes (`BUG-001`, `[PI-07]`, `[Change Request]`) and no
labels beyond the ones above — the issue number is the only ID. Native issue types and structured fields
may coexist with compatibility labels.

## Writing the issue

`new <kind> "<title>"` without `--body-file` writes the template to a temp file and prints its path and
the exact line to re-run. Fill it in, then run that line. Keep each section to a few lines; link, don't
paste logs; write "n/a" rather than deleting a heading. Mark anything you have not verified as
"(unverified)". When you are only writing commands down (not running the helper), start each body
from `templates/<kind>.md` beside the script, so no required section is lost.

**For a bug, look for yourself before filing — even when the report seems clear.** Find the exact page,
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
Deferred cases must be explicit criteria or linked child issues; a parent cannot close while required
risk cases are unowned or unverified.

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
inconclusive.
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
- **Status must not be inferred from unrelated signals.** Do not maintain a free-text `Status:` line;
  use GitHub's native/project status field when available, with separate owner, dependency, priority
  and verification signals. Distinguish at least implementation, deployed, verifying, complete and
  failed when the workflow needs those states.
- **No duplicate report files.** Plans, findings and summaries belong in the issue unless the result is
  reusable operational knowledge, an ADR, a runbook, or a versioned research artifact; then create the
  canonical document and link it from the issue.
- **No requirement lives only in a comment.** A new ask goes into the acceptance criteria (and gets a
  `log finding` line) or into a new linked issue.
- Decisions that shape the system go in the repo's decision records (ADRs); the issue links to them.

Why: file-based trackers and parallel status fields drift apart — IDs collide, copies fork per branch,
"done" lists go stale. One home per fact is what prevents it.

## Working an issue

- **Claim before you start:** `claim N` (add `--as "<your session name>"` if several agents share a
  branch). Re-claiming your own issue after a restart is fine. If someone else holds an active claim,
  the helper exits 4 and says who and when — pick other work. A claim ends with a `handoff`, and one
  that has been quiet for several days (the repo's `staleClaimDays`, default 3) may be taken over;
  the helper records the takeover and re-reads comments after posting. If that final read names a
  different latest claimant, it exits 4; do not continue work or post another claim automatically.
  GitHub comments do not provide compare-and-swap ownership, so this post-write read is a bounded
  concurrency check rather than a lock: simultaneous hosts may both leave comments, but only the
  latest observed claimant may continue. If confirmation is unavailable, ownership is unproven and
  the helper exits 7; re-read before any retry or further work.
- **Log milestones only** with `log N <event> "<text>"`:
  - `finding` — something that changes the understanding (and update the description to match);
  - `handoff` — you are stopping: where you stopped, what's next, any uncommitted changes;
  - `verified` — one line per criterion: `AC1 ✔ scenario/result/context <link>`;
  - `blocked` — only for blockers outside GitHub (a third party, an owner action).
  No "still working" updates: long threads make issues harder for the next agent to use.
- **In a PR, choose the linkage that matches the closing contract.** Use `Refs #N` when deployment,
  traffic, event or business verification remains. Use `Closes #N` / `Fixes #N` / `Resolves #N` when
  merge plus the required checks genuinely completes the issue. Never use a closing keyword merely to
  claim that production success was verified.
- **Need an owner decision?** `new decide` with a short decision brief (background, objective, the one
  decision, options with trade-offs, your recommendation), and mark the waiting work `--blocked-by` it.

## Proving it's done

Evidence is a **durable pointer plus an observation**, not a URL alone. It may be a merged PR, check
run, deployment status, live page, named manual check, review record or other retained artifact. State
the scenario, expected and observed result, relevant revision/deployment/environment, and timestamp
when material. For external or time-sensitive facts, identify the authority and `as of` time. A primary
source may establish the fact while a test/deployment artifact establishes that the change used it.
"I checked it", a bare URL, pasted output and summaries are not sufficient evidence. Run the check now
rather than recalling an earlier run. A reopened issue starts a new evidence epoch: the helper ignores
verification comments recorded before the latest reopen event and refuses to close until the current
epoch has fresh proof.

The evidence must prove what the criterion claims. A passing run proves "passes after" but not "fails
before"; when part of a criterion cannot be proved, say so on its line (`AC2 partly: passing run <link>,
no failing run found`) instead of ticking it — then either find the missing proof or record the gap.
A missing "fails before" can usually still be produced after merge: run the new test against the
commit just before the fix and link that run.

Post it with `log N verified "AC1 ✔ scenario/result/context <link>"`, one line per atomic criterion.
For a passing line, include at least two descriptive words for the observed scenario, result or
context, including an observation or result signal such as `checked`, `passed`, `failed`, `observed`,
or `rendered`; `AC1 ✔ <link>` is not evidence. It
goes in a comment, not the description: comments are added atomically, while two writers editing a
description overwrite each other. Ticking the checkbox in the description is fine as a convenience,
but the verified comment is what counts. For medium/high-risk work, the verifier must be distinct from
the implementer or the check must be independently controlled; low-risk work may be self-verified.

The `report` command checks that each PR cited as evidence is merged and references the issue. It
cannot prove *who* verified — every agent posts as the same user — so independent review comes from
the delivery process, not the issue. Before accepting an issue or PR as evidence, the helper also
requires the returned GitHub object to carry the requested canonical number and repository identity;
a status-zero API response alone is not proof.

## Closing

- `close N --done "<one line>" [--success "<how the success criteria were checked + proof pointer>"]` — posts
  `Done / Evidence / Success check` and closes only when every applicable AC has verified evidence and
  every success criterion has a positive observed result or is explicitly transferred to a valid open
  `Verify:` task. Failed, blocked and inconclusive observations are not success proof. A deferred
  Verify task may later close; its own terminal result must still be checked. Missing
  proof is a closure error, not a style warning. `--success` is for issues with success criteria
  (change, epic); a bug or task closes on its acceptance criteria plus the applicable Definition of Done.
  An explicit owner-approved residual-risk exception may record why proof is unavailable, its expiry and
  the next check; it must not be presented as verified.
- A deferred success transfer is authoritative only when the current post-reopen `Done:` closure
  record is the newest structurally valid closure, carries a deterministic `Closure key:` for its
  exact mode/result/target, exactly one durable `Evidence:` line (or exactly `Evidence: none recorded`
  when the durable `Verification deferred to #N` transfer is present), and that transfer marker. The
  Verify issue must identify the parent by a canonical URL/object in this repository;
  matching issue numbers alone are not sufficient. Direct success evidence uses the same rule, so an
  older pass, a forged key, duplicate or mixed-case markers, missing `closed_at`, or conditional wording
  cannot make a closed issue appear clean.
- `close N --not-planned --why "<original purpose and why it no longer applies>"` — find out why the
  issue was filed before closing it; "nobody reads it" is not a reason on its own.
- `close N --duplicate-of M`.
- `Investigate:` closes on findings, a recommendation and follow-ups. `Decide:` closes once the answer is
  recorded (`Answer: <link>` in the description; decision record first if it shapes the system). An epic
  closes when its success criteria are met or explicitly dropped.
- If a `Verify:` check later fails, reopen the original issue when its original contract was not met;
  file a new bug linked to it only for a distinct subsequent regression. A verification result must be
  `pass`, `fail` or `inconclusive`; no-data is not a pass. Close a `Verify:` issue with an explicit
  prefix such as `pass: <evidence>`; prose that merely contains one of those words is not a terminal
  result.

## Backlog health

`report` (read-only) prints the backlog against its budget, what waits on the owner, P0s older than a
day, claims gone quiet, the oldest and quietest issues, overdue `Verify:` checks, possible duplicates,
parents whose children are all closed, closures lacking evidence, and leftover file-based trackers. It
reads paginated GitHub issue-search envelopes (`repo:… is:issue`) with an explicit slurp/page-shape
contract, so open pull requests cannot poison the issue backlog; it must report malformed, partial,
oversized or failed nested coverage as exit 6/non-success rather than silently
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

Run it when you triage, and read its first line — `new` and `close` print it too. A parent whose
children are all closed is a prompt to check it, not a reason to close it: its own criteria often reach
beyond the children that were filed, so close it only when those criteria are met.

After a real `new` or `close` mutation, exit 7 means the mutation succeeded but its post-mutation
backlog audit was incomplete; do not retry the mutation until `report` reconciles the state. Exit 8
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

`setup` (once per repo) creates the missing labels and copies the templates into
`.github/ISSUE_TEMPLATE/`; it never renames, deletes or overwrites anything. The copied files are new
and untracked, so run it on a branch and deliver them through the repo's normal PR process. From then
on the repo's copies are the templates — edit them there; the helper reads their `required:` headings.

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
(default none), `staleClaimDays` (default 3). Anything else specific to a repo — priority meanings,
labels other tools depend on, a pinned launch line — belongs in that repo's `AGENTS.md`, not here.
