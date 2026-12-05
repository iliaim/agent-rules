import test from 'node:test';
import { verifyClosureEvidence } from './closure-evidence.mjs';
import coreFixtures from './issue-test-support.mjs';
import closeFixtures from './issue-test-close-fixtures.mjs';

const support = { ...coreFixtures, ...closeFixtures };

const {
  assert,
  fs,
  join,
  createHash,
  run,
  EXIT_CODES,
  REPO,
  ORG_REPO,
  MSG_SHAPE,
  SUITE_TMP_DIR,
  zeroBacklog,
  CLOSE_BODY,
  isCmd,
  routerGh,
  makeDeps,
  okJson,
  rawArrayPages,
  okPrJson,
  closeDeps,
  ownerDecisionComment,
  verifyCloseDeps,
  parentLinkedVerifyDeps,
  answerDeps
} = support;

test('close --done: refuses closure when an AC lacks verified evidence', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed at https://example.com/proof', created_at: '2026-09-25T12:00:00Z' }],
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  const text = stdout.text();
  assert.match(text, /AC2 has no verified evidence linked/);
  assert.doesNotMatch(text, /AC1 has no verified evidence linked/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 0);
});

test('close --done --dry-run refuses an issue with unticked task-list items outside its acceptance criteria and names them (fightcardai#17483)', async () => {
  const body = '## Objective\nMigrate the runner.\n\n## Build order\n- [x] step one landed\n- [ ] recap task type\n- [ ] event-update task type\n1. [ ] owner live step\n- [ ] evidence migration\n';
  const { deps, stdout } = closeDeps({ issueBody: body, issueTitle: 'Epic: agent runner', comments: [] });
  assert.equal(await run(['close', '7', '--done', 'All 1 child issues closed: #40', '--dry-run', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  const text = stdout.text();
  assert.match(text, /4 unticked task-list item\(s\): "recap task type"; "event-update task type"; "owner live step" \(\+1 more\)/);
  assert.doesNotMatch(text, /step one landed/);
  assert.match(text, /tick each item that is done/);
  assert.match(text, /sub-issue/);
  assert.match(text, /dropped/);
  assert.match(text, /--not-planned/);
  assert.doesNotMatch(text, /would run/);
});

test('close --done: ticked items, items in code or comments, and acceptance-criteria boxes do not count as open work', async () => {
  const body = CLOSE_BODY + '\n## Steps\n- [x] step one\n* [X] step two\n\n## Notes\n```\n- [ ] example inside a fence\n```\n<!-- - [ ] hidden template line -->\n';
  const { deps, stdout } = closeDeps({
    issueBody: body,
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1\nAC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z' }],
  });
  assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 1);
});

test('close --done refuses a CRLF body with an unticked item, and its fix names only what the helper checks', async () => {
  const { deps, stdout } = closeDeps({ issueBody: '## Build order\r\n- [ ] wire the runner\r\n- [x] done step\r\n', issueTitle: 'Epic: agent runner', comments: [] });
  assert.equal(await run(['close', '7', '--done', 'children closed', '--dry-run', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /1 unticked task-list item\(s\): "wire the runner"/);
  assert.doesNotMatch(stdout.text(), /evidence/);
});

test('close --done --deferred-to still transfers unticked Success criteria boxes to a Verify issue', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: '## Success criteria\n- [ ] The odds page loads correctly.\n',
    comments: [],
    deferredIssue: {
      number: 99,
      state: 'open',
      title: 'Verify: post-deploy success check',
      body: '## What to confirm\nSuccess criteria for #7: odds page loads correctly\n\n## Check when\n2026-10-01\n\n## How to check\nOpen https://example.com/deployed-page and record pass, fail or inconclusive.\n\n## Who checks\nThe release operator.\n',
    },
  });
  assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--deferred-to', '99', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
});

test('close --done: an explicit failed check does not count, while a passing candidate does', async (t) => {
  for (const [line, expected] of [
    ['regression failed', EXIT_CODES.INCOMPLETE],
    ['endpoint returned 500 and the smoke check failed', EXIT_CODES.INCOMPLETE],
    ['production smoke test failed: expected 200, got 503', EXIT_CODES.INCOMPLETE],
    ['production smoke test failed: got 503 and no response body', EXIT_CODES.INCOMPLETE],
    ['production smoke test failed <https://example.com/check>', EXIT_CODES.INCOMPLETE],
    ['production smoke test failed (HTTP 503)', EXIT_CODES.INCOMPLETE],
    ['production smoke test failed with HTTP 503', EXIT_CODES.INCOMPLETE],
    ['production smoke test failed: got 503. Response body was empty', EXIT_CODES.INCOMPLETE],
    ['the candidate smoke check failed: HTTP 503 on the initial attempt, but the candidate passed after retry', EXIT_CODES.OK],
    ['production smoke test failed and regression tests passed', EXIT_CODES.INCOMPLETE],
    ['production smoke test failed but the production smoke test passed after retry', EXIT_CODES.OK],
    ['baseline failed and candidate passed', EXIT_CODES.OK],
    ['The regression failed with stale #analysts on the unchanged source and passed on the fix. All 101 analyst and fight-tab tests passed.', EXIT_CODES.OK],
    ['The regression failed with stale #analysts on the unchanged source and passed on the fix. Production smoke test failed with HTTP 503.', EXIT_CODES.INCOMPLETE],
    ['The regression failed with stale #analysts on the unchanged source and passed on the fix only when the auth check was disabled.', EXIT_CODES.INCOMPLETE],
    ['The regression failed with stale #analysts on the unchanged source and passed on the fix, but only when the auth check was disabled.', EXIT_CODES.INCOMPLETE],
    ['The regression failed with stale #analysts on the unchanged source and passed on the fix, but a production smoke test failed with HTTP 503.', EXIT_CODES.INCOMPLETE],
    ['The regression failed with stale #analysts on the unchanged source and passed on the fix. The production smoke test failed on the candidate.', EXIT_CODES.INCOMPLETE],
    ['The regression failed with stale #analysts on the unchanged source and passed on the fix. The production smoke test failed in production.', EXIT_CODES.INCOMPLETE],
    ['The regression failed with stale #analysts on the unchanged source and passed on the fix; only when the auth check was disabled.', EXIT_CODES.INCOMPLETE],
    ['checked retry behavior when the previous smoke check failed', EXIT_CODES.OK],
  ]) await t.test(line, async () => {
    const { deps, stdout } = closeDeps({
      issueBody: CLOSE_BODY,
      comments: [{ body: `Log · verified: AC1 ✔ ${line} https://x/1\nAC2 ✔ regression passed https://x/2` }],
    });
    const code = await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps);
    assert.equal(code, expected, stdout.text());
    assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, expected === EXIT_CODES.OK ? 1 : 0);
  });
});

test('close --done: a blocked-sounding observation warns, while a missing AC still blocks', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [{ body: 'Log · verified: AC1 ✔ blocked by auth https://example.com/proof', created_at: '2026-09-25T12:00:00Z' }],
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /evidence wording reads as unfinished.*AC1 ✔/);
  assert.match(stdout.text(), /AC2 has no verified evidence linked/);
  assert.doesNotMatch(stdout.text(), /AC1 has no verified evidence linked/);
});

test('close --done: an Answer line alone does not accept unproven ACs', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: `Answer: owner decision https://github.com/${REPO}/issues/7#issuecomment-123\n\n${CLOSE_BODY}`,
    comments: [
      { body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z' },
      ownerDecisionComment(7, 123),
    ],
  });
  assert.equal(await run(['close', '7', '--done', 'shipped per the owner decision', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /AC2 has no verified evidence linked/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'comment') || isCmd(a, 'issue', 'close')).length, 0);
});

test('close --done: explicit AC decisions are recorded separately from verified evidence', async (t) => {
  for (const disposition of ['changed', 'dropped']) {
    await t.test(disposition, async () => {
      const answer = `owner decision https://github.com/${REPO}/issues/7#issuecomment-123`;
      const decision = disposition === 'changed'
        ? 'owner revised the criterion to require a configurable threshold'
        : 'owner decided this criterion is no longer required';
      const issueBody = `Answer: ${answer}\n\n## Acceptance decisions\n- AC2: ${disposition} — ${decision}.\n\n${CLOSE_BODY}`;
      const { deps } = closeDeps({
        issueBody,
        comments: [
          { body: 'Log · verified: AC1 ✔ regression passed https://x/1', created_at: '2026-09-25T12:00:00Z' },
          ownerDecisionComment(7, 123),
        ],
      });
      assert.equal(await run(['close', '7', '--done', 'closed with the owner disposition', '--repo', REPO], deps), EXIT_CODES.OK);
      const closing = deps.gh.calls.find((a) => isCmd(a, 'issue', 'comment'));
      const body = closing[closing.indexOf('--body') + 1];
      assert.match(body, /\nEvidence: https:\/\/x\/c\/1\n/);
      assert.ok(body.includes(`Disposition: AC2 ${disposition} — ${decision}.; Answer:`));
      assert.ok(body.includes(answer));
      assert.doesNotMatch(body.match(/^Evidence:.*$/m)?.[0] || '', /owner decision/);
      assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 1);
    });
  }
});

test('close --done: a criterion decision does not excuse an untouched, unproved AC', async () => {
  const answer = `owner decision https://github.com/${REPO}/issues/7#issuecomment-123`;
  const issueBody = `Answer: ${answer}\n\n## Acceptance decisions\n- AC2: dropped — owner decided this criterion is no longer required.\n\n${CLOSE_BODY}`;
  const { deps, stdout } = closeDeps({
    issueBody,
    comments: [ownerDecisionComment(7, 123)],
  });
  assert.equal(await run(['close', '7', '--done', 'closed with the owner disposition', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /AC1 has no verified evidence linked/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'comment') || isCmd(a, 'issue', 'close')).length, 0);
});

test('close --done: a scoped acceptance decision needs a resolvable Answer pointer', async () => {
  const issueBody = `Answer: https://github.com/${REPO}/issues/7#issuecomment-999\n\n## Acceptance decisions\n- AC2: dropped — owner decided this criterion is no longer required.\n\n${CLOSE_BODY}`;
  const { deps, stdout } = closeDeps({
    issueBody,
    comments: [
      { body: 'Log · verified: AC1 ✔ regression passed https://x/1', created_at: '2026-09-25T12:00:00Z' },
      ownerDecisionComment(7, 123),
    ],
  });
  assert.equal(await run(['close', '7', '--done', 'closed with the owner disposition', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Answer pointer is not resolvable \(missing-comment\)/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'comment') || isCmd(a, 'issue', 'close')).length, 0);
});

