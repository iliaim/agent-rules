import test from 'node:test';
import coreFixtures from './issue-test-support.mjs';
import claimFixtures from './issue-test-claim-fixtures.mjs';
import closeFixtures from './issue-test-close-fixtures.mjs';
import reportFixtures from './issue-test-report-fixtures.mjs';
import searchFixtures from './issue-test-search-fixtures.mjs';

const support = { ...coreFixtures, ...claimFixtures, ...closeFixtures, ...reportFixtures, ...searchFixtures };
const {
  assert,
  join,
  run,
  EXIT_CODES,
  REPO,
  readyIssue,
  quietClaimComment,
  lbl,
  sweepClaim,
  SWEEP_PARENT,
  isCmd,
  readyDeps,
  sweepDeps
} = support;

test('ready lists eligible issues P0 first, then P1, then oldest, and skips owner, epic, blocked and live-claimed ones', async () => {
  const token = '99999999-9999-4999-8999-999999999999';
  const issues = [
    readyIssue(1, { created_at: '2026-09-01T00:00:00Z' }),
    readyIssue(2, { labels: lbl('priority:P1'), created_at: '2026-09-10T00:00:00Z' }),
    readyIssue(3, { labels: lbl('priority:P0'), created_at: '2026-09-20T00:00:00Z' }),
    readyIssue(4, { labels: lbl('needs:owner') }),
    readyIssue(5, { labels: lbl('type:epic') }),
    readyIssue(6),
    readyIssue(7),
    readyIssue(8, { created_at: '2026-08-01T00:00:00Z' }),
  ];
  const { deps, stdout } = readyDeps({
    issues,
    comments: new Map([[6, [{ id: 1, body: `Log · claimed: w\nClaim token: ${token}`, created_at: '2026-09-25T11:00:00Z', html_url: 'x' }]]]),
    blockedBy: new Map([[7, [{ number: 99, state: 'open' }]]]),
  });
  assert.equal(await run(['ready', '--json', '--limit', '20', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.ready.map((item) => item.number), [3, 2, 8, 1]);
  assert.deepEqual(data.ready.map((item) => item.priority), ['P0', 'P1', null, null]);
  assert.equal(data.complete, true);
});

test('ready offers work whose only claim predates the latest reopen', async () => {
  const issue = readyIssue(20);
  const ready = readyDeps({
    issues: [issue],
    comments: new Map([[20, [quietClaimComment(20, 120, 'Log · claimed: previous-worker\nClaim token: 11111111-1111-4111-8111-111111111111', '2026-09-25T11:00:00Z')]]]),
    timelines: new Map([[20, [{ event: 'reopened', created_at: '2026-09-25T11:30:00Z' }]]]),
  });
  assert.equal(await run(['ready', '--json', '--repo', REPO], ready.deps), EXIT_CODES.OK);
  const data = JSON.parse(ready.stdout.text());
  assert.deepEqual(data.ready.map((candidate) => candidate.number), [20]);
  assert.deepEqual(data.unknown, []);
});

test('ready marks a candidate unknown when its claim reopen history cannot be read', async () => {
  const issue = readyIssue(21);
  const ready = readyDeps({
    issues: [issue],
    comments: new Map([[21, [quietClaimComment(21, 121, 'Log · claimed: previous-worker\nClaim token: 11111111-1111-4111-8111-111111111111')]]]),
    failTimeline: new Set([21]),
  });
  assert.equal(await run(['ready', '--json', '--repo', REPO], ready.deps), EXIT_CODES.INCOMPLETE);
  const data = JSON.parse(ready.stdout.text());
  assert.deepEqual(data.ready, []);
  assert.deepEqual(data.unknown, [21]);
});

test('ready stops reading once it has enough, so calls stay bounded by the limit', async () => {
  const issues = [readyIssue(1, { labels: lbl('priority:P0') }), readyIssue(2), readyIssue(3), readyIssue(4)];
  const { deps, stdout } = readyDeps({ issues });
  assert.equal(await run(['ready', '--json', '--limit', '1', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.deepEqual(JSON.parse(stdout.text()).ready.map((item) => item.number), [1]);
  const touched = deps.gh.calls.filter((args) => /issues\/\d+\//.test(String(args[1]))).map((args) => Number(args[1].match(/issues\/(\d+)\//)[1]));
  assert.deepEqual([...new Set(touched)], [1]);
});

test('ready is read-only, keeps a stale claim holding the issue, and reports unreadable issues instead of guessing', async () => {
  const token = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const { deps, stdout } = readyDeps({
    issues: [readyIssue(1), readyIssue(2), readyIssue(3)],
    comments: new Map([[1, [{ id: 1, body: `Log · claimed: w\nClaim token: ${token}`, created_at: '2026-09-01T00:00:00Z', html_url: 'x' }]]]),
    failBlockedBy: new Set([3]),
  });
  assert.equal(await run(['ready', '--json', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.ready.map((item) => item.number), [2]);
  assert.deepEqual(data.quietClaims, [{ number: 1, title: 'task 1', identity: 'w', ageDays: 24.5 }]);
  assert.equal(data.claimed, 1);
  assert.deepEqual(data.unknown, [3]);
  assert.equal(data.complete, false);
  assert.equal(deps.gh.calls.some((args) => args[0] === 'issue' || args.includes('-X') || args.includes('--method')), false);
});

test('ready rejects positional arguments and a bad --limit before any GitHub call', async () => {
  for (const argv of [['ready', '5'], ['ready', '--limit', '0'], ['ready', '--limit', 'x'], ['ready', '--limit', '1000']]) {
    const { deps } = readyDeps({ issues: [] });
    assert.equal(await run([...argv, '--repo', REPO], deps), EXIT_CODES.USAGE_ERROR, argv.join(' '));
    assert.equal(deps.gh.calls.length, 0);
  }
});

test('ready breaks ties between equal priority and equal age by issue number', async () => {
  const same = '2026-09-10T00:00:00Z';
  const { deps, stdout } = readyDeps({ issues: [
    readyIssue(30, { labels: lbl('priority:P1'), created_at: same }),
    readyIssue(10, { labels: lbl('priority:P1'), created_at: same }),
    readyIssue(20, { labels: lbl('priority:P1'), created_at: same }),
    readyIssue(5, { created_at: same }),
    readyIssue(4, { created_at: same }),
  ] });
  assert.equal(await run(['ready', '--json', '--limit', '10', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.deepEqual(JSON.parse(stdout.text()).ready.map((item) => item.number), [10, 20, 30, 4, 5]);
});

test('sweep --dry-run lists quiet claims as held and finished parents with the one closing command, and writes nothing', async () => {
  const { deps, stdout, posted, calls } = sweepDeps({
    claims: new Map([
      [1, [sweepClaim(1, 101, 'stale-worker · x', '11111111-1111-4111-8111-111111111111', '2026-09-01T00:00:00Z')]],
      [2, [sweepClaim(2, 102, 'live-worker · x', '22222222-2222-4222-8222-222222222222', '2026-09-25T11:30:00Z')]],
    ]),
    parents: [SWEEP_PARENT(30, 2, 2), SWEEP_PARENT(31, 3, 2)],
    subIssues: new Map([[30, [{ number: 40, state: 'closed' }, { number: 41, state: 'closed' }]]]),
    parentBodies: new Map([[30, { body: '## Acceptance criteria\n- [ ] AC1: shipped\n', comments: [{ id: 700, body: 'Log · verified: AC1 ✔ scenario passed at https://example.com/proof', created_at: '2026-09-25T12:00:00Z', html_url: `https://github.com/${REPO}/issues/30#issuecomment-700`, issue_url: `https://api.github.com/repos/${REPO}/issues/30`, url: `https://api.github.com/repos/${REPO}/issues/comments/700` }] }]]),
  });
  assert.equal(await run(['sweep', '--dry-run', '--json', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.releasedClaims, []);
  assert.deepEqual(data.heldClaims.map((c) => [c.number, c.identity]), [[1, 'stale-worker · x']]);
  assert.deepEqual(data.finishedParents.map((p) => [p.number, p.children]), [[30, [40, 41]]]);
  assert.match(data.finishedParents[0].command, /close 30 --done/);
  assert.equal(data.dryRun, true);
  assert.equal(posted.length, 0);
  assert.equal(calls.some((a) => a[0] === 'issue' && a[1] !== 'comment'), false);
});

test('sweep omits a claim from before the latest reopen', async () => {
  const { deps, stdout } = sweepDeps({
    claims: new Map([[1, [sweepClaim(1, 101, 'previous-worker · x', '11111111-1111-4111-8111-111111111111', '2026-09-01T00:00:00Z')]]]),
    timelines: new Map([[1, [{ event: 'reopened', created_at: '2026-09-02T00:00:00Z' }]]]),
  });
  assert.equal(await run(['sweep', '--dry-run', '--json', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.heldClaims, []);
  assert.deepEqual(data.releasedClaims, []);
});

test('sweep lists a finished parent only when it would pass the close gate: unproven criteria of its own keep it off the list', async () => {
  const proven = '## Acceptance criteria\n- [ ] AC1: shipped\n';
  const unproven = '## Acceptance criteria\n- [ ] AC1: shipped\n- [ ] AC2: observed live\n';
  const verified = [{ id: 700, body: 'Log · verified: AC1 ✔ scenario passed at https://example.com/proof', created_at: '2026-09-25T12:00:00Z', html_url: `https://github.com/${REPO}/issues/30#issuecomment-700`, issue_url: `https://api.github.com/repos/${REPO}/issues/30`, url: `https://api.github.com/repos/${REPO}/issues/comments/700` }];
  const { deps, stdout, posted } = sweepDeps({
    parents: [SWEEP_PARENT(30, 1, 1), SWEEP_PARENT(31, 1, 1)],
    subIssues: new Map([[30, [{ number: 40, state: 'closed' }]], [31, [{ number: 41, state: 'closed' }]]]),
    parentBodies: new Map([[30, { body: proven, comments: verified }], [31, { body: unproven, comments: [{ ...verified[0], id: 701, issue_url: `https://api.github.com/repos/${REPO}/issues/31`, html_url: `https://github.com/${REPO}/issues/31#issuecomment-701`, url: `https://api.github.com/repos/${REPO}/issues/comments/701` }] }]]),
  });
  await run(['sweep', '--json', '--repo', REPO], deps);
  assert.deepEqual(JSON.parse(stdout.text()).finishedParents.map((p) => p.number), [30]);
  assert.equal(posted.length, 0);
  assert.equal(deps.gh.calls.some((a) => isCmd(a, 'issue', 'close')), false);
});

test('sweep reads its two open search populations without a CLI backlog recount', async () => {
  const { deps, stdout } = sweepDeps({
    parents: [SWEEP_PARENT(30, 1, 1)],
    subIssues: new Map([[30, [{ number: 40, state: 'closed' }]]]),
    parentBodies: new Map([[30, {
      body: '## Acceptance criteria\n- [ ] AC1: shipped\n',
      comments: [{
        id: 700,
        body: 'Log · verified: AC1 ✔ scenario passed at https://example.com/proof',
        created_at: '2026-09-25T12:00:00Z',
        html_url: `https://github.com/${REPO}/issues/30#issuecomment-700`,
        issue_url: `https://api.github.com/repos/${REPO}/issues/30`,
        url: `https://api.github.com/repos/${REPO}/issues/comments/700`,
      }],
    }]]),
  });
  const gh = deps.gh;
  let openSearches = 0;
  deps.gh = (args, options) => {
    if (isCmd(args, 'api') && String(args[1]).includes('state%3Aopen')) openSearches++;
    return gh(args, options);
  };

  assert.equal(await run(['sweep', '--json', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  assert.deepEqual(JSON.parse(stdout.text()).finishedParents.map((parent) => parent.number), [30]);
  assert.equal(openSearches, 2); // quiet claims and the open queue; no recursive close backlog recount
});

test('sweep does not list a parent with unticked task-list items in its body as finished, and reports it with the open count', async () => {
  const proven = '## Acceptance criteria\n- [ ] AC1: shipped\n';
  const withOpenWork = proven + '\n## Build order\n- [x] step one\n- [ ] step two\n- [ ] step three\n';
  const verified = (number, id) => [{ id, body: 'Log · verified: AC1 ✔ scenario passed at https://example.com/proof', created_at: '2026-09-25T12:00:00Z', html_url: `https://github.com/${REPO}/issues/${number}#issuecomment-${id}`, issue_url: `https://api.github.com/repos/${REPO}/issues/${number}`, url: `https://api.github.com/repos/${REPO}/issues/comments/${id}` }];
  for (const searchBody of [withOpenWork, '']) { // the close gate holds it even when the search listing omits the body
    const { deps, stdout, posted } = sweepDeps({
      parents: [{ ...SWEEP_PARENT(30, 1, 1), body: searchBody }, { ...SWEEP_PARENT(31, 1, 1), body: proven }],
      subIssues: new Map([[30, [{ number: 40, state: 'closed' }]], [31, [{ number: 41, state: 'closed' }]]]),
      parentBodies: new Map([[30, { body: withOpenWork, comments: verified(30, 700) }], [31, { body: proven, comments: verified(31, 701) }]]),
    });
    assert.equal(await run(['sweep', '--json', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
    const data = JSON.parse(stdout.text());
    assert.deepEqual(data.finishedParents.map((p) => p.number), [31]);
    if (searchBody) assert.deepEqual(data.parentsWithOpenItems.map((p) => [p.number, p.openItems]), [[30, 2]]);
    assert.equal(posted.length, 0);
  }
  const { deps, stdout } = sweepDeps({
    parents: [{ ...SWEEP_PARENT(30, 1, 1), body: withOpenWork }],
    subIssues: new Map([[30, [{ number: 40, state: 'closed' }]]]),
    parentBodies: new Map([[30, { body: withOpenWork, comments: verified(30, 700) }]]),
  });
  await run(['sweep', '--repo', REPO], deps);
  assert.match(stdout.text(), /#30 all 1 children closed but 2 unticked task-list item\(s\) in its body/);
});

test('sweep marks the parent list unreadable, not clean, when the close gate cannot read a parent', async () => {
  const { deps, stdout } = sweepDeps({
    parents: [SWEEP_PARENT(30, 1, 1)],
    subIssues: new Map([[30, [{ number: 40, state: 'closed' }]]]),
    parentBodies: new Map([[30, { body: '## Acceptance criteria\n- [ ] AC1: shipped\n' }]]),
  });
  const inner = deps.gh;
  deps.gh = (args, opts) => (isCmd(args, 'api') && /issues\/30$/.test(args[1]) ? { status: 1, stdout: '', stderr: 'boom' } : inner(args, opts));
  assert.equal(await run(['sweep', '--json', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.finishedParents, []);
  assert.equal(data.complete, false);
});

test('sweep lists held quiet claims youngest first so claims only a few days old stand out', async () => {
  const { deps, stdout } = sweepDeps({ claims: new Map([
    [1, [sweepClaim(1, 101, 'old-worker · x', '11111111-1111-4111-8111-111111111111', '2026-08-01T00:00:00Z')]],
    [2, [sweepClaim(2, 102, 'young-worker · x', '22222222-2222-4222-8222-222222222222', '2026-09-20T00:00:00Z')]],
    [3, [sweepClaim(3, 103, 'mid-worker · x', '33333333-3333-4333-8333-333333333333', '2026-09-10T00:00:00Z')]],
  ]) });
  await run(['sweep', '--json', '--repo', REPO], deps);
  assert.deepEqual(JSON.parse(stdout.text()).heldClaims.map((c) => c.number), [2, 3, 1]);
});

test('sweep reports an unreadable issue as incomplete and rejects positional arguments', async () => {
  const bad = sweepDeps({ claims: new Map([[1, []]]) });
  const base = bad.deps.gh;
  bad.deps.ghAsync = async (args) => (args[1] === 'graphql' || /\/issues\/1\/comments(?:\?|$)/.test(String(args[1]))
    ? { status: 1, stdout: '', stderr: 'boom' } : base(args));
  assert.equal(await run(['sweep', '--json', '--repo', REPO], bad.deps), EXIT_CODES.INCOMPLETE);
  assert.equal(JSON.parse(bad.stdout.text()).complete, false);
  const pos = sweepDeps();
  assert.equal(await run(['sweep', '5', '--repo', REPO], pos.deps), EXIT_CODES.USAGE_ERROR);
});

test('sweep is write-free with and without --apply', async () => {
  const claims = () => new Map([[1, [sweepClaim(1, 101, 'stale-worker · x', '11111111-1111-4111-8111-111111111111', '2026-09-01T00:00:00Z')]]]);
  const plain = sweepDeps({ claims: claims() });
  assert.equal(await run(['sweep', '--json', '--repo', REPO], plain.deps), EXIT_CODES.OK, plain.stdout.text());
  assert.equal(plain.posted.length, 0);
  assert.equal(JSON.parse(plain.stdout.text()).dryRun, true);
  const applied = sweepDeps({ claims: claims() });
  assert.equal(await run(['sweep', '--apply', '--json', '--repo', REPO], applied.deps), EXIT_CODES.OK, applied.stdout.text());
  assert.equal(applied.posted.length, 0);
  assert.equal(JSON.parse(applied.stdout.text()).dryRun, false);
});

test('ready lists at most 3 merged PRs per issue in startedBy and counts the rest', async () => {
  const prs = [1, 2, 3, 4, 5].map((n) => ({ event: 'cross-referenced', created_at: '2026-09-22T00:00:00Z', source: { issue: { number: 70 + n, pull_request: { merged_at: '2026-09-23T00:00:00Z' } } } }));
  const ready = readyDeps({ issues: [readyIssue(1)], timelines: new Map([[1, prs]]) });
  assert.equal(await run(['ready', '--json', '--repo', REPO], ready.deps), EXIT_CODES.OK);
  assert.deepEqual(JSON.parse(ready.stdout.text()).ready[0].startedBy, ['merged PR #71', 'merged PR #72', 'merged PR #73', '2 more merged PRs']);
});

test('ready --json says per issue whether it was started before: an earlier claim or a linked merged pull request', async () => {
  const released = (n) => [
    { id: 1, body: 'Log · claimed: w\nClaim token: aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', created_at: '2026-09-20T00:00:00Z', html_url: 'x' },
    { id: 2, body: 'Log · handoff: stopped; next: go; uncommitted: none\nClaim token: aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\nClaim identity: w', created_at: '2026-09-21T00:00:00Z', html_url: 'x' },
  ];
  const pr = (merged) => [{ event: 'cross-referenced', created_at: '2026-09-22T00:00:00Z', source: { issue: { number: 77, pull_request: { merged_at: merged } } } }];
  const { deps, stdout } = readyDeps({
    issues: [readyIssue(1), readyIssue(2), readyIssue(3), readyIssue(4), readyIssue(5)],
    comments: new Map([[1, released(1)]]),
    timelines: new Map([[2, pr('2026-09-23T00:00:00Z')], [3, pr(null)]]),
    failTimeline: new Set([5]),
  });
  assert.equal(await run(['ready', '--json', '--limit', '20', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  const byNumber = Object.fromEntries(JSON.parse(stdout.text()).ready.map((item) => [item.number, item]));
  assert.deepEqual([byNumber[1].startedBefore, byNumber[1].startedBy], [true, ['claim']]);
  assert.deepEqual([byNumber[2].startedBefore, byNumber[2].startedBy], [true, ['merged PR #77']]);
  assert.deepEqual([byNumber[3].startedBefore, byNumber[3].startedBy], [false, []]);
  assert.deepEqual([byNumber[4].startedBefore, byNumber[4].startedBy], [false, []]);
  assert.deepEqual([byNumber[5].startedBefore, byNumber[5].startedBy], [null, []]);
  assert.equal(deps.gh.calls.some((args) => args[0] === 'issue' || args.includes('-X') || args.includes('--method')), false);
});

test('ready text marks an issue started before', async () => {
  const { deps, stdout } = readyDeps({
    issues: [readyIssue(1), readyIssue(2)],
    timelines: new Map([[1, [{ event: 'cross-referenced', created_at: '2026-09-22T00:00:00Z', source: { issue: { number: 77, pull_request: { merged_at: '2026-09-23T00:00:00Z' } } } }]]]),
  });
  assert.equal(await run(['ready', '--repo', REPO], deps), EXIT_CODES.OK);
  const lines = stdout.text().split('\n');
  assert.match(lines.find((line) => line.startsWith('#1 ')), /started before: merged PR #77/);
  assert.doesNotMatch(lines.find((line) => line.startsWith('#2 ')), /started before/);
});

test('sweep lists Verify issues past their due date with who checks and the command to act, and writes nothing', async () => {
  const verify = (number, due, who = '') => ({ number, title: `Verify: check ${number}`, labels: [], body: `## What to confirm\nx\n\n## Check when\n${due}\n\n## How to check\ny\n${who}` });
  const { deps, stdout, posted } = sweepDeps({ parents: [
    verify(50, '2026-09-01', '\n## Who checks\nthe orchestrator on duty\n'),
    verify(51, '2026-09-30'),
    verify(52, 'the first production deploy after #42 merges'),
    verify(53, '2026-09-24'),
    { ...verify(54, '2026-09-10, after deployment'), title: 'verify: lower-case title' },
    verify(55, 'First deploy after the 2026-09-01 data correction.'),
    verify(56, '2026-02-31'),
  ] });
  assert.equal(await run(['sweep', '--json', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.overdueVerifies.map((item) => [item.number, item.due]), [[50, '2026-09-01'], [53, '2026-09-24'], [54, '2026-09-10']]);
  assert.equal(data.overdueVerifies[0].who, 'the orchestrator on duty');
  assert.equal(data.overdueVerifies[1].who, null);
  assert.match(data.overdueVerifies[0].command, /issue\.mjs claim 50 --repo acme\/widgets/);
  assert.equal(posted.length, 0);
  const text = sweepDeps({ parents: [verify(50, '2026-09-01')] });
  assert.equal(await run(['sweep', '--repo', REPO], text.deps), EXIT_CODES.OK);
  assert.match(text.stdout.text(), /#50 .*Verify.*due 2026-09-01.*issue\.mjs claim 50/);
});

test('sweep --apply releases no claim on age or silence; dry-run and apply list the same held claims with the reason', async () => {
  const claims = () => new Map([
    [1, [sweepClaim(1, 101, 'stale-worker · x', '11111111-1111-4111-8111-111111111111', '2026-09-01T00:00:00Z')]],
    [2, [sweepClaim(2, 102, 'feature-x · widgets · checkout-abcd1234', '33333333-3333-4333-8333-333333333333', '2026-09-20T00:00:00Z')]],
    [3, [sweepClaim(3, 103, 'live-worker · x', '22222222-2222-4222-8222-222222222222', '2026-09-25T11:30:00Z')]],
  ]);
  const results = [];
  for (const argv of [['sweep', '--json'], ['sweep', '--apply', '--json']]) {
    const { deps, stdout, posted, calls } = sweepDeps({ claims: claims() });
    assert.equal(await run([...argv, '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
    const data = JSON.parse(stdout.text());
    assert.equal(posted.length, 0, argv.join(' '));
    assert.deepEqual(data.releasedClaims, [], argv.join(' '));
    assert.equal(calls.some((a) => isCmd(a, 'api') && /\/commits\?/.test(a[1])), false, 'no branch lookup');
    assert.deepEqual(data.heldClaims.map((c) => [c.number, c.identity]), [[2, 'feature-x · widgets · checkout-abcd1234'], [1, 'stale-worker · x']]);
    for (const c of data.heldClaims) {
      assert.match(c.reason, /no evidence/);
      assert.ok(c.route.includes(`log ${c.number} handoff`) && c.route.includes('--claim-token'), c.route);
    }
    results.push(data.heldClaims);
  }
  assert.deepEqual(results[0], results[1]);
  const text = sweepDeps({ claims: claims() });
  assert.equal(await run(['sweep', '--apply', '--repo', REPO], text.deps), EXIT_CODES.OK);
  assert.match(text.stdout.text(), /never releases claims/);
});

test('ready does not offer a quietly claimed issue; it lists it as held', async () => {
  const token = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const { deps, stdout } = readyDeps({
    issues: [readyIssue(1), readyIssue(2)],
    comments: new Map([[1, [{ id: 1, body: `Log · claimed: w\nClaim token: ${token}`, created_at: '2026-09-01T00:00:00Z', html_url: 'x' }]]]),
  });
  assert.equal(await run(['ready', '--json', '--repo', REPO], deps), EXIT_CODES.OK);
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.ready.map((item) => item.number), [2]);
  assert.deepEqual(data.quietClaims.map((item) => item.number), [1]);
});

test('ready defers unclaimed issues with comment Next state: waiting until YYYY-MM-DD until due date', async () => {
  const comments = new Map([
    [1, [{ id: 1, body: 'Log · state: recorded by a reader; no claim held\nNext state: waiting until 2026-12-09', created_at: '2026-12-04T11:00:00Z', html_url: 'x' }]],
  ]);
  const before = readyDeps({
    issues: [readyIssue(1), readyIssue(2)],
    comments,
  });
  before.deps.now = () => new Date('2026-12-05T12:00:00Z');
  assert.equal(await run(['ready', '--json', '--repo', REPO], before.deps), EXIT_CODES.OK);
  const beforeData = JSON.parse(before.stdout.text());
  assert.deepEqual(beforeData.ready.map((item) => item.number), [2]);

  const onDue = readyDeps({
    issues: [readyIssue(1), readyIssue(2)],
    comments,
  });
  onDue.deps.now = () => new Date('2026-12-09T00:00:00Z');
  assert.equal(await run(['ready', '--json', '--repo', REPO], onDue.deps), EXIT_CODES.OK);
  const onDueData = JSON.parse(onDue.stdout.text());
  assert.deepEqual(onDueData.ready.map((item) => item.number), [1, 2]);
  assert.equal(onDueData.ready[0].reviewDue, true);
});

test('sweep includes Verify: issues due today and non-Verify issues with Review by <= today in dueReviews', async () => {
  const verifyToday = {
    number: 60,
    title: 'Verify: due today check',
    labels: [],
    body: '## What to confirm\nx\n\n## Check when\n2026-09-25\n\n## How to check\ny\n',
  };
  const reviewDue = {
    number: 61,
    title: 'Check R2 prune purge receipt',
    labels: [],
    body: '## Objective\nx\n\n## Review by\nWaiting: soak window\nReview by: 2026-09-25\n',
  };
  const ownerReview = {
    number: 62,
    title: 'Owner decision waiting',
    labels: ['needs:owner'],
    body: '## Review by\nReview by: 2026-09-20\n',
  };
  const futureReview = {
    number: 63,
    title: 'Future review',
    labels: [],
    body: '## Review by\nReview by: 2026-10-01\n',
  };
  const { deps, stdout } = sweepDeps({ parents: [verifyToday, reviewDue, ownerReview, futureReview] });
  assert.equal(await run(['sweep', '--json', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.overdueVerifies.map((item) => [item.number, item.due]), [[60, '2026-09-25']]);
  assert.deepEqual(data.dueReviews.map((item) => [item.number, item.due]), [[61, '2026-09-25']]);
  assert.match(data.dueReviews[0].command, /issue\.mjs claim 61 --repo acme\/widgets/);

  const text = sweepDeps({ parents: [verifyToday, reviewDue] });
  assert.equal(await run(['sweep', '--repo', REPO], text.deps), EXIT_CODES.OK);
  assert.match(text.stdout.text(), /#60 .*Verify.*due 2026-09-25/);
  assert.match(text.stdout.text(), /#61 Check R2 prune purge receipt — review due 2026-09-25.*issue\.mjs claim 61/);
});
