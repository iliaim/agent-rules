import test from 'node:test';
import searchFixtures from './issue-test-search-fixtures.mjs';
import coreFixtures from './issue-test-support.mjs';
import authoringFixtures from './issue-test-authoring-fixtures.mjs';
import claimFixtures from './issue-test-claim-fixtures.mjs';
import closeFixtures from './issue-test-close-fixtures.mjs';
import reportFixtures from './issue-test-report-fixtures.mjs';
import regressionFixtures from './issue-test-regression-fixtures.mjs';
import { ISSUE_SEARCH_FAILURE_CODES, readIssueSearch } from './github-response.mjs';

const support = { ...coreFixtures, ...authoringFixtures, ...claimFixtures, ...closeFixtures, ...reportFixtures, ...regressionFixtures, ...searchFixtures };

const {
  assert,
  fs,
  join,
  createHash,
  run,
  runProcess,
  EXIT_CODES,
  activeClaimStatus,
  normalizeLogContent,
  uncheckedTaskItems,
  REPO,
  MSG_SHAPE,
  isCmd,
  routerGh,
  makeDeps,
  okJson,
  rawArrayPages,
  okPrJson,
  claimGitMock,
  claimDeps,
  idleClaimDeps,
  IDLE_TOKEN,
  NOT_FOUND,
  idleAttempt,
  ownerBody,
  ownerArgs,
  postedClaims,
  closeDeps,
  CLOSE_BODY,
  WRITE_CALL,
  reportDeps,
  LANE_ISSUES,
  quietClaimComment,
  quietClaimIssue,
  claimsOnlyDeps,
  searchEnvelope,
  completeSearchIssue,
  validSearchEnvelope,
  ISSUE18_EVIDENCE,
  ISSUE18_PR_CLAUSE,
  ISSUE18_VERIFY,
  ISSUE22_ORIGINAL,
  ISSUE22_RECOVERY,
  issue18NoWrites
} = support;

const claimContextRoutes = () => [
  [(args) => isCmd(args, 'api') && args[1] === `repos/${REPO}/issues/5`, okJson({
    number: 5, state: 'open', title: 'task', body: '', labels: [],
    html_url: `https://github.com/${REPO}/issues/5`, url: `https://api.github.com/repos/${REPO}/issues/5`,
  })],
  [(args) => isCmd(args, 'api') && String(args[1]).endsWith('/timeline'), okJson([])],
];