test('close --done: an unresolvable or placeholder Answer line does not waive the ACs', async () => {
  for (const answer of ['TBD', '#12345']) {
    const { deps, stdout } = closeDeps({ issueBody: `Answer: ${answer}\n\n${CLOSE_BODY}`, comments: [] });
    const base = deps.gh;
    deps.gh = (a, o) => (a[1] === `repos/${REPO}/issues/12345` ? { status: 1, stdout: '', stderr: 'HTTP 404' } : base(a, o));
    assert.equal(await run(['close', '7', '--done', 'shipped', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE, answer);
    assert.match(stdout.text(), /AC1 has no verified evidence linked/);
  }
});

test('close: malformed comments stop Decide Answer validation safely', async () => {
  const { deps, stderr } = closeDeps({
    issueTitle: 'Decide: choose a path',
    issueBody: '## Decision\nChoose option A.\n\nAnswer: https://github.com/' + REPO + '/issues/7#issuecomment-123\n',
    commentsResult: okJson({ malformed: true }),
  });
  assert.equal(await run(['close', '7', '--done', 'recorded option A', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stderr.text(), /close comments returned incomplete data/);
  assert.equal(deps.gh.calls.filter((args) => isCmd(args, 'issue', 'comment') || isCmd(args, 'issue', 'close')).length, 0);
});

test('close: Decide Answer accepts a canonical owner comment on the same issue', async () => {
  const link = 'https://github.com/' + REPO + '/issues/7#issuecomment-123';
  const { deps } = closeDeps({
    issueTitle: 'Decide: choose a path',
    issueBody: '## Decision\nChoose option A.\n\nAnswer: option A. ' + link + '\n',
    comments: [ownerDecisionComment(7, 123)],
  });
  assert.equal(await run(['close', '7', '--done', 'recorded option A', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(deps.gh.calls.filter((args) => isCmd(args, 'issue', 'close')).length, 1);
});

test('close: Decide Answer accepts OWNER association in an organization repository', async () => {
  const link = 'https://github.com/' + ORG_REPO + '/issues/7#issuecomment-123';
  const { deps } = closeDeps({
    repo: ORG_REPO,
    issueTitle: 'Decide: choose a path',
    issueBody: '## Decision\nChoose option A.\n\nAnswer: option A. ' + link + '\n',
    comments: [ownerDecisionComment(7, 123, { repo: ORG_REPO, login: 'org-owner-login' })],
  });
  assert.equal(await run(['close', '7', '--done', 'recorded option A', '--repo', ORG_REPO], deps), EXIT_CODES.OK);
  assert.equal(deps.gh.calls.filter((args) => isCmd(args, 'issue', 'close')).length, 1);
});

test('close: Decide Answer rejects a self link without a canonical owner comment', async (t) => {
  const cases = [
    ['plain issue link', 'https://github.com/' + REPO + '/issues/7', [ownerDecisionComment(7, 123)]],
    ['missing comment', 'https://github.com/' + REPO + '/issues/7#issuecomment-999', [ownerDecisionComment(7, 123)]],
    ['non-owner comment', 'https://github.com/' + REPO + '/issues/7#issuecomment-123', [
      ownerDecisionComment(7, 123, { login: 'someone-else', authorAssociation: 'COLLABORATOR' }),
    ]],
  ];
  for (const [name, link, comments] of cases) {
    await t.test(name, async () => {
      const { deps, stdout } = closeDeps({
        issueTitle: 'Decide: choose a path',
        issueBody: '## Decision\nChoose option A.\n\nAnswer: ' + link + '\n',
        comments,
      });
      assert.equal(await run(['close', '7', '--done', 'recorded option A', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
      assert.match(stdout.text(), /answer pointer is not resolvable/);
      assert.equal(deps.gh.calls.filter((args) => isCmd(args, 'issue', 'comment') || isCmd(args, 'issue', 'close')).length, 0);
    });
  }
});

test('close --done: an ordinary Answer with an owner comment still needs AC evidence', async () => {
  const link = 'https://github.com/' + REPO + '/issues/7#issuecomment-123';
  const { deps, stdout } = closeDeps({
    issueBody: 'Answer: owner accepted the outcome. ' + link + '\n\n' + CLOSE_BODY,
    comments: [ownerDecisionComment(7, 123)],
  });
  assert.equal(await run(['close', '7', '--done', 'accepted by owner', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /AC1 has no verified evidence linked/);
  assert.equal(deps.gh.calls.filter((args) => isCmd(args, 'issue', 'comment') || isCmd(args, 'issue', 'close')).length, 0);
});

test('close --done: an ordinary Answer cannot use a plain self issue link to waive evidence', async () => {
  const link = 'https://github.com/' + REPO + '/issues/7';
  const { deps, stdout } = closeDeps({
    issueBody: 'Answer: owner accepted the outcome. ' + link + '\n\n' + CLOSE_BODY,
    comments: [ownerDecisionComment(7, 123)],
  });
  assert.equal(await run(['close', '7', '--done', 'accepted by owner', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /AC1 has no verified evidence linked/);
  assert.equal(deps.gh.calls.filter((args) => isCmd(args, 'issue', 'close')).length, 0);
});

test('close: Decide and Investigate issues require their outcome contract', async () => {
  const decide = closeDeps({ issueTitle: 'Decide: choose a path', issueBody: '## Decision\nChoose one.\n', comments: [] });
  assert.equal(await run(['close', '7', '--done', 'decided', '--repo', REPO], decide.deps), EXIT_CODES.INCOMPLETE);
  assert.match(decide.stdout.text(), /no recorded answer/);
  const investigate = closeDeps({ issueTitle: 'Investigate: find the cause', issueBody: '## Findings\n<fill this in>\n', comments: [] });
  assert.equal(await run(['close', '7', '--done', 'investigated', '--repo', REPO], investigate.deps), EXIT_CODES.INCOMPLETE);
  assert.match(investigate.stdout.text(), /incomplete findings/);
});

test('close: a trailing submission-key comment does not make filled Investigate Follow-ups a placeholder', async () => {
  const issueBody = [
    '## Findings', 'The reported behavior was reproduced.',
    '## Recommendation', 'No code change is needed.',
    '## Follow-ups', 'No further investigation is required.',
    '<!-- track-work submission-key: 0123456789abcdef -->',
  ].join('\n');
  const { deps, stdout } = closeDeps({ issueTitle: 'Investigate: check the reported behavior', issueBody, comments: [] });
  assert.equal(await run(['close', '7', '--done', 'investigation complete', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  assert.equal(deps.gh.calls.filter((args) => isCmd(args, 'issue', 'comment')).length, 1);
  assert.equal(deps.gh.calls.filter((args) => isCmd(args, 'issue', 'close')).length, 1);
});

test('close: a real placeholder in Investigate Follow-ups still refuses with a trailing submission-key comment', async () => {
  const issueBody = [
    '## Findings', 'The reported behavior was reproduced.',
    '## Recommendation', 'No code change is needed.',
    '## Follow-ups', '<name the next follow-up>',
    '<!-- track-work submission-key: 0123456789abcdef -->',
  ].join('\n');
  const { deps, stdout } = closeDeps({ issueTitle: 'Investigate: check the reported behavior', issueBody, comments: [] });
  assert.equal(await run(['close', '7', '--done', 'investigation complete', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /required sections are missing or placeholders: Follow-ups/);
  assert.equal(deps.gh.calls.filter((args) => isCmd(args, 'issue', 'comment') || isCmd(args, 'issue', 'close')).length, 0);
});

test('close --done: refuses an already-closed issue without issuing writes', async () => {
  const { deps, stdout } = closeDeps({ issueBody: CLOSE_BODY, issueState: 'closed', comments: [] });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /issue is not open/);
  assert.equal(deps.gh.calls.filter((args) => isCmd(args, 'issue', 'comment') || isCmd(args, 'issue', 'close')).length, 0);
});

test('close --done: an "AC2 partly" verified line is a recorded gap, not evidence', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1\nAC2 partly: passing run https://x/2, no failing run found', created_at: '2026-09-25T12:00:00Z' }],
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /AC2 has no verified evidence linked/);
  assert.doesNotMatch(stdout.text(), /AC1 has no verified evidence linked/);
});

test('close --done: a passing AC with only a URL — warns, does not block', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [{ body: 'Log · verified: AC1 ✔ https://x/1\nAC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z' }],
  });
  assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(stdout.text(), /evidence wording reads as unfinished.*AC1 ✔/);
  assert.doesNotMatch(stdout.text(), /AC2 ✔/);
});

test('close --done: arbitrary words with a URL lack observation context — warns, does not block', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [{ body: 'Log · verified: AC1 ✔ foo bar https://x/1\nAC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z' }],
  });
  assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(stdout.text(), /evidence wording reads as unfinished.*AC1 ✔/);
  assert.doesNotMatch(stdout.text(), /AC2 ✔/);
});

test('close --done: placeholder evidence context lacks observation context — warns, does not block', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [{ body: 'Log · verified: AC1 ✔ passed TBD https://x/1\nAC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z' }],
  });
  assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(stdout.text(), /evidence wording reads as unfinished.*AC1 ✔/);
  assert.doesNotMatch(stdout.text(), /AC2 ✔/);
});

test('close --done: a later partial verification invalidates an earlier pass', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [
      { body: 'Log · verified: AC1 ✔ earlier check https://x/old\nAC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z' },
      { body: 'Log · verified: AC1 partly later check https://x/new', created_at: '2026-09-25T13:00:00Z' },
    ],
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /AC1 has no verified evidence linked/);
});

test('close --done: malformed acceptance criteria cannot pass vacuously', async () => {
  const { deps, stdout } = closeDeps({ issueBody: '## Acceptance criteria\n- [ ] this is not numbered\n', comments: [] });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /malformed acceptance criteria/);
});

test('close --done: mixed acceptance criteria cannot omit an unnumbered checkbox', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: '## Acceptance criteria\n- [ ] AC1: fixed\n- [ ] this second criterion is not numbered\n',
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z' }],
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /malformed acceptance criteria/);
});

test('close --done --deferred-to: suppresses the missing-evidence warnings', async () => {
  const { deps, stdout } = closeDeps({ issueBody: CLOSE_BODY, comments: [] });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--deferred-to', '99', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.doesNotMatch(stdout.text(), /has no verified evidence linked/);
});

test('close --done: each deferred obligation has a target, trigger and checker', async (t) => {
  const successTarget = 'The odds source stays visible when the provider feed briefly times out.';
  const issueBody = `${CLOSE_BODY}\n## Success criteria\n${successTarget}\n`;
  const acTarget = 'AC1 and AC2 for #7: render the odds source.';
  const event = 'The first production deploy after #42 merges';
  const cases = [
    { target: acTarget, trigger: event, checker: 'The release operator', ok: false },
    { target: acTarget, trigger: event, checker: 'The release operator', directSuccess: true, ok: true },
    { target: `${acTarget}\n${successTarget}`, trigger: event, checker: 'The release operator', ok: true },
    { target: successTarget, trigger: event, checker: 'The release operator', ok: false },
    { target: `${acTarget} Only when auth is bypassed.\n${successTarget}`, trigger: event, checker: 'The release operator', ok: false },
    { target: `${acTarget}\nOne production refresh shows the source for one market.`, trigger: event, checker: 'The release operator', ok: false },
    { target: `${acTarget}\n${successTarget}`, trigger: 'Later', checker: 'Unassigned', ok: false },
    { target: `${acTarget}\n${successTarget}`, trigger: '2026-02-31', checker: 'The release operator', ok: false },
    { target: `${acTarget}\n${successTarget}`, trigger: '**TBD**', checker: 'The release operator', ok: false },
    { target: `${acTarget}\n${successTarget}`, trigger: event, checker: '', ok: false },
  ];
  for (const [index, { target, trigger, checker, directSuccess, ok }] of cases.entries()) await t.test(`case ${index + 1}`, async () => {
    const deferredIssue = {
      number: 99, state: 'open', title: 'Verify: production odds',
      body: `## What to confirm\n${target}\n\n## Check when\n${trigger}\n\n## How to check\nOpen https://example.com/deployed and record pass, fail or inconclusive.\n\n## Who checks\n${checker}`,
    };
    const { deps, stdout } = closeDeps({ issueBody, deferredIssue, comments: [] });
    const success = directSuccess ? ['--success', 'Seven production refreshes passed the source check https://example.com/proof'] : [];
    const code = await run(['close', '7', '--done', 'shipped', '--deferred-to', '99', ...success, '--dry-run', '--repo', REPO], deps);
    assert.equal(code, ok ? EXIT_CODES.OK : EXIT_CODES.INCOMPLETE, stdout.text());
    assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 0);
  });
});

test('close --done --deferred-to: refuses an incomplete Verify issue', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [],
    deferredIssue: { number: 99, state: 'open', title: 'Verify: later check', body: '## What to confirm\n<fill this in>\n' },
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--deferred-to', '99', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /deferred Verify #99 is not ready/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 0);
});

test('close --done --deferred-to: rejects a Verify child linked to the same issue number in another repository', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [],
    deferredIssue: {
      number: 99,
      state: 'open',
      title: 'Verify: post-deploy check',
      body: '## What to confirm\nAC1 for #7\n\n## Check when\n2026-10-01\n\n## How to check\nOpen https://example.com and record pass, fail or inconclusive.\n',
      parent: { number: 7, html_url: 'https://github.com/other/widgets/issues/7', url: 'https://api.github.com/repos/other/widgets/issues/7' },
      labels: [],
    },
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--deferred-to', '99', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /not an actual child/);
});

test('close --done --deferred-to: accepts a canonical native parent when issue detail omits parent metadata', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [],
    nullDeferredMetadata: true,
    nativeParentResult: okJson({
      number: 7,
      state: 'open',
      title: 'test issue',
      body: CLOSE_BODY,
      labels: [],
      html_url: `https://github.com/${REPO}/issues/7`,
      url: `https://api.github.com/repos/${REPO}/issues/7`,
    }),
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--deferred-to', '99', '--dry-run', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK, stdout.text());
  assert.ok(deps.gh.calls.some((a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/99/parent`));
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 0);
});

test('close --done --deferred-to: fails closed for missing, malformed, wrong-repository, or different native parent', async () => {
  const cases = [
    ['missing', { status: 1, stdout: '', stderr: 'HTTP 404' }],
    ['malformed', okJson({ number: 7, html_url: `https://github.com/${REPO}/issues/7`, url: `https://api.github.com/repos/${REPO}/issues/7` })],
    ['wrong repository', okJson({ number: 7, state: 'open', title: 'other issue', body: '', labels: [], html_url: 'https://github.com/other/widgets/issues/7', url: 'https://api.github.com/repos/other/widgets/issues/7' })],
    ['different issue', okJson({ number: 8, state: 'open', title: 'different issue', body: '', labels: [], html_url: `https://github.com/${REPO}/issues/8`, url: `https://api.github.com/repos/${REPO}/issues/8` })],
  ];
  for (const [label, nativeParentResult] of cases) {
    const { deps, stdout } = closeDeps({ issueBody: CLOSE_BODY, comments: [], noDeferredMetadata: true, nativeParentResult });
    const code = await run(['close', '7', '--done', 'shipped the fix', '--deferred-to', '99', '--dry-run', '--repo', REPO], deps);
    assert.equal(code, EXIT_CODES.INCOMPLETE, `${label}: ${stdout.text()}`);
    assert.match(stdout.text(), /deferred Verify #99 is (?:not a valid transfer target|not ready)/);
    assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 0);
  }
});

test('close --done --deferred-to: refuses a generic Verify issue that names no missing criterion', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [],
    deferredIssue: {
      number: 99,
      state: 'open',
      title: 'Verify: generic follow-up',
      body: '## What to confirm\nThe eventual outcome for #7\n\n## Check when\n2026-10-01\n\n## How to check\nRecord pass, fail or inconclusive after the next deploy.\n',
    },
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--deferred-to', '99', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /does not identify every missing criterion/);
});

