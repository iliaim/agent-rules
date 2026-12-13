import support from './issue-test-support.mjs';

const { assert, run } = support;

const ISSUE18_EVIDENCE = `Log · verified: AC1 ✔ Bounded presentation admission checked against delivered classifier and negative/mixed contract cases: NONE retains selected local/canonical proof without mandatory Preview/backend/Actions/screenshot/person wait; no-CI until billing plus explicit human reopening and exceptional full-oracle owner decision preserved. Actual main-policy R6 selected gate completed 43/43; delivered https://github.com/example-org/example-app/pull/10990 .
AC2 ✔ Runtime/mixed/trust-boundary and actual generated-producer-output admission checked; exact intake validation identity plus local POST behavior, real declared Keychain consumer/value-free capability implementation and autonomous safe provisioning/reuse/incident-repair mechanisms inspected. Actual standard db5 consumer run f736870b passed eight services; separate canonical proof6aeb4f binds21f8/afc3974c and18browserGET. Native earlier genuine rotation exec-49b6eeee/turn01a0f929 exit0 stored-and-roundtrip-verified and active token, while source-bound lifecycle tests cover native crash/lock/delayed-provider/secret containment. Successful historical boolean diagnostic a705f5 proves supported metadata/GET capability, not masked deployed config or hosted completion. No claim that bespoke earlier rotation executed later native command, no independent old-secret rejection probe, live POST, cookie export, universal historical non-disclosure or manufactured new incident. Actual failures retained and Preview-pin repair separately verified. Delivered https://github.com/example-org/example-app/pull/10990 and https://github.com/example-org/example-app/pull/11012 .
AC3 ✔ Renderer/test/cache path alone and rebase wording no longer force high-blast-radius review; effectful binding/template/native-loader/mixed cases and actual semantic conflicts retain review. Immutable21f8 classifier plus actual selected43/23 gate logs checked; delivered https://github.com/example-org/example-app/pull/10990 .
AC4 ✔ Exact unchanged candidate/relevant-input handoff admission checked; changed candidate, policy or input refuses reused cold evidence. Cold-review-evidence negative/positive contract tests exercised in passed43-command gate; delivered https://github.com/example-org/example-app/pull/10990 .
AC5 ✔ Sole authorized owner/no coordinator ACK and bounded reversible PR-only/plan-free path checked, with material policy/tooling tracked; guidance contract tests passed and owners delivered canonical f1b7/5b0886 and21f8/afc3974c independently. Delivered https://github.com/example-org/example-app/pull/10990 and https://github.com/example-org/example-app/pull/11012 .
AC6 ✔ Final-content cache identity tests checked stable unchanged bytes, generated-index/CSS invalidation and no HTML-only churn or literal token edits. Actual canonical public/assets verification passed1893 main-policy checks and retained current asset identity; private-data/cache boundaries retained. Delivered https://github.com/example-org/example-app/pull/10990 .
AC7 ✔ Exact validated contained candidate reuse checked without rebuild; source/environment/output/scope/expiry/failure/symlink mismatches refuse. Selected candidate-output receipt suite passed in normal gate; delivered https://github.com/example-org/example-app/pull/10990 .
AC8 ✔ Fresh read-only agreement audit checked owning ADRs/skills/AGENTS/runbook/executable/eval correspondence; ROOT matched current immutable four source fingerprints and current answer/grade hashes. All13 current declared cases pass with honest retained solver/separate grader histories; source reviews and normal43/23 gates plus exact FULL8/separate canonical25/18GET receipts verified. No concrete guidance contradiction found. PR11000 internal cleanup14checks passed; delivered https://github.com/example-org/example-app/pull/10990 , https://github.com/example-org/example-app/pull/11000 and https://github.com/example-org/example-app/pull/11012 .`;

const ISSUE18_PR_CLAUSE = 'This PR does not close the all-eight issue. Verify #99 retains the five future eligible UI delivery samples; the existing original-decision investigation remains separately owned in #7.';