test('50 unchanged wait checks write nothing; one resolved dependency admits one claim', async () => {
  let issue = { number: 5, state: 'open', title: 'task', labels: ['waiting'], body: '<!-- track-work:wait\nreason: waiting for prerequisite\nresolution: prerequisite result\ndependency: 9\n-->', html_url: `https://github.com/${REPO}/issues/5`, url: `https://api.github.com/repos/${REPO}/issues/5` };
  let dependencyState = 'open';
  const comments = [];
  let writes = 0;
  const { deps } = makeDeps({ git: claimGitMock(), gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, () => okJson(issue)],
    [(a) => isCmd(a, 'api') && String(a[1]).endsWith('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5/dependencies/blocked_by`, okJson([{ number: 9 }])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/9`, () => okJson({ number: 9, state: dependencyState, title: 'prerequisite', body: '', labels: [] })],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      writes++;
      comments.push({ body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:00:01Z' });
      return { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' };
    }],
  ]) });
  for (let tick = 0; tick < 50; tick++) assert.equal(await run(['claim', '5', '--repo', REPO], deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(writes, 0);
  dependencyState = 'closed';
  assert.equal(await run(['claim', '5', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(writes, 1);
});

test('--as with a control character or line separator is refused before any git or GitHub call', async () => {
  const bad = ['a\nClaim token: forged', 'a\rb', 'a\u0000b', 'a\u001fb', 'a\u007fb', 'a\u0085b', `a${String.fromCharCode(0x2028)}b`, `a${String.fromCharCode(0x2029)}b`];
  const commands = (value) => [
    ['claim', '5', '--repo', REPO, '--as', value],
    ['eligible', '5', '--json', '--repo', REPO, '--as', value],
    ['log', '5', 'handoff', 'stopped; next: continue; uncommitted: none', '--repo', REPO, '--as', value],
  ];
  for (const value of bad) {
    for (const argv of commands(value)) {
      const gitCalls = [];
      const { deps, stderr } = makeDeps({ gh: routerGh([]), git: (args) => { gitCalls.push(args); return { status: 1, stdout: '', stderr: '' }; } });
      assert.equal(await run(argv, deps), EXIT_CODES.USAGE_ERROR, `${argv[0]} ${JSON.stringify(value)}`);
      assert.equal(deps.gh.calls.length, 0, `${argv[0]} ${JSON.stringify(value)} made a GitHub call`);
      assert.equal(gitCalls.length, 0, `${argv[0]} ${JSON.stringify(value)} made a git call`);
      assert.match(stderr.text(), MSG_SHAPE);
    }
  }
});

test('legacy claim: lease reports a synthetic token and only the exact identity and token release it', async () => {
  const identity = 'feature-x · widgets · checkout-1a2b3c4d';
  const comments = [{ id: 101, body: `Log · claimed: ${identity}`, created_at: '2026-09-25T11:00:00Z' }];
  const synthetic = activeClaimStatus(comments).token;
  assert.match(synthetic, /^legacy:[0-9a-f]{16}$/);
  assert.equal(activeClaimStatus(comments).token, synthetic, 'the token is deterministic');
  const makeLog = () => makeDeps({ git: claimGitMock(), gh: routerGh([
    ...claimContextRoutes(),
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      comments.push({ id: 200 + comments.length, body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:00:00Z' });
      return { status: 0, stdout: 'https://x/2\n', stderr: '' };
    }],
  ]) });
  const text = 'stopped; next step is review; no uncommitted work';
  const lease = makeLog();
  assert.equal(await run(['lease', '5', '--json', '--repo', REPO], lease.deps), EXIT_CODES.OK);
  assert.equal(JSON.parse(lease.stdout.text()).active.token, synthetic);

  const foreign = makeLog();
  assert.equal(await run(['log', '5', 'handoff', text, '--as', 'other-worker · widgets', '--claim-token', synthetic, '--repo', REPO], foreign.deps), EXIT_CODES.CLAIM_LOST);
  const wrongToken = makeLog();
  assert.equal(await run(['log', '5', 'handoff', text, '--as', identity, '--claim-token', 'legacy:0000000000000000', '--repo', REPO], wrongToken.deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(comments.length, 1, 'a foreign or stale token wrote nothing');
  assert.equal(activeClaimStatus(comments).token, synthetic);

  const owner = makeLog();
  assert.equal(await run(['log', '5', 'handoff', text, '--as', identity, '--claim-token', synthetic, '--repo', REPO], owner.deps), EXIT_CODES.OK, owner.stderr.text());
  assert.match(comments.at(-1).body, new RegExp(`Claim token: ${synthetic}\\nClaim identity: ${identity}$`));
  assert.equal(activeClaimStatus(comments), null);
});

test('legacy claim: the current owner hands off without passing the token, and a token-less handoff comment releases nothing', async () => {
  const identity = 'feature-x · widgets · checkout-1a2b3c4d';
  const comments = [
    { id: 101, body: `Log · claimed: ${identity}`, created_at: '2026-09-25T10:00:00Z' },
    { id: 102, body: 'Log · handoff: stopped; next: someone; uncommitted: none', created_at: '2026-09-25T10:30:00Z' },
  ];
  const synthetic = activeClaimStatus(comments).token;
  assert.match(synthetic, /^legacy:/, 'a handoff without the token and identity lines is not an exact match');
  const { deps } = makeDeps({ git: claimGitMock(), gh: routerGh([
    ...claimContextRoutes(),
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      comments.push({ id: 300, body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:00:00Z' });
      return { status: 0, stdout: 'https://x/3\n', stderr: '' };
    }],
  ]) });
  assert.equal(await run(['log', '5', 'handoff', 'stopped; next step is review; no uncommitted work', '--as', identity, '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(comments.at(-1).body, new RegExp(`Claim token: ${synthetic}`));
  assert.equal(activeClaimStatus(comments), null);
});

test('settings: staleClaimDays from .github/track-work.json is only a label and never lets claim take over', async () => {
  const { deps, stderr, repoDir } = claimDeps({
    comments: [{ body: 'Log · claimed: other-branch · other-repo', created_at: '2026-09-24T12:00:00Z', html_url: 'https://x/1' }],
  });
  fs.mkdirSync(join(repoDir, '.github'), { recursive: true });
  fs.writeFileSync(join(repoDir, '.github', 'track-work.json'), JSON.stringify({
    staleClaimDays: 1, protectedLabels: ['ignored'], priorityMeaning: { P0: 'ignored' },
  }));
  const code = await run(['claim', '5', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.CLAIM_LOST);
  assert.match(stderr.text(), /already claimed by other-branch · other-repo/);
  assert.equal(deps.gh.calls.some((args) => isCmd(args, 'issue', 'comment')), false);
});

test('a previous handoff does not suppress the same identity handing off a newer lease', async () => {
  const oldToken = '11111111-1111-4111-8111-111111111111';
  const newToken = '22222222-2222-4222-8222-222222222222';
  const text = 'stopped; next step is review; no uncommitted work';
  const key = createHash('sha256').update(`${REPO}\0${5}\0handoff\0${text}`).digest('hex').slice(0, 16);
  const comments = [
    { body: `Log · claimed: feature-x · widgets\nClaim token: ${oldToken}`, created_at: '2026-09-25T09:00:00Z' },
    { body: `Log · handoff: ${text}\nLog key: ${key}\nClaim token: ${oldToken}\nClaim identity: feature-x · widgets`, created_at: '2026-09-25T10:00:00Z' },
    { body: `Log · claimed: feature-x · widgets\nClaim token: ${newToken}`, created_at: '2026-09-25T11:00:00Z' },
  ];
  const { deps } = makeDeps({ git: claimGitMock(), gh: routerGh([
    ...claimContextRoutes(),
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      comments.push({ body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:00:00Z' });
      return { status: 0, stdout: 'https://x/3\n', stderr: '' };
    }],
  ]) });
  assert.equal(await run(['log', '5', 'handoff', text, '--as', 'feature-x · widgets', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(comments.at(-1).body, new RegExp(`Claim token: ${newToken}`));
  assert.equal(activeClaimStatus(comments)?.token, undefined);
});

test('default claimant milestone log binds its active lease; foreign logs do not renew it', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const identity = 'feature-x · widgets';
  const comments = [{ body: `Log · claimed: ${identity}\nClaim token: ${token}`, created_at: '2026-09-25T11:00:00Z' }];
  const { deps } = makeDeps({ gh: routerGh([
    ...claimContextRoutes(),
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      comments.push({ body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T11:30:00Z' });
      return { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' };
    }],
  ]) });
  assert.equal(await run(['log', '5', 'finding', 'confirmed root cause', '--as', identity, '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(comments[1].body, new RegExp(`Claim token: ${token}`));
  assert.equal(activeClaimStatus(comments).lastActivityAt, Date.parse('2026-09-25T11:30:00Z'));
  assert.equal(deps.gh.calls.filter((args) => isCmd(args, 'api') && args[1].includes('/comments')).length, 1);

  const beforeForeignActivity = activeClaimStatus(comments).lastActivityAt;
  assert.equal(await run(['log', '5', 'finding', 'external decision recorded', '--as', 'other-worker · widgets', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.doesNotMatch(comments.at(-1).body, /Claim token:/);
  assert.equal(activeClaimStatus(comments).lastActivityAt, beforeForeignActivity);
});

test('uncheckedTaskItems follows CommonMark fences, CRLF bodies, comments and the sections other gates own', () => {
  // A fence closes only on the same character, at least the opener's length, and no info string.
  assert.deepEqual(uncheckedTaskItems('````md\n```\n- [ ] inside\n```\n````\n- [ ] real\n'), ['real']);
  assert.deepEqual(uncheckedTaskItems('```js\n- [ ] a\n```js\n- [ ] b\n```\n- [ ] c\n'), ['c']);
  assert.deepEqual(uncheckedTaskItems('~~~\n```\n- [ ] x\n~~~\n- [ ] y\n'), ['y']);
  // Browser-edited bodies use CRLF.
  assert.deepEqual(uncheckedTaskItems('- [ ] a\r\n- [x] b\r\n'), ['a']);
  // A comment marker inside a fence is example text, not a comment that hides what follows.
  assert.deepEqual(uncheckedTaskItems('```\n<!--\n```\n- [ ] real\n'), ['real']);
  assert.deepEqual(uncheckedTaskItems('<!--\n- [ ] hidden\n-->\n- [ ] shown <!-- note --> here\n'), ['shown  here']);
  // A mid-line `<!--` with no `-->` (here inside inline code) is literal text on GitHub; only a line that
  // starts with `<!--` opens a multi-line comment (CommonMark HTML block).
  assert.deepEqual(uncheckedTaskItems('## Steps\n- [x] documented the `<!--` marker rule\n- [ ] ship the migration\n'), ['ship the migration']);
  assert.deepEqual(uncheckedTaskItems('   <!-- note\n- [ ] hidden\n-->\n- [ ] shown\n'), ['shown']);
  // Acceptance and Success criteria boxes are proven by evidence, --success or --deferred-to, never by ticking.
  assert.deepEqual(uncheckedTaskItems('## Success criteria\n- [ ] p95 under 2s\n## Acceptance criteria\n- [ ] AC1: x\n## Steps\n- [ ] s\n'), ['s']);
  assert.deepEqual(uncheckedTaskItems('## Success criteria\r\n- [ ] x\r\n## Steps\r\n- [ ] s\r\n'), ['s']);
  // An untouched template placeholder line is not work.
  assert.deepEqual(uncheckedTaskItems('## Steps\n- [ ] 1. <optional when obvious; required when order matters; tick each step when it lands>\n'), []);
  assert.deepEqual(uncheckedTaskItems('## Steps\n- [ ] update /fights/<slug>/ page\n'), ['update /fights/<slug>/ page']);
});

for (const [name, argv] of [
  ['log verified', ['log', '7', 'verified', 'AC1 ✔ https://x/1']],
  ['close --done', ['close', '7', '--done', 'shipped the fix']],
  ['close --not-planned', ['close', '7', '--not-planned', '--why', 'superseded by #9']],
  ['close --duplicate-of', ['close', '7', '--duplicate-of', '42']],
]) {
  test(`${name} --dry-run: prints the plan and makes no write call`, async () => {
    const comments = name === 'close --done'
      ? [{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1\nAC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z' }]
      : [];
    const { deps, stdout } = closeDeps({ issueBody: CLOSE_BODY, comments });
    const writes = [];
    const baseGh = deps.gh;
    deps.gh = (args, opts) => {
      if (WRITE_CALL(args)) writes.push(args.join(' '));
      return baseGh(args, opts);
    };
    const code = await run([...argv, '--repo', REPO, '--dry-run'], deps);
    assert.equal(code, EXIT_CODES.OK);
    assert.match(stdout.text(), /--dry-run, no GitHub writes/);
    assert.deepEqual(writes, []);
  });
}

test('link: adds --parent and --blocked-by to an existing issue', async () => {
  const { deps } = makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1].endsWith('/dependencies/blocked_by'), okJson([11, 12].map(number => ({ number, url: `https://api.github.com/repos/${REPO}/issues/${number}` })))],
      [(a) => isCmd(a, 'issue', 'edit'), (a) => {
        assert.equal(a[a.indexOf('--parent') + 1], '10');
        assert.equal(a[a.indexOf('--add-blocked-by') + 1], '11,12');
        return { status: 0, stdout: '', stderr: '' };
      }],
    ]),
  });
  const code = await run(['link', '5', '--parent', '10', '--blocked-by', '11,12', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
});

test('link: accepted edit with absent or unreadable native edge reports incomplete audit', async () => {
  for (const read of [
    okJson([]),
    okJson([{ number: 11, url: 'https://api.github.com/repos/acme/other/issues/11' }]),
    { status: 1, stdout: '', stderr: 'HTTP 502' }
  ]) {
    const { deps, stderr } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'issue', 'edit'), { status: 0, stdout: '', stderr: '' }],
      [(a) => isCmd(a, 'api') && a[1].endsWith('/dependencies/blocked_by'), read],
    ]) });
    assert.equal(await run(['link', '5', '--blocked-by', '11', '--repo', REPO], deps), EXIT_CODES.MUTATION_AUDIT_INCOMPLETE);
    assert.match(stderr.text(), /before retrying/);
  }
});

test('link: requires at least one of --parent or --blocked-by', async () => {
  const { deps, stderr } = makeDeps({ gh: routerGh([]) });
  const code = await run(['link', '5', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.USAGE_ERROR);
  assert.match(stderr.text(), MSG_SHAPE);
});

test('link --dry-run: prints the would-be command and never calls gh', async () => {
  const { deps, stdout } = makeDeps({ gh: routerGh([]) });
  let called = false;
  deps.gh = () => { called = true; return { status: 0, stdout: '', stderr: '' }; };
  const code = await run(['link', '5', '--parent', '10', '--repo', REPO, '--dry-run'], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /gh issue edit/);
  assert.equal(called, false);
});

test('issue search failures expose stable codes separately from diagnostic text', () => {
  const result = readIssueSearch(searchEnvelope([{
    incomplete_results: true,
    total_count: 0,
    items: [],
  }]), 'open backlog');
  assert.deepEqual(result, {
    ok: false,
    code: ISSUE_SEARCH_FAILURE_CODES.INCOMPLETE_RESULTS,
    reason: 'open backlog: GitHub search marked the result incomplete',
  });
});

test('settings: an invalid openIssueBudgetCounts is refused rather than silently counting everything', async () => {
  for (const bad of [[], ['nope'], 'now', ['now', 7]]) {
    const { deps, stderr, stdout } = reportDeps({ open: LANE_ISSUES, settingsJson: { openIssueBudgetCounts: bad } });
    assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE, JSON.stringify(bad));
    assert.match(stderr.text() + stdout.text(), /openIssueBudgetCounts must be a non-empty list of lanes/);
  }
});

test('both report paths label a claim quiet by claim activity alone and never look up its branch', async () => {
  const { deps, stdout } = reportDeps({ open: [{ number: 8, title: 'quiet work' }] });
  const baseGh = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'api') && args[1] === `repos/${REPO}/issues/8/comments`) {
      return okJson([{ body: 'Log · claimed: feature-x · widgets', created_at: '2026-09-15T00:00:00Z' }]);
    }
    if (isCmd(args, 'api') && args[1].includes('/commits?')) throw new Error('a quiet label must not look up a branch');
    return baseGh(args, opts);
  };
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.OK);
  const fullReport = JSON.parse(stdout.text());
  assert.deepEqual(fullReport.claimedButQuiet.map(({ number }) => number), [8]);
  assert.equal(fullReport.coverage.quietClaims.complete, true);

  const issue = quietClaimIssue(8);
  const only = claimsOnlyDeps({
    issues: [issue],
    comments: new Map([[8, okJson([quietClaimComment(8, 108, 'Log · claimed: feature-x · widgets')])]]),
  });
  const baseAsync = only.deps.ghAsync;
  only.deps.ghAsync = (args) => {
    if (args[0] === 'api' && String(args[1]).includes('/commits?')) throw new Error('a quiet label must not look up a branch');
    return baseAsync(args);
  };
  assert.equal(await run(['report', '--claims-only', '--json', '--repo', REPO], only.deps), EXIT_CODES.OK);
  const claimsOnlyReport = JSON.parse(only.stdout.text());
  assert.deepEqual(claimsOnlyReport.claimedButQuiet.map(({ number }) => number), [8]);
  assert.equal(claimsOnlyReport.coverage.quietClaims.complete, true);
});

test('status-zero partial records fail closed at each evidence boundary', async (t) => {
  await t.test('report rejects an issue missing body', async () => {
    const { deps } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), searchEnvelope([{ incomplete_results: false, total_count: 1, items: [{ number: 1, title: 'partial', labels: [], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-20T00:00:00Z' }] }])],
    ]) });
    assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  });
  await t.test('claim rejects a comment missing created_at', async () => {
    const { deps } = makeDeps({ git: claimGitMock(), gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([{ body: 'Log · claimed: someone · repo' }])],
    ]) });
    assert.equal(await run(['claim', '5', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  });
  await t.test('close rejects verified evidence missing html_url', async () => {
    const { deps } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, okJson({ state: 'open', title: 'Bug: test issue', labels: [{ name: 'type:bug' }], body: CLOSE_BODY, events_url: `https://api.github.com/repos/${REPO}/issues/7/timeline` })],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z' }])],
    ]) });
    assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  });
  await t.test('report rejects a PR missing merged_at', async () => {
    const closed = { number: 91, title: 'closed', labels: [{ name: 'type:change' }], state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', body: '## Acceptance criteria\n- [ ] AC1: x\n' };
    const { deps } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue(closed, true)])],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([{ body: 'Log · verified: AC1 ✔ PR proof passed https://github.com/acme/widgets/pull/91', created_at: '2026-09-23T00:00:00Z', html_url: 'https://github.com/acme/widgets/issues/91#issuecomment-1' }])],
      [(a) => isCmd(a, 'api') && a[1].includes('/pulls/91'), okPrJson(91, { title: 'Fix #91', body: '' })],
    ]) });
    assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  });
  await t.test('report accepts documented nullable GitHub fields', async () => {
    const { deps } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([completeSearchIssue({ number: 1, title: 'empty body', body: null, labels: [], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-20T00:00:00Z' })])],
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue({ number: 2, title: 'legacy close', body: null, labels: [], state_reason: null, closed_at: '2026-09-24T00:00:00Z', created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-24T00:00:00Z' }, true)])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([])],
    ]) });
    assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.OK);
  });
  await t.test('report rejects a completed issue missing its timeline URL', async () => {
    const closed = { number: 2, title: 'completed without timeline', body: null, labels: [], state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-24T00:00:00Z' };
    const { deps } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), searchEnvelope([{ incomplete_results: false, total_count: 1, items: [closed] }])],
    ]) });
    assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  });
  await t.test('close rejects an empty verified evidence URL', async () => {
    const { deps } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, okJson({ state: 'open', title: 'Bug: test issue', labels: [], body: CLOSE_BODY, events_url: `https://api.github.com/repos/${REPO}/issues/7/timeline` })],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T12:00:00Z', html_url: '' }])],
    ]) });
    assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  });
  await t.test('close rejects malformed issue-detail labels', async () => {
    const { deps } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, okJson({ state: 'open', title: 'Bug: malformed labels', labels: [{ name: 42 }], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/7/timeline` })],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([])],
    ]) });
    assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  });
  await t.test('close rejects an invalid evidence URL', async () => {
    const { deps } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, okJson({ state: 'open', title: 'Bug: invalid proof', labels: [{ name: 'type:bug' }], body: CLOSE_BODY, events_url: `https://api.github.com/repos/${REPO}/issues/7/timeline` })],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([{ body: 'Log · verified: AC1 ✔ scenario passed https://[', created_at: '2026-09-25T12:00:00Z', html_url: 'https://github.com/acme/widgets/issues/7#issuecomment-1' }])],
    ]) });
    assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  });
  await t.test('report rejects an invalid truthy merged_at', async () => {
    const closed = { number: 91, title: 'closed', labels: [{ name: 'type:change' }], state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', body: '## Acceptance criteria\n- [ ] AC1: x\n' };
    const { deps } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue(closed, true)])],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([{ body: 'Log · verified: AC1 ✔ PR proof passed https://github.com/acme/widgets/pull/91', created_at: '2026-09-23T00:00:00Z', html_url: 'https://github.com/acme/widgets/issues/91#issuecomment-1' }])],
      [(a) => isCmd(a, 'api') && a[1].includes('/pulls/91'), okPrJson(91, { merged_at: 'not-a-timestamp', title: 'Fix #91', body: null })],
    ]) });
    assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  });
  await t.test('report rejects a partial sub-issues summary', async () => {
    const { deps } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), searchEnvelope([{ incomplete_results: false, total_count: 1, items: [{ number: 4, title: 'partial parent', body: '', labels: [], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-20T00:00:00Z', sub_issues_summary: { total: 2 } }] }])],
    ]) });
    assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  });
  await t.test('report rejects an issue with the wrong endpoint state', async () => {
    const { deps } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), searchEnvelope([{ incomplete_results: false, total_count: 1, items: [{ number: 1, state: 'closed', title: 'wrong state', body: '', labels: [], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-20T00:00:00Z' }] }])],
    ]) });
    assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  });
  await t.test('report rejects a malformed pull_request discriminator', async () => {
    const { deps } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), searchEnvelope([{ incomplete_results: false, total_count: 1, items: [{ number: 1, state: 'open', title: 'bad marker', body: '', labels: [], pull_request: 'not-an-object', created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-20T00:00:00Z' }] }])],
    ]) });
    assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  });
  await t.test('report rejects an object-shaped pull_request without a durable URL', async () => {
    const { deps } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), searchEnvelope([{ incomplete_results: false, total_count: 1, items: [{ number: 1, state: 'open', title: 'bad marker', body: '', labels: [], pull_request: {}, created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-20T00:00:00Z' }] }])],
    ]) });
    assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  });
  await t.test('report rejects malformed label entries', async () => {
    const { deps } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), searchEnvelope([{ incomplete_results: false, total_count: 1, items: [{ number: 5, title: 'partial labels', body: '', labels: [{ name: 42 }], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-20T00:00:00Z' }] }])],
    ]) });
    assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  });
});

