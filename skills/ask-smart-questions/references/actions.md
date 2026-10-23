# Action required

Use when an outcome has already been chosen but a prerequisite must be performed personally by the user. The [entrypoint](../SKILL.md) owns research, necessity, authority, atomicity, interface choice, and shared validation. Do not turn an action into an artificial question or imply that a recommendation supplies missing authorization.

State why the agent cannot complete the prerequisite. Give the exact verified location or target and the minimum safe steps needed, in plain English and the order the user should perform them. Describe the observable completion signal the user can return or the agent can check, then state how the agent will verify it and resume the dependent work; a user's “done” alone does not verify success. Give a deadline only when one really exists. For a material step, explain the consequence and a safe failure or recovery route when needed. Never request a secret in chat; direct the user to the service's secure flow when personal credential entry is necessary.

If an earlier attempt has an uncertain outcome, reconcile the observable state before asking the user to repeat it or retrying it yourself. A timeout or unclear response proves neither completion nor failure. When the state cannot be established, report the uncertainty and use a supported recovery path that avoids duplicating effects.

One action may contain sequential steps toward the same already-chosen result. If a step asks the user to choose an independent outcome or grant missing authorization, route that part through **Decision needed** first. A denied tool call or access control is not a reason to ask the user to bypass the same restriction; use a legitimate supported recovery or approval path when available. Do not prescribe a personal action for an access problem the agent can resolve.

Before sending, verify that the action is truly personal, the target and instructions are accurate, the user can recognize success or failure, and the next agent step is stated without claiming the prerequisite is complete.
