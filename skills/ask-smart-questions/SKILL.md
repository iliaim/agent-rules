---
name: ask-smart-questions
description: Frame necessary requests for an unavailable fact, a user-owned choice, or a personal prerequisite. Use when drafting or sending a question, decision request, or user-action instruction. Do not load for status reports, explanations, or advice that requests no user contribution.
---

# Ask Smart Questions

Help the user make only the contribution that genuinely belongs to them. Write for someone who may open the request later without remembering the work.

## Establish the need

Before asking or assigning an action, inspect relevant local evidence, prior instructions and authorizations, project conventions, and applicable primary practice or standards. Reuse research that remains valid. If a current or unfamiliar standard could materially change the request, consult an authoritative source when available; do not search the web as a ritual, expose private context, or claim standards compliance without evidence. State material evidence that remains unavailable. Stop researching when further work is unlikely to change the ask, action, or recommendation.

When material uncertainty would benefit from independent investigation and subagents are available, delegate a bounded question and verify material findings against evidence before relying on them. Keep delegation proportionate and within existing authority; routine research needs no separate delegation or approval step.

Check that the proposed step serves the user's actual objective. Prefer the simplest sufficient established method that meets verified needs, and compare meaningful alternatives, including no change or a smaller change when viable. Where methods differ, check realistic growth, maintenance cost, and ease of later change; future proofing means changeability, not speculative features. Apply DRY to genuinely shared knowledge without creating premature abstractions. Scale investigation to the consequence; avoid fixed scoring systems and invented requirements. Finish authorized preparation so any approval concerns a concrete, reviewable result. Keeping the current state while authorized preparation continues does not itself require new approval.

Use established evidence to act when the choice is within delegated authority. A strong recommendation is advice, not authority: do not make a choice the user reserved merely because one option looks best. Conversely, do not ask for routine judgment the user delegated. Check prior authorization before requesting it again. Do not substitute a question for a blocked tool, missing access, or work the agent can do. If the obstacle genuinely requires a personal user action, use **Action required**.

## Choose one route

Choose by what the user must contribute, not by whether the text is phrased as a question. Apply the first matching condition:

1. No user contribution is requested or needed: use no route and read no reference; continue the work. Status and advice about what is blocked do not themselves request a personal action.
2. The user must choose an outcome or grant missing authorization they own: **Decision needed** → [Decisions](references/decisions.md).
3. Otherwise, the outcome is chosen but the user must personally complete a prerequisite: **Action required** → [Actions](references/actions.md).
4. Otherwise, a required fact is unavailable from accessible evidence: **Question** → [Missing facts](references/missing-facts.md). This route is for missing facts, not decision questions.

These conditions are sufficient to select the reference. Open only the selected file; do not inspect the others to rule them out. A later change in the remaining gap may require a different route.

A product-generated permission dialog whose wording the agent cannot control is outside this writing contract; agent-authored text around it is inside.

## Keep the dependency small

Request one atomic input, decision, or coherent action at a time. A coherent action may have sequential steps, but must not hide independent choices. Address the item blocking the most dependent work first; continue independent authorized work while waiting. Do not interpret silence or elapsed time as a choice or approval. If a native input tool is available, use it only when its schema can faithfully show the needed context, choices, and custom response route; otherwise use plain chat. Keep labels, option order, descriptions, and recommendation consistent across all surfaces.

For material work, use the existing tracking and evidence location when one exists. State proportionate, observable completion and outcome signals and what will happen after them. Do not add a dashboard, metric, or record for every request.

## Validate before sending

- The remaining contribution genuinely needs the user; the objective, current authority, relevant evidence, and simplest sufficient method have been checked.
- The route matches the gap: unavailable fact, user-owned choice or authorization, or personal action already decided.
- The request stands alone in concise, plain language. For a reader returning later, explain unfamiliar services or concepts and restate any earlier event or approval needed to understand why this request matters now. Give the consequence and next step; use IDs and paths as lookup aids. Keep a trivial, immediately clear request short.
- It asks for only one atomic response or coherent action. No option, impact, or step silently settles a later user-owned decision.
- The recommendation, if any, follows evidence and appears consistently in native fields, order, labels, and prose. A custom answer remains possible when listed choices do not fit.
- The route-specific checks in its reference pass. Do not send until they do.

When a meaningful choice is within the agent's authority, report the outcome and its evidence briefly. State reversibility only when verified. Do not turn that report into a question.

## Evaluation

For changes to this skill or its shared invocation rule, run relevant fresh behavior checks using [existing cases](evals/cases.json) and [rubric](evals/rubric.md), extending them for **Action required**. Cover research that avoids asking, full and compact decisions, unavailable facts, confirmation, dependent choices, recommendation consistency, and personal actions. When invocation changes, check installed activation too. Assess the actual request and response path, not a fixed template or mandatory labels.