test('close --done --deferred-to: requires every missing AC to be named', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [],
    deferredIssue: {
      number: 99,
      state: 'open',
      title: 'Verify: partial criteria follow-up',
      body: '## What to confirm\nAC1 for #7\n\n## Check when\n2026-10-01\n\n## How to check\nCheck revision `3e584da` and record pass, fail or inconclusive.\n',
    },
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--deferred-to', '99', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /does not identify every missing criterion/);
});

test('close --done --deferred-to: refuses generic success wording without a concrete target', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: '## Success criteria\nThe odds page loads correctly.\n',
    comments: [],
    deferredIssue: {
      number: 99,
      state: 'open',
      title: 'Verify: generic success follow-up',
      body: '## What to confirm\nSuccess criteria for #7\n\n## Check when\n2026-10-01\n\n## How to check\nRecord pass, fail or inconclusive after the next deploy.\n',
    },
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--deferred-to', '99', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /does not identify the concrete deferred success target/);
});

test('close --done --deferred-to: requires a parent contract when no AC is missing', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: '## Notes\nNo completion contract here.\n',
    comments: [],
    deferredIssue: {
      number: 99,
      state: 'open',
      title: 'Verify: unscoped follow-up',
      body: '## What to confirm\nSomething later for #7\n\n## Check when\n2026-10-01\n\n## How to check\nOpen https://example.com and record pass, fail or inconclusive.\n',
    },
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--deferred-to', '99', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /no unresolved acceptance criteria or success criteria/);
});

test('close --done --deferred-to: refuses boilerplate How to check text without an action and target', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [],
    deferredIssue: {
      number: 99,
      state: 'open',
      title: 'Verify: boilerplate follow-up',
      body: '## What to confirm\nAC1 and AC2 for #7\n\n## Check when\n2026-10-01\n\n## How to check\nRecord pass, fail or inconclusive.\n',
    },
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--deferred-to', '99', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /must name a concrete action and target/);
});

test('close --done --deferred-to: rejects generic action and target wording', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [],
    deferredIssue: {
      number: 99,
      state: 'open',
      title: 'Verify: vague check follow-up',
      body: '## What to confirm\nAC1 and AC2 for #7\n\n## Check when\n2026-10-01\n\n## How to check\nRun the command and observe the page; record pass, fail or inconclusive.\n',
    },
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--deferred-to', '99', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /must name a concrete action and target/);
});

test('close --done --deferred-to: rejects placeholder inline targets', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [],
    deferredIssue: {
      number: 99,
      state: 'open',
      title: 'Verify: placeholder check follow-up',
      body: '## What to confirm\nAC1 and AC2 for #7\n\n## Check when\n2026-10-01\n\n## How to check\nRun `the command` and observe the page; record pass, fail or inconclusive.\n',
    },
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--deferred-to', '99', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /must name a concrete action and target/);
});

test('close --done --deferred-to: rejects placeholder revision targets', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [],
    deferredIssue: {
      number: 99,
      state: 'open',
      title: 'Verify: placeholder revision follow-up',
      body: '## What to confirm\nAC1 and AC2 for #7\n\n## Check when\n2026-10-01\n\n## How to check\nRun `the revision` and observe the page; record pass, fail or inconclusive.\n',
    },
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--deferred-to', '99', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /must name a concrete action and target/);
});

test('close --done --deferred-to: rejects placeholder revision tokens', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [],
    deferredIssue: {
      number: 99,
      state: 'open',
      title: 'Verify: placeholder revision token follow-up',
      body: '## What to confirm\nAC1 and AC2 for #7\n\n## Check when\n2026-10-01\n\n## How to check\nRun revision TBD and observe the page; record pass, fail or inconclusive.\n',
    },
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--deferred-to', '99', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /must name a concrete action and target/);
});

test('close --done --deferred-to: rejects placeholder command tokens', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [],
    deferredIssue: {
      number: 99,
      state: 'open',
      title: 'Verify: placeholder command token follow-up',
      body: '## What to confirm\nAC1 and AC2 for #7\n\n## Check when\n2026-10-01\n\n## How to check\nRun node TBD and observe the page; record pass, fail or inconclusive.\n',
    },
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--deferred-to', '99', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /must name a concrete action and target/);
});

test('close --done --success: appends a Success check line and never prints "see verified"', async () => {
  const { deps } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1\nAC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z' }],
  });
  let postedBody;
  const baseGh = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'issue', 'comment')) postedBody = args[args.indexOf('--body') + 1];
    return baseGh(args, opts);
  };
  const code = await run(['close', '7', '--done', 'shipped the fix', '--success', 'observed the odds check passing in prod https://x/prod-check', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(postedBody, /Success check: observed the odds check passing in prod https:\/\/x\/prod-check$/);
  assert.doesNotMatch(postedBody, /see verified/);
});

test('close --done --success: keeps unfinished results visible beside proof links', async t => {
  for (const [success, expected] of [
    ['Verified production test was skipped https://x/check', EXIT_CODES.INCOMPLETE],
    ['Checked canary smoke timing https://x/passed', EXIT_CODES.INCOMPLETE],
    ['The canary smoke check passed https://x/failure', EXIT_CODES.OK],
    ['Verified the production smoke result https://x/when', EXIT_CODES.OK],
    ['Confirmed the production probe was omitted https://x/check', EXIT_CODES.INCOMPLETE],
    ['Observed HTTP 200 [preview proof](https://x/check\\()—unverified on production', EXIT_CODES.INCOMPLETE],
    ['The canary smoke check passed [preview proof](https://x/check\\)/failure)', EXIT_CODES.OK],
    ['Production smoke timing https://[bad/passed https://x/run', EXIT_CODES.INCOMPLETE],
    ['Observed the production deploy skipped unchanged jobs as configured https://x/run', EXIT_CODES.OK],
    ['Confirmed the production payload omitted the retired metadata field https://x/run', EXIT_CODES.OK],
    ['Verified the production smoke test was intentionally skipped https://x/run', EXIT_CODES.INCOMPLETE],
    ['Verified the team skipped the production smoke test https://x/run', EXIT_CODES.INCOMPLETE],
    ['Verified the team skipped the production smoke test [proof](https://x/check)', EXIT_CODES.INCOMPLETE],
    ['Verified the team skipped the production smoke test <https://x/check>', EXIT_CODES.INCOMPLETE],
    ['Confirmed preflight checks skipped unchanged jobs as configured https://x/run', EXIT_CODES.OK],
    ['Observed HTTP 200 proof](<https://x/proof\\>—unverified>)', EXIT_CODES.INCOMPLETE],
    ['The check passed [p](https://x/a)—[q](https://x/failure)', EXIT_CODES.OK],
    ['Observed the response omitted the test metadata https://x/proof', EXIT_CODES.OK],
    ['The canary smoke check passed [preview proof](<https://x/check\\>/failure>)', EXIT_CODES.OK],
    ['Observed the canonical route response HTTP 200 https://x/build/run', EXIT_CODES.OK],
    ['Checked endpoint response https://x/checks/run', EXIT_CODES.INCOMPLETE],
    ['Observed HTTP 200 [preview proof](https://x/check)—unverified on production', EXIT_CODES.INCOMPLETE],
    ['Observed HTTP 200 <https://x/check>—unverified on production', EXIT_CODES.INCOMPLETE],
    ['Observed HTTP 200 (https://x/check)—unverified on production', EXIT_CODES.INCOMPLETE],
    ['Observed HTTP 200 [preview proof]( https://x/check)—unverified on production', EXIT_CODES.INCOMPLETE],
    ['Observed HTTP 200 <https://x/check\\>—unverified on production', EXIT_CODES.INCOMPLETE],
    ['Observed HTTP 200 (<https://x/check\\>—unverified;latency>2s)', EXIT_CODES.INCOMPLETE],
    ['Observed HTTP 200 (<https://x/check\\> — production unverified, latency > 2 s)', EXIT_CODES.INCOMPLETE],
    ['Observed HTTP 200 [preview proof](<https://x/check — production unverified, latency > 2 s)', EXIT_CODES.INCOMPLETE],
    ['Observed HTTP 200 preview proof](<https://x/check — production unverified>)', EXIT_CODES.INCOMPLETE],
    ['Observed HTTP 200 [preview proof\\](<https://x/check — production unverified>)', EXIT_CODES.INCOMPLETE],
    ['Observed HTTP 200 https://x/check;<https://example.org/preview>—unverified on production', EXIT_CODES.INCOMPLETE],
    ['Observed HTTP 200 [preview proof](https://x/check/(route(version)))—unverified on production', EXIT_CODES.INCOMPLETE],
    ['Verified https://x/checks/run', EXIT_CODES.INCOMPLETE],
    ['Production page not verified https://x/checks/run', EXIT_CODES.INCOMPLETE],
    ['Verified production page only when logged in https://x/checks/run', EXIT_CODES.INCOMPLETE],
    ['Verified production page response', EXIT_CODES.INCOMPLETE],
  ]) await t.test(success, async () => {
    const { deps, stdout } = closeDeps({
      issueBody: CLOSE_BODY + '\n## Success criteria\nThe live page passes.\n',
      comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1\nAC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z' }],
    });
    assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--success', success, '--repo', REPO], deps), expected, stdout.text());
    if (expected !== EXIT_CODES.OK) assert.ok(!deps.gh.calls.some(a => isCmd(a, 'issue', 'close')));
  });
});

test('close --done --success: rejects a self-referential issue pointer', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: '## Success criteria\nThe odds page loads correctly.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z' }],
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--success', 'observed the odds check passing in #7', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Success check has no durable evidence pointer/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 0);
});

test('close --done --success: rejects a self-referential GitHub issue URL', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: '## Success criteria\nThe odds page loads correctly.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z' }],
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--success', `observed the odds check passing in https://github.com/${REPO}/issues/7`, '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Success check has no durable evidence pointer/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 0);
});

test('close --done --success: rejects GitHub issue URL aliases that point back to the issue', async () => {
  for (const pointer of [
    `https://www.github.com/${REPO}/issues/7`,
    `https://api.github.com/repos/${REPO}/issues/7`,
    'https://github.com/other/widgets/issues/7',
  ]) {
    const { deps, stdout } = closeDeps({
      issueBody: '## Success criteria\nThe odds page loads correctly.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
      comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z' }],
    });
    const code = await run(['close', '7', '--done', 'shipped the fix', '--success', `observed the odds check passing in ${pointer}`, '--repo', REPO], deps);
    assert.equal(code, EXIT_CODES.INCOMPLETE, pointer);
    assert.match(stdout.text(), pointer.includes('/other/')
      ? /Success check issue pointer is not resolvable/
      : /Success check has no durable evidence pointer/, pointer);
    assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 0, pointer);
  }
});

test('close --done --success: rejects a missing issue pointer', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: '## Success criteria\nThe odds page loads correctly.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z' }],
  });
  const baseGh = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'api') && args[1] === `repos/${REPO}/issues/999`) {
      return { status: 1, stdout: '', stderr: 'Not Found' };
    }
    return baseGh(args, opts);
  };
  const code = await run(['close', '7', '--done', 'shipped the fix', '--success', 'observed the odds check passing in #999', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Success check issue pointer is not resolvable/);
  assert.equal(baseGh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 0);
});

test('close --done: rejects an unmerged PR cited by verified evidence before writing closure', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [{ body: `Log · verified: AC1 ✔ scenario passed https://x/1\nAC2 ✔ regression passed https://github.com/${REPO}/pull/12`, created_at: '2026-09-25T12:00:00Z' }],
  });
  const baseGh = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'api') && args[1] === `repos/${REPO}/pulls/12`) {
      return okPrJson(12, { title: 'Fix #7', body: 'Issue #7', merged_at: null });
    }
    return baseGh(args, opts);
  };
  const code = await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /not valid closure evidence/);
  assert.equal(baseGh.calls.filter((a) => isCmd(a, 'issue', 'comment') || isCmd(a, 'issue', 'close')).length, 0);
});

