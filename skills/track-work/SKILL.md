---
name: track-work
description: "Record issue/PR ownership, claims, triage, handoffs, evidence and closure. Not for implementation or merging (repository delivery workflow), worker launch (dispatch-workers), multi-run coordination (orchestrate-agents), or executive triage (chief-of-staff)."
license: MIT
---

# Track work

Keep one current record a cold reader can use. Issues hold requirements, ownership and unresolved work.
PRs hold implementation and review. Link authoritative decisions and runtime evidence.

Track Work owns records, claims and evidence-backed closure. Repository rules own implementation,
review, merging, deployment and cleanup. Use their self-service authority where it applies.

## Choose the record

Follow the repository's `AGENTS.md` and canonical delivery workflow. Tracking records intent and
progress; it does not grant authority or add an approval, acknowledgement, clock wait or execution gate.

Before editing, use the existing issue or PR to record the outcome, scope, executor (provider,
session and host when known), approach and next action. Claim the issue or update the PR. Reuse an
existing record across branches and sessions. File a short issue for fresh work or independent queue
and later acceptance work. A small task needs one outcome, one criterion and a check. Pure review
needs no record unless it finds work to track. Reuse any matching result from advisory duplicate search.
Report known facts once and keep private data out of work records. Name a separate delivery owner only
when they differ from the executor.

Track Work changes use an issue in the source repository (currently `iliaim/agent-rules`). A vendor
refresh has its own issue and PR in the consuming repository.

Proceed immediately within existing authority. Keep the body's current scope, progress and next action
up to date. Use comments for findings, decisions, proof and handoffs.

If GitHub is unavailable, record the work in the existing checkpoint and mark shared visibility
pending. Continue independent work where safe. Reconcile any uncertain mutation, then synchronize
the checkpoint to the canonical GitHub record when access returns.
A conflicting writer or uncertainty about authority stops the affected action. Quiet alone proves
nothing about the writer.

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

Quick syntax cheatsheet:

```text
new <kind> "<title>" --parent N --body-file <path>
# Acceptance criteria in --body-file: - [ ] ACn: <criterion>
claim N --as "<agent>"
log N verified "ACn ✔ <scenario/result> <url>"
close N --done "<summary>" [--success "<check> <url>"]
close N --done "<summary>" --deferred-to <Verify N>
```

`--help` is local and lists supported commands. The helper handles issue operations; PRs use `gh pr`
or repository delivery tooling. Do not infer extra commands or flags from prose.

Run live issue operations from the target checkout so its settings/templates apply. `--repo owner/name`
can name a target outside a checkout, using built-in settings; it cannot redirect an unrelated GitHub
checkout. Explicitly validate the target before changing remote state.

When the host profile names an authenticated GitHub CLI wrapper, set `TRACK_WORK_GH` to that
executable for the helper invocation. It overrides automatic binary discovery for all GitHub calls;
a missing or failing configured executable fails closed without trying another credential route.

`--dry-run` suppresses GitHub mutations but still reads GitHub and may write local draft/temporary
files. Keep that flag on every preparation-only continuation. If network contact is prohibited,
copy the appropriate template locally and write proposed commands instead of running `new` or a dry
run. Preserve parents/dependencies with placeholders for issue numbers not yet allocated.

The helper's style warnings are advisory; they do not establish the record is complete. Its proof
and identity checks fail closed. Treat these signals as stopping/reconciliation conditions:

- Exit 3: fill the draft and rerun the printed command within the same authorization scope.
- Exit 4: someone else holds the claim; do not implement or automatically reclaim it. Unleased claims
  keep first-holds behaviour and do not expire. A leased claim must be renewed with `renew N` or any
  matching token `Log ·` activity before its TTL; after `escalate`, `claim N --take-over` may name
  the active token, and after TTL a plain `claim N` may take the expired claim.
- Exit 6: proof/coverage is incomplete; do not claim completion or a clean audit.
- Exit 7/8: claim ownership is unproven, or a mutation may have applied; read the recovery
  guide and reconcile before repeating a mutation or continuing unproven ownership.

For a quiet-claim-only audit when the full report cannot complete, use `report --claims-only`.
It reports only validated quiet-claim coverage and does not represent whole-backlog or closure-audit
coverage; see [Helper audits](references/helper-audits.md).

To preview an existing repository's queue, run `node scripts/queue.mjs --repo owner/name`.
This is a read-only adoption and discovery report. It shows current custody and the latest confirmed
handoff with evidence links. [Repository setup](references/repository-setup.md#preview-an-existing-repository)
explains coverage, the difference from admission, and how to start using the skill incrementally.

To see every active claim, use read-only `claims [--json]`; optional `--provider/--host/--session/--orchestrator` on `claim` are informational labels only. See [issue operations](references/issue-operations.md).

Claims are unleased unless `claim` receives `--lease-ttl` (optionally `--lease-escalate`),
`TRACK_WORK_WAKE_CLAIM_LEASE_MINUTES` (1 to 1440) caps the lease for automated wake runs, or a matching
label policy in `.github/track-work.json` supplies the lease. Keep leased work progressing before its
TTL with `renew N --as IDENTITY --claim-token TOKEN` or another matching token log.

When pausing claimed work, use `log N handoff` with an existing next state. Use `state N` on
unheld work. The [operations guide](references/issue-operations.md#working-an-issue) gives the values
and their prerequisites. Use `log N finding` or `blocked` only for material changes.

## Preserve the completion contract

Use [Evidence and closure](references/evidence-and-closure.md) to prove each criterion in the
current reopen epoch and environment. A merge proves integration. Later proof stays open or goes
to a valid `Verify:` child. Close completed work yourself with `close N --done`. If it stays open,
record the missing proof, active wait or owner decision.

When changing this skill, use the [evaluation procedure](evals/README.md) and run
`node --test <track-work-directory>/scripts/*.test.mjs`.
