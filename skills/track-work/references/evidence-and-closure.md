# Evidence and closure

Read before logging verified proof, transferring delayed checks or closing any issue. Sections:
proof requirements; completed closure; deferred Verify transfer; other closure modes and failures.
For PR closing relationships, use [the PR guide](pull-requests.md); this guide owns the proof contract.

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

When an issue reopens, update its current status in the body with the observed reason,
the affected criterion, and the first check or action that can resolve it. Link the evidence for the
reopen when available. Keep earlier proof as history. If the reason is unknown, say so and name the
first source to check. For example, “Reopened after the deployed odds lost their source label.
AC1 is open. Check the first deployment with the fix against the odds feed.”

The evidence must prove what the criterion claims. A passing run proves "passes after" but not "fails
before"; when part of a criterion cannot be proved, say so on its line (`AC2 partly: passing run <link>,
no failing run found`) instead of ticking it — then either find the missing proof or record the gap.
A missing "fails before" can usually still be produced after merge: run the new test against the
commit just before the fix and link that run.

Post it with `log N verified "AC1 ✔ scenario/result/context <link>"`, one line per atomic criterion.
Put one criterion on each line: `close` credits one criterion per line (the first `ACn ✔`, or if there
is none the first `partly`/`✘`), so `AC1 ✔ … AC2 ✔ … <link>` or `AC1, AC2 ✔ … <link>` proves only one of
them. When one proof covers several criteria, repeat the link on each criterion's line; `log` warns when
a marked line names more than one criterion.
For a passing line, include at least two descriptive words for the observed scenario, result or
context, including an observation or result signal such as `checked`, `passed`, `failed`, `observed`,
or `rendered`; `AC1 ✔ <link>` is not evidence. It
goes in a comment, not the description: `log verified` stays body-read-only because two writers editing a
description overwrite each other. `log verified` echoes each verified AC's text and any remaining unverified ACs,
and `close --done` re-reads the body, ticks verified `- [ ] ACn:` checkboxes automatically (leaving
deferred and disposed ACs unticked), and prints the final AC receipt. For medium/high-risk work, the verifier must be distinct from
the implementer or the check must be independently controlled; low-risk work may be self-verified.

The `report` command checks that each PR cited as evidence is merged and references the issue. It
cannot prove *who* verified — every agent posts as the same user — so independent review comes from
the delivery process, not the issue. Before accepting an issue or PR as evidence, the helper also
requires the returned GitHub object to carry the requested canonical number and repository identity;
a status-zero API response alone is not proof.

## Closing

- `close N --done "<one line>" [--success "<how the success criteria were checked + proof pointer>"]` — posts
  `Done / Evidence / Success check`. Each applicable AC needs verified evidence, and success criteria
  need a positive observed result, unless the exact remaining obligation is explicitly transferred
  with `--deferred-to M` to a valid open `Verify:` child. Failed, blocked and inconclusive observations
  are not success proof. A deferred
  Verify task may later close; its own terminal result must still be checked. Missing
  proof is a closure error, not a style warning. `--success` is for issues with success criteria
  (change, epic); a bug or task closes on its acceptance criteria plus the applicable Definition of Done.
  An owner-approved residual-risk exception can document the missing proof, expiry and next check,
  but the helper has no exception flag: that record is not verified evidence and does not bypass
  its closure gate.
- `close --done` also refuses while the body has an unticked `- [ ]` item outside `Acceptance criteria`
  and `Success criteria` (their own gates above apply), naming the items; fenced code, HTML comments
  and untouched template placeholder lines do not count. Tick each item that is done (`- [x]`; the
  helper checks only the tick), move remaining work to a sub-issue and tick the line with its link, or
  tick a dropped one as `- [x] ~~item~~ dropped — <why>`; the edited body is the record. Children all
  closed does not finish a parent whose own checklist is still open.
- `close N --done "<implementation result>" --deferred-to M` transfers missing AC proof and/or success
  observation to a valid open `Verify:` child in the same repository. The child must identify this
  parent canonically and name the exact obligation, target/version, recognizable check trigger,
  checker, observation window, actionable check and pass/fail/inconclusive rule. Cover each outstanding
  AC and any outstanding success observation. Copy the success target from the parent into "What to confirm",
  separately from the AC numbers.
  An observed success can be recorded with `--success` while missing AC proof is transferred. Transfer later verification;
  do not hide unfinished implementation in a Verify task or mark the deferred criterion as passed.
  Create the child with `new verify ... --parent N --body-file <file>` before using its returned number.
- Before accepting a deferred success transfer or reconciling a closure, read the structured-record
  rules in [Helper audits and reconciliation](helper-audits.md). An old pass or a bare
  reference to a Verify issue cannot establish current success.
- `close N --not-planned --why "<original purpose and why it no longer applies>"` — find out why the
  issue was filed before closing it; "nobody reads it" is not a reason on its own.
- `close N --duplicate-of M`.
- `Investigate:` closes on findings, a recommendation and follow-ups. `Decide:` closes once the answer is
  recorded (`Answer: <link>` in the description; decision record first if it shapes the system).
  `answer N --said "<owner words>" --read-as "<what it decides>"` (or `--source <owner comment link>`) records
  the answer, fills `Answer:`, removes `needs:owner` and closes in one step. An epic
  closes when its success criteria are met or explicitly dropped.
- If an answer comment was posted but a later edit or close step only partly completed, read the issue
  and verify its canonical `Answer:` pointer first. Resume with `answer N --source <that exact
  same-issue owner comment URL> --read-as "<the full interpretation already recorded>"`. This reuses
  the verified comment without posting another owner quote. Keep the full interpretation in `Answer:`;
  the answer command closes using that verified pointer, so contextual references in the interpretation
  are not treated as ordinary PR delivery evidence. If the owner has genuinely changed the answer,
  record the changed interpretation explicitly; do not silently substitute it during recovery.
- A line that explicitly reports a failed check cannot establish a pass. Record the gap with `partly`
  or `✘`, or link a passing observation. State failed-baseline and passing-candidate results together
  when both matter. Other ambiguous evidence wording remains advisory, and a missing link remains a gap.
- An `Answer:` link alone does not satisfy acceptance criteria. When the owner explicitly changes or
  drops an obligation, retain its original AC and add only the affected rows under `## Acceptance decisions`:
  `- AC2: dropped — <owner decision>` (or `changed`). Point `Answer:` at the resolvable owner comment or
  decision record. Confirm that source actually records the owner's stated decision: pointer validation
  alone does not establish its meaning or authority. A changed row retires the original obligation; record any replacement as a separate
  AC requiring its own proof or valid Verify transfer before closure. Every untouched AC still needs
  proof or a valid transfer. The helper records these rows as `Disposition:`, separately from `Evidence:`;
  a disposition is not a passing observation. No decisions section is needed for ordinary completed work.
- If a `Verify:` check later fails, reopen the original issue when its original contract was not met;
  file a new bug linked to it only for a distinct subsequent regression. A verification result must be
  `pass`, `fail` or `inconclusive`; no-data is not a pass. Close a `Verify:` issue with an explicit
  prefix such as `pass: <evidence>`; prose that merely contains one of those words is not a terminal
  result.