test('close --done: PR references resolve to the exact issue repository and number', async (t) => {
  const cases = [
    ['Refs #7', true],
    ['Refs:#7', true],
    [`Refs ${REPO}#7`, true],
    [`Refs:${REPO}#7`, true],
    ['Refs ACME/WIDGETS#7', true],
    [`Refs https://github.com/${REPO}/issues/7`, true],
    [`Issue:https://github.com/${REPO}/issues/7`, true],
    [`Refs https://api.github.com/repos/${REPO}/issues/7`, true],
    ['Refs other/widgets#7', false],
    ['Refs acme/other#7', false],
    ['Refs prefixacme/widgets#7', false],
    ['Refs other/widgets#7 and #77', false],
    ['Refs #77', false],
    ['Refs https://github.com/other/widgets/issues/1#7', false],
    [`Does not address ${REPO}#7`, false],
    ['Refs other/widgets#7; also covers #7', true],
  ];
  for (const [body, accepted] of cases) await t.test(body, async () => {
    const { deps, stdout } = closeDeps({
      issueBody: CLOSE_BODY,
      comments: [{ body: `Log · verified: AC1 ✔ scenario passed https://x/1\nAC2 ✔ regression passed https://github.com/${REPO}/pull/12` }],
    });
    const baseGh = deps.gh;
    deps.gh = (args, opts) => {
      if (isCmd(args, 'api') && args[1] === `repos/${REPO}/pulls/12`) {
        return okPrJson(12, { title: 'Deliver the fix', body, merged_at: '2026-09-25T11:00:00Z' });
      }
      return baseGh(args, opts);
    };
    const code = await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps);
    assert.equal(code, accepted ? EXIT_CODES.OK : EXIT_CODES.INCOMPLETE);
    const writes = baseGh.calls.filter((a) => isCmd(a, 'issue', 'comment') || isCmd(a, 'issue', 'close'));
    if (accepted) assert.equal(writes.length, 2);
    else {
      assert.equal(writes.length, 0);
      assert.match(stdout.text(), /not valid closure evidence/);
    }
  });
});

test('close --done --success: refuses a free-text success assertion without a pointer', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: '## Success criteria\nThe odds page loads correctly.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z' }],
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--success', 'ran the odds check in prod', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Success check has no durable evidence pointer/);
});

test('close --done --success: rejects an invalid URL pointer', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: '## Success criteria\nThe odds page loads correctly.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z' }],
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--success', 'prod check https://%zz', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Success check has no durable evidence pointer/);
});

test('close --done --success: requires a durable pointer without a Success criteria section', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1\nAC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z' }],
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--success', 'the check passed', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Success check has no durable evidence pointer/);
});

test('close --done --success: requires observation context as well as a pointer', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1\nAC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z' }],
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--success', 'https://x/success', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Success check has no observation context/);
});

test('close --done: Verify issues require a terminal result and evidence pointer', async () => {
  const { deps, stdout } = verifyCloseDeps();
  const code = await run(['close', '99', '--done', 'checked it', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Verify closure has no terminal result/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 0);
});

test('close --done: Verify closure accepts zero planner candidates with positive source proof', async () => {
  const reopenAt = '2026-10-16T19:06:20Z';
  const currentEvidenceUrl = `https://github.com/${REPO}/issues/7#issuecomment-6222785158`;
  const oldEvidenceUrl = `https://github.com/${REPO}/issues/7#issuecomment-6221661107`;
  const currentEvidence = {
    body: 'Log · verified: AC1 ✔ Current UFC event card and Oct. 12 Fight By Fight Preview agree on Cerminara vs Stiller; the preview says Stiller replaces Horth. Fresh reconciliation matched 13/13 official and local bouts, replacement planning matched all 13 pairings, and the public fight page rendered the title with HTTP 200. https://www.ufc.com/event/ufc-fight-night-october-17-2026 https://www.ufc.com/news/fight-by-fight-preview-ufc-edmonton-buckley-malott https://fightcardiq.com/fights/cerminara-vs-stiller/',
    created_at: '2026-10-16T19:08:46Z',
    html_url: currentEvidenceUrl,
  };
  const issueBody = `## What to confirm\nDetermine the authorized UFC Oct. 17 pairing for Katlyn Cerminara.\n\n## How to check\nCompare the UFC event page and official Oct. 12 Fight By Fight Preview, then run the official-card reconciliation and replacement planner.\n`;
  const done = 'pass: Current UFC event page and Oct. 12 Fight By Fight Preview agree on Cerminara vs Stiller, and the preview says Stiller replaces Horth. Fresh reconciliation matched 13/13 official and local bouts; replacement planning matched 13/13 with zero unmatched pairs and zero candidates; the public Cerminara–Stiller route rendered the title with HTTP 200. https://www.ufc.com/event/ufc-fight-night-october-17-2026 https://www.ufc.com/news/fight-by-fight-preview-ufc-edmonton-buckley-malott https://fightcardiq.com/fights/cerminara-vs-stiller/';
  const { deps, stdout } = closeDeps({
    issueTitle: 'Verify: Reconcile conflicting UFC sources for the Oct 17 Cerminara bout',
    issueBody,
    comments: [
      { body: 'Log · verified: AC1 ✔ earlier evidence https://example.com/old', created_at: '2026-10-16T18:07:24Z', html_url: oldEvidenceUrl },
      currentEvidence,
    ],
    events: [{ event: 'reopened', created_at: reopenAt }],
  });

  assert.equal(await run(['close', '7', '--done', done, '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  const closure = deps.gh.calls.find((args) => isCmd(args, 'issue', 'comment'));
  assert.ok(closure);
  const closureBody = closure[closure.indexOf('--body') + 1];
  assert.match(closureBody, /^Done: pass: .*zero unmatched pairs and zero candidates/m);
  assert.equal(closureBody.match(/\b13\/13\b/g)?.length, 2);
  assert.match(closureBody, new RegExp(`Evidence: ${currentEvidenceUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.doesNotMatch(closureBody, /issuecomment-6221661107/);
  assert.equal(deps.gh.calls.filter((args) => isCmd(args, 'issue', 'close')).length, 1);

  const negative = closeDeps({
    issueTitle: 'Verify: Reconcile conflicting UFC sources for the Oct 17 Cerminara bout',
    issueBody,
    comments: [currentEvidence],
    events: [{ event: 'reopened', created_at: reopenAt }],
  });
  const noObservedMatches = done.replace('matched 13/13 official and local bouts', 'zero official and local bouts matched');
  assert.equal(await run(['close', '7', '--done', noObservedMatches, '--repo', REPO], negative.deps), EXIT_CODES.INCOMPLETE, negative.stdout.text());
  assert.match(negative.stdout.text(), /Verify closure pass result is not positive/);
  assert.equal(negative.deps.gh.calls.filter((args) => isCmd(args, 'issue', 'comment') || isCmd(args, 'issue', 'close')).length, 0);
});

test('close --done: Verify closure accepts an observed zero count and failure record names', async () => {
  const observed = 'pass: observed 27 spawnTimeout failure records, and a re-read observed zero further records written after 10:24Z https://x.example/records/summary https://x.example/records/readback';
  const { deps, stdout } = verifyCloseDeps();
  assert.equal(await run(['close', '99', '--done', observed, '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 1);
});

test('close --done: Verify closure still refuses zero or failure text that reports a negative result', async () => {
  for (const done of [
    'pass: observed zero passing checks https://x.example/records/summary',
    'pass: failure observed https://x.example/records/summary',
    'pass: observed zero failed records https://x.example/records/summary',
  ]) {
    const { deps, stdout } = verifyCloseDeps();
    assert.equal(await run(['close', '99', '--done', done, '--repo', REPO], deps), EXIT_CODES.INCOMPLETE, done);
    assert.match(stdout.text(), /Verify closure pass result is not positive/, done);
    assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 0, done);
  }
});

test('close --done: Verify closure accepts a comment on its parent-linked merged PR', async () => {
  const { deps, stdout } = parentLinkedVerifyDeps();
  const done = `pass: observed the parent-linked PR comment record the reading https://github.com/${REPO}/pull/57#issuecomment-123`;
  assert.equal(await run(['close', '99', '--done', done, '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 1);
});

test('close --done: Verify closure refuses a parent-linked PR comment when the PR is not merged', async () => {
  const { deps, stdout } = parentLinkedVerifyDeps({ pr: { merged_at: null, title: 'Harden the pass wording check', body: 'Refs #7' } });
  const done = `pass: observed the parent-linked PR comment record the reading https://github.com/${REPO}/pull/57#issuecomment-123`;
  assert.equal(await run(['close', '99', '--done', done, '--repo', REPO], deps), EXIT_CODES.INCOMPLETE, stdout.text());
  assert.match(stdout.text(), /PR #57 is not valid closure evidence/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 0);
});

test('close --done: Verify closure refuses a comment on its own issue as evidence', async () => {
  const { deps, stdout } = parentLinkedVerifyDeps();
  const done = `pass: observed the reading on this issue https://github.com/${REPO}/issues/99#issuecomment-1`;
  assert.equal(await run(['close', '99', '--done', done, '--repo', REPO], deps), EXIT_CODES.INCOMPLETE, stdout.text());
  assert.match(stdout.text(), /Verify closure evidence issue pointer is not resolvable/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 0);
});

test('close --done: Verify closure accepts a comment on its parent issue as evidence', async () => {
  const { deps, stdout } = parentLinkedVerifyDeps();
  const done = `pass: observed the reading on the parent issue https://github.com/${REPO}/issues/7#issuecomment-5`;
  assert.equal(await run(['close', '99', '--done', done, '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
});

test('close --done: Verify issues reject an invalid URL pointer', async () => {
  const { deps, stdout } = verifyCloseDeps();
  const code = await run(['close', '99', '--done', 'pass: https://%zz', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Verify closure has no durable evidence pointer/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 0);
});

test('close --done: Verify issues reject an unresolved issue pointer before writing', async () => {
  const { deps, stdout } = verifyCloseDeps();
  const calls = deps.gh.calls;
  const baseGh = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'api') && args[1] === 'repos/' + REPO + '/issues/999') {
      return { status: 1, stdout: '', stderr: 'HTTP 404: Not Found' };
    }
    return baseGh(args, opts);
  };
  const code = await run(['close', '99', '--done', 'pass: scenario passed #999', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Verify closure evidence issue pointer is not resolvable/);
  assert.equal(calls.filter((a) => isCmd(a, 'issue', 'comment')).length, 0);
  assert.equal(calls.filter((a) => isCmd(a, 'issue', 'close')).length, 0);
});

test('close --done: Verify pass results reject pending observations', async () => {
  const { deps, stdout } = verifyCloseDeps();
  const code = await run(['close', '99', '--done', 'pass: pending #999', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Verify closure pass result is not positive/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 0);
});

test('close --done: a Verify pass label cannot substitute for a positive observation', async () => {
  for (const done of ['pass: https://x/check', 'pass: Original case proof delivered https://x/check']) {
    const { deps, stdout } = verifyCloseDeps();
    const code = await run(['close', '99', '--done', done, '--repo', REPO], deps);
    assert.equal(code, EXIT_CODES.INCOMPLETE);
    assert.match(stdout.text(), /Verify closure pass result is not positive/);
    assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'comment')).length, 0);
    assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 0);
  }
});

test('close --done: the Verify audit reads generated result records', async () => {
  for (const done of [
    'pass: observed the placeholder text replaced by the current odds https://x/placeholder',
    'inconclusive: observed placeholder text and could not identify the current odds https://x/placeholder',
  ]) {
    const { deps } = verifyCloseDeps();
    const code = await run(['close', '99', '--done', done, '--repo', REPO], deps);
    assert.equal(code, EXIT_CODES.OK);
    const comment = deps.gh.calls.find((args) => isCmd(args, 'issue', 'comment'));
    const body = comment[comment.indexOf('--body') + 1];
    assert.equal(verifyClosureEvidence([{ body }], 99, REPO, deps.gh).status, 'ok');
  }
});

test('close --done: Verify issues reject negated or embedded result words', async () => {
  const { deps, stdout } = verifyCloseDeps();
  const code = await run(['close', '99', '--done', 'not passed yet https://x/check', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Verify closure has no terminal result/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 0);
});

test('close --done without --success warns when the issue has a Success criteria section', async () => {
  const bodyWithSuccess = '## Success criteria\nThe odds page loads correctly.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n';
  const { deps, stdout } = closeDeps({ issueBody: bodyWithSuccess, comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z' }] });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Success criteria not addressed/);
});

test('close --done --deferred-to suppresses the Success criteria warning', async () => {
  const bodyWithSuccess = '## Success criteria\nThe odds page loads correctly.\n';
  const { deps, stdout } = closeDeps({
    issueBody: bodyWithSuccess,
    comments: [],
    deferredIssue: {
      number: 99,
      state: 'open',
      title: 'Verify: post-deploy success check',
      body: '## What to confirm\nSuccess criteria for #7: odds page loads correctly\n\n## Check when\n2026-10-01\n\n## How to check\nOpen https://example.com/deployed-page and record pass, fail or inconclusive.\n\n## Who checks\nThe release operator.\n',
    },
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--deferred-to', '99', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.doesNotMatch(stdout.text(), /Success criteria not addressed/);
});

test('close --not-planned without --why is a usage error (exit 2)', async () => {
  const { deps, stderr } = makeDeps({ gh: routerGh([]) });
  const code = await run(['close', '7', '--not-planned', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.USAGE_ERROR);
  assert.match(stderr.text(), MSG_SHAPE);
});

test('close --duplicate-of: closes with the duplicate reason', async () => {
  const { deps } = makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, okJson({ state: 'open', title: 'duplicate candidate', labels: [], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/7/timeline` })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/42`, okJson({ state: 'open', title: 'canonical issue', labels: [], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/42/timeline` })],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([])],
      [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://x/duplicate\n', stderr: '' }],
      [(a) => isCmd(a, 'issue', 'close'), (a) => {
        assert.equal(a[a.indexOf('--duplicate-of') + 1], '42');
        return { status: 0, stdout: '', stderr: '' };
      }],
      zeroBacklog,
    ]),
  });
  const code = await run(['close', '7', '--duplicate-of', '42', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
});

test('close --duplicate-of: validates the target before writing a closure marker', async () => {
  const { deps, stdout } = makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, okJson({ state: 'open', title: 'duplicate candidate', labels: [], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/7/timeline` })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/42`, okJson({ state: 'open', title: 'wrong returned issue', labels: [], body: '', number: 41, html_url: `https://github.com/${REPO}/issues/41` })],
    ]),
  });
  const code = await run(['close', '7', '--duplicate-of', '42', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /duplicate target #42 is not a valid issue/);
  assert.equal(deps.gh.calls.some((args) => isCmd(args, 'issue', 'comment') || isCmd(args, 'issue', 'close')), false);
});

test('close: rejects a status-zero issue response with the wrong identity', async () => {
  const { deps, stderr } = makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, okJson({ state: 'open', title: 'wrong issue', labels: [], body: '', number: 8, html_url: `https://github.com/${REPO}/issues/8` })],
    ]),
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stderr.text(), /returned issue identity does not match/);
});

test('close: rejects contradictory canonical issue URLs', async () => {
  const { deps, stderr } = makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, okJson({ state: 'open', title: 'mixed identity', labels: [], body: '', number: 7, html_url: `https://github.com/${REPO}/issues/7`, url: `https://api.github.com/repos/other/widgets/issues/7` })],
    ]),
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stderr.text(), /returned issue identity does not match/);
});

test('close: rejects an issue detail carrying a non-null pull request marker', async () => {
  const { deps, stderr } = makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, okJson({ state: 'open', title: 'mixed issue and pull request', labels: [], body: '', number: 7, html_url: `https://github.com/${REPO}/issues/7`, url: `https://api.github.com/repos/${REPO}/issues/7`, pull_request: { html_url: `https://github.com/${REPO}/pull/7` } })],
    ]),
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stderr.text(), /returned issue identity does not match|malformed/);
});

test('close --done --success: rejects a failed or inconclusive success observation', async () => {
  const { deps, stdout } = closeDeps({ issueBody: '## Acceptance criteria\n- [ ] AC1: fixed\n\n## Success criteria\nThe live page passes.\n', comments: [{ body: 'Log · verified: AC1 ✔ regression passed https://x/1' }] });
  for (const success of ['failed to load #99', 'no page loaded #99', 'failure observed #99', 'blocked by auth https://x/check', 'conditional pass https://x/check', 'passed conditionally https://x/check', 'passed with a caveat https://x/check', 'passed only when auth was bypassed https://x/check', 'passed as long as auth was bypassed https://x/check', 'pass dependent on auth bypass https://x/check', 'production page passes when authenticated https://x/check', 'unverified production pass #99', 'unconfirmed production pass #99', 'unchecked production pass #99', 'pass is impossible #99', "didn't pass #99", "won't pass #99", "couldn't pass #99", "don't pass #99", "hasn't passed #99", "haven't passed #99", 'if the production page passes https://x/check', 'the production page should pass https://x/check', 'the production page will pass https://x/check', 'the production page could pass https://x/check', 'maybe the production page passes https://x/check']) {
    const code = await run(['close', '7', '--done', 'shipped the fix', '--success', success, '--repo', REPO], deps);
    assert.equal(code, EXIT_CODES.INCOMPLETE, success);
  }
  assert.match(stdout.text(), /not a positive result/);
});

test('close --done: epic requires a concrete Success criteria section', async () => {
  const { deps, stdout } = closeDeps({ issueBody: '## Acceptance criteria\n- [ ] AC1: fixed\n', issueTitle: 'Initiative', issueLabels: [{ name: 'type:epic' }], comments: [] });
  const code = await run(['close', '7', '--done', 'all child work landed', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /no concrete Success criteria/);
});

test('close: refuses to reuse verification from before an issue reopen', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1\nLog · verified: AC2 ✔ regression passed https://x/2', created_at: '2026-09-20T12:00:00Z' }],
    timelineResult: rawArrayPages([[], [{ event: 'reopened', created_at: '2026-09-24T12:00:00Z' }]]),
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /AC1 has no verified evidence linked/);
});

test('close: does not reconcile a closure marker from before the latest reopen', async () => {
  const closureKey = createHash('sha256').update(`${REPO}\0${7}\0done:shipped the fix\0success:\0deferred:`).digest('hex').slice(0, 16);
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    issueState: 'closed',
    comments: [{ body: `Done: shipped the fix\nEvidence: prior proof https://x/1\nClosure key: ${closureKey}`, created_at: '2026-09-20T12:00:00Z' }],
    events: [{ event: 'reopened', created_at: '2026-09-24T12:00:00Z' }],
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /issue is not open/);
});

test('close: rejects an issue detail with an unknown state', async () => {
  const { deps, stderr } = makeDeps({
    gh: routerGh([[
      (a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`,
      okJson({ state: 'unknown', title: 'malformed state', labels: [], body: '', number: 7, html_url: `https://github.com/${REPO}/issues/7`, url: `https://api.github.com/repos/${REPO}/issues/7` }),
    ]]),
  });
  assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stderr.text(), /issue lookup returned incomplete data/);
});

test('close: reports a dedicated reconcile result after a partial write', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1\nLog · verified: AC2 ✔ regression passed https://x/2' }],
    closeResult: { status: 1, stdout: '', stderr: 'temporary failure' },
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.MUTATION_RECONCILE_REQUIRED);
  assert.match(stdout.text(), /partially applied; do not retry/);
});

