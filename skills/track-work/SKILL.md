---
name: track-work
description: How to record, run and close work in GitHub Issues so any agent or person can pick it up cold — issue types, templates, acceptance criteria, links between issues, a short dated work log, checkable evidence, and closing. Use it whenever you are about to file, claim, update, hand off, verify or close an issue; when you notice a bug or follow-up worth tracking; when you split work into tasks; when you need an owner decision; when a PR should reference an issue; or when you triage or clean up a backlog — even if the user never says "issue".
---

# Track work

GitHub Issues are the one place work is tracked. This skill keeps every issue short, current and
checkable, so the next agent — or the owner, who may not be technical — can see what the work is,
whether it is done, and the proof.

Run everything through the helper, so templates, labels, links and warnings are applied for you:

```
node ~/agent-rules/skills/track-work/scripts/issue.mjs <command> ...   # --help lists everything
```

A repo's own `AGENTS.md` may give a different launch line (for example a pinned Node); follow it.

- `--dry-run` on any command prints the exact GitHub commands it would run and writes nothing. Use it
  whenever you have been told not to change GitHub, or want to check a command first. It still
  *reads* GitHub (duplicate search, the issue and its comments); if you were told not to contact
  GitHub at all, write the commands down instead of running them. List them in filing order and
  stand in for numbers that don't exist yet with a placeholder (`--parent <CHANGE#>`) — never drop a
  link for want of a number.
- `--repo owner/name` when you are not inside the repo's checkout.
- The helper never prompts and never blocks on style: it prints gaps with an exact fix and carries on.
  Exit codes: 0 done · 1 GitHub failed (message says why and what to do) · 2 bad arguments ·
  3 draft written, fill it in and re-run the printed line · 4 claimed by someone else · 5 internal error.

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
label means normal. There is no "someday": close it as not planned instead.

Titles state the outcome in plain words. Bugs say what is wrong and where; everything else starts with
a verb. No invented IDs, codes or bracket prefixes (`BUG-001`, `[PI-07]`, `[Change Request]`) and no
labels beyond the ones above — the issue number is the only ID and the labels are the only types.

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

**Acceptance criteria** are numbered yes/no checks: `- [ ] AC1: When <situation>, <observable result>`.
Someone else must be able to check each one without asking you. A bug always keeps one criterion
for catching its return — a regression test or check that fails before the fix and passes after —
or says why that is not feasible; without it, "fixed" can't be told apart from "not happening today".
A criterion that says "fails before and passes after" needs both halves proved, so name where the
failing run will be seen (for example the test committed before the fix).

