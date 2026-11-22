# Issue authoring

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
Use the active repository template, or `templates/<kind>.md` if there is no override, including when
drafting offline.

Before filing, read the title and body as someone who has never seen the conversation. Can they
tell what should change and why, where to begin, and how to recognize completion? Give the nearest
known start point (file, route, fixture, run or owning record), any constraint that changes the
work, and a named check with the expected result. If the start point or check is unknown, state the
gap and how to find it. Distinguish reported, observed and assumed facts. Summarize a relevant
decision and link its source when available.
Remove empty sections, repeated history and details that do not affect execution or verification.

A small task can be this short at filing. Before editing, add any working details the claim or
linked work record does not already carry.

```markdown
## Objective
Point the README setup link to /guide/setup so new contributors reach the current guide.

## Acceptance criteria
- [ ] AC1: The setup link in README.md opens /guide/setup.

## Verification
Follow the setup link in rendered README.md. Expect the /guide/setup page. Pending.
```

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
oracle. For a criterion that covers an entire population, name the source that defines membership,
such as every provider in the tracked provider registry. Give a count when the count is itself part
of the contract. Use prose or Given/When/Then, whichever is clearer. Replace vague terms such as "works", "correct", "fast", "current", "all" and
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
For a dated check, start "Check when" with the due date. For a check that must stay out of `ready`,
use the existing [wait or dependency record](issue-operations.md#working-an-issue). Put a fallback
`Review by: <UTC timestamp>` on its own line and keep instructions on a separate line. An event wait
resolves when its prerequisite occurs. The fallback date prompts a review of the wait. When pairing a native issue
dependency with a fallback, add `Waiting: Needs: #N` for that dependency so the helper can resolve
the wait when it closes. A standalone dated `## Review by` section also holds the issue until that date.
Its "What to confirm" names the exact missing criterion or concrete success target, and "How to
check" names an actionable check plus its concrete target (such as a command, URL, page, revision,
deployment, log or metric), not only the words pass/fail/inconclusive.
Copy the parent's remaining success target into "What to confirm" so sampling and scope carry over.
When acceptance proof also remains, list the AC numbers on a separate line.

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
- **Keep current progress and next action in the description.** Existing native or project fields
  carry structured status. Record observed progress and distinguish implementation, deployment and
  verified acceptance when relevant. GitHub supplies event timestamps.
- **No duplicate report files.** Plans, findings and summaries belong in the issue unless the result is
  reusable operational knowledge, an ADR, a runbook, or a versioned research artifact; then create the
  canonical document and link it from the issue.
- **Requirements live in the issue.** Add a new numbered acceptance criterion for a new in-scope
  obligation, or create a linked issue for independently owned work. Link existing evidence from the
  owning issue. Use `log finding` for a distinct finding and the [existing verification
  route](evidence-and-closure.md#proving-its-done) for acceptance proof.
- Decisions that shape the system go in the repo's decision records (ADRs); the issue links to them.

Why: file-based trackers and parallel status fields drift apart — IDs collide, copies fork per branch,
"done" lists go stale. One home per fact is what prevents it.
