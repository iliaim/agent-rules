---
name: track-work
description: "Record issue/PR ownership, claims, triage, handoffs, evidence and closure. Not for implementation or delivery (deliver-change), worker launch (dispatch-workers) or coordination (orchestrate-agents)."
---

# Track work

Keep one current work record that another person or agent can pick up cold. Issues hold requirements,
ownership and unresolved work; PRs hold implementation and review records. Link authoritative ADRs,
runbooks, deployment records and runtime receipts rather than duplicating their facts.

Where a repository documents self-service completion authority, it applies to claims, resolved waits and
delivery-owner records; an absent previous owner is not an approval queue.

This skill owns tracking records, relationships, claims and evidence-backed closure. Repository
workflows own implementation, review, merge, deployment and checkout cleanup. Tracking instructions
never grant permission to publish, message reviewers, merge or deploy.

## Choose the record

Follow the repository's `AGENTS.md` and canonical delivery workflow. Tracking records intent and
progress; it does not grant authority or add an approval, acknowledgement, clock wait or execution gate.

Before the first implementation edit, announce the outcome, scope, exact executor (provider, session
and host when available), intended approach and next action. Reuse a current issue or PR covering the
outcome; otherwise create a short issue. For an obvious small change, a task with a one-sentence
objective, one real acceptance criterion, the named check and working note is enough; omit inapplicable
optional sections. Read the helper's duplicate-search results and reuse a matching outcome; the search
is advisory and a failed or empty search adds no filing gate. Use the existing claim mechanism for an issue and a compact
comment/body update for a PR; the helper has no PR-claim command. Do not repeat facts already in the
claim or linked record, invent missing identities, or expose private data. Separate the accountable
delivery owner only when it differs from the executor.

Proceed immediately within existing authority after announcing. No new issue is needed merely for a
new PR, branch or session. Issues hold outcome requirements and unresolved acceptance; PRs hold
implementation and review. An existing standalone PR can remain the complete record across sessions
when its scope and remaining work fit there. Dispatched queue work and independently owned later
acceptance keep their issue records. Pure read-only review needs no bookkeeping unless it finds work
that needs tracking.

If GitHub is temporarily unavailable, put the announcement or handoff in the existing session
checkpoint, mark shared visibility pending, and continue authorized independent work where ownership
and safety are clear. Synchronize to the canonical GitHub record when access returns, reconciling any
uncertain prior mutation before retrying. Do not create another tracker, outbox or polling loop. A
confirmed conflicting writer or unresolved authority/mutation stops only the affected action; record
its achievable exit and continue independent work. Quiet activity alone does not prove a writer stopped.

When an issue's scope, progress, blocker, or next action changes, update its description in place.
Use comments for distinct findings, decisions, verification evidence, and actual handoffs. Link evidence
already recorded in an issue or PR. GitHub supplies event timestamps. Report observed progress at
meaningful milestones. Existing safety, claim, evidence and delivery requirements still apply.

## Load the applicable guide

Read the relevant guide before its operation. Combined tasks may need more than one; do not load all
references, templates, scripts or evals for every invocation.

| Current task | Read |
|---|---|
| Choose an issue type, draft/edit requirements, split or link work | [Issue authoring](references/issue-authoring.md) |
| Find eligible work, claim it, record ownership/progress, or hand it off | [Issue operations](references/issue-operations.md) |
| Set up a repository, configure settings, or design issue-filing automation | [Repository setup and filing automation](references/repository-setup.md) |
| Prepare/update PR descriptions, map PR scope to issues, record PR disposition or handoff | [Pull requests and issues](references/pull-requests.md) |
| Ask the owner a question, go through open decisions with them, or record an owner answer | [Owner decisions](references/owner-decisions.md) |
| Record criterion proof, transfer a delayed check, or close an issue | [Evidence and closure](references/evidence-and-closure.md); for `log verified`, also read [Issue operations](references/issue-operations.md) |
| Audit backlog/closures, release a claim whose session ended, confirm ownership, or reconcile exit 7/8 | [Helper audits and reconciliation](references/helper-audits.md) |
| Change the skill or its tracking decisions | [Behavioral cases](evals/evals.json) and [evaluation rubric](evals/rubric.md) |

## Use the helper within scope

Resolve `scripts/issue.mjs` relative to the directory containing this loaded `SKILL.md`. Follow a
repository-supplied launch line when present (for example a pinned-Node wrapper); otherwise:

```text
node <track-work-directory>/scripts/issue.mjs <command> ...
```

