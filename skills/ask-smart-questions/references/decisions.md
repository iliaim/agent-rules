# Decision briefs

Read before composing a decision question. Sections: model and recommendation; full form;
compact-form eligibility; native interface adaptation. The entrypoint owns the ask threshold, atomic
focus and mandatory pre-send gate.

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
- B — [Complete outcome]
  - Benefits: [...]
  - Drawbacks: [...]
  - Impact: [...]

[Attach (Recommended) and Why I recommend it to the evidence-ranked option, or state No option is recommended with How to decide.]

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
- B — [Outcome and consequence]

[Attach (Recommended because [...]) only to the evidence-ranked option; otherwise state No option is recommended with a concrete deciding criterion.]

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
