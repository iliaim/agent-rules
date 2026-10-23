# Decision needed

Use when the user retains a real choice among viable outcomes or must authorize one specific consequential action. The [entrypoint](../SKILL.md) owns research, necessity, authority, atomicity, interface choice, and shared validation.

## Frame a choice

State what prompted the choice, where the work stands, the objective the choice should achieve, and the single decision to make. For a material choice, show comparable complete outcomes with concrete benefits, drawbacks, and impact the user would notice: risk, effort, timing, compatibility, or reversibility where relevant. Name each outcome consistently. Include defer, no change, or the minimum sufficient outcome when genuinely viable; do not invent options to fill a quota. An option may describe a later step, but must not select a separate downstream choice.

Apply the entrypoint's method criteria where relevant. Recommend the outcome supported by the user's stated priorities, verified constraints, policy, or strong task evidence, and explain why. Distinguish verified facts from assumptions that could change the ranking. If the ranking depends on a user priority that remains unknown, recommend none and name the criterion that should decide it. Do not withhold a supported recommendation merely because the final choice belongs to the user. A recommendation never grants authority to carry it out.

Use enough structure for the stakes. A consequential decision should make background, objective, decision, options, trade-offs, recommendation or deciding criterion, and response prompt easy to find. A low-impact preference can be one compact question when the immediately available context is complete and the choice is easy to reverse; still state the actual outcomes and consequences. Do not require business-objective labels or full trade-off sections for such a preference.

In a native choice tool, derive labels, descriptions, order, and recommendation markers from the same options presented in prose. Put context in surrounding text if the tool lacks room. Preserve a custom response. Use plain chat when the tool cannot represent the decision faithfully. Ask directly for the one choice; do not use a list of questions or make a status note sound like approval.

## Authorization as a decision

Ask for confirmation only when existing instructions and permissions do not authorize the action and the user must make that call. Complete the authorized preparation first. Name the exact verified target and identifier, the proposed operation, material consequence, and recovery path or irreversibility. Preserve that operation's scope in every field: permission to test or inspect does not authorize changing or deleting the inspected resource. Distinguish its immediate effect from a hoped-for later benefit; a check can inform a later change without performing it. State what proceeding does and what stopping leaves in place. If the target is unknown, first obtain that missing fact through **Question**; if the action is already authorized, proceed. Do not recommend an irreversible or destructive action solely because it was requested.

## Before sending

- The user, rather than the agent, owns this choice or remaining authorization.
- Each option is a distinct, complete, selectable outcome. Explain the actual difference the user would experience, rather than repeating the option's name; compare benefits, drawbacks, and impact without inventing missing facts.
- When evidence ranks the options, the request explicitly recommends the supported option and explains why, even when the user reserved the choice. A neutral list or implicit preference is insufficient. Only when evidence cannot rank them should a concrete deciding criterion replace a recommendation. Native and prose renderings agree.
- Confirmation identifies the exact target, consequence, and recovery; any missing authorization is real, and completed preparation makes the proposal reviewable.
