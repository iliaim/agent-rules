---
name: ask-smart-questions
description: Frames requests only when the next response must ask the user to provide a fact, choose, authorize, or perform a user-only action. Reports, explanations, and advice with no user request are outside its scope.
license: MIT
---

# Ask Smart Questions

Find the first unfinished step that needs a user response or action. Ask only for what it needs.

## Check and route

Check accessible evidence, prior instructions, and authorization before asking. Resolve evidence gaps only when they could change the needed input, choices, or scope; consult authoritative sources for current or unfamiliar rules. Verify material findings and reuse research while its inputs remain valid. Ask only for facts unavailable from accessible evidence.

Route by the first unfinished step that needs the user:

- No input is needed now: read no route reference; proceed within existing authority or report the actual blocker.
- A missing fact or exact target defines the next choice or action: **Question** → [Missing facts](references/missing-facts.md).
- The user owns the outcome or must grant authorization: **Decision needed** → [Decisions](references/decisions.md).
- The outcome is settled, but the user alone can complete a prerequisite: **Action required** → [Actions](references/actions.md).

Ask for the ready input that unblocks the most work. Confirm an unknown target before asking permission to act on it, and get a choice before its dependent user-only action. Load only that route, then reassess after each reply.

A blocked tool or missing access alone is not a user decision. This skill covers agent-authored text around product permission dialogs, not the dialog itself.

## Continue authorized work

Use existing authority for routine judgment and work. Continue independent work while input is pending; hold only dependent steps. Silence is not approval. For draft-only requests, describe the proposed action and how it would be checked; do not execute it.

## Draft and check

- Ask for one fact, decision, or coherent user-only action. Keep independent choices separate; steps may form one action when they serve the same chosen outcome.
- Name the exact ask and affected object or scope, why it is needed now, and what it enables or changes. Distinguish an answer that enables a later check from one that completes the task.
- Return only the requested user-facing artifact in its intended format; do not add an introduction or process notes unless requested or needed to explain an evidence gap.
- Keep immediate, low-stakes chat concise. Include the background and consequences needed for material choices or messages read later. Explain terms that matter; links and IDs support context but do not replace it.
- Read the complete user-visible item, including surrounding prose and native tool fields. A compact chat follow-up may rely on the immediately preceding exchange; an asynchronous item needs its own context.
- Cold-read it as the recipient: can they explain the ask, why now, scope, key terms, and—if it is a choice—what each option changes? Can they tell what their reply enables and what happens if they do not know or defer? Add only context needed to resolve a gap.
- Verify factual claims and choices against supplied or inspected evidence. Keep unknowns unknown; do not imply an answer, approval, or completion that is not established. Use an independent reader for material or unfamiliar wording when proportionate and sharing is permitted; otherwise cold-read it yourself. Understanding a user-owned trade-off does not transfer the decision.
