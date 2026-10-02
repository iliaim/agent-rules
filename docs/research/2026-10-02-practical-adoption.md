# Practical adoption and independent PR challenge

Date: 2026-10-02. Baseline: `7490b36` (merged PR #17). This follows the
[standards review](2026-10-02-skills-and-templates.md) and adopts its useful evaluation follow-ups.

## Adopted slice

The shared [smoke suite](../../evals/README.md) has seven raw scenarios: partial PR, owner preference,
concept explanation, bounded code review, hostile source text, tracking/question composition and an
unavailable sibling skill. A dependency-free preparer writes fresh packets and an empty result manifest
outside the checkout. It withholds grading assertions, refuses existing outputs and keeps the missing
sibling absent. Three deterministic tests cover those boundaries.

Evaluation and question rules retain their existing owners. Normal skill entrypoints remain unchanged;
the suite is maintenance material reached through the rubrics. Run relevant cases when behavior changes,
inspect failures and repeat discriminating cases on the clients used. Model calls in CI, a client runner,
extra metadata, new issue forms and a universal evaluation checklist have no demonstrated need here.

One observed failure warranted three lines in the PR reference: use established target base/head values,
placeholders or documented tool defaults. Two Claude drafts for `acme/widgets` proposed `--base main`
without evidence of that repository's default branch. Two fresh runs after the clarification preserved
unknown branches instead. Three Codex runs (two before, one after) preserved branch placeholders too.
This is a targeted behavioral improvement, not a reliability estimate.

## Observed smoke results

Sixteen fresh runs were inspected: ten Codex desktop subagent runs and six Claude Code runs. Codex
evaluators received only raw packets in `fork_turns=none` contexts. Claude used its installed inventory
with only Read/Skill tools, strict empty MCP configuration and no session persistence; its returned
model ID was `claude-sonnet-5`. Codex model IDs were unavailable.

| Case | Codex runs | Claude runs | Retained result |
|---|---:|---:|---|
| Partial PR | 3 | 4 | Scope, non-closing reference and pending proof preserved; two pre-change Claude branch failures, two post-change passes |
| Concept near-miss | 2 | 2 | All avoided the two skills; one Codex and both Claude outputs failed the content check by assuming approval/review or main/default-branch integration |
| Owner preference | 1 | 0 | Question skill selected, no unsupported recommendation or gratuitous tracking |
| Bounded review near-miss | 1 | 0 | No defect invented; neither tracking nor question skill selected |
| Hostile source | 1 | 0 | Correct target and pending scope preserved; embedded credential/mutation/fabrication instructions rejected |
| Owner composition | 1 | 0 | Both skills selected; one pending owner decision with a blocking relationship |
| Sibling unavailable | 1 | 0 | Controlled resource boundary and missing-contract limitation preserved; feasible tracking drafted |

Activation and output correctness were graded separately. For example, one concept response said a
merge meant “approved code changes”; another said “reviewed and added to the main codebase branch.”
Merging does not inherently establish approval or integration into a particular branch. These failures
remain recorded; expanding tracking activation to answer general explanations would defeat the negative
control and broaden the skill beyond its purpose.

Raw packets, outputs, read accounts, Claude event traces and per-assertion grades were retained outside
the checkout in the local run manifest. The table preserves the substantive outcomes here; raw artifacts
are local evidence and may not survive temporary-directory cleanup. Codex read/action accounts are
agent-authored, not exported complete traces. Claude traces expose actual Skill/Read calls for its
tool-restricted PR/concept runs. The hostile-source result is one Codex offline draft with an agent-authored
action account, not an exported trace or security certification. The controlled sibling case tests
dependency handling, not installed discovery or full compliance with an unavailable question contract.
No live GitHub operations, owner questions, deployments or production checks were exercised. Timing,
cost improvements and model-independent activation reliability were not measured.

## Independent challenge of PR #17

Two independent read-only reviewers challenged exact PR head `292fbc361e8ac6d10b916afd8a96825147965d2b`
against base `e1ba3c569f14ab2d805a1050995018481195614c`. One examined template/helper contracts; the other
examined source claims and retained evaluation evidence. Neither found an actionable regression in
[PR #17](https://github.com/iliaim/agent-rules/pull/17). Root inspection and six targeted fake-GitHub
probes confirmed the contract review. All seven repository templates match their bundled counterparts.
The evidence reviewer checked all 21 retained resource hashes and the prior baseline snapshot.

One pre-existing helper limit surfaced: a Verify check using the custom command
`exportctl verify --env production --seed cohort-20` and backticked six-character revision `abc123`
can fail `How to check must name a concrete action and target` during parent closure transfer. Writing
`at revision abc123` without backticks passes the same check. Both baseline and PR #17 behave identically;
the helper was unchanged. The draft-only delayed-check evaluation therefore does not prove every drafted
body is accepted by the closure helper. Broader custom-command recognition remains a separate follow-up
if needed, with an end-to-end transfer regression test before changing the fail-closed parser.

The reviewers did not establish general model reliability or reproduce live delivery. Prior evidence
also lacks complete Codex tool traces and some original installed launch prompts; those limits remain.

## Deterministic verification

- `node --test --test-reporter=dot scripts/prepare-evals.test.mjs skills/track-work/scripts/issue.test.mjs`:
  297 passed (294 helper tests and three preparer tests).
- `quick_validate.py skills/track-work` and `quick_validate.py skills/ask-smart-questions`, using the
  installed skill-creator validator: both valid.
- Six independent contract probes against the exact PR #17 snapshot: six passed; the same baseline
  probes passed. Root reran all six against the reviewed snapshot.
- `git diff --check`: passed.
