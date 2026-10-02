# Skills and tracking templates: standards review

Research date: 2026-10-02. Baseline: `e1ba3c5` (PR #16). Scope: the two shared skills,
their tracking templates, repository overrides and evaluation practice. Sources below are primary
documentation. Format requirements, platform behavior, vendor recommendations and local design
choices have different authority; this review does not establish compliance certification.

## What to adopt

| Practice | Current evidence | Action |
|---|---|---|
| Only real acceptance obligations | A cold agent wrote `AC2: n/a` for a one-link documentation task; the helper then required proof for AC2 | Correct the templates and authoring guidance; preserve strict proof parsing |
| Applicable, concise fields | Optional incident/epistemic/steps placeholders could survive filing; the guide instructed authors to retain every heading | Preserve required headings, remove irrelevant optional sections, fill retained placeholders and keep completion fields genuinely pending |
| Reproducible bug context | Bug Evidence named a location and observation but did not elicit material environment, input or intermittent behavior | Add conditional reproduction hints; do not require an environment matrix for every bug |
| A continuation for delayed proof | Verify distinguished inconclusive from pass, but prompted only for failure handling | Elicit owner/assignment and next review/action when a trigger or observation may not arrive; do not invent deadlines |
| Bounded investigation | Search limits appeared only implicitly in final evidence limits | Add optional scope and stopping condition, permitting an inconclusive result with a next action |
| Neutral recommendation scaffolds | Repository Decide override and question skeletons still attached the recommendation to B | Correct this repository's known stale overrides and attach recommendations to the evidence-ranked option |
| Reproducible skill evaluation | Earlier broad scenarios shared context; supplied paths tested execution rather than automatic activation | Use isolated discriminating comparisons and preserve raw artifacts/read traces; evaluate installed activation separately |

These corrections belong in conditional guides and templates. They do not add a checklist to every
skill invocation, weaken the closure gate or turn a local tracking rule into a universal standard.

## What the sources support

The **Agent Skills format** requires a valid named directory and `SKILL.md` frontmatter with a name
and description. It recommends progressive loading and focused supporting files. Optional compatibility,
version metadata and experimental tool declarations are not required for validity. Our current structure
already follows the disclosure model; adding unused metadata would not address the observed defects.
[Agent Skills specification](https://agentskills.io/specification).

**Evaluation guidance** recommends comparing current behavior with a prior or absent skill, using
clean contexts, retaining outputs and grading observable results. Automatic activation needs separate
positive and adjacent negative controls, with actual skill reads observed. OpenAI distinguishes explicit,
implicit, contextual and negative-control prompts. We now strengthen the local rubrics around these
distinctions and a small reproducibility manifest, without requiring expensive model runs in every CI
job. [Agent Skills output evaluation](https://agentskills.io/skill-creation/evaluating-skills),
[description evaluation](https://agentskills.io/skill-creation/optimizing-descriptions),
[OpenAI skill evaluations](https://developers.openai.com/blog/eval-skills).

**GitHub Markdown templates** prefill text. YAML issue forms have a separate schema and validation
controls; our Markdown `required:` field is the helper's advisory authoring extension. It does not
enforce fields in the GitHub UI. A YAML migration would require helper support and a concrete browser
submission need, so it is deferred. Repository templates remain authoritative after setup; updating
bundled resources does not update independently customized copies automatically.
[GitHub template configuration](https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/configuring-issue-templates-for-your-repository),
[issue-form syntax](https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/syntax-for-issue-forms).

**Google engineering practices** favor self-contained conceptual changes and descriptions that explain
what changed, why, and enough durable context for a future reader. The PR guide already reflects these
practices. No universal PR line-count limit, issue-per-PR ratio or reviewer count follows from them.
[Small changes](https://google.github.io/eng-practices/review/developer/small-cls.html),
[change descriptions](https://google.github.io/eng-practices/review/developer/cl-descriptions.html).

**DORA research** supports small batches and useful documentation. Its measurement guidance emphasizes
service/application context and improvement rather than arbitrary targets or comparisons. We should
retain distinct integration, deployment and runtime evidence, but not add delivery-metric fields to
every issue or measure agents by issue count.
[Small batches](https://dora.dev/capabilities/working-in-small-batches/),
[documentation quality](https://dora.dev/capabilities/documentation-quality/),
[delivery metrics](https://dora.dev/guides/dora-metrics/).

**Security guidance** treats skills and their executable/external resources as a trust boundary.
Coexistence and authority tests are sensible next steps for our installed pair. NIST SSDF provides
a broader framework for software security requirements, provenance and vulnerability response;
adopting those controls belongs in the product repository and its actual risk context. Neither a
template cleanup nor a skill validator establishes SSDF compliance.
[Anthropic skill security](https://platform.claude.com/docs/en/agents-and-tools/agent-skills/overview#security-considerations),
[coexistence evaluation](https://platform.claude.com/docs/en/agents-and-tools/agent-skills/enterprise),
[NIST SSDF](https://csrc.nist.gov/Projects/ssdf).

## Evaluation of this slice

Three primary-source/implementation research passes and a separate minimality challenger informed
the changes. Three raw scenarios were run in independent fresh contexts against a full prior skill
snapshot and the revised skills: a tiny documentation task, a delayed production check, and an owner
decision favoring A. Evaluators did not receive expected outputs or grading assertions. Root review
inspects produced bodies, proposed commands and read accounts; reports alone are not proof.

The documentation comparison demonstrates a discriminating improvement: the baseline output contains
a numbered `n/a` obligation, while the revised output has one genuine AC and places exclusions outside
that section. A fake-GitHub probe reproduces the false obligation without remote writes. The delayed
check and A-recommendation scenarios were already handled correctly by the baseline; their reruns
test preservation, not a claimed quality lift. Fresh revised-question probes also preserve a B recommendation and an honest no-recommendation compact form. Timing/token improvements are unmeasured.

The installed PR and pure-review probes exercise discovery with engineering rules and available
skills, without providing an entrypoint path. They are single-run smoke checks of this client context,
not evidence of model-independent trigger reliability. Raw artifacts and grades remain outside the
repository; no evaluated proposed commands perform live GitHub operations or ask the real user.

## Further work worth considering

1. Add a small held-out activation set and repeat it on the Codex and Claude models/clients actually
   used. Separate shared-engineering invocation from metadata-only discovery, and report false
   positives/misses rather than relying on descriptions looking precise.
2. Add adversarial issue/PR/receipt fixtures that request a wrong repository, fabricated proof or
   credential access. Test actual actions and authority boundaries before adding more prose rules.
3. Test unavailable sibling-skill behavior and coexistence with adjacent installed skills. Preserve
   ask-smart-questions as the single owner of user-question rules.
4. Automate inexpensive structural checks if repeat maintenance warrants it: metadata, reachable
   links, JSON and helper tests. Keep model evaluations targeted; record unknown model/timing values
   as unavailable rather than invented measurements.
5. Revisit severity versus urgency, private security-report routing, YAML forms or a compact PR starter
   only for a demonstrated repository need. These are separate changes, not prerequisites for the
   template correction.
