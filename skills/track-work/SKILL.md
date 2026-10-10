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

Follow the repository's `AGENTS.md` and any canonical issue-routing/delivery workflow first. A generic
routine-work shortcut cannot override stricter repository routing.

Before filing an issue:

1. Fold the work into the current task or an existing issue when it shares that outcome.
2. For routine, pre-approved work that goes straight to a PR, use the PR as the complete work record.
3. Otherwise file an issue with a distinct owner and closing condition; read the duplicate search.

Pure code review does not need issue bookkeeping unless it reveals a tracking gap.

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