test('close: reconciles done and not-planned closures after the final close applies ambiguously', async () => {
  for (const mode of ['done', 'not-planned']) {
    const comments = mode === 'done'
      ? [
        { body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z', html_url: 'https://x/1' },
        { body: 'Log · verified: AC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z', html_url: 'https://x/2' },
      ]
      : [];
    let currentBody = CLOSE_BODY;
    let closeAttempts = 0;
    const { deps } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === 'repos/' + REPO + '/issues/7', () => okJson({
        state: closeAttempts === 0 ? 'open' : 'closed',
        title: 'Bug: test issue',
        labels: [{ name: 'type:bug' }],
        body: currentBody,
        closed_at: '2026-09-25T12:02:00Z',
        events_url: 'https://api.github.com/repos/' + REPO + '/issues/7/timeline',
      })],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
      [(a) => isCmd(a, 'issue', 'edit'), (a) => {
        currentBody = fs.readFileSync(a[a.indexOf('--body-file') + 1], 'utf8');
        return { status: 0, stdout: '', stderr: '' };
      }],
      [(a) => isCmd(a, 'issue', 'comment'), (a) => {
        comments.push({ body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:01:00Z' });
        return { status: 0, stdout: 'https://x/closure\n', stderr: '' };
      }],
      [(a) => isCmd(a, 'issue', 'close'), () => {
        closeAttempts++;
        return closeAttempts === 1
          ? { status: 1, stdout: '', stderr: 'connection reset' }
          : { status: 0, stdout: '', stderr: '' };
      }],
      zeroBacklog,
    ]) });
    const args = mode === 'done'
      ? ['close', '7', '--done', 'shipped the fix', '--repo', REPO]
      : ['close', '7', '--not-planned', '--why', 'superseded', '--repo', REPO];
    assert.equal(await run(args, deps), EXIT_CODES.MUTATION_RECONCILE_REQUIRED);
    assert.equal(await run(args, deps), EXIT_CODES.OK);
  }
});

test('close: reconciliation rejects typed issues whose acceptance criteria disappeared', async () => {
  for (const kind of ['bug', 'change', 'task']) {
    const comments = [
      { body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z', html_url: 'https://x/1' },
      { body: 'Log · verified: AC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z', html_url: 'https://x/2' },
    ];
    let currentBody = CLOSE_BODY;
    let closeAttempts = 0;
    const { deps, stdout } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === 'repos/' + REPO + '/issues/7', () => {
        const open = closeAttempts === 0;
        return okJson({
          state: open ? 'open' : 'closed', title: 'Track outcome', labels: [{ name: 'type:' + kind }],
          body: open ? currentBody : '## Objective\nThe original acceptance contract was removed.\n',
          closed_at: '2026-09-25T12:02:00Z',
          events_url: 'https://api.github.com/repos/' + REPO + '/issues/7/timeline',
        });
      }],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
      [(a) => isCmd(a, 'issue', 'edit'), (a) => {
        currentBody = fs.readFileSync(a[a.indexOf('--body-file') + 1], 'utf8');
        return { status: 0, stdout: '', stderr: '' };
      }],
      [(a) => isCmd(a, 'issue', 'comment'), (a) => {
        comments.push({ body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:01:00Z' });
        return { status: 0, stdout: 'https://x/closure\n', stderr: '' };
      }],
      [(a) => isCmd(a, 'issue', 'close'), () => { closeAttempts++; return { status: 1, stdout: '', stderr: 'connection reset' }; }],
      zeroBacklog,
    ]) });
    const args = ['close', '7', '--done', 'shipped the fix', '--repo', REPO];
    assert.equal(await run(args, deps), EXIT_CODES.MUTATION_RECONCILE_REQUIRED);
    const writes = deps.gh.calls.filter((a) => isCmd(a, 'issue', 'comment') || isCmd(a, 'issue', 'close')).length;
    assert.equal(await run(args, deps), EXIT_CODES.INCOMPLETE, kind);
    assert.match(stdout.text(), /no parseable acceptance criteria/);
    assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'comment') || isCmd(a, 'issue', 'close')).length, writes);
  }
});

test('close: retry after a partial write does not duplicate the closure comment', async () => {
  const comments = [
    { body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z', html_url: 'https://x/1' },
    { body: 'Log · verified: AC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z', html_url: 'https://x/2' },
  ];
  let currentBody = CLOSE_BODY;
  let closeAttempts = 0;
  const { deps } = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, () => okJson({
      state: 'open', title: 'Bug: test issue', labels: [{ name: 'type:bug' }], body: currentBody,
      events_url: `https://api.github.com/repos/${REPO}/issues/7/timeline`,
    })],
    [(a) => isCmd(a, 'issue', 'edit'), (a) => {
      currentBody = fs.readFileSync(a[a.indexOf('--body-file') + 1], 'utf8');
      return { status: 0, stdout: '', stderr: '' };
    }],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      comments.push({ body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:01:00Z', html_url: 'https://x/closure' });
      return { status: 0, stdout: 'https://x/closure\n', stderr: '' };
    }],
    [(a) => isCmd(a, 'issue', 'close'), () => {
      closeAttempts++;
      return closeAttempts === 1
        ? { status: 1, stdout: '', stderr: 'temporary failure' }
        : { status: 0, stdout: '', stderr: '' };
    }],
    zeroBacklog,
  ]) });

  assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps), EXIT_CODES.MUTATION_RECONCILE_REQUIRED);
  assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(comments.filter((comment) => comment.body.startsWith('Done: shipped the fix\nEvidence:')).length, 1);
  assert.equal(deps.gh.calls.filter((args) => isCmd(args, 'issue', 'comment')).length, 1);
  assert.equal(deps.gh.calls.filter((args) => isCmd(args, 'issue', 'edit')).length, 1);
});

test('close: forged evidence does not reconcile an already-closed issue', async () => {
  const { deps, stdout } = closeDeps({
    issueState: 'closed',
    issueBody: CLOSE_BODY,
    comments: [{
      body: 'Done: shipped the fix\nEvidence: forged assertion\nClosure key: a50d317e911624b7',
      created_at: '2026-09-25T12:00:00Z',
      html_url: `https://github.com/${REPO}/issues/7#issuecomment-9`,
    }],
  });
  assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /refusing to append closure evidence/);
});

