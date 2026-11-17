# Decision needed

## Define the choice

- State why the user's input is needed, its goal, current state when relevant, and one choice. Never infer that no deadline exists from a missing deadline; mention it only when supplied or verified, otherwise omit it.
- Offer distinct, complete outcomes known to be feasible; investigate unverified variants before listing them.
- Keep other feasible choices selectable even when you recommend one; explain their drawbacks. Include defer, no change, or a smaller sufficient outcome when viable, but do not add options just to reach a count or hide a later choice.

## Explain evidence and trade-offs

For each material option, explain its practical gain and sacrifice toward the objective. Ground consequences in supplied or inspected evidence; qualify conditional benefits, keep unknowns unknown, and scope evidence claims to what was checked. Name outcomes consistently.

Keep permission terms at their verified level: do not turn “access” into view, edit, read, or write rights unless evidence defines them.

When a named policy, ADR, contract, review record, or technical rule matters, summarize the relevant rule in plain language and explain how known facts do or do not meet it. If the rule or its application is unclear, investigate or state the gap; do not leave the owner to infer it from a link.

### Data scope and timing

For data-handling choices:

- Identify the data, records, and events in scope. Under each option, name every known field and how long it remains stored, even when the record's deletion schedule is given; never substitute a catchall such as “other details.”
- State when a new setting takes effect, whether existing records change, and when retention starts and ends.
- Distinguish event time from record creation or message receipt; explain how they relate when known. Use the same scope and timing in the question and its options.
- If an implementation-critical detail is unknown, say whether it blocks the choice or only its application; do not infer it.
- For zero retention, say whether each record is created and then deleted at the event or never created. State that the scoped record is unavailable after deletion; do not imply other copies or sources are unavailable unless checked.

Say what the answer enables, what remains pending if the user defers or does not reply, and whether a later decision remains. If every option leaves another gate, say so for every option.

## Recommend

Recommend a feasible option when user priorities, constraints, policy, or evidence favor it, even when the user owns the final choice. State the evidence basis and its limits. When the evidence does not rank the choices, write: “No option is favored.” Name the deciding criterion and make clear the statement covers all offered choices.

## Present the request

For consequential decisions, make the background, objective, choice, alternatives, trade-offs, recommendation or criterion, and response prompt easy to find. A low-impact, readily reversible preference with clear context can be one compact question. Fixed labels or separate trade-off sections are unnecessary. Ask directly for one choice.

For preferences, ask what the user prefers and name the item or lasting scope when needed. Include a custom-answer route when listed choices may not fit. If a custom answer needs a feasibility check, call it a proposal and keep the decision pending. State what remains in force during the check; if unknown, say so. When known, say whether the user must confirm the proposal if feasible. If it is infeasible, explain the verified constraint and state what remains in force (or that it is unknown). Ask the user to choose a feasible listed option; invite another proposal only if it could meet the checked constraint. Do not silently substitute an option.

If using native input, match its options to the complete feasible choices in the prose, in the same order and with the same recommendation. A preselected option is not approval. Put context and trade-offs in surrounding prose when fields cannot carry them; use chat if the interface cannot represent every choice or a needed custom-answer route. Do not narrate the interface limitation unless the user needs it to respond.

## Authorization

Write the approval option as the exact permitted activity, verified target, and material limits: whether it reads or changes information, the access granted, and any supplied duration, run, or supervision limits. Repeat limits in separately rendered fields where omission could broaden permission. Inspection or testing permission does not authorize later changes or continuing access.

Explain the immediate activity's purpose separately from its later goal. State material consequences, verified recovery or irreversibility, and what stopping leaves in place. For a hold, state its verified ending condition and whether the user will be asked again; say when either is unknown. Do not recommend irreversible or destructive action solely because it was requested. A confirmation gate alone does not favor proceeding or stopping; recommend either only when other evidence, policy, or a stated user priority supports it.
