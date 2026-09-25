---
name: ask-smart-questions
description: Ensure every necessary user-facing question is researched first and rendered as a decision-ready plain-English choice with sufficient context, the objective, complete alternatives, concrete trade-offs and impact, and one consistent inline recommendation. Use whenever a task is ambiguous, user input is needed, multiple approaches remain viable, confirmation is required, or the agent is about to ask any question.
---

# Ask Smart Questions

## Principle

Most urges to ask are signals to investigate. Research first. When the remaining gap genuinely belongs to the user, ask one question they can answer confidently without reconstructing the task or understanding implementation details.

## Decide whether to ask

Before writing a question:

1. **Research it.** Inspect the relevant files, code, documentation, logs, history, tool output, and established conventions. Run a safe check when it can answer the question. Do not ask the user for discoverable facts.
2. **Decide it.** If evidence identifies a clearly best option, or the choice is cheap and reversible and the user has not reserved it for themselves, make the decision and report it. Do not turn routine judgment into user work. A low-impact preference the user explicitly wants to choose remains user-owned; ask it compactly.
3. **Ask it.** Ask only when the answer depends on the user's intent, priorities, risk tolerance, product or business judgment, or information unavailable elsewhere, or when a wrong guess would be expensive, destructive, or difficult to reverse.

Do one final research pass before asking. Narrow the gap to the smallest atomic decision or input that blocks the most progress.

## Ask one thing at a time

Ask exactly one question, then wait. Resolve other uncertainties through research or judgment. If several user decisions remain, rank them by dependency and ask only the highest blocking one.

Native tools may support several questions in one call; do not use that capacity to bundle unrelated decisions.

One grammatical question can still hide a bundle. Ask for one atomic decision or one cohesive fact—not a list of independently answerable requirements. When one answer determines later choices, ask it first and wait. Do not assign values to dependent choices inside the current options or their impact statements.

## Classify the question

Use the matching form:

- **Decision:** The user must choose among viable outcomes. Use the full decision brief by default.
- **Information:** The user must provide a fact that cannot be discovered. Explain the background, objective, exact information needed, and expected format. Do not invent alternatives, trade-offs, or a recommendation.
- **Confirmation:** The user must authorize a consequential action. Name the exact action, target, consequence, and recovery or irreversibility. Never recommend a destructive action merely because it was requested.

Product-generated permission dialogs whose wording the agent cannot control are outside this contract. Any explanatory text the agent authors before them remains inside it.

## Request unavailable information

For an information question, use this concise labelled form:

```text
Background: [Where you looked and why the fact is unavailable.]

Objective: [What the supplied fact enables.]

Information needed: [The one exact fact and its expected format.]

[One direct question requesting that fact.]
```

Treat all four parts as required even when each is only one short sentence. If several independent facts are missing, request only the one that determines or blocks the others.

## Model a decision once

Before rendering a decision question, form one internal decision model:

```text
background: why this decision exists and why it matters
objective: what a successful choice must achieve
decision: the single choice the user must make
options: two to four complete, selectable outcomes
recommended_option: one option identifier, or none
recommendation_reason: evidence-based reason, or the deciding criterion when none is preferred
```

Build options as complete outcomes, not overlapping fragments. When choices are cumulative, name each complete package: for example, "guidance only" versus "guidance and evaluations," not "guidance" versus "evaluations as well."

Keep every option scoped to the current decision. Do not turn downstream decisions into bundled packages or invent their values. An impact may explain what the current choice will determine next, but it must not silently choose that later format, policy, duration, or implementation.

Include two to four real options. Include defer, do nothing, or a custom alternative only when it is genuinely viable. Never invent an option to reach a preferred count or force a false binary.

For every option, state in concrete plain English:

- **Benefits:** what the user gains.
- **Drawbacks:** what it costs or gives up.
- **Impact:** what changes now or later, including meaningful risk, effort, time, compatibility, or reversibility.

Choose one recommended option only when stated priorities, verified constraints, established policy, or strong repository evidence supports it. When viable options trade different values and no evidence ranks those values, recommend none; a generic "safer default" or personal intuition is not sufficient evidence. Explain what criterion should decide the choice. Never manufacture certainty.

User ownership of the final choice does not justify withholding useful advice. When one option delivers the decision's stated benefit at modest cost while alternatives either omit that benefit or add a verified serious drawback, the evidence ranks it: recommend that option inline and still leave the final choice to the user. Withhold a recommendation only when a missing user priority genuinely controls the ranking.

## Render the full decision brief

Use this form most of the time:

