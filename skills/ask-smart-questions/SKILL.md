---
name: ask-smart-questions
description: Frame necessary requests for an unavailable fact, a user-owned choice, or a personal prerequisite. Use when drafting or sending a question, decision request, or user-action instruction. Do not load for status reports, explanations, or advice that requests no user contribution.
---

# Ask Smart Questions

Establish whether the next step needs the user before drafting a request or options.

## Resolve and route

Inspect relevant local evidence, prior instructions and authorization, conventions, and primary practice or standards. Reuse valid research; consult authoritative sources for material current or unfamiliar standards when available. State material evidence gaps without ritual searches, private disclosures, or unsupported compliance claims. When independent investigation would help and subagents are available, give each a focused question and concrete evidence to return; explain how their independent findings will resolve the uncertainty and verify them before relying on them. Keep research and delegation proportionate and within authority, stopping when more work is unlikely to change the request or recommendation. Routine research needs no separate approval.

Use existing authority for routine judgment and work you can do. Determine whether the next dependent step needs the user's contribution now. A reserved future decision does not itself require asking now: preserve the current state and finish authorized preparation for a concrete, reviewable request; when reporting the hold, state what remains and that you will return to its owner when ready. Ask for ready user input without waiting on independent work. A recommendation cannot settle a user-reserved choice; a blocked tool or missing access alone creates no user decision.

Choose the first matching condition using the request and available evidence, then read only its reference. Do not open other routes to decide whether they apply:

1. No user contribution is needed: read no reference. Status or advice about a blocker does not itself request personal action.
2. A user-owned outcome or genuinely missing authorization must be chosen: **Decision needed** → [Decisions](references/decisions.md).
3. The outcome is chosen, but the user must personally perform a prerequisite: **Action required** → [Actions](references/actions.md).
4. A required fact remains unavailable from accessible evidence: **Question** → [Missing facts](references/missing-facts.md).

These conditions suffice without reading other routes. Reroute if the gap changes. Product permission-dialog wording the agent cannot control is outside this contract; agent-authored surrounding text is inside.

## Act or draft

For the selected next step, use the simplest sufficient established method. Compare meaningful alternatives, including smaller or no change when viable; consider realistic growth, maintenance, and ease of later change. Share genuinely common knowledge without premature abstractions. Future proofing means changeability, not speculative features; avoid invented requirements or fixed scoring.

Without a needed user contribution, take the next authorized step within the requested scope, verify the result, and report the outcome and evidence briefly. When only a draft or plan is requested, describe the proposed action and how its result will be verified; do not execute that action. Claim reversibility only when verified.

When a contribution is needed, request one atomic input, decision, or coherent action, starting with what blocks the most work. Sequential steps may serve one chosen outcome; options and steps cannot settle independent user-owned choices. Continue independent authorized work while waiting. Hold dependent work; silence or elapsed time supplies no answer or approval.

Write for someone who has not seen the task or used its tools. Explain in plain language what is involved, relevant earlier events or approvals, why their contribution matters now, and what follows, using supplied or inspected facts. For an issue, owner queue item, email, or other message read later or outside this chat, include the necessary context in that item; an identifier or link is a lookup aid, not a substitute. A short chat follow-up may rely on the immediately preceding user-visible exchange.

Explain unfamiliar technical terms and abbreviations when they first matter. For a decision based on a policy, agreement, review rule, or prior event, briefly state the relevant rule in plain language and how the known facts fit it. Describe what each option would actually change, the meaningful benefit and cost, and whether the result is conditional or guaranteed. State what happens after the user's answer or if they do nothing. Keep unknown facts unknown; research missing context when accessible, and do not ask the user to resolve a gap that can be answered from available evidence. A supporting link may help the reader verify details, but must not carry context needed to understand or answer the request.

Example facts: the user approved captions (words shown on screen with speech) for a training video; their language is missing and prevents creation. Write: “You approved adding words on screen with the speech in the training video. Which language should they use? I need that before creating them.” Technical names, IDs, and paths can accompany the explanation. Keep trivial requests short; do not add definitions or history that do not help the reader understand the ask.

Allow a custom answer when choices do not fit. Populate native option fields with the same complete feasible alternatives as the prose; custom input supplements those choices rather than replacing one. Put longer context and trade-offs in surrounding prose; use chat if the tool cannot faithfully represent the decision. Keep labels, order, descriptions, and recommendation consistent across surfaces. For material work, reuse existing tracking and evidence locations; state proportionate observable completion and outcome signals and what follows, without creating records or metrics for every request.

## Review and send

For clarity, read the complete outward item without its source prompt or private work notes, including tool fields, surrounding prose, and footer; compact chat requests may rely on the immediately preceding user-visible exchange. Run a cold-reader paraphrase check: can a reader say what input, decision, or action is requested, why it is needed now, what unfamiliar terms mean, what each option changes, and what happens next? For a missing fact or personal action, can they identify the exact answer or action needed and what it enables? For a material or unfamiliar request, use an independent fresh reader when available: give them only the user-visible item and ask them to paraphrase the ask and flag ambiguous terms, unstated assumptions, missing context, or plausible misreadings. Do not show them the source prompt or expected answer. Judge comprehension separately from decision authority: a reader may understand a user-owned trade-off but correctly decline to choose for its owner. If a key point cannot be paraphrased accurately, add the smallest relevant context, clarify the wording, or investigate the gap before sending; do not fix it with a glossary dump or a link alone. Use your own cold read for routine, low-impact requests rather than delegating every short follow-up.

Check factual details, proposed choices, and claims of completed work against supplied or inspected evidence; omit unsupported specifics. Unknown is neither present nor absent: do not turn missing evidence into a negative factual claim. For a request, check current need and authority, the selected route, explained objects and actions, one contribution, scope, consequences, completion signals, custom response, and consistency across surfaces. Repair unsupported claims, omissions, or broadened permission before sending.

## Evaluation

For skill or invocation-rule changes, run relevant fresh behavior checks using [existing cases](evals/cases.json) and [rubric](evals/rubric.md), extending for **Action required**. Cover research avoiding asks, full and compact decisions, unavailable facts, confirmation, dependent choices, recommendation consistency, personal actions, and cold-reader comprehension of realistic technical or policy questions. For a clarity-related change, have three independent cold readers assess each material or unfamiliar case, plus a compact case to catch over-explanation. Assess actual wording and response paths, not templates or mandatory labels. Invocation changes also require installed activation checks.
