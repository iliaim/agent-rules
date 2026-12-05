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

For example, a bug record for an empty export can say:

```markdown
## What is wrong
Export on /reports returns a header-only CSV when the report has one row.

## Expected
The CSV includes the header and one data row.

## Impact
A reader loses the report row when exporting it.

## Evidence
Checked the test preview at 14:05 UTC with the one-row fixture. The CSV had zero data rows.

## Acceptance criteria
- [ ] AC1: Exporting the one-row fixture returns a CSV with its one data row.

## Verification
Run reports-export.test.mjs on the baseline and the proposed fix. Expect the
row-count assertion to catch the original failure and pass after the fix.
```

**Acceptance criteria** are numbered, atomic pass/fail claims. Name the relevant precondition,
scope, action and observable result. Define population membership from its source and state the count
when it is part of the contract. A cold checker can set up, run and grade the check independently:
pin moving targets ("the current event" becomes a recorded URL) and name the command or tool that
measures it. When a criterion replaces, moves or removes existing code, read that code (not a summary)
and keep a criterion for each behaviour it provides, such as a kill switch, deep link, error state or
preview environment.

Write each criterion as a `- [ ] ACn: <text>` checkbox, all of them first under `## Acceptance criteria`
with any prose after them. `close --done` reads only those lines: it refuses a bug, change or task (or
any other issue with that section, except Verify, Decide and Investigate) with none, and any duplicate
number or other checkbox form. `new` names these cases as advisory gaps while
filing, so fix the body then rather than at closing.

Cover applicable risks such as boundaries, permissions, transitions, retries, concurrency,
compatibility, recovery, accessibility, localization, performance or observability. Record material
exclusions. Transfer later checks explicitly through [the proof contract](evidence-and-closure.md).
For a regression, reproduce the same failure before the fix and pass the same check after it.
Specify the pre-fix revision, or explain why that proof is unavailable and name the best alternative.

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

**Touch surface:** `task`, `bug`, and `change` issues declare `## Touch surface` using `- \`path/to/file\` (\`op\`) — description` (`create`, `modify`, `delete`, `migrate`, `config`, `docs`, `read-only`) or `- None — <reason>`. Write ops (`create`/`modify`/`delete`/`migrate`/`config`/`docs`) signal collision risk for parallel agents; `read-only` does not. Keep issues to `<= 4` ACs on one atomic seam (split across child issues or combine micro-issues on the same write surface). Apply one repository `domain:*` label when configured.

**Links:** `--parent N` makes a sub-issue; `--blocked-by N,M` records a real dependency; `link N
--parent M --blocked-by K` adds either to an issue that already exists. `new` warns (advisory) when prose dependencies ("depends on #N", "blocked by #N", "part of #N") lack native links. Don't list children or "Part
of #N" in the body or a comment — the sub-issue panel and the blocked badge are the record. Likewise,
whenever one task can only start after another ("depends on", "after", "follows", "builds on"),
record it with `--blocked-by` instead of in the text. Loose relations get
one `Related: #N` line.

## Refine an epic into outcomes and tasks

Use native links for **epic → outcome issue → task** when work belongs to an epic. Keep ordinary
standalone work on its own record. Reuse an existing issue and its evidence wherever it already owns
the result. Each level answers a different question.

| Record | Keep here | Link out to |
| --- | --- | --- |
| Epic | Why this matters, scope, overall success measures, and how the outcome evidence will be combined | Outcome issues through the native child list, governing decisions and shared constraints |
| Outcome issue | One independently demonstrable result, its effect and acceptance, interfaces with other outcomes, and how task evidence combines | Native tasks, exact decisions, owned surfaces, and reusable evidence |
| Task | The action and its result, first place to read or work, exact inputs and applicable constraints, touch surface, pass/fail criteria, runnable check, and where to record proof | Its outcome through the native parent, and direct links to only the inputs it consumes |

At epic kickoff, inspect existing records and established approaches, define the outcome slices, and file
the tasks that can already be picked up. Refine later slices as inputs become known. Use the checklist
for ordered steps inside one task. Create a separate task when it has a distinct claim, write surface,
proof trigger or start prerequisite. Use a blocking edge only when the specific result is required
before work can start. Hierarchy records contribution and rollup.

**Cold pickup.** Begin dispatch with the exact task issue and checkout or source revision. The issue
body is the brief. A fresh reader should find the goal, first concrete action, consumed evidence and
its validity, allowable writes, applicable hard constraints, and how to tell whether the work is done.
Use a direct link to a particular decision, receipt, source revision or test. Give the link a short
explanation of what to use from it. If an input is still unknown, give the discovery step and the
decision it resolves. Carry a decision that changes the leaf in its body and link its source. Comments
preserve findings, proof and history. The rest of the epic and chat transcripts stay available for
context when a specific question needs them.

Use authoring checks and backlog reports to catch missing structure early and name the repair.
Read the brief cold to judge whether its inputs and verification are usable. Existing claim, safety,
and delivery rules govern action.

## One home per fact class

- The description holds current requirements, progress and next action. Re-read before replacing
  the body with `gh issue edit N --body-file <file>`. Preserve unrelated criteria.
- GitHub comments record distinct findings, proof and handoffs. Use the
  [verification route](evidence-and-closure.md#proving-its-done) for acceptance.
- Native fields hold structured status and relationships. Link existing ADRs, runbooks and evidence.
  File a linked issue for independently owned work. Keep reusable operational knowledge in its
  canonical document.
