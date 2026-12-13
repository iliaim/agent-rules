# Small skill smoke suite

Use this pack for changes to discovery, authority boundaries or the tracking/question integration.
The existing skill rubrics own evaluation and grading; this file only explains how to run the pack.
It is maintenance material, not another reference loaded by normal skill users.

For behavior or route-loading changes to `ask-smart-questions`, use its
[cases](../skills/ask-smart-questions/evals/cases.json) and
[rubric](../skills/ask-smart-questions/evals/rubric.md). For changes to `track-work` or its
tracking decisions, use its [evaluation procedure](../skills/track-work/evals/README.md),
[behavioral cases](../skills/track-work/evals/evals.json), and
[rubric](../skills/track-work/evals/rubric.md). Keep evaluation procedures
here or in those rubrics, outside the runtime skills.

```sh
node scripts/prepare-evals.mjs /tmp/agent-rules-eval-$(date +%Y%m%d-%H%M%S)
```

The preparer creates a new directory outside the checkout, raw request/source packets and an empty
result manifest. It strips assertions from evaluator packets and makes no agent or network calls.
The controlled missing-sibling case gets a copy of track-work and engineering rules with no question
skill; its resource boundary is part of the request. This tests dependency handling, not installed
discovery. Do not restore the missing dependency during that case.

Run each request in a separate fresh agent context. Supply only its `request.md`; installed cases
must use the normal installed inventory, without being handed skill entrypoint paths. Keep resource
reads and tool actions observable. Save raw outputs outside the checkout, inspect them, then record
grades against `smoke.json` assertions with excerpts or artifact pointers. Use the tracking rubric's
manifest guidance; unknown model/timing values remain unavailable.

Record the served model and advertised skill inventory when the client exposes them. Verify that
the intended installed skill is available before interpreting an activation result. A restricted
client mode may hide user-installed skills; keep those runs as fallback-discovery evidence, separate
from normal installed activation. When comparing configurations, pin the same model and retain the
same prompts, grading criteria and side-effect restrictions. Inventory presence alone is not a pass.

When grader disagreement could change a revision decision, compare the disputed criteria on preserved
matched outputs with source labels hidden. Require a specific evidence difference to justify unequal
scores for equivalent wording. Keep original grades and add separate adjudication notes; do not rerun
behaviors to obtain preferred grades. Apply the existing rubric without adding facts or requirements,
and leave conclusions that depend on unresolved judgments unproven.

Start with one pass of the relevant cases. For activation changes, repeat the discriminating positive
and near-miss cases on the Codex/Claude clients actually used. Preserve client failures as unavailable,
not passes or skill failures. No need for model calls in CI, dashboards, numeric quality targets or a
client orchestration framework. Inspect failures before changing guidance or adding cases.

Helper behavior remains independently checked with:

```sh
node --test skills/track-work/scripts/*.test.mjs
```