test('close: deferred none-recorded reconciliation validates the Verify target', async () => {
  const { deps, stdout } = closeDeps({
    issueState: 'closed',
    issueBody: `${CLOSE_BODY}\n## Success criteria\nThe production page passes.\n`,
    deferredIssue: {
      number: 99,
      state: 'open',
      title: 'Verify: generic transfer',
      body: '## What to confirm\nCheck the thing.\n\n## Check when\n2026-10-01\n\n## How to check\nOpen https://example.com and record pass, fail or inconclusive.\n',
      parent: { number: 7, html_url: `https://github.com/${REPO}/issues/7`, url: `https://api.github.com/repos/${REPO}/issues/7` },
    },
    comments: [{ body: 'Done: shipped\nEvidence: none recorded\nClosure key: caab6fd6285cbfba\nVerification deferred to #99', created_at: '2026-09-25T11:00:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-9` }],
  });
  assert.equal(await run(['close', '7', '--done', 'shipped', '--deferred-to', '99', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /not a valid transfer target/);
});

test('close: a post-close closure comment cannot reconcile an already-closed issue', async () => {
  const { deps, stdout } = closeDeps({
    issueState: 'closed',
    issueBody: CLOSE_BODY,
    comments: [{ body: 'Done: shipped the fix\nEvidence: release proof https://example.com/release\nClosure key: a50d317e911624b7', created_at: '2026-09-25T12:01:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-9` }],
  });
  assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /refusing to append closure evidence/);
});

test('close: a newer different closure mode cannot satisfy an older retry', async () => {
  const { deps, stdout } = closeDeps({
    issueState: 'closed',
    issueBody: CLOSE_BODY,
    comments: [
      { body: 'Done: shipped the fix\nEvidence: release proof https://example.com/release\nClosure key: a50d317e911624b7', created_at: '2026-09-25T11:00:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-8` },
      { body: 'Closed as not planned: superseded\nClosure key: 40a88811bac72b1d', created_at: '2026-09-25T11:30:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-9` },
    ],
  });
  assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /refusing to append closure evidence/);
});

test('close: changed success evidence is not treated as the same closure retry', async () => {
  const { deps } = closeDeps({
    issueBody: '## Acceptance criteria\n- [ ] AC1: fixed\n\n## Success criteria\nThe live page passes.\n',
    comments: [{ body: 'Log · verified: AC1 ✔ regression passed https://x/1' }],
  });
  const commentCalls = [];
  const baseGh = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'issue', 'comment')) commentCalls.push(args[args.indexOf('--body') + 1]);
    return baseGh(args, opts);
  };
  assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--success', 'observed prod A #99', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--success', 'observed prod B #99', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(commentCalls.length, 2);
});

test('close --duplicate-of: retry reconciles an ambiguous close marker without duplicating it', async () => {
  const comments = [];
  let issueReads = 0;
  let closeAttempts = 0;
  const { deps } = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === 'repos/' + REPO + '/issues/7', () => okJson({
      state: issueReads++ === 0 ? 'open' : 'closed',
      title: 'duplicate candidate',
      labels: [],
      body: '',
      closed_at: '2026-09-25T12:02:00Z',
      events_url: 'https://api.github.com/repos/' + REPO + '/issues/7/timeline',
    })],
    [(a) => isCmd(a, 'api') && a[1] === 'repos/' + REPO + '/issues/42', okJson({ state: 'open', title: 'canonical issue', labels: [], body: '', events_url: 'https://api.github.com/repos/' + REPO + '/issues/42/timeline' })],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      comments.push({ body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:00:00Z' });
      return { status: 0, stdout: 'https://x/duplicate\\n', stderr: '' };
    }],
    [(a) => isCmd(a, 'issue', 'close'), () => {
      closeAttempts++;
      return closeAttempts === 1
        ? { status: 1, stdout: '', stderr: 'connection reset' }
        : { status: 0, stdout: '', stderr: '' };
    }],
    zeroBacklog,
  ]) });
  assert.equal(await run(['close', '7', '--duplicate-of', '42', '--repo', REPO], deps), EXIT_CODES.MUTATION_RECONCILE_REQUIRED);
  assert.equal(await run(['close', '7', '--duplicate-of', '42', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(comments.length, 1);
});

test('close --not-planned: retry after a partial write does not duplicate the reason comment', async () => {
  const comments = [];
  let closeAttempts = 0;
  const { deps } = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, okJson({
      state: 'open', title: 'Bug: test issue', labels: [{ name: 'type:bug' }], body: CLOSE_BODY,
      events_url: `https://api.github.com/repos/${REPO}/issues/7/timeline`,
    })],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      comments.push({ body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:01:00Z', html_url: 'https://x/closure' });
      return { status: 0, stdout: 'https://x/closure\n', stderr: '' };
    }],
    [(a) => isCmd(a, 'issue', 'close'), () => {
      closeAttempts++;
      return closeAttempts === 1
        ? { status: 1, stdout: '', stderr: 'temporary failure' }
        : { status: 0, stdout: '', stderr: '' };
    }],
    zeroBacklog,
  ]) });

  assert.equal(await run(['close', '7', '--not-planned', '--why', 'superseded', '--repo', REPO], deps), EXIT_CODES.MUTATION_RECONCILE_REQUIRED);
  assert.equal(await run(['close', '7', '--not-planned', '--why', 'superseded', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(comments.filter((comment) => comment.body.startsWith('Closed as not planned: superseded')).length, 1);
  assert.equal(deps.gh.calls.filter((args) => isCmd(args, 'issue', 'comment')).length, 1);
});

test('close: supports --done @file and --done with --text-file', async () => {
  const textFilePath = join(SUITE_TMP_DIR, 'done-summary.md');
  fs.writeFileSync(textFilePath, 'AC1 ✔ completed successfully with evidence');
  const { deps, stdout } = closeDeps({
    issueBody: '## Acceptance criteria\n- [ ] AC1: fix bug\n',
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed at https://example.com/proof' }],
  });
  const code = await run(['close', '7', '--done', `@${textFilePath}`, '--dry-run', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /AC1 ✔ completed successfully with evidence/);
});

test('answer: records the owner words, fills Answer, drops needs:owner and closes', async () => {
  const { deps } = answerDeps();
  const code = await run(['answer', '7', '--said', '2 B\nthe rest later', '--read-as', 'option B', '--from', 'Claude chat', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  const comment = deps.gh.calls.find((a) => isCmd(a, 'issue', 'comment') && /Owner answer/.test(a[a.indexOf('--body') + 1]));
  assert.match(comment[comment.indexOf('--body') + 1], /said in Claude chat[\s\S]*> 2 B\n> the rest later\n\nRead as: option B/);
  const edit = deps.gh.calls.find((a) => isCmd(a, 'issue', 'edit'));
  assert.equal(edit[edit.indexOf('--remove-label') + 1], 'needs:owner');
  const issue = JSON.parse(deps.gh(['api', `repos/${REPO}/issues/7`]).stdout);
  assert.match(issue.body, new RegExp(`^Answer: https://github\\.com/${REPO}/issues/7#issuecomment-500 — option B \\(recorded 2026-09-25\\)$`, 'm'));
  assert.doesNotMatch(issue.body, /filled when decided/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 1);
});

test('answer: scoped unrelated PR stays in Answer and saved-pointer recovery closes without reposting', async () => {
  const readAs = 'The authorization covers the scoped deliverable in merged PR #12217 (https://github.com/other/project/pull/12217).';
  const { deps } = answerDeps({ closeResults: [{ status: 1, stdout: '', stderr: 'simulated close failure' }] });
  const first = await run(['answer', '7', '--said', 'Proceed with the scoped work.', '--read-as', readAs, '--repo', REPO], deps);
  assert.equal(first, EXIT_CODES.MUTATION_RECONCILE_REQUIRED);
  const answerUrl = `https://github.com/${REPO}/issues/7#issuecomment-500`;
  let issue = JSON.parse(deps.gh(['api', `repos/${REPO}/issues/7`]).stdout);
  assert.ok(issue.body.includes(`Answer: ${answerUrl} — ${readAs}`));

  const recovered = await run(['answer', '7', '--source', answerUrl, '--read-as', readAs, '--repo', REPO], deps);
  assert.equal(recovered, EXIT_CODES.OK);
  issue = JSON.parse(deps.gh(['api', `repos/${REPO}/issues/7`]).stdout);
  assert.equal(issue.state, 'closed');
  assert.ok(issue.body.includes(`Answer: ${answerUrl} — ${readAs}`));
  const ownerComments = deps.gh.calls.filter((a) => isCmd(a, 'issue', 'comment') && a[a.indexOf('--body') + 1].startsWith('Owner answer, said in '));
  assert.equal(ownerComments.length, 1);
  assert.match(ownerComments[0][ownerComments[0].indexOf('--body') + 1], /> Proceed with the scoped work\./);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 2);
  assert.equal(deps.gh.calls.filter((a) => a[0] === 'api' && /\/pulls\//.test(a[1])).length, 0);
});

test('answer: refuses an issue that is not an open Decide issue, with no writes', async () => {
  for (const options of [{ title: 'Bug: not a decision' }, { state: 'closed' }]) {
    const { deps } = answerDeps(options);
    assert.equal(await run(['answer', '7', '--said', 'yes', '--read-as', 'yes', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
    assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue')).length, 0);
  }
});

test('answer: needs the owner words or their comment, and a reading', async () => {
  const { deps } = answerDeps();
  assert.equal(await run(['answer', '7', '--said', 'yes', '--repo', REPO], deps), EXIT_CODES.USAGE_ERROR);
  assert.equal(await run(['answer', '7', '--read-as', 'yes', '--repo', REPO], deps), EXIT_CODES.USAGE_ERROR);
  assert.equal(await run(['answer', '7', '--read-as', 'yes', '--source', `https://github.com/${REPO}/issues/8#issuecomment-1`, '--repo', REPO], deps), EXIT_CODES.USAGE_ERROR);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue')).length, 0);
});

test('close --done: changed and dropped AC decisions are separate from verified evidence', async (t) => {
  for (const disposition of ['changed', 'dropped']) {
    await t.test(disposition, async () => {
      const decision = disposition === 'changed'
        ? 'owner revised the criterion to require a configurable threshold'
        : 'owner decided this criterion is no longer required';
      const answer = 'owner decision recorded in #99';
      const issueBody = `Answer: ${answer}\n\n## Acceptance decisions\n- AC2: ${disposition} — ${decision}.\n\n${CLOSE_BODY}`;
      const { deps } = closeDeps({
        issueBody,
        comments: [{ body: 'Log · verified: AC1 ✔ regression passed https://x/1', created_at: '2026-09-25T12:00:00Z' }],
      });
      assert.equal(await run(['close', '7', '--done', 'closed with owner disposition', '--repo', REPO], deps), EXIT_CODES.OK);
      const closing = deps.gh.calls.find((a) => isCmd(a, 'issue', 'comment'));
      const body = closing[closing.indexOf('--body') + 1];
      assert.match(body, /\nEvidence: https:\/\/x\/c\/1\n/);
      assert.ok(body.includes(`Disposition: AC2 ${disposition} — ${decision}.; Answer: ${answer}`));
      assert.doesNotMatch(body.match(/^Evidence:.*$/m)?.[0] || '', /owner decision/);
      assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 1);
    });
  }
});

test('close --done: a disposition does not excuse an untouched unproved AC', async () => {
  const issueBody = `Answer: owner decision recorded in #99\n\n## Acceptance decisions\n- AC2: dropped — owner decided this criterion is no longer required.\n\n${CLOSE_BODY}`;
  const { deps, stdout } = closeDeps({ issueBody, comments: [] });
  assert.equal(await run(['close', '7', '--done', 'closed with owner disposition', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /AC1 has no verified evidence linked/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'comment') || isCmd(a, 'issue', 'close')).length, 0);
});

test('close --done: an acceptance disposition requires a resolvable Answer pointer', async () => {
  const issueBody = `Answer: owner decision in #12345\n\n## Acceptance decisions\n- AC2: dropped — owner decided this criterion is no longer required.\n\n${CLOSE_BODY}`;
  const { deps, stdout } = closeDeps({
    issueBody,
    comments: [{ body: 'Log · verified: AC1 ✔ regression passed https://x/1', created_at: '2026-09-25T12:00:00Z' }],
  });
  const base = deps.gh;
  deps.gh = (args, options) => (args[1] === `repos/${REPO}/issues/12345` ? { status: 1, stdout: '', stderr: 'HTTP 404' } : base(args, options));
  deps.gh.calls = base.calls;
  assert.equal(await run(['close', '7', '--done', 'closed with owner disposition', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Answer pointer is not resolvable/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'comment') || isCmd(a, 'issue', 'close')).length, 0);
});

test('close --done: the editorial backlog title reference survives its unrelated title negation', async (t) => {
  for (const body of ['', 'Refs #11557']) await t.test(body || 'title reference only', async () => {
    const { deps, stdout } = closeDeps({
      issueNumber: 11557,
      issueBody: CLOSE_BODY,
      comments: [{ body: `Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1\nAC2 ✔ regression passed https://github.com/${REPO}/pull/12`, created_at: '2026-09-25T12:00:00Z' }],
    });
    const baseGh = deps.gh;
    deps.gh = (args, opts) => {
      if (isCmd(args, 'api') && args[1] === `repos/${REPO}/pulls/12`) {
        return okPrJson(12, {
          title: 'Sync editorial-backlog issues from lane-receipt-sweep, not GitHub Actions (Refs #11557)',
          body,
          merged_at: '2026-09-25T11:00:00Z',
        });
      }
      return baseGh(args, opts);
    };
    assert.equal(await run(['close', '11557', '--done', 'shipped the fix', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  });
});

test('close --done: explicit negative PR references still fail even with a positive reference elsewhere', async (t) => {
  for (const body of ['Not #7', 'Does not address #7', 'Unrelated to #7', 'Not Refs #7', 'Not (Refs #7)', 'Never (Refs #7)', 'Unrelated to (Refs #7)', 'Does not refer to #7', 'not referencing #7 (Refs #7)', 'Not referencing this issue (Refs #7)', 'Not related to this issue (Refs #7)']) await t.test(body, async () => {
    const { deps, stdout } = closeDeps({
      issueBody: CLOSE_BODY,
      comments: [{ body: `Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1\nAC2 ✔ regression passed https://github.com/${REPO}/pull/12`, created_at: '2026-09-25T12:00:00Z' }],
    });
    const baseGh = deps.gh;
    deps.gh = (args, opts) => {
      if (isCmd(args, 'api') && args[1] === `repos/${REPO}/pulls/12`) {
        return okPrJson(12, { title: 'Deliver the fix', body: `${body}\nRefs #7`, merged_at: '2026-09-25T11:00:00Z' });
      }
      return baseGh(args, opts);
    };
    assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE, stdout.text());
    assert.equal(baseGh.calls.filter((a) => isCmd(a, 'issue', 'comment') || isCmd(a, 'issue', 'close')).length, 0);
  });
});

test('close --done --success: typed PR number pointers use merged PR validation, not issue lookup', async (t) => {
  for (const pointer of ['PR #12217', 'pull request #12217']) await t.test(pointer, async () => {
    const { deps, stdout } = closeDeps({
      issueBody: '## Success criteria\nThe odds page loads correctly.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
      comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1', created_at: '2026-09-25T12:00:00Z' }],
    });
    const baseGh = deps.gh;
    let sawPullLookup = false;
    deps.gh = (args, opts) => {
      if (isCmd(args, 'api') && args[1] === `repos/${REPO}/pulls/12217`) {
        sawPullLookup = true;
        return okPrJson(12217, { title: 'Deliver the fix', body: 'Refs #7', merged_at: '2026-09-25T11:00:00Z' });
      }
      if (isCmd(args, 'api') && args[1] === `repos/${REPO}/issues/12217`) {
        return okJson({ number: 12217, state: 'closed', title: 'Issue 12217', body: '', labels: [] });
      }
      return baseGh(args, opts);
    };
    assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--success', `observed production check passed in ${pointer}`, '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
    assert.equal(sawPullLookup, true);
    assert.equal(baseGh.calls.some((a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/12217`), false);
  });
});

test('close --done --success: a bare issue reference is retained beside a typed PR reference with the same number', async () => {
  const { deps } = closeDeps({
    issueBody: '## Success criteria\nThe odds page loads correctly.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1', created_at: '2026-09-25T12:00:00Z' }],
  });
  const baseGh = deps.gh;
  let sawIssueLookup = false;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'api') && args[1] === `repos/${REPO}/issues/12217`) {
      sawIssueLookup = true;
      return { status: 1, stdout: '', stderr: 'Not Found' };
    }
    if (isCmd(args, 'api') && args[1] === `repos/${REPO}/pulls/12217`) {
      return okPrJson(12217, { title: 'Deliver the fix', body: 'Refs #7', merged_at: '2026-09-25T11:00:00Z' });
    }
    return baseGh(args, opts);
  };
  assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--success', 'observed PR #12217 and issue #12217', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.equal(sawIssueLookup, true);
  assert.equal(baseGh.calls.filter((a) => isCmd(a, 'issue', 'comment') || isCmd(a, 'issue', 'close')).length, 0);
});

test('close --done --success: unqualified #N remains an issue pointer', async () => {
  const { deps } = closeDeps({
    issueBody: '## Success criteria\nThe odds page loads correctly.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1', created_at: '2026-09-25T12:00:00Z' }],
  });
  const baseGh = deps.gh;
  let sawIssueLookup = false;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'api') && args[1] === 'repos/' + REPO + '/issues/12217') {
      sawIssueLookup = true;
      return okJson({ number: 12217, state: 'closed', title: 'Issue 12217', body: '', labels: [] });
    }
    return baseGh(args, opts);
  };
  assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--success', 'observed check passed in #12217', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(sawIssueLookup, true);
  assert.equal(baseGh.calls.some((a) => isCmd(a, 'api') && a[1] === 'repos/' + REPO + '/pulls/12217'), false);
});

test('close --done --success: typed PR pointers still require merged PRs that reference this issue', async (t) => {
  for (const [mergedAt, body] of [[null, 'Refs #7'], ['2026-09-25T11:00:00Z', 'Refs #8']]) await t.test((mergedAt || 'unmerged') + ' ' + body, async () => {
    const { deps } = closeDeps({
      issueBody: '## Success criteria\nThe odds page loads correctly.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
      comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1', created_at: '2026-09-25T12:00:00Z' }],
    });
    const baseGh = deps.gh;
    deps.gh = (args, opts) => isCmd(args, 'api') && args[1] === 'repos/' + REPO + '/pulls/12217'
      ? okPrJson(12217, { title: 'Deliver the fix', body, merged_at: mergedAt })
      : baseGh(args, opts);
    assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--success', 'observed production check passed in PR #12217', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
    assert.equal(baseGh.calls.filter((a) => isCmd(a, 'issue', 'comment') || isCmd(a, 'issue', 'close')).length, 0);
  });
});

test('close --done --success: accepts zero or no errors as a positive observed outcome', async (t) => {
  for (const phrase of ['zero errors', 'no errors', 'without errors']) await t.test(phrase, async () => {
    const { deps, stdout } = closeDeps({
      issueBody: '## Success criteria\nThe odds page loads correctly.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
      comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1', created_at: '2026-09-25T12:00:00Z' }],
    });
    const success = `observed the production check complete with ${phrase} https://example.com/proof`;
    const code = await run(['close', '7', '--done', 'shipped the fix', '--success', success, '--repo', REPO], deps);
    assert.equal(code, EXIT_CODES.OK, stdout.text());
  });
});

test('close --done --success: zero tests and missing proof remain non-passing', async (t) => {
  for (const phrase of ['observed zero tests passed https://example.com/proof', 'observed the check passed without required proof https://example.com/proof']) await t.test(phrase, async () => {
    const { deps } = closeDeps({
      issueBody: '## Success criteria\nThe odds page loads correctly.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
      comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1', created_at: '2026-09-25T12:00:00Z' }],
    });
    assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--success', phrase, '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
    assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'comment') || isCmd(a, 'issue', 'close')).length, 0);
  });
});

test('answer: treats any <...> placeholder without a URL as unfilled, while protecting real recorded answers', async () => {
  for (const placeholder of ['<pending owner decision>', '<pending review>', '<filled when decided>']) {
    const { deps } = answerDeps({ body: `## Decision\nPick one.\n\nAnswer: ${placeholder}\n` });
    const code = await run(['answer', '7', '--said', 'Option A', '--read-as', 'Option A', '--repo', REPO], deps);
    assert.equal(code, EXIT_CODES.OK, `expected ${placeholder} to be treated as unfilled`);
    const issue = JSON.parse(deps.gh(['api', `repos/${REPO}/issues/7`]).stdout);
    assert.ok(!issue.body.includes(placeholder), `expected ${placeholder} to be replaced`);
  }

  const realBody = `## Decision\nPick one.\n\nAnswer: https://github.com/${REPO}/issues/7#issuecomment-500 — Keep <legacy> support (recorded 2026-09-25)\n`;
  const protectedCtx = answerDeps({ body: realBody });
  assert.equal(await run(['answer', '7', '--said', 'Option B', '--read-as', 'Option B', '--repo', REPO], protectedCtx.deps), EXIT_CODES.INCOMPLETE);
  assert.match(protectedCtx.stdout.text(), /already has a recorded Answer/);
});

test('close --done: passing ✔ evidence lines describing fail-open / fails open do not warn as unfinished', async () => {
  for (const line of [
    'Log · verified: AC1 ✔ verified fail-open fallback behavior at https://example.com/run/1',
    'Log · verified: AC1 ✔ confirmed service fails open on timeout https://example.com/run/2',
  ]) {
    const { deps, stdout } = closeDeps({
      issueBody: '## Acceptance criteria\n- [ ] AC1: fallback\n',
      comments: [{ body: line, created_at: '2026-09-25T12:00:00Z' }],
    });
    assert.equal(await run(['close', '7', '--done', 'shipped', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
    assert.doesNotMatch(stdout.text(), /evidence wording reads as unfinished/, `unexpected warning for: ${line}`);
  }
});


test('close --done: ticks verified ACs, preserves formatting/fences, and leaves deferred/disposed ACs unticked', async () => {
  // 1. Ticks verified ACs, preserves CRLF, indentation, prose, and fenced code blocks
  const crlfBody = [
    '## Objective',
    'Fix something.',
    '',
    '## Acceptance criteria',
    '  - [ ] AC1: first criterion',
    '- [ ] AC2: second criterion',
    '',
    'Notes below checklist:',
    '- [ ] AC1: example inside prose should stay unticked',
    '\`\`\`md',
    '- [ ] AC2: example inside fence should stay unticked',
    '\`\`\`',
    '',
  ].join('\r\n');
  let editedBody = null;
  const { deps, stdout } = (() => {
    const ctx = closeDeps({
      issueBody: crlfBody,
      comments: [
        { body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z' },
        { body: 'Log · verified: AC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z' },
      ],
    });
    const origGh = ctx.deps.gh;
    ctx.deps.gh = (args) => {
      if (isCmd(args, 'issue', 'edit')) {
        editedBody = ctx.deps.fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8');
      }
      return origGh(args);
    };
    return ctx;
  })();
  assert.equal(await run(['close', '7', '--done', 'shipped', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  assert.ok(editedBody, 'expected issue edit to be called');
  assert.ok(editedBody.includes('\r\n'), 'expected CRLF preserved');
  assert.match(editedBody, /^  - \[x\] AC1: first criterion\r\n/m);
  assert.match(editedBody, /^- \[x\] AC2: second criterion\r\n/m);
  assert.match(editedBody, /^- \[ \] AC1: example inside prose/m);
  assert.match(editedBody, /^- \[ \] AC2: example inside fence/m);

  // 2. --deferred-to leaves deferred AC unticked while ticking verified AC
  let deferredEdited = null;
  const deferredCtx = closeDeps({
    issueBody: '## Acceptance criteria\n- [ ] AC1: verified now\n- [ ] AC2: deferred check\n',
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z' }],
  });
  const origDeferredGh = deferredCtx.deps.gh;
  deferredCtx.deps.gh = (args) => {
    if (isCmd(args, 'issue', 'edit')) {
      deferredEdited = deferredCtx.deps.fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8');
    }
    return origDeferredGh(args);
  };
  assert.equal(await run(['close', '7', '--done', 'shipped', '--deferred-to', '99', '--repo', REPO], deferredCtx.deps), EXIT_CODES.OK, deferredCtx.stdout.text());
  assert.match(deferredEdited, /^- \[x\] AC1: verified now/m);
  assert.match(deferredEdited, /^- \[ \] AC2: deferred check/m);

  // 3. Disposition: dropped AC stays unticked
  let disposedEdited = null;
  const disposedCtx = closeDeps({
    issueBody: `Answer: https://github.com/${REPO}/issues/7#issuecomment-500\n\n## Acceptance decisions\n- AC2: dropped — owner agreed to skip.\n\n## Acceptance criteria\n- [ ] AC1: verified now\n- [ ] AC2: dropped by owner\n`,
    comments: [
      ownerDecisionComment(7, 500),
      { body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z' },
    ],
  });
  const origDisposedGh = disposedCtx.deps.gh;
  disposedCtx.deps.gh = (args) => {
    if (isCmd(args, 'issue', 'edit')) {
      disposedEdited = disposedCtx.deps.fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8');
    }
    return origDisposedGh(args);
  };
  assert.equal(await run(['close', '7', '--done', 'shipped', '--repo', REPO], disposedCtx.deps), EXIT_CODES.OK, disposedCtx.stdout.text());
  assert.match(disposedEdited, /^- \[x\] AC1: verified now/m);
  assert.match(disposedEdited, /^- \[ \] AC2: dropped by owner/m);

  // 4. Already ticked [x] skips issue edit
  const alreadyCtx = closeDeps({
    issueBody: '## Acceptance criteria\n- [x] AC1: already done\n',
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z' }],
  });
  assert.equal(await run(['close', '7', '--done', 'shipped', '--repo', REPO], alreadyCtx.deps), EXIT_CODES.OK);
  assert.equal(alreadyCtx.deps.gh.calls.filter((a) => isCmd(a, 'issue', 'edit')).length, 0);
});

test('close --done --dry-run: previews issue edit without writing files or mutating GitHub', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: '## Acceptance criteria\n- [ ] AC1: works\n',
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z' }],
  });
  let writes = 0;
  const origWrite = deps.fs.writeFileSync;
  deps.fs = { ...deps.fs, writeFileSync: (...args) => { writes++; return origWrite(...args); } };
  assert.equal(await run(['close', '7', '--done', 'shipped', '--dry-run', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(writes, 0, 'dry-run must not write temp files');
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'edit') || isCmd(a, 'issue', 'comment') || isCmd(a, 'issue', 'close')).length, 0);
  const out = stdout.text();
  const editIdx = out.indexOf('gh issue edit 7');
  const commentIdx = out.indexOf('gh issue comment 7');
  const closeIdx = out.indexOf('gh issue close 7');
  assert.ok(editIdx >= 0 && commentIdx > editIdx && closeIdx > commentIdx, 'expected edit -> comment -> close in dry-run output');
});

test('close --done: pre-edit re-read preserves safe concurrent edits and rejects new unverified ACs or unchecked tasks', async () => {
  // 1. Safe concurrent edit in Context is preserved
  let readCount = 0;
  let editedBody = null;
  const safeBody1 = '## Context\nOriginal.\n\n## Acceptance criteria\n- [ ] AC1: works\n';
  const safeBody2 = '## Context\nOriginal.\nAdded concurrently.\n\n## Acceptance criteria\n- [ ] AC1: works\n';
  const { deps: safeDeps } = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, () => okJson({
      number: 7, state: 'open', title: 'Bug: test', labels: [], body: readCount++ === 0 ? safeBody1 : safeBody2,
      events_url: `https://api.github.com/repos/${REPO}/issues/7/events`,
    })],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([
      { body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z', html_url: 'https://x/1' },
    ])],
    [(a) => isCmd(a, 'issue', 'edit'), (a) => {
      editedBody = safeDeps.fs.readFileSync(a[a.indexOf('--body-file') + 1], 'utf8');
      return { status: 0, stdout: '', stderr: '' };
    }],
    [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://x/c\n', stderr: '' }],
    [(a) => isCmd(a, 'issue', 'close'), { status: 0, stdout: '', stderr: '' }],
    zeroBacklog,
  ]) });
  assert.equal(await run(['close', '7', '--done', 'shipped', '--repo', REPO], safeDeps), EXIT_CODES.OK);
  assert.match(editedBody, /Added concurrently\./);
  assert.match(editedBody, /^- \[x\] AC1: works/m);

  // 2. Concurrent new unverified AC or unticked checklist item refuses closure before any write
  for (const unsafeBody2 of [
    '## Acceptance criteria\n- [ ] AC1: works\n- [ ] AC2: added concurrently\n',
    '## Tasks\n- [ ] Added concurrently\n\n## Acceptance criteria\n- [ ] AC1: works\n',
  ]) {
    let reads = 0;
    const { deps: unsafeDeps } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, () => okJson({
        number: 7, state: 'open', title: 'Bug: test', labels: [], body: reads++ === 0 ? safeBody1 : unsafeBody2,
        events_url: `https://api.github.com/repos/${REPO}/issues/7/events`,
      })],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([
        { body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z', html_url: 'https://x/1' },
      ])],
      zeroBacklog,
    ]) });
    assert.equal(await run(['close', '7', '--done', 'shipped', '--repo', REPO], unsafeDeps), EXIT_CODES.INCOMPLETE);
    assert.equal(unsafeDeps.gh.calls.filter((a) => isCmd(a, 'issue', 'edit') || isCmd(a, 'issue', 'comment') || isCmd(a, 'issue', 'close')).length, 0);
  }
});

test('close --done: partial-write retry after issue edit succeeded does not call issue edit twice', async () => {
  let currentBody = '## Acceptance criteria\n- [ ] AC1: works\n';
  let commentAttempts = 0;
  const { deps, stdout } = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, () => okJson({
      number: 7, state: 'open', title: 'Bug: test', labels: [], body: currentBody,
      events_url: `https://api.github.com/repos/${REPO}/issues/7/events`,
    })],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([
      { body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z', html_url: 'https://x/1' },
    ])],
    [(a) => isCmd(a, 'issue', 'edit'), (a) => {
      currentBody = deps.fs.readFileSync(a[a.indexOf('--body-file') + 1], 'utf8');
      return { status: 0, stdout: '', stderr: '' };
    }],
    [(a) => isCmd(a, 'issue', 'comment'), () => {
      commentAttempts++;
      return commentAttempts === 1
        ? { status: 1, stdout: '', stderr: 'temporary failure' }
        : { status: 0, stdout: 'https://x/closure\n', stderr: '' };
    }],
    [(a) => isCmd(a, 'issue', 'close'), { status: 0, stdout: '', stderr: '' }],
    zeroBacklog,
  ]) });
  assert.equal(await run(['close', '7', '--done', 'shipped', '--repo', REPO], deps), EXIT_CODES.MUTATION_RECONCILE_REQUIRED);
  assert.match(stdout.text(), /partially applied; do not retry/);
  assert.equal(await run(['close', '7', '--done', 'shipped', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'edit')).length, 1);
});


