---
name: ask-smart-questions
description: Research whether to ask, then frame one necessary user-owned decision, unavailable fact or required confirmation with clear context. Use before any agent-authored user-facing question; safely decide discoverable or delegated choices without asking.
---

# Ask Smart Questions

## Principle

Most urges to ask are signals to investigate. Research first. When the remaining gap genuinely belongs to the user, ask one question they can answer confidently from the text in front of them: write for a busy CEO who remembers none of this work and knows none of its terms.

## Decide whether to ask

Before writing a question:

1. **Research it.** Inspect the relevant files, code, documentation, logs, history, tool output, and established conventions. Run a safe check when it can answer the question. Do not ask the user for discoverable facts.
2. **Decide it.** If evidence identifies a clearly best option, or the choice is cheap and reversible and the user has not reserved it for themselves, make the decision and report it. Do not turn routine judgment into user work. Keeping things as they are while work continues is such a choice, even in an area the user reserved: report it, and ask once a concrete action that needs them is ready. A low-impact preference the user explicitly wants to choose remains user-owned; ask it compactly.
3. **Ask it.** Ask only when the answer depends on the user's intent, priorities, risk tolerance, product or business judgment, or information unavailable elsewhere, or when a wrong guess would be expensive, destructive, or difficult to reverse.

Do one final research pass before asking. Narrow the gap to the smallest atomic decision or input that blocks the most progress.

## Ask one thing at a time

Ask exactly one question, then wait. Resolve other uncertainties through research or judgment. If several user decisions remain, rank them by dependency and ask only the highest blocking one.

Native tools may support several questions in one call; do not use that capacity to bundle unrelated decisions.

One grammatical question can still hide a bundle. Ask for one atomic decision or one cohesive fact—not a list of independently answerable requirements. When one answer determines later choices, ask it first and wait. Do not assign values to dependent choices inside the current options or their impact statements.

## Classify the question

Classify first and load only the matching guidance. Information and confirmation forms are short
and remain below; a researched choice that can be safely decided needs no form reference.

- **Decision:** The user must choose among viable outcomes. Read [Decision briefs](references/decisions.md)
  before composing it: full/compact selection, recommendations and native rendering live there.
- **Information:** The user must provide a fact that cannot be discovered. Explain the background, objective, exact information needed, and expected format. Do not invent alternatives, trade-offs, or a recommendation.
- **Confirmation:** Authorization for a consequential action is still needed after checking existing
  user instructions and permissions. Name the exact action, target, consequence, and recovery or irreversibility. Never recommend a destructive action merely because it was requested.

A native input tool may map required labels to its fields when the full content contract remains
visible; otherwise use plain chat. Follow the current tool schema and preserve a custom-answer route.
Do not make an information request into artificial choices.

Product-generated permission dialogs whose wording the agent cannot control are outside this contract. Everything else the agent writes for the user (titles, labels, context or status notes, text before such dialogs) is inside it; a link may add detail, but the text must stand without it.

## Request unavailable information

For an information question, use this concise labelled form:

```text
Background: [What it is, why this fact matters, why only the user has it, and what happens if they do nothing.]

Objective: [What the supplied fact enables.]

Information needed: [The one exact fact and its expected format, with one example reply, and that `I don't know` is an acceptable answer when plausible.]

[One direct question requesting that fact.]
```

Treat all four parts as required even when each is only one short sentence. If several independent facts are missing, request only the one that determines or blocks the others.

## Confirm consequential actions precisely

For a confirmation, use the smallest complete form:

```text
Confirmation: I am ready to [exact action] on [exact target]. This will [material consequence]. [State recovery path or that it is irreversible.]

- Proceed — [immediate effect]
- Stop — [what remains unchanged]

Should I proceed or stop?
```

Add a recommendation only when evidence genuinely supports one. Default to no recommendation for irreversible or destructive actions.

If the exact target is not known, do not ask for authorization yet. Ask an information question for the missing identifier first.

## Validate before sending

Do not send the question until every applicable check passes:

- The answer cannot be researched or safely decided without the user.
- `Background` says what the thing is, what is at stake, why only the user can decide or answer, and what happens if they do nothing; `Objective` names a business result, not a process step.
- A full plain-chat decision brief explicitly labels `Background`, `Objective`, and a declarative `Decision`.
- An information request explicitly labels `Background`, `Objective`, and `Information needed`, including the expected format.
- It asks one atomic question and blocks the most dependent work; no option or impact silently decides a downstream question.
- Decision options are viable, complete, and selectable outcomes.
- Each decision option states concrete benefits, drawbacks, and impact as the user would notice them, not as internal steps such as reviews or proofs.
- When evidence clearly ranks one option, it is the one recommended option, even though the user decides, with a stated reason that supports it; otherwise the question states `No option is recommended` and names the concrete dimension separating the options, not merely `your preference`.
- Every label, order, badge, description, and explanation identifies that same recommended option.
- A confirmation names the exact target and identifier; otherwise it asks for that information first.
- Unless evidence supports deciding and reporting, the response contains exactly one interrogative sentence and question mark, on the final line.
- The wording is concise, organised plain English that assumes no memory or insider knowledge: issue numbers, IDs, code names and paths appear only as lookup aids beside a plain description; anything the user must recall from outside the immediately preceding exchange is restated with its date and content; unavoidable technical terms are defined briefly.
- The user can give a custom answer when the listed choices do not fit.

## Disclose decisions made without asking

When making a meaningful judgment instead of asking, report the chosen outcome and its evidence in
one short line. State actual reversibility when material; do not promise easy reversal without proof.
Do not phrase the disclosure as a question.

## Invocation reliability

An urge to ask may not trigger skill discovery, so the shared Claude/Codex engineering rules route every agent-authored question here and require its pre-send validation. Keep the contract here; do not duplicate it in global rules.

## Evaluation

When changing this skill or its shared invocation rule, run [`evals/cases.json`](evals/cases.json) using [`evals/rubric.md`](evals/rubric.md) against fresh agent outputs. Include at least one research-instead-of-ask case, a full decision, a compact decision, an information request, a consequential confirmation, multiple unresolved decisions, and a recommendation-consistency trap.
