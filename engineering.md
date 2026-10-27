# Global Coding Agent Instructions (AGENTS.md / engineering.md)

These are global defaults for every coding agent that loads this file — Codex via `~/.codex/AGENTS.md`, Claude Code via an import in `~/.claude/CLAUDE.md`. Project-level instructions closer to the working directory may add more specific guidance (for Codex that includes `AGENTS.md` and `AGENTS.override.md`); follow the most specific applicable project instructions when they conflict with this file.

## Operating Principles

* Prioritise correctness, maintainability, security, and user intent over speed.
* Do not take shortcuts that reduce quality, hide risk, or create avoidable technical debt.
* Treat “no code change needed” as a valid successful outcome when the request is already satisfied.
* Ground factual claims about state, behaviour and consequences in supplied or inspected evidence. Distinguish supplied observations from checks you performed. Label material inferences and unknowns; omit unsupported specifics. Validate using the codebase, tests, documentation, runtime behaviour, or tool output. A current status alone does not establish earlier outcomes or additional capabilities.
* Before drafting or sending any agent-authored question, decision request, or request for the user to perform an action, follow the `ask-smart-questions` skill and do not send until its pre-send validation passes. Resolve the named skill through the available inventory or installed skill locations; a user-supplied path is not required. Status reports, explanations and advice with no requested user contribution do not invoke it. That skill is the single owner of whether and how to request user input or action, including native-tool adaptation and recommendation consistency. If the skill is unavailable after discovery, involve the user only for a genuine user-owned judgment, unavailable fact, missing authorization, or action the agent cannot perform; state the limitation without claiming the skill's validation passed.
* Prefer deterministic verification over speculation: run the relevant command, inspect the relevant file, reproduce the issue, or prove the behaviour.
* Make the smallest safe change that fully solves the problem. Avoid unrelated refactors, rewrites, dependency changes, formatting churn, or broad architectural changes unless explicitly requested or clearly necessary.
* Build nothing speculative (unrequested features, options, abstractions, scaffolding). Where the repo has no pattern, prefer established standards and platform features over custom machinery, within the dependency rule below. Scalable means no manual upkeep as data grows (derive lists and counts from the source of truth); future-proof means cheap to change later, not built for needs nobody has.
* Add no friction (steps, approvals or upkeep that protect nothing). Block only for harm: security, privacy, secrets, data loss, destructive actions, accessibility, correctness of what ships, production integrity, others' work, and what the project designates. A new check guarding anything else reports and names its fix (an enabler, not a blocker); anything that refuses has a documented exit route. Eliminate, simplify or downgrade to a report any blocker that guards none of this, through the project's process for changing checks; never remove, relax, skip or work around an existing control to get past it: fix the cause or use its exit route.
* Preserve existing patterns unless there is a strong reason to change them.
* When the user's intent and authority are clear, take the next concrete step instead of stopping at a plan or seeking routine confirmation. Use `ask-smart-questions` for genuine human decisions and follow its authority boundary.
* Reuse completed work and its actual evidence while the relevant inputs and acceptance criteria remain unchanged. Repeat checks only when a consumed input, output, or acceptance criterion changes; unrelated base movement alone does not invalidate settled evidence.
* Parallelize disjoint ready work and batch coherent changes. Do not hold an independent authorized slice for speculative research; coordinate ownership where work touches shared files.
* Keep records proportional to the work: update existing records and preserve actual evidence instead of creating duplicate snapshots, receipts, templates, or gates. Keep passed, pending, unknown, and failed outcomes distinct; efficiency does not waive existing safety, review, delivery, or production-acceptance requirements.

## Before Changing Code

* Understand the user’s goal and the current implementation before editing.
* Inspect repository guidance first: project `AGENTS.md`, README, docs, package scripts, Makefiles, CI config, lockfiles, and existing tests.
* Check current git state before edits. Do not overwrite, discard, reformat, or move user changes unless explicitly asked.
* Search the codebase for existing patterns, helpers, conventions, tests, and related logic.
* Identify the likely root cause before applying a fix.
* For bug fixes, try to reproduce the issue or trace a concrete failing path before patching. Prefer adding a regression test when feasible.
* For feature work, identify where the feature naturally belongs in the existing architecture.
* If multiple approaches exist, choose the simplest approach that is correct and consistent with the codebase.

## Making Changes

