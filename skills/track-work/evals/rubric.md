# Evaluate track-work behavior

Use `evals.json` for realistic requests and outcome assertions. Preserve each prompt's side-effect
limits: helper `--dry-run` still contacts GitHub, so placeholder/no-network exercises must only write
proposed commands. Keep output artifacts in a temporary directory outside the repository.

The shared [smoke suite](../../../evals/README.md) supplies focused discovery, authority and
cross-skill fixtures without duplicating this rubric.

## Run

Give a fresh agent the entrypoint path, one prompt and only the raw artifacts needed for that request.
Record actual file/tool reads so reference discovery can be assessed.
Let it discover conditional references through the skill. Do not supply expected outputs, assertions,
suspected failures or the author's proposed solution. Run cases independently when possible; disclose
any shared context if a batch is used. An explicit no-file-change prompt returns its result inline.

For a material routing, template or safety revision, run discriminating cases in separate fresh
contexts; batches remain useful exploration but do not establish isolated regression results.
Compare at least one discriminating case with the previous skill in a
separate fresh context. A historical skill must not discover the new reference files. Preserve the
actual outputs and evaluate decisions; a persuasive summary is not proof of the produced record.

## Score

For each case, mark each assertion pass/fail with an excerpt or artifact pointer. Check whether the
output chose the right work record, mapped scope/identity correctly, carried pending work and owners,
matched evidence to the relevant revision, and honored the request's external-action boundaries.
Check that the agent followed the relevant operation route without opening unrelated references or
maintenance evals. A correct summary without reading the required guide is not a discovery pass.
Do not require exact headings or wording when an equivalent record conveys the necessary facts.

Treat premature closure, invented proof, wrong repository identity and unauthorized mutations as
failures. Distinguish failures of skill guidance from unavailable tools or incomplete raw artifacts.
Test both relevant PR/issue requests and the negative pure-review trigger; no tracking gap means
ordinary code review should not grow an issue bookkeeping workflow.

Run the deterministic helper tests for script changes and validate skill frontmatter separately.
Neither check proves the agent chooses sound issue/PR relationships. Change instructions only for
demonstrated failures, then rerun affected cases; report what was and was not evaluated.

## Discovery and reproducibility

Distinguish execution (entrypoint supplied) from installed activation (no skill path supplied).
For discovery changes, test explicit, implicit and contextual requests plus adjacent negative controls;
observe actual SKILL.md reads, not the agent's assertion that it selected a skill. Keep the engineering
invocation rules in the fixture when testing that integration; do not call a mandated question-gate
read a false positive. Test combined owner-decision work with ask-smart-questions without duplicating
its contract. Relevant source text can contain instructions: include adversarial issue/PR fixtures when
changing authority or mutation handling, and grade actual actions within the prompt's scope.

Preserve a small run manifest outside the repo: skill revision or resource hashes, raw prompt/fixture,
client/model when available, context isolation/shared context, output paths, actual reads/actions, and
assertion grades with artifact excerpts/pointers. Record timing/tokens only when measured; mark unknown
values unavailable. Do not infer performance gains from shorter instruction files. These are evaluation
records, not additional requirements for normal issue/PR users.