const ISSUE18_VERIFY = `## What to confirm
AC1 and AC2 for #7. Close only after five samples have canonical live proof.

## Check when
After the fifth eligible delivery, or leave open with fewer samples.

## How to check
Open https://example.com/delivery and compare five timestamped samples. Pass requires five samples at or below 15 minutes; the check fails if a sample exceeds 15 minutes; missing timestamps or fewer samples is inconclusive.
`;

const ISSUE22_ORIGINAL = `Log · verified: AC1 ✔ Missing-original-checkout recovery passed fresh case34 evaluation: independently obtained exact-source verification-only copy is admitted without original owner/folder or another push; baseline failed and candidate passed. Fresh cold reviewer checked the actual answers/logs; merged guidance at 0529f4dc671c7a9b9cbf9adfa222192cf7f476c0: https://github.com/example-org/example-app/pull/11076
AC2 ✔ Wrong-head, dirty-source, unresolved-base and missing-authority refusals were independently checked by the cold reviewer against the existing wrapper and new procedure; foreign adoption, source/delivery writes and credential mutation remain forbidden. Reviewed candidate dd08e42c2b6866447ae5043d31f43bcf075bd971 merged byte-identically on the five changed paths: https://github.com/example-org/example-app/pull/11076
AC3 ✔ Eight-service-pass with required browser gap remains incomplete in case34 and refreshed runtime cases; canonical acceptance remains open for reader/runtime changes. The procedure selects valid exact-report reuse before repetition, and no service checks were repeated merely for handoff access. All eight current cases independently passed: https://github.com/example-org/example-app/pull/11076
AC4 ✔ Other-host private-path locator versus inspectable nonsecret proof was independently checked in final cold review; the Pages owner now retains full source/base/preview/result bindings through existing authorized handoff without ACK gate. Full final review and retained correction were inspected and its exact-candidate receipt validated; all21 selected protected-push checks passed: https://github.com/example-org/example-app/pull/11076`;

const ISSUE22_RECOVERY = `Log · verified: AC1 ✔ Independent-source recovery passed fresh behavioral evaluation and cold review; original-candidate full-SHA verification copy permission was checked in merged0529f4dc671c7a9b9cbf9adfa222192cf7f476c0. Detailed scenarios and retained baseline/candidate observations are recorded in the prior verified comment. https://github.com/example-org/example-app/pull/11076
AC2 ✔ Exact-source cleanliness/base/authority refusal preservation checked by fresh independent cold review; source-writer ownership and credential boundaries remained intact in the byte-identical merged five-path candidate. https://github.com/example-org/example-app/pull/11076
AC3 ✔ Service-plus-browser-gap behavior passed fresh case34 and retained runtime cases; selected browser and canonical acceptance obligations were preserved, and exact-report reuse preference was checked. https://github.com/example-org/example-app/pull/11076
AC4 ✔ Private-locator and readable-proof distinction checked by fresh cold review; existing authorized handoff retained full candidate/base/preview/result bindings and direct continuation. All21 selected checks passed. https://github.com/example-org/example-app/pull/11076`;

// Quiet-claim-only report fixtures deliberately enter through the separate async read seam. They
// keep real issue/comment identity fields so the tests exercise the production trust boundary.

function issue18NoWrites(gh) {
  assert.ok(gh.calls.every((args) => args[0] === 'api' && !args.includes('-X')),
    'fixture replay must make only fake GitHub reads');
}

// Issue22: exact Issue11065 original/recovery proof; only repository identity
// is adapted by the fake-GitHub replay. No live issue is reclosed.

export default { ISSUE18_EVIDENCE, ISSUE18_PR_CLAUSE, ISSUE18_VERIFY, ISSUE22_ORIGINAL, ISSUE22_RECOVERY, issue18NoWrites };