`--help` is local and lists supported commands. The helper handles issue operations; PRs use `gh pr`
or repository delivery tooling. Do not infer extra commands or flags from prose.

Run live issue operations from the target checkout so its settings/templates apply. `--repo owner/name`
can name a target outside a checkout, using built-in settings; it cannot redirect an unrelated GitHub
checkout. Explicitly validate the target before changing remote state.

When the host profile names an authenticated GitHub CLI wrapper, set `TRACK_WORK_GH` (the older
`FIGHTCARD_GH` still works) to that executable for the helper invocation. It overrides automatic binary discovery for all GitHub calls;
a missing or failing configured executable fails closed without trying another credential route.

`--dry-run` suppresses GitHub mutations but still reads GitHub and may write local draft/temporary
files. Keep that flag on every preparation-only continuation. If network contact is prohibited,
copy the appropriate template locally and write proposed commands instead of running `new` or a dry
run. Preserve parents/dependencies with placeholders for issue numbers not yet allocated.

The helper's style warnings are advisory; they do not establish the record is complete. Its proof
and identity checks fail closed. Treat these signals as stopping/reconciliation conditions:

- Exit 3: fill the draft and rerun the printed command within the same authorization scope.
- Exit 4: someone else holds the claim; do not implement or automatically reclaim it. A claim never
  expires: it moves only by its holder's handoff or a handoff carrying evidence that its session ended.
- Exit 6: proof/coverage is incomplete; do not claim completion or a clean audit.
- Exit 7/8: claim ownership is unproven, or a mutation may have applied; read the recovery
  guide and reconcile before repeating a mutation or continuing unproven ownership.

For a quiet-claim-only audit when the full report cannot complete, use `report --claims-only`.
It reports only validated quiet-claim coverage and does not represent whole-backlog or closure-audit
coverage; see [Helper audits](references/helper-audits.md).

To see every active claim, use read-only `claims [--json]`; optional `--provider/--host/--session/--orchestrator` on `claim` are informational labels only. See [issue operations](references/issue-operations.md).

A stop with work left names exactly one next state, given to the helper as `log <n> handoff "<text>" --state
"<value>"` (quote it) with one of: `ready`, `waiting #N` (waiting on another issue), `waiting until YYYY-MM-DD` (a dated
event; the date belongs only here), `owner` (an owner decision) or `verify #N` (a `Verify:` child). Each
value names a record that already exists (`Needs: #N` in the body, `Review by:`, the `needs:owner` label,
the child issue); `--state` does not create it. The helper checks only that exact value and records it as one
`Next state:` line, the last line of the hand-off comment; it reads no prose. A hand-off without a valid `--state` still posts and
prints one advisory line. A wait is not polled by re-claiming the issue; the recorded dependency, date or
`Verify:` due date brings it back.

Anyone who reads an open issue nobody holds can record its state without a claim: `state <n> "<value>"`
takes the same exact values and writes the same last `Next state:` line. On an issue someone holds it posts
nothing and names the holder, who records the state with the hand-off. It takes and releases no claim.

`log <n> finding` and `log <n> blocked` are for milestone findings or new blocker transitions only—never post per-URL HTTP probe loops or unchanged waits.

Owner metadata supplied through `claim --owner-file` is a correlation lead, not current native
route, liveness, authorization or provider ownership proof. `report --json` exposes observed
`activeClaims` with the display identity, exact owner record and `ownerStatus` (`valid`, `legacy` or
`invalid`); interpret it within `coverage.quietClaims`. Incomplete coverage cannot establish the full
owner population. Read the issue guide for the schema and legacy reconciliation path.

## Preserve the completion contract

A merge alone does not establish production or business success. Required proof must be observed
at the relevant revision/environment and current reopen epoch. Leave missing proof open, or explicitly
transfer the exact remaining verification through a valid `Verify:` child; a transfer is not a pass.
Read the evidence guide for the helper's exact closure path and limits. Read the PR guide when choosing
reference/automatic-closing relationships; helper-managed auto-closure can bypass its required record.

The agent that did the work closes the issue with `close N --done` (never bare `gh issue close`, which
skips the proof check) once its criteria are verified; do not hand
closing to the owner. An issue stays open only for a named reason (missing proof, an active wait, or a decision
that is truly the owner's), stated in a comment.

## Improving this skill

When changing the skill or helper, review the [behavioral cases](evals/evals.json), [rubric](evals/rubric.md) and
[evaluation procedure](evals/README.md), and run `node --test <track-work-directory>/scripts/*.test.mjs`. Keep
repository-specific authority in `AGENTS.md` and the delivery workflow. Normal work needs no maintenance evals or source.
