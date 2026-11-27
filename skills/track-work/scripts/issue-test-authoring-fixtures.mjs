import support from './issue-test-support.mjs';
import claimFixtures from './issue-test-claim-fixtures.mjs';
import reportFixtures from './issue-test-report-fixtures.mjs';
import searchFixtures from './issue-test-search-fixtures.mjs';

const { REPO, join, dirname, fileURLToPath, run, isCmd, makeDeps, routerGh, okJson, zeroBacklog, writeFixture } = support;
const noDuplicates = [(a) => isCmd(a, 'api', '-X', 'GET', 'search/issues') && a.some((x) => x.includes('in:title')), okJson({ items: [] })];
const { searchEnvelope, completeSearchIssue, validSearchEnvelope } = searchFixtures;
const { claimGitMock } = claimFixtures;
const { reportDeps, LANE_ISSUES } = reportFixtures;

const TEMPLATES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'templates');

const KIND_NAMES = ['bug', 'change', 'task', 'verify', 'decide', 'investigate', 'epic'];

// --- test harness ---

const GOOD_BUG_BODY = `## What is wrong
The odds table shows "coming soon" for the main event since 14:00 UTC.

## Expected
It should show the real odds.

## Impact
Every visitor to the odds page for the main event sees no odds right now.

## Evidence
See https://example.com/screenshot.png

## Touch surface
- \`scripts/check-odds.mjs\` (\`modify\`) — restore odds feed

## Root cause
Data feed stopped updating after the last deploy.

## Acceptance criteria
- [ ] AC1: The odds table shows real numbers again
- [ ] AC2: A regression test catches this before the next deploy

## Verification
Run \`node scripts/check-odds.mjs\` and confirm it prints real prices

## Out of scope
Redesigning the odds table layout
`;

const TASK_BODY = (criteria) => `## Objective
Make the odds table refresh on its own.

## Touch surface
- \`scripts/check-odds.mjs\` (\`modify\`) — refresh odds table

## Acceptance criteria
${criteria}

## Verification
Run \`node scripts/check-odds.mjs\` and confirm it prints real prices
`;

async function newTaskOutput(criteria, kind = 'task') {
  const { deps, repoDir, stdout } = makeDeps({
    gh: routerGh([noDuplicates, zeroBacklog, [(a) => isCmd(a, 'issue', 'create'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]),
  });
  const bodyPath = writeFixture(repoDir, 'body.md', TASK_BODY(criteria));
  const code = await run(['new', kind, 'Odds refresh', '--repo', REPO, '--body-file', bodyPath], deps);
  return { code, out: stdout.text(), created: deps.gh.calls.some((a) => isCmd(a, 'issue', 'create')) };
}

// numeric argument validation

const numericCases = [
  { name: 'new --parent is not numeric', argv: ['new', 'bug', 'a title', '--parent', 'abc', '--repo', REPO] },
  { name: 'new --blocked-by has a non-numeric entry', argv: ['new', 'bug', 'a title', '--blocked-by', '1,x', '--repo', REPO] },
  { name: 'close --duplicate-of is not numeric', argv: ['close', '5', '--duplicate-of', 'abc', '--repo', REPO] },
  { name: 'close --deferred-to is not numeric', argv: ['close', '5', '--done', 'x', '--deferred-to', 'abc', '--repo', REPO] },
  { name: 'close --why without --not-planned', argv: ['close', '5', '--done', 'x', '--why', 'because', '--repo', REPO] },
  { name: 'link --parent is not numeric', argv: ['link', '5', '--parent', 'abc', '--repo', REPO] },
  { name: 'link --blocked-by has a non-numeric entry', argv: ['link', '5', '--blocked-by', '1,x', '--repo', REPO] },
];

// claim

const malformedFlagCases = [
  { name: 'claim: --repo value looks like another flag', argv: ['claim', '5', '--repo', '--dry-run'] },
  { name: 'log: --repo value is missing', argv: ['log', '5', 'finding', 'text', '--repo'] },
  { name: 'close --done: --done value is missing', argv: ['close', '5', '--done', '--dry-run'] },
  { name: 'close --done: --done value is empty', argv: ['close', '5', '--done', '', '--dry-run'] },
  { name: 'close --not-planned: --why value is empty', argv: ['close', '5', '--not-planned', '--why', '', '--dry-run'] },
  { name: 'close --duplicate-of: value looks like another flag', argv: ['close', '5', '--duplicate-of', '--dry-run'] },
  { name: 'setup: --repo value looks like another flag', argv: ['setup', '--repo', '--dry-run'] },
  { name: 'link: --parent value is missing', argv: ['link', '5', '--parent', '--dry-run'] },
];

// usage errors

const usageCases = [
  { name: 'unknown command', argv: ['bogus'] },
  { name: 'unknown kind', argv: ['new', 'nope', 'a title', '--repo', REPO] },
  { name: 'missing title', argv: ['new', 'bug', '', '--repo', REPO] },
  { name: 'bad priority', argv: ['new', 'bug', 'a title', '--priority', 'P9', '--repo', REPO] },
  { name: 'claim with no issue number', argv: ['claim', 'abc', '--repo', REPO] },
  { name: 'log with unknown event', argv: ['log', '5', 'claimed', 'text', '--repo', REPO] },
  { name: 'log with no text', argv: ['log', '5', 'finding', '', '--repo', REPO] },
  { name: 'close with two reasons', argv: ['close', '5', '--done', 'x', '--duplicate-of', '2', '--repo', REPO] },
  { name: 'close with no reason', argv: ['close', '5', '--repo', REPO] },
  { name: 'link with no relation', argv: ['link', '5', '--repo', REPO] },
];

// Issue18: exact canonical evidence text (5961242537); only repository identity is
// adapted at replay time. The rejected full Verify draft was not found in the
// available temp archives; its instruction/outcome witnesses below are synthetic.

function require_all_labels() {
  return [
    { name: 'type:bug' }, { name: 'type:change' }, { name: 'type:task' }, { name: 'type:epic' },
    { name: 'priority:P0' }, { name: 'priority:P1' }, { name: 'needs:owner' },
  ];
}

// help

// internal errors

// parseArgv value-flag validation (BLOCKER item 1)

export default { noDuplicates, TEMPLATES_DIR, KIND_NAMES, GOOD_BUG_BODY, TASK_BODY, newTaskOutput, numericCases, malformedFlagCases, usageCases, require_all_labels };