test('runProcess captures large stdout without pipe-buffer false failure', () => {
  const result = runProcess(process.execPath, ['-e', "process.stdout.write('x'.repeat(2 * 1024 * 1024))"]);
  assert.equal(result.status, 0);
  assert.equal(result.stdout.length, 2 * 1024 * 1024);
  assert.equal(result.error, null);
});

test('--help anywhere in argv prints help instead of running the command', async () => {
  const { deps, stdout } = makeDeps({ gh: routerGh([]) });
  const code = await run(['new', 'bug', 'title', '--help'], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /Commands:/);
});

test('an unexpected internal error exits 5, not 1', async () => {
  const { deps, stderr } = makeDeps({ gh: routerGh([]) });
  deps.cwd = () => { throw new Error('boom'); };
  const code = await run(['setup', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INTERNAL_ERROR);
  const text = stderr.text();
  assert.match(text, /internal error/);
  assert.match(text, MSG_SHAPE);
});

test('an async command rejection is contained by the dispatcher', async () => {
  const { deps, stderr } = claimsOnlyDeps();
  const now = deps.now;
  let nowCalls = 0;
  deps.now = () => {
    nowCalls++;
    if (nowCalls === 2) throw new Error('async boom');
    return now();
  };

  const code = await run(['sweep', '--repo', REPO], deps);

  assert.equal(code, EXIT_CODES.INTERNAL_ERROR);
  assert.match(stderr.text(), /internal error/);
  assert.match(stderr.text(), MSG_SHAPE);
});

test('issue18 linkage: same-line relationship clauses retain explicit target exclusions', async (t) => {
  for (const [body, accepted] of [
    [`Refs #7. ${ISSUE18_PR_CLAUSE}`, true],
    [`${ISSUE18_PR_CLAUSE} Refs #7`, true],
    ['Does not address #8; Refs #7', true],
    ['Refs #7; this PR does not address #7', false],
    ['This PR does not address #7. Refs #7', false],
    ['Refs #7 but does not address it', false],
    ['Does not close #7', false],
  ]) await t.test(body, async () => {
    const { deps } = closeDeps({ issueBody: CLOSE_BODY, comments: [{
      body: `Log · verified: AC1 ✔ scenario passed https://x/1
AC2 ✔ regression passed https://github.com/${REPO}/pull/12`,
    }] });
    const gh = deps.gh;
    deps.gh = (args, opts) => args[1] === `repos/${REPO}/pulls/12`
      ? okPrJson(12, { title: 'Deliver the fix', body, merged_at: '2026-09-25T11:00:00Z' }) : gh(args, opts);
    assert.equal(await run(['close', '7', '--done', 'shipped', '--dry-run', '--repo', REPO], deps), accepted ? EXIT_CODES.OK : EXIT_CODES.INCOMPLETE);
    issue18NoWrites(gh);
  });
});

test('issue13941 linkage: neutral "unrelated" wording keeps a valid PR reference while real denials still fail', async (t) => {
  for (const [body, accepted] of [
    ['Refs #7 with unrelated test fixture changes under #7', true],
    ['Refs #7. Unrelated test fixture changes under #7', true],
    ['This PR is unrelated #7', false],
    ['This change is unrelated to #7', false],
    ['Unrelated to #7', false],
  ]) await t.test(body, async () => {
    const { deps } = closeDeps({ issueBody: CLOSE_BODY, comments: [{
      body: `Log · verified: AC1 ✔ scenario passed https://x/1
AC2 ✔ regression passed https://github.com/${REPO}/pull/12`,
    }] });
    const gh = deps.gh;
    deps.gh = (args, opts) => args[1] === `repos/${REPO}/pulls/12`
      ? okPrJson(12, { title: 'Deliver the fix', body, merged_at: '2026-09-25T11:00:00Z' }) : gh(args, opts);
    assert.equal(await run(['close', '7', '--done', 'shipped', '--dry-run', '--repo', REPO], deps), accepted ? EXIT_CODES.OK : EXIT_CODES.INCOMPLETE);
    issue18NoWrites(gh);
  });
});

test('issue13941 close: a PR link that is only context on a verified comment is not closure proof', async (t) => {
  const draft = `https://github.com/${REPO}/pull/13`;
  for (const [label, body, accepted] of [
    ['context on its own line', `Log · verified: AC1 ✔ scenario passed https://x/1
Historical context only: superseded draft ${draft}
AC2 ✔ regression passed https://github.com/${REPO}/pull/12`, true],
    ['context on the proof line', `Log · verified: AC1 ✔ scenario passed https://x/1
AC2 ✔ regression passed https://github.com/${REPO}/pull/12 superseded by ${draft}`, false],
  ]) await t.test(label, async () => {
    const { deps, stdout } = closeDeps({ issueBody: CLOSE_BODY, comments: [{ body }] });
    const gh = deps.gh;
    deps.gh = (args, opts) => {
      if (args[1] === `repos/${REPO}/pulls/12`) return okPrJson(12, { title: 'Deliver the fix', body: 'Refs #7', merged_at: '2026-09-25T11:00:00Z' });
      if (args[1] === `repos/${REPO}/pulls/13`) return okPrJson(13, { title: 'Superseded draft', body: 'Refs #7', merged_at: null });
      return gh(args, opts);
    };
    assert.equal(await run(['close', '7', '--done', 'shipped', '--dry-run', '--repo', REPO], deps), accepted ? EXIT_CODES.OK : EXIT_CODES.INCOMPLETE, stdout.text());
    issue18NoWrites(gh);
  });
});

test('issue18 evidence: observed negative-test results and scoped limits warn but still close', async (t) => {
  const exactLines = ISSUE18_EVIDENCE.replace(/^Log · verified: /, '').split('\n');
  const cases = [
    // Exact AC7 recovery witness: issuecomment-5961328463.
    ["AC7 ✔ Validated contained candidate reuse passed; source/environment/output/scope/expiry/failure-state/symlink mismatch refusals passed the selected receipt suite. https://github.com/example-org/example-app/pull/10990".replace(/AC7 ✔/, 'AC1 ✔').replaceAll('example-org/example-app', REPO), true],
    // Exact AC7 recovery witness: issuecomment-5961333211.
    ["AC7 ✔ Exact validated contained candidate reuse passed; invalid source/environment/output/scope/expiry/state/symlink refusal fixtures passed the selected receipt suite. https://github.com/example-org/example-app/pull/10990".replace(/AC7 ✔/, 'AC1 ✔').replaceAll('example-org/example-app', REPO), true],
    ...exactLines.map((line) => [line.replace(/AC\d+ ✔/, 'AC1 ✔').replaceAll('example-org/example-app', REPO), true]),
    ['AC1 ✔ Missing-token refusal fixtures passed; evidence limits: no live POST claim. https://x/proof', true],
    ...['failed', 'pending', 'blocked', 'inconclusive'].map((result) => [`AC1 ✔ Regression passed; Evidence limits: required acceptance proof ${result}. https://x/proof`, false]),
    ["AC1 ✔ Regression passed; Evidence limits: required acceptance proof didn't pass. https://x/proof", false],
    ['AC1 ✔ Regression passed; Evidence limits: required acceptance proof would pass. https://x/proof', false],
    ['AC1 ✔ Regression passed; Evidence limits: regression failed. https://x/proof', false],
    ['AC1 ✔ Regression passed; No claim that live regression passed without proof. https://x/proof', false],
    ['AC1 ✔ Regression passed; required acceptance proof missing. https://x/proof', false],
    ['AC1 ✔ Regression passed; evidence limits: required acceptance proof missing. https://x/proof', false],
    ['AC1 ✔ Regression passed; No claim that required acceptance proof was observed. https://x/proof', false],
    ['AC1 ✔ Missing-token refusal fixtures failed. https://x/proof', false],
    ['AC1 ✔ Regression passed; live check blocked by auth. https://x/proof', false],
    ['AC1 ✔ Regression passed only when auth was bypassed. https://x/proof', false],
    ['AC1 ✔ Regression should pass. https://x/proof', false],
    ['AC1 ✔ Regression unobserved. https://x/proof', false],
    ['AC1 ✔ Regression not passed. https://x/proof', false],
    ['AC1 ✔ Regression passed without required proof. https://x/proof', false],
    ['AC1 ✔ Missing-token conditional refusal fixtures passed. https://x/proof', false],
    ["AC1 ✔ Regression didn't pass. https://x/proof", false],
    ['AC1 ✔ Regression not independently checked on the exact candidate and environment passed. https://x/proof', false],
  ];
  // Wording is lint: every case with a pass marker and a durable URL is accepted; the ones whose
  // wording reads as unfinished (`false`) also print a warning.
  for (const [line, clean] of cases) await t.test(line.slice(0, 110), async () => {
    const { deps, stdout } = closeDeps({ issueBody: '## Acceptance criteria\n- [ ] AC1: fixed\n', comments: [{ body: `Log · verified: ${line}` }] });
    const gh = deps.gh;
    deps.gh = (args, opts) => /\/pulls\/\d+$/.test(args[1])
      ? okPrJson(Number(args[1].split('/').at(-1)), { title: 'Fix #7', body: 'Refs #7', merged_at: '2026-09-25T11:00:00Z' }) : gh(args, opts);
    assert.equal(await run(['close', '7', '--done', 'shipped', '--dry-run', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
    assert.equal(/evidence wording reads as unfinished/.test(stdout.text()), !clean, stdout.text());
    issue18NoWrites(gh);
  });
});

test('issue18 Verify: instruction modality and fails across close, reconciliation and report', async (t) => {
  const cases = [
    [ISSUE18_VERIFY.replace('AC1 and AC2 for #7.', 'The odds page loads correctly for #7.'), true, { success: true }],
    [ISSUE18_VERIFY.replace('AC1 and AC2 for #7. Close only after five samples have canonical live proof.', 'Scope #7. Close only after odds page loads correctly only if cache is warm.'), false, { success: true }],
    [ISSUE18_VERIFY.replace('AC1 and AC2 for #7. Close only after five samples have canonical live proof.', 'Scope #7. Close only after odds page loads correctly.'), false, { success: true }],
    [ISSUE18_VERIFY, true],
    [ISSUE18_VERIFY.replace(' Close only after five samples have canonical live proof.', ''), true],
    [ISSUE18_VERIFY.replace('the check fails', 'the check fail'), true],
    [ISSUE18_VERIFY.replace('AC1 and AC2 for #7.', 'Close only after AC1 and AC2 for #7 only if the page loads.'), false],
    [ISSUE18_VERIFY.replace('AC1 and AC2 for #7.', '\nClose only after AC1 and AC2 for #7 only if the page loads.'), false],
    [ISSUE18_VERIFY.replace('AC1 and AC2 for #7.', 'Scope #7.').replace('five samples have canonical live proof', 'AC1 and AC2 are observed'), false],
    [ISSUE18_VERIFY.replace('AC1 and AC2', 'AC1 and AC99'), false],
    [ISSUE18_VERIFY.replace('AC1 and AC2 for #7.', 'AC1 and AC2 for #7 only if the page loads.'), false],
    [ISSUE18_VERIFY.replace('the check fails if a sample exceeds 15 minutes', 'a sample above 15 minutes needs investigation'), false],
  ];
  for (const [body, accepted, options = {}] of cases) for (const mode of ['close', 'reconcile', 'report']) await t.test(`${mode}: ${cases.findIndex((c) => c[0] === body)}`, async () => {
    const done = 'shipped';
    const parentBody = options.success ? `${CLOSE_BODY}\n## Success criteria\nThe odds page loads correctly.\n` : CLOSE_BODY;
    const verified = options.success ? [{ body: 'Log · verified: AC1 ✔ scenario passed https://x/1\nAC2 ✔ regression passed https://x/2', created_at: '2026-09-23T10:00:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-1` }] : [];
    const key = createHash('sha256').update(`${REPO}\0${7}\0done:${done}\0success:\0deferred:99`).digest('hex').slice(0, 16);
    const closure = { body: `Done: ${done}
Evidence: ${options.success ? 'observed proof https://x/proof' : 'none recorded'}
Verification deferred to #99
Closure key: ${key}`, created_at: '2026-09-25T11:00:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-9` };
    const verify = { number: 99, state: 'open', title: 'Verify: latency samples', labels: [], body: body + '\n## Who checks\nThe release operator.\n', parent: { number: 7, html_url: `https://github.com/${REPO}/issues/7` } };
    if (mode === 'report') {
      const { deps, stdout } = reportDeps({ closed: [{ number: 7, title: 'Delivered fix', labels: [{ name: 'type:bug' }], body: parentBody }] });
      closure.created_at = '2026-09-23T11:00:00Z';
      const baseGh = deps.gh;
      const gh = routerGh([
        [(a) => a[1] === `repos/${REPO}/issues/99`, okJson(verify)],
        [(a) => a[1].endsWith('/comments'), okJson([...verified, closure])],
        [() => true, (a, o) => baseGh(a, o)],
      ]);
      deps.gh = gh;
      assert.equal(await run(['report', '--repo', REPO, '--json'], deps), accepted ? EXIT_CODES.OK : EXIT_CODES.INCOMPLETE, stdout.text());
      issue18NoWrites(gh);
    } else {
      const { deps, stdout } = closeDeps({ issueBody: parentBody, deferredIssue: verify, issueState: mode === 'reconcile' ? 'closed' : 'open', comments: mode === 'reconcile' ? [...verified, closure] : verified });
      assert.equal(await run(['close', '7', '--done', done, '--deferred-to', '99', '--dry-run', '--repo', REPO], deps), accepted ? EXIT_CODES.OK : EXIT_CODES.INCOMPLETE, stdout.text());
      issue18NoWrites(deps.gh);
    }
  });
});

test('issue18 replay: canonical eight-result proof closes and reports through fake reads only', async () => {
  // Simulated state transition; no live operation on already-closed Issue10837.
  const body = `## Acceptance criteria\n${Array.from({ length: 8 }, (_, i) => `- [ ] AC${i + 1}: observed criterion`).join('\n')}\n`;
  const comments = [{ body: ISSUE18_EVIDENCE.replaceAll('example-org/example-app', REPO), created_at: '2026-09-23T10:00:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-1` }];
  const { deps } = closeDeps({ issueBody: body, comments });
  const baseGh = deps.gh;
  const prRoute = [(args) => /\/pulls\/\d+$/.test(args[1]), (args) => okPrJson(Number(args[1].split('/').at(-1)), {
    title: 'Deliver scoped implementation', body: `Refs #7. ${ISSUE18_PR_CLAUSE}`, merged_at: '2026-09-23T09:00:00Z',
  })];
  const gh = routerGh([prRoute, [() => true, (a, o) => baseGh(a, o)]]);
  deps.gh = gh;
  assert.equal(await run(['close', '7', '--done', 'shipped', '--dry-run', '--repo', REPO], deps), EXIT_CODES.OK);
  issue18NoWrites(gh);
  const key = createHash('sha256').update(`${REPO}\0${7}\0done:shipped\0success:\0deferred:`).digest('hex').slice(0, 16);
  comments.push({ body: `Done: shipped\nEvidence: retained observation https://example.com/proof\nClosure key: ${key}`, created_at: '2026-09-23T11:00:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-2` });
  const report = reportDeps({ closed: [{ number: 7, title: 'Delivered implementation', labels: [{ name: 'type:bug' }], body }] });
  const reportGh = report.deps.gh;
  report.deps.gh = routerGh([prRoute, [(a) => a[1].endsWith('/comments'), okJson(comments)], [() => true, (a, o) => reportGh(a, o)]]);
  assert.equal(await run(['report', '--repo', REPO, '--json'], report.deps), EXIT_CODES.OK, report.stdout.text());
  assert.deepEqual(JSON.parse(report.stdout.text()).closedWithMissingEvidence, []);
  assert.deepEqual(JSON.parse(report.stdout.text()).evidenceThatDoesNotBelong, []);
  issue18NoWrites(report.deps.gh);
});

test('report checks selected proof lines instead of superseded candidate PRs', async () => {
  const body = '## Acceptance criteria\n- [ ] AC1: verified behavior\n- [ ] AC2: verified deployment';
  const record = (id, text) => ({
    body: text, id, created_at: `2026-09-23T1${id}:00:00Z`,
    html_url: `https://github.com/${REPO}/issues/7#issuecomment-${id}`,
  });
  const comments = [
    record(1, `Log · verified: AC1 ✔ behavior passed https://github.com/${REPO}/pull/710\nAC2 ✔ early deployment passed https://github.com/${REPO}/pull/711`),
    record(2, `Log · verified: AC2 ✔ replacement deployment passed https://github.com/${REPO}/pull/712`),
  ];
  const { deps, stdout } = reportDeps({ closed: [{ number: 7, title: 'Delivered fix', labels: [{ name: 'type:bug' }], body }] });
  const baseGh = deps.gh;
  deps.gh = routerGh([
    [(a) => a[1] === `repos/${REPO}/pulls/710`, okPrJson(710, { title: 'Deliver #7', body: 'Refs #7', merged_at: '2026-09-23T09:00:00Z' })],
    [(a) => a[1] === `repos/${REPO}/pulls/711`, okPrJson(711, { title: 'Deliver #7', body: 'Refs #7', merged_at: null })],
    [(a) => a[1] === `repos/${REPO}/pulls/712`, okPrJson(712, { title: 'Deliver #7', body: 'Refs #7', merged_at: null })],
    [(a) => a[1].endsWith('/comments'), okJson(comments)],
    [() => true, (a, o) => baseGh(a, o)],
  ]);
  const code = await run(['report', '--repo', REPO, '--json'], deps);
  const report = JSON.parse(stdout.text());
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.equal(report.coverage.closedAsDone.complete, true, stdout.text());
  assert.deepEqual(report.closedWithMissingEvidence, []);
  assert.deepEqual(report.evidenceThatDoesNotBelong, [{ issue: 7, pr: '712', reason: 'not merged' }]);
});

test('informal Done comments do not change which structured closure supplies PR evidence', async (t) => {
  for (const replacement of [false, true]) await t.test(replacement ? 'with a valid replacement' : 'with only the original closure', async () => {
    const closure = (pr, hour) => {
      const done = `passed the contract https://github.com/${REPO}/pull/${pr}`;
      const key = createHash('sha256').update(`${REPO}\0${7}\0done:${done}\0success:\0deferred:`).digest('hex').slice(0, 16);
      return { body: `Done: ${done}\nEvidence: https://x/proof\nClosure key: ${key}`, created_at: `2026-09-23T${hour}:00:00Z` };
    };
    const comments = [
      { body: 'Log · verified: AC1 ✔ observed behavior passed https://x/proof', created_at: '2026-09-23T11:00:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-1` },
      closure(711, 12),
      ...(replacement ? [closure(712, 13)] : []),
      { body: 'Done: updated the title for the report.', created_at: '2026-09-23T14:00:00Z' },
    ];
    const body = '## Acceptance criteria\n- [ ] AC1: verified behavior';
    const { deps, stdout } = reportDeps({ closed: [{ number: 7, title: 'Delivered fix', labels: [{ name: 'type:bug' }], body }] });
    const baseGh = deps.gh;
    deps.gh = routerGh([
      [(a) => a[1] === `repos/${REPO}/pulls/711`, okPrJson(711, { title: 'Deliver #7', body: 'Refs #7', merged_at: null })],
      [(a) => a[1] === `repos/${REPO}/pulls/712`, okPrJson(712, { title: 'Deliver #7', body: 'Refs #7', merged_at: '2026-09-23T09:00:00Z' })],
      [(a) => a[1].endsWith('/comments'), okJson(comments)],
      [() => true, (a, o) => baseGh(a, o)],
    ]);
    const code = await run(['report', '--repo', REPO, '--json'], deps);
    assert.equal(code, replacement ? EXIT_CODES.OK : EXIT_CODES.INCOMPLETE, stdout.text());
    assert.deepEqual(JSON.parse(stdout.text()).evidenceThatDoesNotBelong, replacement ? [] : [{ issue: 7, pr: '711', reason: 'not merged' }]);
    assert.deepEqual(deps.gh.calls.filter((args) => args[1]?.includes('/pulls/')).map((args) => args[1].split('/').at(-1)), [replacement ? '712' : '711']);
  });
});

test('issue22 proof: adverse-sounding recovery/refusal and paired baseline observations warn but still close', async (t) => {
  const cases = [
    ...[ISSUE22_ORIGINAL, ISSUE22_RECOVERY].flatMap((body) => body.split('\n').map((line) => line.replace(/^Log · verified: /, '').replace(/AC\d+ ✔/, 'AC1 ✔').replaceAll('example-org/example-app', REPO)).flatMap((line) => [[line, true], [`${line}; required acceptance proof missing.`, false]])),
    ['AC1 ✔ Missing-token recovery passed; baseline failed and candidate passed. https://x/proof', true],
    ['AC1 ✔ Missing-token refusals were independently checked. https://x/proof', true],
    ['AC1 ✔ Regression baseline failed and candidate passed. https://x/proof', true],
    ['AC1 ✔ Regression baseline failed and candidate failed. https://x/proof', false],
    ['AC1 ✔ Regression baseline failed and candidate inconclusive. https://x/proof', false],
    ['AC1 ✔ Regression baseline failed and candidate passed only when auth was bypassed. https://x/proof', false],
    ['AC1 ✔ Required regression failed. https://x/proof', false],
    ['AC1 ✔ Missing-token recovery failed. https://x/proof', false],
    ['AC1 ✔ Missing-token refusals were not checked. https://x/proof', false],
    ['AC1 ✔ Missing-token refusals should be independently checked. https://x/proof', false],
    ['AC1 ✔ Regression passed; required live check failed. https://x/proof', false],
    ['AC1 ✔ Regression passed; evidence limits: acceptance result inconclusive. https://x/proof', false],
    ['AC1 ✔ Regression baseline failed; candidate not passed. https://x/proof', false],
    ['AC1 ✔ Regression passed without required proof. https://x/proof', false],
  ];
  for (const [line, clean] of cases) await t.test(line.slice(0, 120), async () => {
    const { deps, stdout } = closeDeps({ issueBody: '## Acceptance criteria\n- [ ] AC1: fixed\n', comments: [{ body: `Log · verified: ${line}` }] });
    const baseGh = deps.gh;
    const gh = routerGh([
      [(a) => /\/pulls\/\d+$/.test(a[1]), (a) => okPrJson(Number(a[1].split('/').at(-1)), { title: 'Deliver #7', body: 'Refs #7', merged_at: '2026-09-23T09:00:00Z' })],
      [() => true, (a, o) => baseGh(a, o)],
    ]);
    deps.gh = gh;
    const explicitFailure = /(?:Required regression|required live check|and candidate) failed/.test(line);
    assert.equal(await run(['close', '7', '--done', 'shipped', '--dry-run', '--repo', REPO], deps),
      explicitFailure ? EXIT_CODES.INCOMPLETE : EXIT_CODES.OK, stdout.text());
    if (!explicitFailure) assert.equal(/evidence wording reads as unfinished/.test(stdout.text()), !clean, stdout.text());
    issue18NoWrites(gh);
  });
});

test('issue22 report: unsupported positional args fail before GitHub access', async (t) => {
  for (const argv of [
    ['report', '11065', '--repo', REPO],
    ['report', '11065'],
    ['report', '11065', '--json', '--since', '2026-10-03', '--repo', REPO],
    ['report', '11065', '11066', '--repo', REPO],
    ['report', '', '--repo', REPO],
  ]) await t.test(argv.join(' '), async () => {
    const { deps, stderr } = makeDeps({ gh: routerGh([]) });
    assert.equal(await run(argv, deps), EXIT_CODES.USAGE_ERROR);
    assert.match(stderr.text(), /report.*does not accept positional arguments/);
    assert.match(stderr.text(), /report \[--json\] \[--since YYYY-MM-DD\] \[--repo O\/R\]/);
    assert.deepEqual(deps.gh.calls, []);
  });
  await t.test('documented options retain the global report', async () => {
    const { deps, stdout } = reportDeps({ open: [], closed: [] });
    assert.equal(await run(['report', '--json', '--since', '2026-10-03', '--repo', REPO], deps), EXIT_CODES.OK);
    assert.equal(JSON.parse(stdout.text()).backlog.open, 0);
    assert.equal(deps.gh.calls.length, 3);
    issue18NoWrites(deps.gh);
  });
});

test('issue22 replay: exact original and recovery records retain closure/report proof', async (t) => {
  const body = `## Acceptance criteria\n${Array.from({ length: 4 }, (_, i) => `- [ ] AC${i + 1}: observed criterion`).join('\n')}\n`;
  const prRoute = [(a) => a[1] === `repos/${REPO}/pulls/11076`, okPrJson(11076, { title: 'Deliver #7', body: 'Refs #7', merged_at: '2026-09-23T09:00:00Z' })];
  for (const proof of [ISSUE22_ORIGINAL, ISSUE22_RECOVERY]) await t.test(proof === ISSUE22_ORIGINAL ? 'original' : 'recovery', async () => {
    const comments = [{ body: proof.replaceAll('example-org/example-app', REPO), created_at: '2026-09-23T10:00:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-1` }];
    const { deps } = closeDeps({ issueBody: body, comments });
    const baseGh = deps.gh;
    deps.gh = routerGh([prRoute, [() => true, (a, o) => baseGh(a, o)]]);
    assert.equal(await run(['close', '7', '--done', 'shipped', '--dry-run', '--repo', REPO], deps), EXIT_CODES.OK);
    issue18NoWrites(deps.gh);
    const key = createHash('sha256').update(`${REPO}\0${7}\0done:shipped\0success:\0deferred:`).digest('hex').slice(0, 16);
    comments.push({ body: `Done: shipped\nEvidence: retained result https://x/proof\nClosure key: ${key}`, created_at: '2026-09-23T11:00:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-2` });
    const report = reportDeps({ closed: [{ number: 7, title: 'Delivered fix', labels: [{ name: 'type:bug' }], body }] });
    const reportGh = report.deps.gh;
    report.deps.gh = routerGh([prRoute, [(a) => a[1].endsWith('/comments'), okJson(comments)], [() => true, (a, o) => reportGh(a, o)]]);
    assert.equal(await run(['report', '--repo', REPO, '--json'], report.deps), EXIT_CODES.OK, report.stdout.text());
    assert.deepEqual(JSON.parse(report.stdout.text()).closedWithMissingEvidence, []);
    assert.deepEqual(JSON.parse(report.stdout.text()).evidenceThatDoesNotBelong, []);
    issue18NoWrites(report.deps.gh);
  });
});

test('a valid handoff makes eligible work immediately claimable without an override', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const comments = [
    { body: `Log · claimed: old-worker · widgets\nClaim token: ${token}`, created_at: '2026-09-25T11:00:00Z' },
    { body: `Log · handoff: stopped; next worker should continue; uncommitted: none\nClaim token: ${token}\nClaim identity: old-worker · widgets`, created_at: '2026-09-25T11:50:00Z' },
  ];
  const snapshot = claimDeps({ comments });
  assert.equal(await run(['eligible', '5', '--json', '--repo', REPO, '--as', 'new-worker · widgets'], snapshot.deps), EXIT_CODES.OK);
  assert.equal(JSON.parse(snapshot.stdout.text()).claimStatus, 'unclaimed');
  const { deps } = claimDeps({ comments });
  let postedBody = null;
  const baseGh = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'issue', 'comment')) postedBody = args[args.indexOf('--body') + 1];
    return baseGh(args, opts);
  };
  const code = await run(['claim', '5', '--repo', REPO, '--as', 'new-worker · widgets'], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(postedBody, /Log · claimed: new-worker · widgets/);
});

test('a handoff comment re-check does not recreate a released lease', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const comments = [
    { body: `Log · claimed: old-worker · widgets\nClaim token: ${token}`, created_at: '2026-09-25T10:00:00Z' },
    { body: `Log · handoff: stopped; next worker continue; uncommitted: none\nre-check 2026-09-25T13:00:00Z\nClaim token: ${token}\nClaim identity: old-worker · widgets`, created_at: '2026-09-25T11:30:00Z' },
  ];
  const { deps } = claimDeps({ comments });
  const code = await run(['claim', '5', '--repo', REPO, '--as', 'new-worker · widgets'], deps);
  assert.equal(code, EXIT_CODES.OK);
});

test('an immediate handoff uses the same ordinary claim route', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const comments = [
    { body: `Log · claimed: old-worker · widgets\nClaim token: ${token}`, created_at: '2026-09-25T11:00:00Z' },
    { body: `Log · handoff: stopped; next: immediate; uncommitted: none\nClaim token: ${token}\nClaim identity: old-worker · widgets`, created_at: '2026-09-25T11:55:00Z' },
  ];
  const { deps, stdout } = claimDeps({ comments });
  let postedBody = null;
  const baseGh = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'issue', 'comment')) postedBody = args[args.indexOf('--body') + 1];
    return baseGh(args, opts);
  };
  const code = await run(['claim', '5', '--repo', REPO, '--as', 'new-worker · widgets'], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(postedBody, /Log · claimed: new-worker · widgets/);
});

test('F002: log suppresses consecutive duplicate blocked comment with matching text, blocker key, or Waiting summary', async () => {
  const comments = [
    { body: 'Log · blocked: Waiting: provider video release\nBlocker key: provider:video-7', created_at: '2026-09-25T11:00:00Z' },
  ];
  const { deps, stdout } = makeDeps({
    git: claimGitMock(),
    gh: routerGh([
      ...claimContextRoutes(),
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
      [(a) => isCmd(a, 'issue', 'comment'), () => { throw new Error('must not write duplicate comment'); }],
    ]),
  });

  // Identical text with timestamps stripped
  const code1 = await run(['log', '5', 'blocked', 'Waiting: provider video release (at 2026-09-25T11:30:00Z)', '--repo', REPO], deps);
  assert.equal(code1, EXIT_CODES.OK);
  assert.match(stdout.text(), /Duplicate consecutive log suppressed/);

  // Blocker key match
  const code2 = await run(['log', '5', 'blocked', 'different intro\nWaiting: provider video release', '--blocker-key', 'provider:video-7', '--repo', REPO], deps);
  assert.equal(code2, EXIT_CODES.OK);
});

test('F002: log suppresses duplicate consecutive handoff when lease is already released', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const comments = [
    { body: `Log · claimed: feature-x · widgets\nClaim token: ${token}`, created_at: '2026-09-25T11:00:00Z' },
    { body: `Log · handoff: stopped; next step is review; no uncommitted work\nClaim token: ${token}\nClaim identity: feature-x · widgets`, created_at: '2026-09-25T11:30:00Z' },
  ];
  let writes = 0;
  const { deps, stdout } = makeDeps({
    git: claimGitMock(),
    gh: routerGh([
      ...claimContextRoutes(),
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
      [(a) => isCmd(a, 'issue', 'comment'), () => { writes++; return { status: 0, stdout: '', stderr: '' }; }],
    ]),
  });

  const code = await run(['log', '5', 'handoff', 'stopped; next step is review; no uncommitted work', '--as', 'feature-x · widgets', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.equal(writes, 0);
  assert.match(stdout.text(), /Duplicate consecutive log suppressed/);

  // With --json flag
  const jsonDeps = makeDeps({
    git: claimGitMock(),
    gh: routerGh([
      ...claimContextRoutes(),
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
      [(a) => isCmd(a, 'issue', 'comment'), () => { writes++; return { status: 0, stdout: '', stderr: '' }; }],
    ]),
  });
  const jsonCode = await run(['log', '5', 'handoff', 'stopped; next step is review; no uncommitted work', '--as', 'feature-x · widgets', '--json', '--repo', REPO], jsonDeps.deps);
  assert.equal(jsonCode, EXIT_CODES.OK);
  assert.equal(writes, 0);
  const parsed = JSON.parse(jsonDeps.stdout.text());
  assert.equal(parsed.deduplicated, true);
  assert.equal(parsed.posted, false);
});

test('F003: a claim on an untrackable branch (main or HEAD) is held when idle and when stale', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const claim = (createdAt) => [
    { body: `Log · claimed: main · widgets · checkout-1a2b3c4d\nClaim token: ${token}`, created_at: createdAt },
  ];
  for (const createdAt of ['2026-09-25T05:00:00Z', '2026-09-20T12:00:00Z']) {
    const ctx = claimDeps({ comments: claim(createdAt) });
    assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], ctx.deps), EXIT_CODES.CLAIM_LOST, createdAt);
    assert.equal(ctx.deps.gh.calls.some((args) => isCmd(args, 'issue', 'comment')), false, createdAt);
  }
});

test('F002: normalizeLogContent preserves URL query parameters and fragments while stripping utm_*', () => {
  const yt1 = normalizeLogContent('Log · verified: AC1 ✔ clip https://www.youtube.com/watch?v=abc123&utm_source=x');
  const yt2 = normalizeLogContent('Log · verified: AC1 ✔ clip https://www.youtube.com/watch?v=xyz789');
  const yt1Clean = normalizeLogContent('Log · verified: AC1 ✔ clip https://www.youtube.com/watch?v=abc123');
  assert.notEqual(yt1, yt2, 'distinct YouTube video IDs must not normalize equal');
  assert.equal(yt1, yt1Clean, 'utm_* tracking params are stripped');

  const c1 = normalizeLogContent('Log · finding: see https://github.com/acme/widgets/issues/5#issuecomment-100');
  const c2 = normalizeLogContent('Log · finding: see https://github.com/acme/widgets/issues/5#issuecomment-200');
  assert.notEqual(c1, c2, 'distinct URL fragments must not normalize equal');
});

test('F003: report and --claims-only report stale untrackable branch claims (main/HEAD) as quiet instead of incomplete', async () => {
  const { deps, stdout } = reportDeps({ open: [{ number: 8, title: 'quiet on main' }] });
  const baseGh = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'api') && args[1] === `repos/${REPO}/issues/8/comments`) {
      return okJson([{ body: 'Log · claimed: main · widgets · checkout-1', created_at: '2026-09-15T00:00:00Z' }]);
    }
    return baseGh(args, opts);
  };
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.OK);
  const fullData = JSON.parse(stdout.text());
  assert.equal(fullData.coverage.quietClaims.complete, true);
  assert.deepEqual(fullData.claimedButQuiet.map((x) => x.number), [8]);

  const only = claimsOnlyDeps({
    issues: [quietClaimIssue(8)],
    comments: new Map([[8, okJson([quietClaimComment(8, 108, 'Log · claimed: main · widgets · checkout-1', '2026-09-15T00:00:00Z')])]]),
  });
  assert.equal(await run(['report', '--claims-only', '--json', '--repo', REPO], only.deps), EXIT_CODES.OK);
  const onlyData = JSON.parse(only.stdout.text());
  assert.equal(onlyData.coverage.quietClaims.complete, true);
  assert.deepEqual(onlyData.claimedButQuiet.map((x) => x.number), [8]);
});

test('regression #27: trailing prose and HTML end criteria without skipping proof', async (t) => {
  for (const tail of ['Filed from the attended Windows session.', '<!-- track-work submission-key: example -->\n- [ ] AC3: outside the ended list']) {
    await t.test(tail, async () => {
      const { deps, stdout } = closeDeps({ issueBody: CLOSE_BODY + tail + '\n', comments: [] });
      assert.equal(await run(['close', '7', '--done', 'shipped', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
      assert.doesNotMatch(stdout.text(), /malformed acceptance criteria/);
      assert.match(stdout.text(), /AC1 has no verified evidence linked/);
      assert.match(stdout.text(), /AC2 has no verified evidence linked/);
      assert.doesNotMatch(stdout.text(), /AC3 has no verified evidence linked/);
      assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue')).length, 0);
    });
  }
});

test('regression #27: malformed checklist, bad number, duplicate and empty text still refuse closure', async (t) => {
  for (const item of ['- [ ] ACx: wrong number', '- [ ] AC-1: negative', '- [ ] AC2: ', '- [ ] AC1: duplicate', '- [ ] missing number']) {
    await t.test(item, async () => {
      const { deps, stdout } = closeDeps({ issueBody: '- prefix\n## Acceptance criteria\n- [ ] AC1: fixed\n' + item + '\n', comments: [] });
      assert.equal(await run(['close', '7', '--done', 'shipped', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
      assert.match(stdout.text(), /malformed acceptance criteria/);
      assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue')).length, 0);
    });
  }
});

test('regression #10: real issue-list shape without timeline_url reaches canonical reopen audit', async () => {
  const { deps, stdout } = reportDeps({ closed: [{
    number: 9, title: 'audited task', labels: [{ name: 'type:task' }],
    body: '## Acceptance criteria\n- [ ] AC1: fixed\n',
  }] });
  const base = deps.gh;
  deps.gh = (args, opts) => args[1]?.endsWith('/issues/9/comments') ? okJson([{
    body: 'Log · verified: AC1 ✔ regression passed https://example.com/proof',
    created_at: '2026-09-23T12:00:00Z', html_url: 'https://example.com/comment',
  }]) : base(args, opts);
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.OK);
  const data = JSON.parse(stdout.text());
  assert.equal(data.coverage.closedAsDone.examined, 1);
  assert.equal(data.coverage.closedAsDone.complete, true);
  assert.deepEqual(data.truncatedSections, []);
  assert.equal(base.calls.filter((a) => a[1] === `https://api.github.com/repos/${REPO}/issues/9/timeline`).length, 1);
  const payload = JSON.parse(okJson({ number: 9, title: 'plain issue', labels: [], events_url: `https://api.github.com/repos/${REPO}/issues/9/events` }).stdout);
  assert.equal(Object.hasOwn(payload, 'timeline_url'), false);
});

test('regression #10: close constructs absent timeline while rejecting supplied bad identity', async (t) => {
  for (const candidate of [undefined, 'https://api.github.com/repos/other/repo/issues/7/timeline', 'https://api.github.com/repos/acme/widgets/issues/8/timeline', 'https://api.github.com/repos/acme/widgets/issues/7/timeline?x=1', 'https://evil.test/repos/acme/widgets/issues/7/timeline', 'broken']) {
    await t.test(String(candidate), async () => {
      const { deps } = closeDeps({ issueBody: CLOSE_BODY, comments: [] });
      const base = deps.gh;
      deps.gh = (args, opts) => {
        const result = base(args, opts);
        if (args[1] === `repos/${REPO}/issues/7`) {
          const issue = JSON.parse(result.stdout);
          if (candidate === undefined) delete issue.timeline_url;
          else issue.timeline_url = candidate;
          return { ...result, stdout: JSON.stringify(issue) };
        }
        return result;
      };
      assert.equal(await run(['close', '7', '--not-planned', '--why', 'obsolete', '--repo', REPO], deps), candidate === undefined ? EXIT_CODES.OK : EXIT_CODES.INCOMPLETE);
      assert.equal(base.calls.filter((a) => isCmd(a, 'issue', 'close')).length, candidate === undefined ? 1 : 0);
    });
  }
});

test('regression #12: structured ownership cannot be adopted by display identity alone', async () => {
  // This runs on the old CLI too, so failure demonstrates the display shortcut, not a new flag.
  const ctx = claimDeps({ comments: [{ body: ownerBody(), created_at: '2026-09-25T11:00:00Z' }] });
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'shared display'], ctx.deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(postedClaims(ctx).length, 0);
});

test('regression #27 diagnostics: advisory evidence warnings explain missing signal or matched negative word', async (t) => {
  for (const [text, reason] of [
    ["live https://example.com/event noscript now reads '10 Oct 2026, 20:00 ET'; deployed 1cde5ac", /no recognized observation or result word/],
    ['same-date caption unchanged, test keeps UTC-only text https://example.com/event', /no recognized observation or result word/],
    ['regression failed before another check https://example.com/event', /matched "failed"/],
  ]) {
    await t.test(text, async () => {
      const ctx = closeDeps({ issueBody: CLOSE_BODY, comments: [{ body: `Log · verified: AC1 ✔ ${text}\nAC2 ✔ regression passed https://example.com/test`, created_at: '2026-09-25T12:00:00Z' }] });
      assert.equal(await run(['close', '7', '--done', 'shipped', '--repo', REPO], ctx.deps), EXIT_CODES.OK);
      assert.match(ctx.stdout.text(), reason);
      assert.match(ctx.stdout.text(), /accepted on its pass marker and link/);
    });
  }
});

test('regression #27 diagnostics: success refusal names missing positive result, pending and conditional wording', async (t) => {
  for (const [text, reason] of [
    ['Live event noscript reads correct time; checked after deployment https://example.com/event; regression tests cover evening cases', /no explicit positive result word/],
    ['Passed: regression pending https://example.com/event', /matched "pending"/],
    ['Passed: regression checked if deployed https://example.com/event', /matched "if"/],
  ]) {
    await t.test(text, async () => {
      const ctx = closeDeps({ issueBody: CLOSE_BODY, comments: [{ body: 'Log · verified: AC1 ✔ regression passed https://example.com/one\nAC2 ✔ regression passed https://example.com/two', created_at: '2026-09-25T12:00:00Z' }] });
      assert.equal(await run(['close', '7', '--done', 'shipped', '--success', text, '--repo', REPO], ctx.deps), EXIT_CODES.INCOMPLETE);
      assert.match(ctx.stdout.text(), reason);
      assert.equal(ctx.deps.gh.calls.filter((a) => isCmd(a, 'issue')).length, 0);
    });
  }
});

test('regression #27 diagnostics: verified context after URL and explicit positive result remain accepted', async () => {
  const ctx = closeDeps({ issueBody: CLOSE_BODY, comments: [] });
  assert.equal(await run(['log', '7', 'verified', 'AC1 ✔ https://example.com/test regression test observed passing', '--repo', REPO], ctx.deps), EXIT_CODES.OK);
  assert.doesNotMatch(ctx.stdout.text(), /has no observation context/);
  const passed = closeDeps({ issueBody: CLOSE_BODY, comments: [{ body: 'Log · verified: AC1 ✔ regression passed https://example.com/one\nAC2 ✔ regression passed https://example.com/two', created_at: '2026-09-25T12:00:00Z' }] });
  assert.equal(await run(['close', '7', '--done', 'shipped', '--success', 'Passed: checked regression tests https://example.com/event', '--repo', REPO], passed.deps), EXIT_CODES.OK);
});

test('verifier F001: internal whitespace in owner marker refuses legacy admission', async (t) => {
  for (const separator of ['  ', '\t']) {
    for (const suppliedOwner of [false, true]) {
      await t.test(`separator=${JSON.stringify(separator)}, suppliedOwner=${suppliedOwner}`, async () => {
        const ctx = claimDeps({ comments: [{ body: `Log · claimed: shared display\nClaim${separator}owner: {bad`, created_at: '2026-09-25T11:00:00Z' }] });
        const args = suppliedOwner ? ownerArgs(ctx) : ['claim', '5', '--repo', REPO, '--as', 'shared display'];
        assert.equal(await run(args, ctx.deps), EXIT_CODES.CLAIM_LOST);
        assert.match(ctx.stderr.text(), /already claimed by shared display/);
        assert.equal(postedClaims(ctx).length, 0);
      });
    }
  }
});

test('verifier F002: alternate checkbox bullets cannot hide unproved criteria', async (t) => {
  for (const marker of ['-  ', '-\t', '* ', '+ ', '1. ', '1) ', '-', '*\t', '+  ', '2.\t', '2)  ']) {
    await t.test(JSON.stringify(marker), async () => {
      const ctx = closeDeps({
        issueBody: `## Acceptance criteria\n- [ ] AC1: fixed\n${marker}[ ] AC2: unproved\n`,
        comments: [{ body: 'Log · verified: AC1 ✔ regression passed https://example.com/one', created_at: '2026-09-25T12:00:00Z' }],
      });
      assert.equal(await run(['close', '7', '--done', 'shipped', '--repo', REPO], ctx.deps), EXIT_CODES.INCOMPLETE);
      assert.match(ctx.stdout.text(), /malformed acceptance criteria/);
      assert.equal(ctx.deps.gh.calls.filter((a) => isCmd(a, 'issue')).length, 0);
    });
  }
});

test('work templates name the files and the exact check, and no template repeats a section', () => {
  const dir = new URL('../templates/', import.meta.url);
  const read = (name) => fs.readFileSync(new URL(name, dir), 'utf8');
  for (const name of ['task.md', 'bug.md', 'change.md']) {
    assert.match(read(name), /^## Touch surface$/m, `${name} has a Touch surface section`);
  }
  for (const name of ['task.md', 'bug.md', 'change.md']) {
    const verification = read(name).split(/^## Verification$/m)[1] || '';
    assert.match(verification.split(/^## /m)[0], /exact command/, `${name} Verification asks for an exact command`);
  }
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.md'))) {
    const headings = read(name).match(/^## .+$/gm) || [];
    assert.equal(new Set(headings).size, headings.length, `${name} repeats a heading`);
  }
});

test('#17685 claim: another session\'s claim is held at any age, silence or lookup result, with no branch lookup and no write', async () => {
  const FAILED = { status: 1, stdout: '', stderr: 'HTTP 500' };
  for (const [claimant, claimedAt, commits, why] of [
    ['feature-y · widgets · checkout-1a2b3c4d', '2026-09-25T05:00:00Z', () => okJson([]), 'quiet 7h, genuine branch, GitHub answers no commits'],
    ['feature-y · widgets · checkout-1a2b3c4d', '2026-09-01T00:00:00Z', () => okJson([]), 'quiet 24 days, no commits'],
    ['feature-y · widgets · checkout-1a2b3c4d', '2026-09-01T00:00:00Z', () => NOT_FOUND, 'branch not on GitHub'],
    ['feature-y · widgets · checkout-1a2b3c4d', '2026-09-01T00:00:00Z', () => FAILED, 'lookup failed'],
    ['example-a-worker-b', '2026-09-01T00:00:00Z', () => NOT_FOUND, 'label identity, quiet 24 days'],
    ['HEAD · coordinator', '2026-09-01T00:00:00Z', () => NOT_FOUND, 'reserved branch, quiet 24 days'],
    ['no branch · widgets', '2026-09-01T00:00:00Z', () => NOT_FOUND, 'no branch, quiet 24 days'],
  ]) {
    const r = await idleAttempt({ claimant, claimedAt, commits });
    assert.equal(r.code, EXIT_CODES.CLAIM_LOST, why);
    assert.equal(r.posted, undefined, why);
    assert.deepEqual(r.lookups, [], why);
    assert.match(r.stderr, /already claimed by/, why);
    assert.match(r.stderr, /session gone/, why);
    assert.ok(r.stderr.includes('`lease 5 --json`'), r.stderr);
    assert.ok(r.stderr.includes("--claim-token '<token>'"), r.stderr);
    assert.doesNotMatch(r.stderr, /re-run claim once|wait until the claim is idle|quiet \d+ days and re-run/, why);
  }
});

test('#17685 claim: a 6-hour staleClaimDays setting does not let a 2-day-old claim be taken over', async () => {
  const { deps, posted, stderr } = idleClaimDeps({ claimedAt: '2026-09-23T12:00:00Z', commits: () => okJson([]) });
  fs.mkdirSync(join(deps.cwd(), '.github'), { recursive: true });
  fs.writeFileSync(join(deps.cwd(), '.github', 'track-work.json'), JSON.stringify({ staleClaimDays: 0.25 }));
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps), EXIT_CODES.CLAIM_LOST, stderr.text());
  assert.equal(posted(), undefined);
  assert.equal(deps.gh.calls.some((args) => isCmd(args, 'api') && String(args[1]).includes('/commits?')), false);
});

test('#17685 eligible: another session\'s claim is not claimable at any age, and no branch is looked up', async () => {
  const argv = ['eligible', '5', '--json', '--repo', REPO, '--as', 'feature-x · widgets'];
  for (const claimedAt of ['2026-09-25T05:00:00Z', '2026-09-01T00:00:00Z']) {
    const r = await idleAttempt({ argv, claimant: 'feature-y · widgets · checkout-1a2b3c4d', claimedAt });
    assert.equal(r.code, EXIT_CODES.CLAIM_LOST, claimedAt);
    const data = JSON.parse(r.stdout);
    assert.deepEqual([data.claimable, data.claimStatus, data.eligible], [false, 'active-claim', false], claimedAt);
    assert.deepEqual(r.lookups, [], claimedAt);
  }
});

test('#17685 session running or unknown: no comment other than a matching handoff moves the claim', async () => {
  const claimant = 'feature-y · widgets · checkout-1a2b3c4d';
  const { deps } = claimDeps({ comments: [
    { body: `Log · claimed: ${claimant}\nClaim token: ${IDLE_TOKEN}`, created_at: '2026-09-01T00:00:00Z' },
    { body: 'Log · finding: session state unknown: the provider lookup timed out', created_at: '2026-09-02T00:00:00Z' },
    { body: `Log · handoff: stopped (session gone): no evidence\nClaim token: ${IDLE_TOKEN}\nClaim identity: someone else`, created_at: '2026-09-03T00:00:00Z' },
  ] });
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'third · widgets', '--dry-run'], deps), EXIT_CODES.CLAIM_LOST);
});

test('#17685 session gone: a handoff with the claim\'s identity and token releases it, then an ordinary claim succeeds', async () => {
  const claimant = 'feature-y · widgets · checkout-1a2b3c4d';
  const { deps, stdout } = claimDeps({
    comments: [{ body: `Log · claimed: ${claimant}\nClaim token: ${IDLE_TOKEN}`, created_at: '2026-09-25T11:00:00Z' }],
  });
  const posted = [];
  const base = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'issue', 'comment')) posted.push(args[args.indexOf('--body') + 1]);
    return base(args, opts);
  };
  const evidence = 'stopped (session gone): claude session 1234 exited per host worker record at 2026-09-25T11:50Z; next: resume from branch; uncommitted: none';
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'third · widgets'], deps), EXIT_CODES.CLAIM_LOST, 'a one-hour-old claim is held');
  assert.equal(await run(['log', '5', 'handoff', evidence, '--as', claimant, '--claim-token', '22222222-2222-4222-8222-222222222222', '--repo', REPO], deps), EXIT_CODES.CLAIM_LOST, 'wrong token refused');
  assert.equal(await run(['log', '5', 'handoff', evidence, '--as', claimant, '--claim-token', IDLE_TOKEN, '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'third · widgets'], deps), EXIT_CODES.OK, stdout.text());
  assert.match(posted.at(-1), /^Log · claimed: third · widgets\nClaim token: [0-9a-f-]{36}\nClaim rule: first-holds$/);
});

test('#17685 a claim comment written with CRLF line endings can still be handed off by its identity and token', async () => {
  const claimant = 'feature-y · widgets · checkout-1a2b3c4d';
  const comments = [{ body: `Log · claimed: ${claimant}\r\nClaim token: ${IDLE_TOKEN}\r\n`, created_at: '2026-09-25T11:00:00Z' }];
  assert.equal(activeClaimStatus(comments).identity, claimant);
  for (const body of [`Log · claimed: ${claimant}\r`, `Log · claimed: ${claimant}\rstray\nClaim token: ${IDLE_TOKEN}`]) {
    assert.equal(activeClaimStatus([{ body, created_at: '2026-09-25T11:00:00Z' }]).identity, claimant, JSON.stringify(body));
  }
  const { deps, stdout } = claimDeps({ comments });
  assert.equal(await run(['log', '5', 'handoff', 'stopped (session gone): evidence; next: x; uncommitted: none', '--as', claimant, '--claim-token', IDLE_TOKEN, '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
});

test('#17685 lease --json gives a session checker the owner record and its status with the token', async () => {
  const owner = { provider: 'claude', nativeId: 'session-1', host: 'mini', cwd: '/work/a', version: 1 };
  const { deps, stdout } = claimDeps({ comments: [
    { body: `Log · claimed: w · x\nClaim token: ${IDLE_TOKEN}\nClaim owner: ${JSON.stringify(owner)}`, created_at: '2026-09-25T11:00:00Z' },
  ] });
  assert.equal(await run(['lease', '5', '--json', '--repo', REPO], deps), EXIT_CODES.OK);
  const data = JSON.parse(stdout.text());
  assert.deepEqual([data.active.token, data.active.owner, data.active.ownerStatus], [IDLE_TOKEN, owner, 'valid']);
});

test('#17685 report --claims-only lists quiet claims without branch lookups and its repair names the evidence handoff, not claim', async () => {
  const issues = [quietClaimIssue(8)];
  const comments = new Map([[8, rawArrayPages([[quietClaimComment(8, 108, `Log · claimed: feature-x · widgets · checkout-abcd1234\nClaim token: ${IDLE_TOKEN}`)]])]]);
  const { deps, stdout, calls } = claimsOnlyDeps({ issues, comments });
  deps.ghAsync = ((inner) => (args) => (String(args[1] || '').includes('/commits?') ? { status: 1, stdout: '', stderr: 'HTTP 500' } : inner(args)))(deps.ghAsync);
  assert.equal(await run(['report', '--claims-only', '--json', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.claimedButQuiet.map((c) => c.number), [8]);
  assert.equal(calls.some((a) => String(a[1] || '').includes('/commits?')), false);
  const repair = data.repairableFindings[0].repair;
  assert.match(repair, /held/);
  assert.ok(repair.includes('log 8 handoff') && repair.includes('--claim-token'), repair);
  assert.doesNotMatch(repair, /allow takeover/);
});