test('close --done: rejects concurrent AC removal, added Success criteria, or altered Acceptance decisions; Verify skips edit; edit failure cleans temp file', async () => {
  const safeBody1 = '## Context\nOriginal.\n\n## Acceptance criteria\n- [ ] AC1: works\n';
  for (const unsafeBody2 of [
    '## Context\nOriginal.\n',
    '## Acceptance criteria\n- [ ] AC1: works\n\n## Success criteria\n- [ ] Latency < 100ms\n',
    'Answer: https://github.com/acme/widgets/issues/7#issuecomment-500\n\n## Acceptance decisions\n- AC1: dropped — dropped concurrently.\n\n## Acceptance criteria\n- [ ] AC1: works\n',
  ]) {
    let reads = 0;
    const { deps } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, () => okJson({
        number: 7, state: 'open', title: 'Bug: test', labels: [{ name: 'type:bug' }], body: reads++ === 0 ? safeBody1 : unsafeBody2,
        events_url: `https://api.github.com/repos/${REPO}/issues/7/events`,
      })],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([
        { body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z', html_url: 'https://x/1' },
      ])],
      zeroBacklog,
    ]) });
    assert.equal(await run(['close', '7', '--done', 'shipped', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
    assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'edit') || isCmd(a, 'issue', 'comment') || isCmd(a, 'issue', 'close')).length, 0);
  }

  const verifyCtx = closeDeps({
    issueTitle: 'Verify: post-deploy check',
    issueBody: '## What to confirm\nCheck live.\n\n## Check when\n2026-10-01\n\n## How to check\nCurl.\n\n## Who checks\nAgent.\n',
  });
  assert.equal(await run(['close', '7', '--done', 'pass: live check passed at https://x/1', '--repo', REPO], verifyCtx.deps), EXIT_CODES.OK);
  assert.equal(verifyCtx.deps.gh.calls.filter((a) => isCmd(a, 'issue', 'edit')).length, 0);

  let writtenPath = null;
  let writtenMode = null;
  const failCtx = closeDeps({
    issueBody: '## Acceptance criteria\n- [ ] AC1: works\n',
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z' }],
  });
  const origWrite = failCtx.deps.fs.writeFileSync;
  failCtx.deps.fs = {
    ...failCtx.deps.fs,
    writeFileSync: (filePath, data, opts) => {
      writtenPath = filePath;
      writtenMode = opts?.mode;
      return origWrite(filePath, data, opts);
    },
  };
  const origFailGh = failCtx.deps.gh;
  failCtx.deps.gh = (args) => {
    if (isCmd(args, 'issue', 'edit')) return { status: 1, stdout: '', stderr: 'network error' };
    return origFailGh(args);
  };
  assert.equal(await run(['close', '7', '--done', 'shipped', '--repo', REPO], failCtx.deps), EXIT_CODES.MUTATION_RECONCILE_REQUIRED);
  assert.equal(writtenMode, 0o600);
  assert.ok(writtenPath && !fs.existsSync(writtenPath), 'expected temp body file cleaned up in finally');
  assert.equal(origFailGh.calls.filter((a) => isCmd(a, 'issue', 'comment') || isCmd(a, 'issue', 'close')).length, 0);
});