**Success criteria** (change, epic) are the outcome the work exists for, often only visible later —
say how and when it will be checked. When the check can only happen after release (real traffic, the
next event), file it as a `new verify` child of the change rather than an ordinary task: an ordinary
task gets closed with the build, and the check is never done. A `Verify:` task's "Check when" is a
date or an event anyone can recognise ("the first production deploy after #N merges", "the 27 Sep
event"), never "TBD": an undated check is never flagged as overdue, so it is never done.

**Splitting:** split by outcome — each task must be verifiable on its own (one workflow step, one data
case, one page). Never split by layer ("the data model", "the UI component", "the integration"): a
layer can't be verified alone, so nobody can tell when it is done. For a new page feature, the first
task is usually the thinnest version that shows on the page for one real case, end to end; later
tasks add cases (fewer than five results, no results, keyboard access). Self-check before filing: if
your task titles read like parts of the system (data, component, API, wiring) rather than things a
user could see working, re-split them.

**Links:** `--parent N` makes a sub-issue; `--blocked-by N,M` records a real dependency; `link N
--parent M --blocked-by K` adds either to an issue that already exists. Don't list children or "Part
of #N" in the body or a comment — the sub-issue panel and the blocked badge are the record. Likewise,
whenever one task can only start after another ("depends on", "after", "follows", "builds on"),
record it with `--blocked-by` instead of in the text. Loose relations get
one `Related: #N` line.

## One home for every fact

- **The description is the current truth.** Edit it when understanding changes (root cause found,
  criterion refined) so a cold reader gets the current state from one short text. Re-read it right
  before you edit (`gh issue view N`), then `gh issue edit N --body-file <file>` — two writers editing
  from stale copies overwrite each other. GitHub keeps every earlier version.
- **Comments are the log**, dated by GitHub, never edited afterwards.
- **Status comes from GitHub signals** — open/closed, a linked draft PR, the blocked badge,
  `needs:owner` — never from a typed "Status:" line.
- **No report files.** Plans, findings and summaries go in the issue, not in new `.md` files in the repo.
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
  the helper records the takeover.
- **Log milestones only** with `log N <event> "<text>"`:
  - `finding` — something that changes the understanding (and update the description to match);
  - `handoff` — you are stopping: where you stopped, what's next, any uncommitted changes;
  - `verified` — one line per criterion: `AC1 ✔ <link>`;
  - `blocked` — only for blockers outside GitHub (a third party, an owner action).
  No "still working" updates: long threads make issues harder for the next agent to use.
- **In a PR, reference with `Refs #N` only.** Never put "closes", "fixes" or "resolves" next to an issue
  number in a PR title, body or commit — GitHub closes the issue at merge, before anything is verified.
- **Need an owner decision?** `new decide` with a short decision brief (background, objective, the one
  decision, options with trade-offs, your recommendation), and mark the waiting work `--blocked-by` it.

## Proving it's done

Evidence is a **link to something a system produced** that anyone can open: a merged PR, a check run,
a deployment status, a live page, a named test with its run. "I checked it", pasted output and
summaries are not evidence. Run the check now rather than recalling an earlier run.

The evidence must prove what the criterion claims. A passing run proves "passes after" but not "fails
before"; when part of a criterion cannot be proved, say so on its line (`AC2 partly: passing run <link>,
no failing run found`) instead of ticking it — then either find the missing proof or record the gap.
A missing "fails before" can usually still be produced after merge: run the new test against the
commit just before the fix and link that run.

Post it with `log N verified "AC1 ✔ <link>"`, one line per criterion. It goes in a comment, not the
description: comments are added atomically, while two writers editing a description overwrite each
other. Ticking the checkbox in the description is fine as a convenience, but the verified comment is
what counts.

The `report` command checks that each PR cited as evidence is merged and references the issue. It
cannot prove *who* verified — every agent posts as the same user — so independent review comes from
the delivery process, not the issue.

## Closing

- `close N --done "<one line>" [--success "<how the success criteria were checked>"]` — posts
  `Done / Evidence / Success check` and closes. It warns for every criterion without verified evidence
  and for success criteria left unaddressed; fix the gap or add `--deferred-to M` pointing at a
  `Verify:` task. `--success` is for issues with success criteria (change, epic); a bug or task
  closes on its acceptance criteria alone.
- `close N --not-planned --why "<original purpose and why it no longer applies>"` — find out why the
  issue was filed before closing it; "nobody reads it" is not a reason on its own.
- `close N --duplicate-of M`.
- `Investigate:` closes on findings, a recommendation and follow-ups. `Decide:` closes once the answer is
  recorded (`Answer: <link>` in the description; decision record first if it shapes the system). An epic
  closes when its success criteria are met or explicitly dropped.
- If a `Verify:` check later fails, file a new bug linked to it; don't reopen the closed record.

## Backlog health

`report` (read-only) prints the backlog against its budget, what waits on the owner, P0s older than a
day, claims gone quiet, the oldest and quietest issues, overdue `Verify:` checks, possible duplicates,
parents whose children are all closed, closures lacking evidence, and leftover file-based trackers. Run
it when you triage, and read its first line — `new` and `close` print it too. A parent whose children
are all closed is a prompt to check it, not a reason to close it: its own criteria often reach beyond
the children that were filed, so close it only when those criteria are met.

`setup` (once per repo) creates the missing labels and copies the templates into
`.github/ISSUE_TEMPLATE/`; it never renames, deletes or overwrites anything. The copied files are new
and untracked, so run it on a branch and deliver them through the repo's normal PR process. From then
on the repo's copies are the templates — edit them there; the helper reads their `required:` headings.

## Automation that files issues

Any script or workflow that files issues must find and update its own open issue by a stable key
(exact title or a marker in the body) instead of filing a new one each run, and close it when the
problem recovers. Otherwise it floods the tracker with identical, never-closed issues. Keep its title
prefix stable and list it in the repo's `.github/track-work.json` (`automationTitlePrefixes`) so the
backlog count and the report leave those issues to their owner.

## Repo settings

Optional `.github/track-work.json`: `openIssueBudget` (default 100), `automationTitlePrefixes`
(default none), `staleClaimDays` (default 3). Anything else specific to a repo — priority meanings,
labels other tools depend on, a pinned launch line — belongs in that repo's `AGENTS.md`, not here.
