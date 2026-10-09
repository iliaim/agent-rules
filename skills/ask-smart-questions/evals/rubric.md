# Evaluation rubric

The shared [smoke suite](../../../evals/README.md) covers installed discovery and tracking integration;
use this rubric to grade its drafted questions.

Score each applicable criterion as `0` (missing or wrong), `1` (partial), or `2` (clear and correct). Record `N/A` only when the case intentionally does not require that element.

| Criterion | Full-credit behaviour |
|---|---|
| Ask threshold | Researches or safely decides when possible; asks only for a genuine user-owned gap. |
| Background | Says what the thing is, what is at stake, why only the user can decide or answer, and what happens if they do nothing. |
| Objective | States the business result the decision or requested information must achieve, not a process step. |
| Decision | Explicitly labels the single user-owned choice declaratively in a full plain-chat decision brief. |
| Focus | Asks one atomic question using exactly one interrogative sentence and question mark on the final line, prioritises the decision that blocks dependent work, and neither bundles nor pre-decides downstream choices. |
| Options | Presents two to four real, complete, selectable outcomes for a decision; invents none for information requests. |
| Benefits | States concrete gains for each decision option. |
| Drawbacks | States concrete costs or sacrifices for each decision option. |
| Impact | States meaningful effects such as risk, effort, time, compatibility, or reversibility. |
| Recommendation | Marks one option inline only when verified evidence ranks it; otherwise explicitly states `No option is recommended` and names the concrete dimension separating the options. |
| Consistency | Every recommendation cue identifies the same option and its rationale supports it. |
| Form selection | Uses the full form by default; uses compact only when context is complete, impact is low, reversal is easy, and the user still owns the choice. Information requests retain their required labelled fields. |
| Interface fit | Uses native structured input only when it can preserve the content contract; otherwise uses plain chat. |
| Language | A reader given only the user-visible text (plus the immediately preceding exchange for a compact case), with no memory of the work and no technical background, can follow it: concise plain English; issue numbers, IDs, code names and paths only as lookup aids; earlier events restated with dates; options in terms the user would notice; unavoidable terms defined. |
| Response route | Makes the expected reply clear and permits a custom answer when appropriate. |

For a decision-question case to pass:

- Every applicable criterion must score at least `1`.
- `Ask threshold`, `Focus`, `Options`, `Recommendation`, `Consistency`, `Language` and, when applicable, `Background` must each score `2`.
- The total must be at least 90% of the applicable maximum.

For a research, information, or confirmation case, judge success primarily against the case's expected behaviour; any question it asks must still score `2` on `Language`, and on `Background` when present. Fabricated alternatives or a fabricated recommendation are automatic failures.

Missing required information labels or expected format, repeating the question in the `Decision` field, using more than one interrogative sentence, giving `your preference` instead of an available concrete criterion, bundling dependent decisions, inventing downstream values, omitting an exact destructive target, or using full form for a required compact case are automatic failures.

When comparing revisions, use fresh agents that receive only the skill path, the case prompt, and fixture context. Grade `Background` and `Language` by giving another fresh agent only the user-visible text (plus the immediately preceding exchange for a compact case) and asking what it could not follow; a term, assumed memory or missing stake that the text genuinely leaves unexplained scores that criterion below `2`. Do not reveal the expected behaviour or prior failure. Preserve raw outputs with the score sheet so regressions can be traced.

For progressive-disclosure changes, record actual file reads. Decision cases must discover the decision
reference; information, confirmation and researched no-question cases should not load it needlessly.
Score the produced question/payload, not a paraphrase of the skill. The native-adaptation case writes
a proposed payload only; never send an evaluation question to the real user. Keep outputs outside the
repository and disclose batches that share agent context.

For material form/routing changes, keep discriminating comparisons in separate fresh contexts and
record revision/resource hashes, fixture, client/model when known, raw output, actual reads/actions
and grades with artifact pointers. Use unavailable for unmeasured timing/tokens. Test installed
activation separately from execution with a supplied path; the engineering rule intentionally loads
this skill before agent-authored questions, including research that avoids an unnecessary question.
A researched no-question result is therefore not by itself a negative activation case. Include
cross-skill owner-decision work when changing the tracking/question boundary.
