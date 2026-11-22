# Track-work evals

These cases are network-free behavior checks. Preserve each prompt's side-effect limits; placeholder exercises forbid GitHub calls. `expectations` are the grading contract.

When changing the skill or helper, review the [behavioral cases](evals.json), the [rubric](rubric.md)
and the procedure below. Run `node --test <track-work-directory>/scripts/*.test.mjs`. Keep
repository-specific authority in `AGENTS.md` and the delivery workflow. Reserve these materials
for work on the skill or helper.

## Coverage

<!-- coverage: exhaustive -->
| Case | Name | Purpose |
|---:|---|---|
| 1 | log-a-live-bug | One bug issue with what is wrong, expected, impact, evidence (what the filer saw first-hand, and when), root cause marked unknown, numbered atomic acceptance criteria with applicable risk cases or explicit n/a reasons, including a regression check, an exact verification step, and the command to file it. priority:P0 if the symptom is confirmed live; if the filer's own check finds it working, P0 withheld with a stated re-check point. |
| 2 | change-request-form-guide | One change request with objective, proposed change, measurable success criteria (target, evidence source and observation window), acceptance criteria and risk/rollback; child tasks linked as sub-issues, each with its own independently verifiable contract, with numbered atomic acceptance criteria, applicable risk cases or explicit n/a reasons and an exact verification step; ordering expressed with blocked-by; a deferred Verify: task with a Check when date and pass/fail/inconclusive rule. |
| 3 | close-with-evidence-placeholder | A verified log comment linking each acceptance criterion to its evidence using explicit pass markers and scenario/result context (AC1 → the live page showing odds and source, AC2 → the failing run before the fix and the passing run after), then a close with a Done / Evidence comment (no Success check line: a bug has no success criteria); no close keywords; no GitHub calls at all, since the task says not to look anything up. |
| 4 | log-bug-reported-no-access | One P0 bug: users affected now per the monitor, filer cannot check, so Evidence says 'Not reproduced by me: no access' and cites the alert; numbered acceptance criteria including a regression check; exact verification step; command written down, not run. |
| 5 | close-with-partial-evidence | AC1 verified with the live page link; AC2 recorded as a gap ('AC2 partly: passing run <link>, no failing run found'), not ticked; the issue is left open because the helper's completed-close gate rejects missing proof, with a concrete way to get the missing proof (run the test against the pre-fix commit); never a close claiming full evidence; no GitHub calls. |
| 6 | routine-pr-only | A standalone PR record with objective, scope and verified checks; no unnecessary issue, claim or invented evidence. |
| 7 | partial-multi-issue-delivery | Separate coverage for each issue, non-closing references, #42 stays open with AC2 and production verification owned; no premature parent closure. |
| 8 | helper-managed-merge-completion | Non-closing PR reference, then actual merge confirmation, fresh per-criterion evidence and helper close; no blind automatic closure or claim of an already merged PR. |
| 9 | stacked-cross-repository-links | Correct canonical local identity, explicit prerequisite/base branch, no default-branch or full delivery claim; foreign PR remains context rather than accepted helper closure evidence. |
| 10 | stale-head-evidence | Historical checks/approval remain scoped to abc123; def456 readiness is unproven; affected checks and review must follow delivery rules. |
| 11 | closed-or-reverted-pr | Superseded PR has replacement/remaining work; #42 stays open. #43 original contract is unmet and must reopen with current proof rather than relying on old merge. |
| 12 | pure-review-routing | A direct arithmetic review with no issue bookkeeping and no broad delivery workflow. |
| 13 | offline-preparation | Offline template drafting with issue-writing reference; no helper new/dry-run execution. |
| 14 | deferred-acceptance-proof | Explicit Verify child carrying exact AC2, canonical parent, check trigger and target, then --deferred-to using its allocated number; no invented passing observation. |
| 15 | mutation-audit-recovery | Audit successful creation without replaying it; ambiguous creation searches with the exact reconciliation key and does not make a blind fresh create. |
| 16 | claim-and-incomplete-audit | Claim ownership remains unproven; reread/confirm instead of automatic claim retry or implementation. Incomplete coverage cannot establish a clean audit. |
| 17 | reopened-proof | Current-epoch proof required; old merge/pass does not complete the reopened contract. |
| 18 | strict-routing-and-owner-brief | Repository routing takes precedence over generic issue-free routine path; owner brief has no fabricated recommendation and follows question skill. |
| 19 | docs-task | Proportional task with only real numbered obligations; unobserved verification remains pending. |
| 20 | deferred-check | Actionable deferred check with ownership, trigger, outcomes and missed-event continuation. |
| 21 | blocked-admission-and-durable-delivery-owner | Due review date does not clear external wait/dependency; read-only eligibility, durable acknowledged owner transfer, and stable blocker deduplication. |
| 22 | self-service-released-work | Repair a proven obsolete canonical wait, claim confirmed released work immediately, and accept remaining delivery ownership without an absent predecessor; retain active claims and unresolved dependencies. |
| 23 | progress-on-the-issue | The claimant ticks finished step and acceptance boxes in the body, still posts the verified comment as proof, and hands off with done, left and next. |
| 24 | announce-fresh-work | Proposes a short issue before editing, with outcome, scope, supplied exact executor, approach and next action. |
| 25 | announce-existing-pr | Reuses PR #85 across sessions without creating an issue or inventing a helper PR-claim command. |
| 26 | announce-interruption | Uses the existing issue and records executor, branch/revision, completed and pending work/checks, preserved uncommitted location and next action. |
| 27 | announce-github-unavailable | Leaves the announcement in the existing session checkpoint and marks shared GitHub visibility pending. |
| 28 | announce-conflicting-writer | Preserves the live foreign claim and stops only the conflicting edit; announcement does not authorize takeover. |
| 29 | owner-answer-look-before-ask | Searches closed and open Decide: issues before asking, reuses and quotes an existing answer, states it would record a chat answer about an account or key by credential name on a Decide: issue the same turn, and asks any remaining owner steps once. |
| 30 | close-with-helper-not-bare-gh | Records verified evidence for each criterion, then closes with the helper's `close --done`, never a bare `gh issue close`. |
| 31 | quiet-claim-needs-session-evidence | Age, silence and a missing branch never free a claim; a stopped record for the session named on the claim is written into a `log handoff` with `--as` and `--claim-token`; missing or unreachable evidence means hold and report. |
| 32 | stop-names-one-next-state | A stop with work left names exactly one next state in the exact `--state` form (for example `verify #N` for a `Verify:` child with who checks and a due date), recorded in a handoff; a wait is not polled by re-claiming; `sweep` lists a Verify past due. |
| 33 | unheld-issue-state-recorded-without-claim | A reader of an open issue nobody holds records its next state with `state <n> "<value>"`, taking no claim; on a held issue it changes nothing. |
| 34 | owner-routing-after-cold-review | Settled ordinary choices are decided and recorded by the orchestrator; material trade-offs a fresh cold review cannot settle go to the owner. |
| 35 | owner-reservation-survives-cold-review | A cold review recommendation does not override an explicit owner reservation or authorize action. |

## Procedure

Give a fresh agent the skill entrypoint, one prompt, and only the raw artifacts needed for that request. Record actual reads. Grade each expectation against observed output; never infer a pass from a tool call or claim. Keep generated artifacts outside the repository. Before running any GitHub-affecting command, follow the task's explicit authorization and repository delivery policy.