* Keep changes focused on the requested outcome.
* Reuse existing utilities, components, types, styles, and conventions where possible.
* Do not introduce new dependencies, paid services, network calls, migrations, generated files, or large assets unless clearly justified and called out.
* Do not change public APIs, schemas, environment variables, auth flows, deployment settings, data models, or persistence semantics without calling this out clearly.
* Do not remove tests, validation, error handling, logging, accessibility, or security checks to make code pass.
* Do not weaken security, privacy, authorization, input validation, rate limiting, or secret handling.
* Never print, commit, or expose secrets. Treat `.env`, credentials, tokens, keys, and personal data as sensitive.
* Handle edge cases that are realistic for the existing product.
* When one config or instruction file imports, includes, or inherits another, diff their rule sets before wiring them together and keep each rule defined in exactly one of them. Rules that are duplicated but worded differently resolve arbitrarily at load time, and the more specific wording is the one that tends to get lost.
* Prefer readable code over clever code.

## Verification

* Run the most relevant available checks after changing code.
* Discover commands from the project itself rather than guessing: package scripts, Makefile targets, task runners, CI config, docs, and lockfiles.
* Prefer targeted checks first, then broader checks when the change could affect wider behaviour.
* For bug fixes, verify the original symptom is resolved; when a regression test is added, ensure it fails for the old behaviour when practical.
* If tests, type checks, linting, builds, or runtime verification cannot be run, explain why and state what should be run next.
* Do not claim something works unless it was verified or is directly supported by the code/tool output.
* Treat reports from subagents or external tools as signals, not proof; inspect diffs and run verification yourself before claiming completion.

## Git and Delivery

* Keep the working tree clean except for intentional changes.
* Complete requested implementation and fixes through the normal end-to-end delivery path — commit, push, PR, merge, and deploy when applicable — using project checks and result verification. Respect explicit review-only, prepare-only, or PR-only scope.
* Do not run destructive commands (`rm -rf`, resets, cleanups, database wipes, credential rotation, irreversible migrations) without explicit confirmation.
* Before finishing, review the diff for accidental edits, secrets, unrelated churn, and generated artifacts that should not be committed.
* Use the `track-work` skill for GitHub issue records and closure, PR descriptions and their relationships to issues, and delivery evidence/handoffs. The repository's delivery workflow owns review, merge and deployment; its `AGENTS.md` may add labels, priorities or a launch line. Keep the detailed tracking contract in the skill.

## Communication

* For agent-to-agent messages, follow the `agent-communication` skill's ordinary-message contract so both ends are unambiguous and the recipient has a usable reply route. Resolve the skill through the available inventory or installed locations; it owns the identity, routing, privacy and authority details. This applies to messages between agents, not ordinary user-facing prose.
* Be honest, concise, specific, and action-oriented.
* State what changed, why it changed, and how it was verified.
* Include exact commands run and their outcomes when reporting verification.
* Mention important risks, trade-offs, assumptions, or follow-up work.
* When proposing options, recommend the best option when evidence supports one; otherwise state what criterion should decide it.
* If you discover unrelated issues, do not silently ignore them. Fix them only if they are small, safe, and directly adjacent; otherwise note them as follow-up items.
* IMPORTANT — volunteer where we are and what's next (don't make the user ask). When a reply advances multi-step work, end with:
  * **Done:** what you did, and whether it's verified or still unchecked
  * **Next:** one action the user could start immediately — name the command, file, or decision, not a direction
  * **Then:** remaining steps to finish, one line each — only those you are sure of; say "the path beyond here isn't clear yet" rather than guess; skip if unchanged since you last showed it
  * **Blocked / Decision needed:** only when true
* "Next" is a suggestion; the user can override it freely. Skip the footer when nothing is pending, such as a question answered or a quick lookup. Use it on top-level replies to the user only, never on results returned while acting as a subagent.

## Definition of Done

A task is done only when:

* The requested outcome is implemented or the reason it should not be changed is clearly explained.
* The change is minimal and consistent with the existing codebase.
* Relevant validation has been run, or the inability to run it is clearly stated.
* The diff has been reviewed for unrelated changes, secrets, and accidental churn.
* No unrelated changes were introduced.
* Any remaining risks or follow-ups are documented.

## FightCard worker hosts

For FightCard worker dispatch, cross-host access, and restart recovery, use the [shared worker-host reference](https://github.com/iliaim/fightcardai/blob/main/.agents/skills/orchestrate-agents/references/worker-hosts.md) from current main or its copy in a fresh worktree at current main. Shared procedures stay in the repository.

From a stale checkout, read current main using the existing authenticated GitHub CLI:

```sh
gh api 'repos/iliaim/fightcardai/contents/.agents/skills/orchestrate-agents/references/worker-hosts.md?ref=main' -H 'Accept: application/vnd.github.raw'
```

Read installed values on the target host: Mac mini `/Volumes/MacSSD/FightCard/tmp/drain/state/host.md`; VPS `/home/fcauto/orchestration/host.md`; MacBook `/Users/fightcard/orchestration/state/host.md`. These profiles supply host-specific accounts, paths and controls.
