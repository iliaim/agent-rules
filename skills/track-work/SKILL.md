---
name: track-work
description: Track GitHub work in issues and pull requests, map scope and relationships, and close with evidence. Use for issue creation, ownership, updates, handoffs, verification and closure; PR descriptions and issue links; or backlog triage. Repository delivery workflows own code review, merge and deployment.
---

# Track work

Keep one current work record that another person or agent can pick up cold. Issues hold requirements,
ownership and unresolved work; PRs hold implementation and review records. Link authoritative ADRs,
runbooks, deployment records and runtime receipts rather than duplicating their facts.

This skill owns tracking records, relationships, claims and evidence-backed closure. Repository
workflows own implementation, review, merge, deployment and checkout cleanup. Tracking instructions
never grant permission to publish, message reviewers, merge or deploy.

## Choose the record

Follow the repository's `AGENTS.md` and canonical issue-routing/delivery workflow first. Reuse the
existing issue that owns the outcome. For an issue-free bounded task, an existing PR may own the whole
outcome. When neither exists, create one short issue for the outcome before implementation, unless the
repository explicitly names another pre-edit record. Reuse that record across PRs, branches, and
sessions; do not create one issue per PR, branch, or session.

For an obvious small change, a task with a one-sentence objective, one real acceptance criterion,
a named check and a concise working note is enough; omit inapplicable optional sections.
Before filing, read the helper's duplicate-search candidates and reuse an issue with the same outcome.
The search is advisory; a failed or empty search does not add a new filing gate.

Pure code review does not need issue bookkeeping unless it reveals a tracking gap.

## Announce before editing

Before the first implementation edit, record a concise working announcement in the canonical issue or
PR. Include the bounded scope, executor's exact provider/session/host when exposed, intended approach,
and next action. Name an accountable owner separately only when different from the executor. For
issue-backed work, use the existing claim first. Omit only executor identity fields already present in
the claim; include missing provider/session/host details in the note, or use the existing `--owner-file`
option. Do not add metadata tooling. PRs have no issue-claim command: put the same compact announcement
in the PR record, including executor identity fields not already present in a linked issue claim.
Use the repository's existing status field when available. Otherwise, keep concise current progress and
next action in the canonical record without adding a status system. Proceed within existing
authorization after recording the note; do not wait for approval, acknowledgement, or a timer.

If GitHub is unavailable, use the existing session checkpoint and mark shared visibility pending.
Continue only where authority, ownership, and safety are clear. When GitHub returns, sync to the
existing canonical record; reconcile any uncertain prior mutation before retrying. Do not create a
separate outbox or blindly repeat a mutation.

## Load the applicable guide

Read the relevant guide before its operation. Combined tasks may need more than one; do not load all
references, templates, scripts or evals for every invocation.

| Current task | Read |
|---|---|
| File/edit requirements, split/link work, claim/log an issue, configure setup or filing automation | [Issue workflow](references/issue-workflow.md) |
| Prepare/update PR descriptions, map PR scope to issues, record PR disposition or handoff | [Pull requests and issues](references/pull-requests.md) |
| Log verified proof, transfer a delayed check, or close an issue | [Evidence and closure](references/evidence-and-closure.md) |
| Audit backlog/closures, take over a stale claim, confirm ownership, or reconcile exit 7/8 | [Helper audits and reconciliation](references/helper-audits.md) |
| Change the skill or its tracking decisions | [Behavioral cases](evals/evals.json) and [evaluation rubric](evals/rubric.md) |

## Use the helper within scope

Resolve `scripts/issue.mjs` relative to the directory containing this loaded `SKILL.md`. Follow a
repository-supplied launch line when present; otherwise:

```text
node <track-work-directory>/scripts/issue.mjs <command> ...
```

`--help` is local and lists supported commands. The helper handles issue operations; PRs use `gh pr`
or repository delivery tooling. Do not infer extra commands or flags from prose.

Run live issue operations from the target checkout so its settings/templates apply. `--repo owner/name`
can name a target outside a checkout, using built-in settings; it cannot redirect an unrelated GitHub
checkout. Explicitly validate the target before changing remote state.

`--dry-run` suppresses GitHub mutations but still reads GitHub and may write local draft/temporary
files. Keep that flag on every preparation-only continuation. If network contact is prohibited,
copy the appropriate template locally and write proposed commands instead of running `new` or a dry
run. Preserve parents/dependencies with placeholders for issue numbers not yet allocated.

The helper's style warnings are advisory; they do not establish the record is complete. Its proof
and identity checks fail closed. Treat these signals as stopping/reconciliation conditions:

- Exit 3: fill the draft and rerun the printed command within the same authorization scope.
- Exit 4: someone else holds the claim; do not implement or automatically reclaim it.
- Exit 6: proof/coverage is incomplete; do not claim completion or a clean audit.
- Exit 7/8: claim ownership is unproven, or a mutation may have applied; read the recovery
  guide and reconcile before repeating a mutation or continuing unproven ownership.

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

When maintaining helper behavior, run `node --test skills/track-work/scripts/issue.test.mjs` from the
agent-rules repository. Normal work does not need to load maintenance evals or implementation source.