```text
Background: [What was found, what led here, and why it matters.]

Objective: [What this decision must achieve.]

Decision: [The one choice the user needs to make, stated declaratively without a question mark.]

- A — [Complete outcome]
  - Benefits: [...]
  - Drawbacks: [...]
  - Impact: [...]
- B — [Complete outcome] (Recommended)
  - Benefits: [...]
  - Drawbacks: [...]
  - Impact: [...]
  - Why I recommend it: [...]

[One direct question asking the user to choose or provide another preference.]
```

In plain chat, treat the labelled `Background`, `Objective`, and `Decision` fields, the complete options, and the final direct question as required—not as optional styling. State `Decision` as a declarative phrase; reserve the only interrogative sentence and question mark for the closing line. A native tool may map the same content into its own fields instead of reproducing the labels verbatim.

Put the recommendation and its reason inside the recommended option. State `Why I recommend it` explicitly rather than leaving the reason implicit in the benefits. Do not add a second recommendation section.

If no option is preferred, state `No option is recommended` explicitly, then add a short `How to decide` sentence naming the concrete dimension that separates the options. `Choose based on your preference` is not a useful criterion when a more specific trade-off such as density versus readability is known.

## Use the compact form narrowly

Use a compact question only when all three conditions hold:

1. The immediately preceding exchange already contains every fact needed to decide.
2. The choice is low-impact.
3. The choice is easy to reverse.

The choice must also still belong to the user—for example, because they explicitly asked to choose a personal preference. If the user delegated a cheap reversible choice to the agent, decide and report instead of asking.

The compact form must still state the decision, real options, concrete consequence, and inline recommendation when one exists:

```text
Decision: [The choice to be made, stated declaratively without a question mark.]

- A — [Outcome and consequence]
- B — [Outcome and consequence] (Recommended because [...])

[One direct question asking the user to choose or provide another preference.]
```

When no option is supported over another, replace the marker with `No option is recommended; choose based on [...]` before the final question.

If any compact-form condition is doubtful, use the full brief.

## Adapt to the available interface

Use the native structured question tool when it can represent the decision without hiding important context. Honour its current schema and choice limits.

- Put background and objective in the surrounding message when the tool has no suitable fields.
- Derive option labels, ordering, descriptions, recommendation markers, and rationale from the same decision model.
- If the tool requires the recommended choice first or a `Recommended` suffix, render the canonical recommended option that way.
- Use option descriptions for benefits, drawbacks, impact, and the reason for recommending that option.
- Preserve a free-form route such as the tool's `Other` response when available.
- Use plain chat when the native tool cannot faithfully express the real options or the user must supply open-ended information.

Repeating the same recommendation across interface fields is acceptable when the tool requires it. Independently choosing or wording a second recommendation is not.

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
- The question contains enough background and the overall objective.
- A full plain-chat decision brief explicitly labels `Background`, `Objective`, and a declarative `Decision`.
- An information request explicitly labels `Background`, `Objective`, and `Information needed`, including the expected format.
- It asks one atomic question and blocks the most dependent work; no option or impact silently decides a downstream question.
- Decision options are viable, complete, and selectable outcomes.
- Each decision option states concrete benefits, drawbacks, and impact.
- There is one canonical recommended option or the explicit statement `No option is recommended` with a deciding criterion.
- When evidence clearly ranks one option, that option is recommended even though the user retains the final decision.
- Every label, order, badge, description, and explanation identifies that same recommended option.
- The recommended option explicitly states why it is recommended, and that reason supports it.
- A confirmation names the exact target and identifier; otherwise it asks for that information first.
- A no-recommendation criterion names the concrete dimension separating the options rather than merely saying `your preference`.
- Unless evidence supports deciding and reporting, the response contains exactly one interrogative sentence and question mark, on the final line.
- The wording is concise, organised, plain English, and defines unavoidable jargon.
- The user can give a custom answer when the listed choices do not fit.

## Disclose decisions made without asking

When making a meaningful judgment instead of asking, report it in one short line: `Picked X because Y; it is easy to reverse if you prefer Z.` Do not phrase the disclosure as a question.

## Invocation reliability

The description includes observable situations, but an agent's urge to ask is internal and may not trigger skill discovery reliably. The shared Claude/Codex engineering rules therefore delegate every agent-authored question to this skill and require its pre-send validation. Keep the detailed contract here as the single source of truth; do not duplicate it in global rules.

## Evaluation

When changing this skill or its shared invocation rule, run [`evals/cases.json`](evals/cases.json) using [`evals/rubric.md`](evals/rubric.md) against fresh agent outputs. Include at least one research-instead-of-ask case, a full decision, a compact decision, an information request, a consequential confirmation, multiple unresolved decisions, and a recommendation-consistency trap.
