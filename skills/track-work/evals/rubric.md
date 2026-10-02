# Evaluate track-work behavior

Use `evals.json` for realistic requests and outcome assertions. Preserve each prompt's side-effect
limits: helper `--dry-run` still contacts GitHub, so placeholder/no-network exercises must only write
proposed commands. Keep output artifacts in a temporary directory outside the repository.

## Run

Give a fresh agent the entrypoint path, one prompt and only the raw artifacts needed for that request.
Record actual file/tool reads so reference discovery can be assessed.
Let it discover conditional references through the skill. Do not supply expected outputs, assertions,
suspected failures or the author's proposed solution. Run cases independently when possible; disclose
any shared context if a batch is used. An explicit no-file-change prompt returns its result inline.

For a material revision, compare at least one discriminating case with the previous skill in a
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