test('close --done: rejects concurrent Success criteria edit with --success and concurrent Answer removal', async () => {
  // 1. --success supplied, ## Success criteria changed concurrently
  const scBody1 = '## Acceptance criteria\n- [ ] AC1: works\n\n## Success criteria\n- Latency < 100ms\n';
  const scBody2 = '## Acceptance criteria\n- [ ] AC1: works\n\n## Success criteria\n- Latency < 10ms\n';
  let scReads = 0;
  const scCtx = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, () => okJson({
      number: 7, state: 'open', title: 'Change: test', labels: [{ name: 'type:change' }], body: scReads++ === 0 ? scBody1 : scBody2,
      events_url: `https://api.github.com/repos/${REPO}/issues/7/events`,
    })],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([
      { body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z', html_url: 'https://x/1' },
    ])],
    zeroBacklog,
  ]) });
  assert.equal(await run(['close', '7', '--done', 'shipped', '--success', 'observed p95 40ms at https://x/2', '--repo', REPO], scCtx.deps), EXIT_CODES.INCOMPLETE);
  assert.equal(scCtx.deps.gh.calls.filter((a) => isCmd(a, 'issue', 'edit') || isCmd(a, 'issue', 'comment') || isCmd(a, 'issue', 'close')).length, 0);

  // 2. Answer: line outside ## Acceptance decisions removed concurrently
  const ansBody1 = `Answer: https://github.com/${REPO}/issues/7#issuecomment-500\n\n## Acceptance decisions\n- AC2: dropped — owner agreed.\n\n## Acceptance criteria\n- [ ] AC1: works\n- [ ] AC2: dropped\n`;
  const ansBody2 = `## Acceptance decisions\n- AC2: dropped — owner agreed.\n\n## Acceptance criteria\n- [ ] AC1: works\n- [ ] AC2: dropped\n`;
  let ansReads = 0;
  const ansCtx = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, () => okJson({
      number: 7, state: 'open', title: 'Bug: test', labels: [{ name: 'type:bug' }], body: ansReads++ === 0 ? ansBody1 : ansBody2,
      events_url: `https://api.github.com/repos/${REPO}/issues/7/events`,
    })],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([
      ownerDecisionComment(7, 500),
      { body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z', html_url: 'https://x/1' },
    ])],
    zeroBacklog,
  ]) });
  assert.equal(await run(['close', '7', '--done', 'shipped', '--repo', REPO], ansCtx.deps), EXIT_CODES.INCOMPLETE);
  assert.equal(ansCtx.deps.gh.calls.filter((a) => isCmd(a, 'issue', 'edit') || isCmd(a, 'issue', 'comment') || isCmd(a, 'issue', 'close')).length, 0);
});


test('close --done: prints ticked, already-ticked, deferred, and disposed AC receipt lines after Closed #N.', async () => {
  // 1. Ticked AC1 + deferred AC2
  const defCtx = closeDeps({
    issueBody: '## Acceptance criteria\n- [ ] AC1: verified now\n- [ ] AC2: deferred check\n',
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z' }],
  });
  assert.equal(await run(['close', '7', '--done', 'shipped', '--deferred-to', '99', '--repo', REPO], defCtx.deps), EXIT_CODES.OK);
  const defOut = defCtx.stdout.text();
  const closedIdx = defOut.indexOf('Closed #7.');
  assert.ok(closedIdx >= 0);
  const receipt = defOut.slice(closedIdx);
  assert.match(receipt, /  \[x\] AC1: verified now/);
  assert.match(receipt, /  \[ \] AC2 \(deferred to #99\): deferred check/);

  // 2. Already-ticked AC1 + disposed AC2
  const dispCtx = closeDeps({
    issueBody: `Answer: https://github.com/${REPO}/issues/7#issuecomment-500\n\n## Acceptance decisions\n- AC2: dropped — owner agreed.\n\n## Acceptance criteria\n- [x] AC1: already done\n- [ ] AC2: dropped by owner\n`,
    comments: [
      ownerDecisionComment(7, 500),
      { body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z' },
    ],
  });
  assert.equal(await run(['close', '7', '--done', 'shipped', '--repo', REPO], dispCtx.deps), EXIT_CODES.OK);
  const dispReceipt = dispCtx.stdout.text().slice(dispCtx.stdout.text().indexOf('Closed #7.'));
  assert.match(dispReceipt, /  \[x\] AC1: already done/);
  assert.match(dispReceipt, /  \[ \] AC2 \(dropped\): dropped by owner/);
});


test('close --done: close receipt uses latestCriteria when pre-edit re-read sees updated AC wording', async () => {
  let reads = 0;
  const body1 = '## Acceptance criteria\n- [ ] AC1: original wording\n';
  const body2 = '## Acceptance criteria\n- [ ] AC1: refined wording\n';
  const { deps, stdout } = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, () => okJson({
      number: 7, state: 'open', title: 'Bug: test', labels: [], body: reads++ === 0 ? body1 : body2,
      events_url: `https://api.github.com/repos/${REPO}/issues/7/events`,
    })],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([
      { body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z', html_url: 'https://x/1' },
    ])],
    [(a) => isCmd(a, 'issue', 'edit'), { status: 0, stdout: '', stderr: '' }],
    [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://x/c\n', stderr: '' }],
    [(a) => isCmd(a, 'issue', 'close'), { status: 0, stdout: '', stderr: '' }],
    zeroBacklog,
  ]) });
  assert.equal(await run(['close', '7', '--done', 'shipped', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(stdout.text(), /Closed #7\.\n  \[x\] AC1: refined wording/);
});
