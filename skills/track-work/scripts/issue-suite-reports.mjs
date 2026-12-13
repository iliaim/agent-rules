import test from 'node:test';
import searchFixtures from './issue-test-search-fixtures.mjs';
import coreFixtures from './issue-test-support.mjs';
import claimFixtures from './issue-test-claim-fixtures.mjs';
import closeFixtures from './issue-test-close-fixtures.mjs';
import reportFixtures from './issue-test-report-fixtures.mjs';

const support = { ...coreFixtures, ...claimFixtures, ...closeFixtures, ...reportFixtures, ...searchFixtures };

const {
  assert,
  fs,
  join,
  createHash,
  run,
  EXIT_CODES,
  REPO,
  isCmd,
  routerGh,
  makeDeps,
  okJson,
  rawJsonDocuments,
  rawArrayPages,
  okPrJson,
  emptyComments,
  claimGitMock,
  NATIVE_OWNER,
  ownerBody,
  ownerDecisionComment,
  CLOSE_BODY,
  reportDeps,
  parentLinkedVerifyDeps,
  closedOnDay,
  closedPopulationRoute,
  LANE_ISSUES,
  report59Candidates,
  quietClaimComment,
  quietClaimIssue,
  claimsOnlyDeps,
  rawSearch,
  searchEnvelope,
  completeSearchIssue,
  validSearchEnvelope
} = support;

test('report: rejects issue-list records that are PR-shaped or have mixed canonical URLs', async () => {
  for (const issue of [
    { number: 1, title: 'pull-shaped', state: 'open', body: '', labels: [], html_url: `https://github.com/${REPO}/pull/1`, url: `https://api.github.com/repos/${REPO}/pulls/1` },
    { number: 2, title: 'mixed identity', state: 'open', body: '', labels: [], html_url: `https://github.com/${REPO}/issues/2`, url: `https://api.github.com/repos/other/widgets/issues/2` },
    { number: 3, title: 'wrong pull marker', state: 'open', body: '', labels: [], html_url: `https://github.com/${REPO}/issues/3`, url: `https://api.github.com/repos/${REPO}/issues/3`, pull_request: { html_url: `https://github.com/${REPO}/pull/3`, url: 'https://api.github.com/repos/other/widgets/pulls/3' } },
  ]) {
    const { deps } = makeDeps({
      gh: routerGh([[(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), searchEnvelope([{ incomplete_results: false, total_count: 1, items: [issue] }])]]),
    });
    assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE, issue.title);
  }
});

test('report: treats a status-zero PR response with the wrong identity as incomplete', async () => {
  const closed = {
    number: 42, title: 'work', labels: [{ name: 'type:bug' }], state_reason: 'completed',
    created_at: '2026-09-01T00:00:00Z', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z',
    events_url: `https://api.github.com/repos/${REPO}/issues/42/timeline`, body: '## Acceptance criteria\n- [ ] AC1: x\n',
  };
  const { deps, stdout } = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue(closed, true)])],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([{ body: `Log · verified: AC1 ✔ PR proof passed https://github.com/${REPO}/pull/9`, created_at: '2026-09-23T00:00:00Z', html_url: 'https://x/comment' }])],
    [(a) => isCmd(a, 'api') && a[1].includes('/pulls/9'), okPrJson(8, { merged_at: '2026-09-23T00:00:00Z', title: 'Fix #42', body: '' })],
  ]) });
  const code = await run(['report', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /incomplete|truncated/i);
});

test('report: rejects issue-list records bound to another repository or number', async () => {
  for (const item of [
    { number: 1, html_url: 'https://github.com/other/widgets/issues/1' },
    { number: 1, html_url: `https://github.com/${REPO}/issues/2` },
  ]) {
    const { deps } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), searchEnvelope([{
        incomplete_results: false,
        total_count: 1,
        items: [{ ...item, state: 'open', title: 'wrong identity', body: '', labels: [], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-20T00:00:00Z' }],
      }])],
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([])],
    ]) });
    assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  }
});

test('report: prints the backlog line against the configured budget', async () => {
  const { deps, stdout } = reportDeps({
    open: [{ number: 1, title: 'a', labels: [], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z' }],
    settingsJson: { openIssueBudget: 5 },
  });
  const code = await run(['report', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /Backlog: 1 open . budget 5 \(under by 4\)/);
});

test('report: --since narrows the closed-as-done search window', async () => {
  const { deps, calls } = reportDeps({ closed: [] });
  const code = await run(['report', '--repo', REPO, '--since', '2026-09-20'], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.ok(calls.some((args) => args.some((value) => String(value).includes('closed%3A%3E%3D2026-09-20'))));
});

test('report: exposes an actionable repair for a complete quiet-claim audit', async () => {
  const issue = completeSearchIssue({
    number: 8,
    title: 'quiet work',
    body: '',
    labels: [],
    created_at: '2026-09-01T00:00:00Z',
    updated_at: '2026-09-01T00:00:00Z',
  });
  const { deps, stdout } = makeDeps();
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen') && !a[1].includes('in%3Acomments'), validSearchEnvelope([issue])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('in%3Acomments'), validSearchEnvelope([issue])],
    [(a) => isCmd(a, 'api') && a[1].includes('state%3Aclosed'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/commits?'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([
      { body: 'Log · claimed: someone · repo', created_at: '2026-09-15T00:00:00Z' },
    ])],
  ]);
  const code = await run(['report', '--repo', REPO, '--json'], deps);
  assert.equal(code, EXIT_CODES.OK);
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.claimedButQuiet, [{ number: 8, ageDays: 10.5 }]);
  assert.equal(data.coverage.quietClaims.complete, true);
  assert.deepEqual(data.repairableFindings, [{
    kind: 'quiet-claim',
    number: 8,
    ageDays: 10.5,
    repair: "held until its holder hands off; if you hold evidence that the claimant's session has ended (session gone: a provider or host record that the session named on the claim stopped, not quiet activity or a failed lookup), read the token with `lease 8 --json`, then run `log 8 handoff 'stopped (session gone): <session, state, source, time>; next: ...; uncommitted: ...' --as 'someone · repo' --claim-token '<token>'` (add --repo acme/widgets).",
  }]);
});

test('report: audits 31 closures without the old shared-budget cutoff', async () => {
  const closed = Array.from({ length: 31 }, (_, index) => ({
    number: index + 1,
    title: `closed ${index}`,
    labels: [{ name: 'type:change' }],
    body: '## Acceptance criteria\n- [ ] AC1: x\n',
  }));
  const { deps, stdout } = reportDeps({ closed });
  const code = await run(['report', '--repo', REPO, '--json'], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.coverage.closedAsDone, { eligible: 31, examined: 31, callsUsed: 63, complete: true });
  assert.equal(data.repairableFindings.filter((finding) => finding.kind === 'closed-as-done').length, 31);
  assert.deepEqual(data.truncatedSections, []);
});

test('report: closed repair hints emit one evidence command per missing AC', async () => {
  const { deps, stdout } = reportDeps({
    closed: [{
      number: 9,
      title: 'closed with two missing criteria',
      labels: [{ name: 'type:change' }],
      body: '## Acceptance criteria\n- [ ] AC1: first\n- [ ] AC2: second\n',
    }],
  });
  const code = await run(['report', '--repo', REPO, '--json'], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.repairableFindings, [{
    kind: 'closed-as-done',
    number: 9,
    missing: ['1', '2'],
    repair: 'reopen #9; run "issue.mjs log 9 verified \'AC1 ✔ scenario/result/context <url>\' --repo acme/widgets"; run "issue.mjs log 9 verified \'AC2 ✔ scenario/result/context <url>\' --repo acme/widgets"; close it again with the completed evidence.',
  }]);
});

test('report: consumes GitHub issue-search envelopes instead of mixed issue/PR pages', async () => {
  const issue = {
    number: 1,
    title: 'real work',
    state: 'open',
    body: '',
    labels: [],
    html_url: `https://github.com/${REPO}/issues/1`,
    url: `https://api.github.com/repos/${REPO}/issues/1`,
    created_at: '2026-09-01T00:00:00Z',
    updated_at: '2026-09-01T00:00:00Z',
    pull_request: null,
  };
  const search = (items) => ({
    ...rawSearch([{ incomplete_results: false, total_count: items.length, items }]),
  });
  const { deps, stdout } = makeDeps({
    git: claimGitMock(),
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), search([issue])],
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), search([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      emptyComments,
    ]),
  });
  const code = await run(['report', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /Backlog: 1 open/);
  assert.match(deps.gh.calls[0][1], /repo%3Aacme%2Fwidgets%20is%3Aissue%20state%3Aopen/);
});

test('report: rejects an empty slurped issue-search response', async () => {
  const { deps } = makeDeps({
    git: claimGitMock(),
    gh: routerGh([[(a) => isCmd(a, 'api') && a[1].includes('search/issues?q='), { _rawFixture: true, status: 0, stdout: '[]', stderr: '' }]]),
  });
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
});

test('report: rejects inconsistent totals across issue-search pages', async () => {
  const pages = [
    { incomplete_results: false, total_count: 2, items: [] },
    { incomplete_results: false, total_count: 3, items: [] },
  ];
  const { deps } = makeDeps({
    git: claimGitMock(),
    gh: routerGh([[(a) => isCmd(a, 'api') && a[1].includes('search/issues?q='), {
      ...rawJsonDocuments(pages),
    }]]),
  });
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
});

test('report: validates raw issue-search completeness and truncation flags', async (t) => {
  const cases = [
    ['incomplete-results flag', { incomplete_results: true, total_count: 0, items: [] }],
    ['non-boolean completeness flag', { incomplete_results: 'false', total_count: 0, items: [] }],
    ['result count beyond the returned page', { incomplete_results: false, total_count: 1001, items: [] }],
  ];
  for (const [name, envelope] of cases) {
    await t.test(name, async () => {
      const { deps } = makeDeps({
        git: claimGitMock(),
        gh: routerGh([[(a) => isCmd(a, 'api') && a[1].includes('search/issues?q='), rawSearch([envelope])]]),
      });
      assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
    });
  }
});

test('report: rejects duplicate issue numbers across search pages', async () => {
  const issue = {
    number: 1,
    title: 'duplicate work',
    state: 'open',
    body: '',
    labels: [],
    html_url: `https://github.com/${REPO}/issues/1`,
    url: `https://api.github.com/repos/${REPO}/issues/1`,
    created_at: '2026-09-01T00:00:00Z',
    updated_at: '2026-09-24T00:00:00Z',
  };
  const { deps } = makeDeps({
    git: claimGitMock(),
    gh: routerGh([[(a) => isCmd(a, 'api') && a[1].includes('state%3Aopen'), rawSearch([
      { incomplete_results: false, total_count: 2, items: [issue] },
      { incomplete_results: false, total_count: 2, items: [{ ...issue }] },
    ])]]),
  });
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
});

test('report: rejects a complete search response beyond GitHub’s 1000-result ceiling', async () => {
  const issue = (number) => ({
    number,
    title: `work ${number}`,
    state: 'open',
    body: '',
    labels: [],
    html_url: `https://github.com/${REPO}/issues/${number}`,
    url: `https://api.github.com/repos/${REPO}/issues/${number}`,
    created_at: '2026-09-01T00:00:00Z',
    updated_at: '2026-09-24T00:00:00Z',
  });
  const items = Array.from({ length: 1001 }, (_, index) => issue(index + 1));
  const { deps } = makeDeps({
    git: claimGitMock(),
    gh: routerGh([[(a) => isCmd(a, 'api') && a[1].includes('state%3Aopen'), rawSearch([
      { incomplete_results: false, total_count: items.length, items },
    ])]]),
  });
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
});

test('report: reads an over-ceiling closed population through complete day windows', async () => {
  const population = [
    ...Array.from({ length: 600 }, (_, index) => closedOnDay(index + 1, '2026-10-01')),
    ...Array.from({ length: 500 }, (_, index) => closedOnDay(601 + index, '2026-10-02')),
  ];
  const { deps, stdout } = makeDeps({ git: claimGitMock() });
  deps.now = () => new Date('2026-10-03T12:00:00Z');
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('state%3Aopen'), rawSearch([{ incomplete_results: false, total_count: 0, items: [] }])],
    closedPopulationRoute(population),
    [(a) => isCmd(a, 'api') && a[1].includes('/commits?'), okJson([])],
    emptyComments,
  ]);
  const code = await run(['report', '--repo', REPO, '--json', '--since', '2026-10-01'], deps);
  const data = JSON.parse(stdout.text());
  assert.equal(data.coverage.closedAsDone.complete, true, 'every closed issue in the population is read');
  assert.deepEqual(data.coverage.closedAsDone, { eligible: 0, examined: 0, callsUsed: 5, complete: true });
  assert.notEqual(code, EXIT_CODES.INCOMPLETE);
});

test('report: refuses an over-ceiling closed population that one day cannot split', async () => {
  const population = Array.from({ length: 1100 }, (_, index) => closedOnDay(index + 1, '2026-10-01'));
  const { deps, stdout } = makeDeps({ git: claimGitMock() });
  deps.now = () => new Date('2026-10-03T12:00:00Z');
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('state%3Aopen'), rawSearch([{ incomplete_results: false, total_count: 0, items: [] }])],
    closedPopulationRoute(population),
    [(a) => isCmd(a, 'api') && a[1].includes('/commits?'), okJson([])],
    emptyComments,
  ]);
  const code = await run(['report', '--repo', REPO, '--json', '--since', '2026-10-01'], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  const data = JSON.parse(stdout.text());
  assert.equal(data.coverage.closedAsDone.complete, false);
  assert.equal(data.flow.partial, true, 'an unreadable closed-issue list marks flow partial');
  const text = reportDeps({ open: [] });
  text.deps.now = deps.now;
  text.deps.gh = deps.gh;
  await run(['report', '--repo', REPO, '--since', '2026-10-01'], text.deps);
  assert.match(text.stdout.text(), /Flow \([^)]*PARTIAL: the closed-issue list could not be read/);
});

test('report: validates raw closed-issue identity and state fields', async (t) => {
  const closedIssue = {
    number: 1,
    title: 'closed work',
    state: 'closed',
    body: '',
    labels: [],
    html_url: `https://github.com/${REPO}/issues/1`,
    url: `https://api.github.com/repos/${REPO}/issues/1`,
    created_at: '2026-09-01T00:00:00Z',
    updated_at: '2026-09-24T00:00:00Z',
    state_reason: 'completed',
    closed_at: '2026-09-24T00:00:00Z',
    timeline_url: `https://api.github.com/repos/${REPO}/issues/1/timeline`,
  };
  const cases = [
    ['canonical issue identity', { ...closedIssue, html_url: 'https://github.com/other/repo/issues/1' }],
    ['closed state', { ...closedIssue, state: 'open' }],
    ['closed state reason', { ...closedIssue, state_reason: undefined }],
  ];
  for (const [name, issue] of cases) {
    await t.test(name, async () => {
      const { deps } = makeDeps({
        git: claimGitMock(),
        gh: routerGh([
          [(a) => isCmd(a, 'api') && a[1].includes('state%3Aopen'), rawSearch([{ incomplete_results: false, total_count: 0, items: [] }])],
          [(a) => isCmd(a, 'api') && a[1].includes('state%3Aclosed'), rawSearch([{ incomplete_results: false, total_count: 1, items: [issue] }])],
        ]),
      });
      assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
    });
  }
});

test('report: reads raw multi-page issue-search envelopes without fixture conversion', async () => {
  const issue = (number) => ({
    number,
    title: `work ${number}`,
    state: 'open',
    body: '',
    labels: [],
    html_url: `https://github.com/${REPO}/issues/${number}`,
    url: `https://api.github.com/repos/${REPO}/issues/${number}`,
    created_at: '2026-09-01T00:00:00Z',
    updated_at: '2026-09-24T00:00:00Z',
  });
  const { deps, stdout } = makeDeps({
    git: claimGitMock(),
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1].includes('state%3Aopen'), rawSearch([
        { incomplete_results: false, total_count: 2, items: [issue(1)] },
        { incomplete_results: false, total_count: 2, items: [issue(2)] },
      ])],
      [(a) => isCmd(a, 'api') && a[1].includes('state%3Aclosed'), rawSearch([{ incomplete_results: false, total_count: 0, items: [] }])],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      emptyComments,
    ]),
  });
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(stdout.text(), /Backlog: 2 open/);
});

test('report: excludes issues whose title starts with an automation prefix', async () => {
  const { deps, stdout } = reportDeps({
    open: [
      { number: 1, title: 'real work', labels: [], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z' },
      { number: 2, title: '[bot-alert] noise', labels: [], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z' },
    ],
    settingsJson: { automationTitlePrefixes: ['[bot-alert]'] },
  });
  const code = await run(['report', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /Backlog: 1 open/);
});

test('report: openIssueBudgetCounts counts only Now + Decisions, not Waiting, Alerts or the pinned report', async () => {
  const { deps, stdout } = reportDeps({ open: LANE_ISSUES, settingsJson: { openIssueBudgetCounts: ['now', 'decisions'] } });
  assert.equal(await run(['report', '--json', '--repo', REPO], deps), EXIT_CODES.OK);
  const data = JSON.parse(stdout.text());
  // 1, 2 (Now) + 3, 8 (Decisions); 4, 5 Waiting; 6 Alerts; 7 pinned.
  assert.equal(data.backlog.open, 4);
  assert.deepEqual(data.backlog.counts, ['now', 'decisions']);
});

test('report: lane precedence is Alerts > Waiting > Decisions > Now, and Waiting/Alerts can be counted', async () => {
  const owner = [{ name: 'needs:owner' }];
  const open = [
    { number: 1, title: 'Verify: owner check', labels: owner },
    { number: 2, title: 'parked owner call', labels: [...owner, { name: 'waiting' }] },
    { number: 3, title: '[event-lifecycle] stuck', labels: [{ name: 'waiting' }] },
    { number: 4, title: '[bot-alert] x', labels: owner },
  ];
  const count = async (lanes) => {
    const { deps, stdout } = reportDeps({ open, settingsJson: { automationTitlePrefixes: ['[event-lifecycle]'], openIssueBudgetCounts: lanes } });
    assert.equal(await run(['report', '--json', '--repo', REPO], deps), EXIT_CODES.OK);
    return JSON.parse(stdout.text()).backlog.open;
  };
  assert.equal(await count(['decisions']), 0);
  assert.equal(await count(['waiting']), 2);
  assert.equal(await count(['alerts']), 2);
});

test('report: without openIssueBudgetCounts every non-automation issue counts, and the text says so', async () => {
  const { deps, stdout } = reportDeps({ open: LANE_ISSUES, settingsJson: { automationTitlePrefixes: ['[bot-alert]'] } });
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(stdout.text(), /^Backlog: 7 open · budget 100/);
  assert.match(stdout.text(), /Budget counts: all open issues except automation \(no openIssueBudgetCounts/);
});

test('report: the text budget line names the counted lanes', async () => {
  const { deps, stdout } = reportDeps({ open: LANE_ISSUES, settingsJson: { openIssueBudgetCounts: ['now', 'decisions'] } });
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(stdout.text(), /^Backlog: 4 open · budget 100 \(under by 96\)\nBudget counts: now \+ decisions/);
});

test('report: flags an open Verify: issue whose Check when date has passed', async () => {
  const { deps, stdout } = reportDeps({
    open: [{
      number: 3, title: 'Verify: odds still correct', labels: [], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z',
      body: '## Check when\n2020-01-01\n',
    }],
  });
  const code = await run(['report', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /Verify checks overdue: 1 . #3/);
});

test('report: overdue Verify uses the local date, not UTC, for "today"', async () => {
  const prevTZ = process.env.TZ;
  process.env.TZ = 'Pacific/Kiritimati'; // UTC+14: 2026-09-25T12:00:00Z local-dates to 2026-09-26 there
  try {
    const { deps, stdout } = reportDeps({
      open: [{
        number: 3, title: 'Verify: odds still correct', labels: [], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z',
        body: '## Check when\n2026-09-25\n',
      }],
    });
    const code = await run(['report', '--repo', REPO], deps);
    assert.equal(code, EXIT_CODES.OK);
    // Under UTC "today" (2026-09-25) this Check-when date would NOT be overdue (equal, not less);
    // under the local "today" (2026-09-26 in this zone) it is overdue.
    assert.match(stdout.text(), /Verify checks overdue: 1 . #3/);
  } finally {
    process.env.TZ = prevTZ;
  }
});

test('report: flags an open parent whose children are all closed', async () => {
  const { deps, stdout } = reportDeps({
    open: [{
      number: 4, title: 'Epic: relaunch', labels: [], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z',
      sub_issues_summary: { total: 2, completed: 2 },
    }],
  });
  const code = await run(['report', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /Open parents whose children are all closed: 1 . #4/);
  // Closed children are a prompt to check the parent, not proof it is done.
  assert.match(stdout.text(), /check each parent's own criteria before closing/);
});

test('report: detects a legacy tracker file at the repo root', async () => {
  const { deps, stdout } = reportDeps({ legacyFile: 'TASKS.md' });
  const code = await run(['report', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /Legacy trackers present: TASKS\.md/);
});

test('report: excludes a closed issue whose updated_at is recent but closed_at is old (7d window uses closed_at)', async () => {
  const { deps, stdout } = reportDeps({
    open: [],
    closed: [{
      number: 20, title: 'old work', labels: [{ name: 'type:bug' }], state_reason: 'completed',
      closed_at: '2026-08-01T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', body: '## Acceptance criteria\n- [ ] AC1: x\n',
    }],
  });
  const code = await run(['report', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /Closed as done \(last 7d\) with missing or incomplete acceptance evidence: 0/);
});

test('report: admits duplicate and not_planned closure reasons without treating them as completed work', async () => {
  const { deps, stdout, calls } = reportDeps({
    closed: [
      {
        number: 20, title: 'Investigate: observed audit failure', labels: [{ name: 'type:task' }],
        state_reason: 'completed',
        body: '## Findings\nObserved failure\n## Recommendation\nApply bounded fix\n## Follow-ups\nNone\n',
      },
      {
        number: 21, title: 'Duplicate report', labels: [{ name: 'type:bug' }],
        state_reason: 'duplicate', body: '## Acceptance criteria\n- [ ] AC1: Original obligation\n',
      },
      {
        number: 22, title: 'Declined work', labels: [{ name: 'type:bug' }],
        state_reason: 'not_planned', body: '## Acceptance criteria\n- [ ] AC1: Declined obligation\n',
      },
    ],
  });
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.OK);
  const data = JSON.parse(stdout.text());
  assert.ok(data.coverage.closedAsDone.eligible > 0);
  assert.deepEqual(data.coverage.closedAsDone, { eligible: 1, examined: 1, callsUsed: 3, complete: true });
  assert.deepEqual(data.closedWithMissingEvidence, []);
  assert.equal(calls.some((a) => a[1] === `repos/${REPO}/issues/20/comments`), true);
  assert.equal(calls.some((a) => a[1] === `repos/${REPO}/issues/21/comments`), false);
  assert.equal(calls.some((a) => a[1] === `repos/${REPO}/issues/22/comments`), false);
});

test('report: unknown closed state reasons fail closed instead of disappearing from the audit', async () => {
  const { deps, stdout } = reportDeps({
    closed: [{ number: 21, title: 'malformed close', labels: [], state_reason: 'mystery' }],
  });
  const code = await run(['report', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /closed-as-done review/);
});

test('report: a PR title containing #4242 does not satisfy an issue #42 reference (word boundary)', async () => {
  const closedIssue = {
    number: 42, title: 'work', labels: [{ name: 'type:bug' }], state_reason: 'completed',
    created_at: '2026-09-01T00:00:00Z', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/42/timeline`, body: '## Acceptance criteria\n- [ ] AC1: x\n',
  };
  const { deps, stdout } = makeDeps();
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue(closedIssue, true)])],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/42/comments`, okJson([
      { body: `Log · verified: AC1 ✔ PR proof passed https://github.com/${REPO}/pull/9`, created_at: '2026-09-23T00:00:00Z', html_url: 'https://github.com/acme/widgets/issues/42#issuecomment-9' },
    ])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/pulls/9`, okPrJson(9, { merged_at: '2026-09-23T00:00:00Z', title: 'Fix #4242 typo', body: '' })],
  ]);
  const code = await run(['report', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  const text = stdout.text();
  assert.match(text, /Evidence that doesn't belong: 1/);
  assert.match(text, /PR #9: does not reference #42/);
});

test('report: a foreign qualified issue reference is not evidence for a local issue', async () => {
  const closedIssue = {
    number: 42, title: 'work', labels: [{ name: 'type:bug' }], state_reason: 'completed',
    created_at: '2026-09-01T00:00:00Z', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/42/timeline`, body: '## Acceptance criteria\n- [ ] AC1: x\n',
  };
  const { deps, stdout } = makeDeps();
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue(closedIssue, true)])],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/42/comments`, okJson([
      { body: `Log · verified: AC1 ✔ PR proof passed https://github.com/${REPO}/pull/9`, created_at: '2026-09-23T00:00:00Z', html_url: `https://github.com/${REPO}/issues/42#issuecomment-9` },
    ])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/pulls/9`, okPrJson(9, { merged_at: '2026-09-23T00:00:00Z', title: 'Deliver the fix', body: 'Refs other/widgets#42' })],
  ]);
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /PR #9: does not reference #42/);
});

test('report: a merged PR that negates an issue reference does not prove delivery', async () => {
  const closedIssue = {
    number: 42, title: 'work', labels: [{ name: 'type:bug' }], state_reason: 'completed',
    created_at: '2026-09-01T00:00:00Z', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/42/timeline`, body: '## Acceptance criteria\n- [ ] AC1: x\n',
  };
  const { deps, stdout } = makeDeps();
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue(closedIssue, true)])],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/42/comments`, okJson([
      { body: `Log · verified: AC1 ✔ PR proof passed https://github.com/${REPO}/pull/10`, created_at: '2026-09-23T00:00:00Z', html_url: 'https://github.com/acme/widgets/issues/42#issuecomment-10' },
    ])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/pulls/10`, okPrJson(10, { merged_at: '2026-09-23T00:00:00Z', title: 'Unrelated change', body: `This change references https://github.com/${REPO}/issues/42 but does not address it.` })],
  ]);
  const code = await run(['report', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /PR #10: does not reference #42/);
});

test('report: checks every PR link cited in a verified comment, not just the first', async () => {
  const closedIssue = {
    number: 42, title: 'work', labels: [{ name: 'type:bug' }], state_reason: 'completed',
    created_at: '2026-09-01T00:00:00Z', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/42/timeline`, body: '## Acceptance criteria\n- [ ] AC1: x\n- [ ] AC2: y\n',
  };
  const { deps, stdout } = makeDeps();
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue(closedIssue, true)])],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/42/comments`, okJson([
      { body: `Log · verified: AC1 ✔ PR proof passed https://github.com/${REPO}/pull/5\nAC2 ✔ PR proof passed https://github.com/${REPO}/pull/6`, created_at: '2026-09-23T00:00:00Z', html_url: 'https://github.com/acme/widgets/issues/42#issuecomment-5' },
    ])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/pulls/5`, okPrJson(5, { merged_at: '2026-09-23T00:00:00Z', title: 'Fix #42', body: '' })],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/pulls/6`, okPrJson(6, { merged_at: null, title: 'Fix #42', body: '' })],
  ]);
  const code = await run(['report', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /PR #6: not merged/);
});

test('report: matches a PR link case-insensitively', async () => {
  const closedIssue = {
    number: 42, title: 'work', labels: [{ name: 'type:bug' }], state_reason: 'completed',
    created_at: '2026-09-01T00:00:00Z', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/42/timeline`, body: '## Acceptance criteria\n- [ ] AC1: x\n',
  };
  const { deps, stdout } = makeDeps();
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue(closedIssue, true)])],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/42/comments`, okJson([
      { body: `Log · verified: AC1 ✔ PR proof passed https://www.GitHub.COM/${REPO}/PULL/7`, created_at: '2026-09-23T00:00:00Z', html_url: 'https://github.com/acme/widgets/issues/42#issuecomment-7' },
    ])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/pulls/7`, okPrJson(7, { merged_at: null, title: '', body: '' })],
  ]);
  const code = await run(['report', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /PR #7: not merged/);
});

test('report: rejects a verified PR link that points at another repository', async () => {
  const closedIssue = {
    number: 42, title: 'work', labels: [{ name: 'type:bug' }], state_reason: 'completed',
    created_at: '2026-09-01T00:00:00Z', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z',
    events_url: `https://api.github.com/repos/${REPO}/issues/42/timeline`, body: '## Acceptance criteria\n- [ ] AC1: x\n',
  };
  const { deps, stdout } = makeDeps();
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue(closedIssue, true)])],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/42/comments`, okJson([
      { body: 'Log · verified: AC1 ✔ PR proof passed https://github.com/other/widgets/pull/9', created_at: '2026-09-23T00:00:00Z', html_url: 'https://github.com/acme/widgets/issues/42#issuecomment-9' },
    ])],
  ]);
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /PR #other\/widgets#9: references a different repository/);
});

test('report: evidence posted after closure cannot satisfy the closed issue', async () => {
  const closedIssue = {
    number: 43, title: 'work', labels: [{ name: 'type:bug' }], state_reason: 'completed',
    created_at: '2026-09-01T00:00:00Z', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z',
    events_url: `https://api.github.com/repos/${REPO}/issues/43/timeline`, body: '## Acceptance criteria\n- [ ] AC1: x\n',
  };
  const { deps, stdout } = makeDeps();
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue(closedIssue, true)])],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/43/comments`, okJson([
      { body: 'Log · verified: AC1 ✔ scenario passed https://x/proof', created_at: '2026-09-25T00:00:00Z', html_url: 'https://github.com/acme/widgets/issues/43#issuecomment-9' },
    ])],
  ]);
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
  assert.deepEqual(JSON.parse(stdout.text()).closedWithMissingEvidence, [{ number: 43, missing: ['1'] }]);
});

test('report: a Verify closure must point to an existing referenced issue', async () => {
  const closedIssue = {
    number: 44, title: 'Verify: production check', labels: [{ name: 'type:task' }], state_reason: 'completed',
    created_at: '2026-09-01T00:00:00Z', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z',
    events_url: `https://api.github.com/repos/${REPO}/issues/44/timeline`, body: '## What to confirm\nThe production check\n',
  };
  const { deps, stdout } = makeDeps();
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue(closedIssue, true)])],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/44/comments`, okJson([
      { body: 'Done: pass: checked #999\nEvidence: none recorded', created_at: '2026-09-23T00:00:00Z', html_url: 'https://github.com/acme/widgets/issues/44#issuecomment-9' },
    ])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/999`, { status: 0, stdout: '{}', stderr: '' }],
  ]);
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Closed as done .* 1 — #44/);
});

test('report: a Verify closure cannot use the closed issue as its own evidence pointer', async () => {
  const closedIssue = {
    number: 45, title: 'Verify: production check', labels: [{ name: 'type:task' }], state_reason: 'completed',
    created_at: '2026-09-01T00:00:00Z', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z',
    events_url: `https://api.github.com/repos/${REPO}/issues/45/timeline`, body: '## What to confirm\nThe production check\n',
  };
  const { deps, stdout } = makeDeps();
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue(closedIssue, true)])],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/45/comments`, okJson([
      { body: `Done: pass: checked https://github.com/${REPO}/issues/45\nEvidence: none recorded`, created_at: '2026-09-23T00:00:00Z', html_url: 'https://github.com/acme/widgets/issues/45#issuecomment-9' },
    ])],
  ]);
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Closed as done .* 1 — #45/);
});

test('report: a Decide answer must resolve its issue pointer', async () => {
  const closedIssue = {
    number: 46, title: 'Decide: production path', labels: [{ name: 'type:task' }], state_reason: 'completed',
    created_at: '2026-09-01T00:00:00Z', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z',
    events_url: 'https://api.github.com/repos/' + REPO + '/issues/46/timeline', body: '## Decision\nChoose the path.\n\nAnswer: #999\n',
  };
  const { deps, stdout } = makeDeps();
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue(closedIssue, true)])],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === 'repos/' + REPO + '/issues/46/comments', okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === 'repos/' + REPO + '/issues/999', { status: 0, stdout: '{}', stderr: '' }],
  ]);
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Closed as done .* 1 — #46/);
});

test('report: lists open issues whose active claim has been quiet for staleClaimDays+ days', async () => {
  const { deps, stdout } = makeDeps();
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([
      completeSearchIssue({ number: 8, title: 'quiet work', body: '', labels: [], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z' }),
    ])],
    [(a) => isCmd(a, 'api') && a[1].includes('/commits?'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([
      { body: 'Log · claimed: someone · repo', created_at: '2026-09-15T00:00:00Z' },
    ])],
  ]);
  const code = await run(['report', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /Claimed but quiet 3\+ days: 1 . #8\(10\.5d\)/);
});

test('report marks quiet-claim coverage incomplete when reopen history is unavailable', async () => {
  const { deps, stdout } = reportDeps({ open: [{ number: 8, title: 'quiet work' }] });
  const base = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'api') && String(args[1]).endsWith('/timeline')) return { status: 1, stdout: '', stderr: 'temporary timeline failure' };
    if (isCmd(args, 'api') && String(args[1]).endsWith('/comments')) return okJson([
      { body: 'Log · claimed: worker · repo\nClaim token: 11111111-1111-4111-8111-111111111111', created_at: '2026-09-15T00:00:00Z' },
    ]);
    return base(args, opts);
  };
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
  const data = JSON.parse(stdout.text());
  assert.equal(data.coverage.quietClaims.complete, false);
  assert.deepEqual(data.truncatedSections, ['quiet-claims review']);
  assert.deepEqual(data.repairableFindings, []);
});

test('report compares a fractional stale threshold before rounding display age', async () => {
  const { deps, stdout, repoDir } = reportDeps({
    open: [{ number: 8, title: 'quiet work' }],
    settingsJson: { staleClaimDays: 0.25 },
  });
  fs.writeFileSync(join(repoDir, '.github', 'track-work.json'), JSON.stringify({ staleClaimDays: 0.25 }));
  const comments = [{ body: 'Log · claimed: feature-x · widgets', created_at: '2026-09-25T05:00:00Z' }];
  const base = deps.gh;
  deps.gh = (args, opts) => isCmd(args, 'api') && args[1].includes('/comments') ? okJson(comments) : base(args, opts);
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(stdout.text(), /Claimed but quiet 0\.25\+ days: 1 .*#8\(0\.3d\)/);
});

test('report applies the six-hour stale threshold at its exact boundary', async () => {
  const nowMs = Date.parse('2026-09-25T12:00:00Z');
  const hour = 60 * 60 * 1000;
  const ageMsByIssue = { 1: 6 * hour - 1000, 2: 6 * hour, 3: 12 * hour, 4: 24 * hour };
  const { deps, stdout, repoDir } = reportDeps({
    open: Object.keys(ageMsByIssue).map((number) => ({ number: Number(number), title: `quiet work ${number}` })),
    settingsJson: { staleClaimDays: 0.25 },
  });
  deps.now = () => new Date(nowMs);
  fs.writeFileSync(join(repoDir, '.github', 'track-work.json'), JSON.stringify({ staleClaimDays: 0.25 }));
  const base = deps.gh;
  deps.gh = (args, opts) => {
    const commentsRoute = isCmd(args, 'api') && /\/issues\/(\d+)\/comments/.exec(args[1]);
    if (commentsRoute) {
      const createdAt = new Date(nowMs - ageMsByIssue[commentsRoute[1]]).toISOString();
      return okJson([{ body: 'Log · claimed: feature-x · widgets', created_at: createdAt }]);
    }
    return base(args, opts);
  };
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.OK);
  assert.deepEqual(JSON.parse(stdout.text()).claimedButQuiet.map(({ number }) => number), [2, 3, 4]);
});

test('report: does not list an open issue whose claim was released by a handoff', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const { deps, stdout } = makeDeps();
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([
      completeSearchIssue({ number: 8, title: 'quiet work', body: '', labels: [], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z' }),
    ])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].endsWith('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([
      { body: `Log · claimed: someone · repo\nClaim token: ${token}`, created_at: '2026-09-10T00:00:00Z' },
      { body: `Log · handoff: stopped here, next up X, no uncommitted work\nClaim token: ${token}\nClaim identity: someone · repo`, created_at: '2026-09-11T00:00:00Z' },
    ])],
  ]);
  const code = await run(['report', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /Claimed but quiet 3\+ days: 0/);
});

test('report: never checks or prints criteria-changed-after-claim (the GraphQL check was removed)', async () => {
  const { deps, stdout } = reportDeps({ open: [], closed: [] });
  const code = await run(['report', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.doesNotMatch(stdout.text(), /Criteria changed after claim/);
});

test('report --json: excludes criteriaChangedAfterClaim and includes claimedButQuiet', async () => {
  const { deps, stdout } = reportDeps({ open: [], closed: [] });
  const code = await run(['report', '--repo', REPO, '--json'], deps);
  assert.equal(code, EXIT_CODES.OK);
  const data = JSON.parse(stdout.text());
  assert.ok(!('criteriaChangedAfterClaim' in data));
  assert.ok('claimedButQuiet' in data);
});

test('report: never issues a write command or a graphql call', async () => {
  const { deps, calls } = reportDeps({
    open: [{ number: 1, title: 'a', labels: [], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z', body: 'Possible duplicates: #2' }],
    closed: [],
  });
  const code = await run(['report', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  for (const args of calls) {
    assert.ok(!isCmd(args, 'issue', 'create'), `unexpected write: ${args.join(' ')}`);
    assert.ok(!isCmd(args, 'issue', 'edit'), `unexpected write: ${args.join(' ')}`);
    assert.ok(!isCmd(args, 'issue', 'close'), `unexpected write: ${args.join(' ')}`);
    assert.ok(!isCmd(args, 'issue', 'comment'), `unexpected write: ${args.join(' ')}`);
    assert.ok(!isCmd(args, 'label', 'create'), `unexpected write: ${args.join(' ')}`);
    assert.ok(!(args.includes('-X') && ['POST', 'PATCH', 'DELETE'].includes(args[args.indexOf('-X') + 1])), `unexpected write: ${args.join(' ')}`);
    assert.ok(!(args[0] === 'api' && args[1] === 'graphql'), `unexpected graphql call: ${args.join(' ')}`);
  }
});

for (const json of [false, true]) {
  test(`report: completes 59 quiet-claim candidates beyond 60 gh invocations (${json ? 'JSON' : 'text'})`, async () => {
    const { deps, stdout } = report59Candidates();
    const code = await run(['report', '--repo', REPO, ...(json ? ['--json'] : [])], deps);
    assert.equal(code, EXIT_CODES.OK);
    assert.equal(deps.gh.calls.length, 121); // Three searches, 59 comment reads and 59 reopen-history reads.
    assert.equal(deps.gh.calls.filter((a) => a[1].endsWith('/comments')).length, 59);
    assert.equal(deps.gh.calls.some((a) => a[1].endsWith('/issues/60/comments')), false);
    if (json) {
      const data = JSON.parse(stdout.text());
      assert.deepEqual(data.coverage.quietClaims, { eligible: 59, examined: 59, callsUsed: 119, complete: true });
      assert.deepEqual(data.coverage.closedAsDone, { eligible: 0, examined: 0, callsUsed: 1, complete: true });
      assert.equal(data.claimedButQuiet.length, 59);
      assert.equal(data.repairableFindings.length, 59);
      assert.deepEqual(data.truncatedSections, []);
    } else {
      assert.match(stdout.text(), /Quiet-claims review coverage: 59\/59 examined \(119 gh invocations, complete\)/);
      assert.match(stdout.text(), /Repair #59:/);
      assert.doesNotMatch(stdout.text(), /Note: some sections were incomplete|cap reached/);
    }
  });
}

for (const [name, failure] of [
  ['API failure', { status: 1, stdout: '', stderr: 'HTTP 500' }],
  ['primary throttling', { status: 1, stdout: '', stderr: 'HTTP 403: API rate limit exceeded' }],
  ['secondary throttling', { status: 1, stdout: '', stderr: 'HTTP 429: secondary rate limit' }],
  ['malformed response', { status: 0, stdout: '{}', stderr: '' }],
]) {
  test(`report: 59th candidate ${name} fails closed after 60 gh invocations`, async () => {
    const { deps, stdout } = report59Candidates({ failure });
    assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
    const data = JSON.parse(stdout.text());
    assert.equal(deps.gh.calls.length, 120);
    assert.deepEqual(data.coverage.quietClaims, { eligible: 59, examined: 58, callsUsed: 118, complete: false });
    assert.equal(data.coverage.closedAsDone.complete, true);
    assert.deepEqual(data.truncatedSections, ['quiet-claims review']);
    assert.equal(data.claimedButQuiet.length, 58);
    assert.deepEqual(data.repairableFindings, []);
  });
}

test('report: closed audit does not exhaust the 59-candidate quiet-claim workload', async () => {
  const closed = [completeSearchIssue({
    number: 91, title: 'Investigate: report behavior', labels: [{ name: 'type:task' }],
    body: '## Findings\nKnown cause\n## Recommendation\nApply fix\n## Follow-ups\nNo further work\n',
  }, true)];
  const { deps, stdout } = report59Candidates({ closed });
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.OK);
  const data = JSON.parse(stdout.text());
  assert.equal(deps.gh.calls.length, 123); // Three searches, comments, and reopen-history reads for active claims.
  assert.deepEqual(data.coverage.closedAsDone, { eligible: 1, examined: 1, callsUsed: 3, complete: true });
  assert.deepEqual(data.coverage.quietClaims, { eligible: 59, examined: 59, callsUsed: 119, complete: true });
  assert.equal(data.repairableFindings.length, 59);
  assert.deepEqual(data.truncatedSections, []);
});

for (const [name, failure] of [
  ['API failure', { status: 1, stdout: '', stderr: 'HTTP 500' }],
  ['throttling', { status: 1, stdout: '', stderr: 'HTTP 429: secondary rate limit' }],
  ['malformed response', { status: 0, stdout: '{}', stderr: '' }],
]) {
  for (const source of ['decision', 'success', 'PR', 'Verify']) {
    test(`report: nested ${source} ${name} withholds closed-section repairs`, async () => {
      const success = 'production check passed #999';
      const done = source === 'Verify' ? `pass: ${success}` : 'shipped';
      const key = createHash('sha256').update(`${REPO}\0${46}\0done:${done}\0success:${source === 'success' ? success : ''}\0deferred:`).digest('hex').slice(0, 16);
      const closed = [{
        number: 46, title: source === 'decision' ? 'Decide: production path' : source === 'Verify' ? 'Verify: production check' : 'completed work',
        labels: [{ name: 'type:change' }],
        body: source === 'decision' ? 'Answer: #999\n'
          : '## Acceptance criteria\n- [ ] AC1: checked result\n' + (source === 'success' ? '## Success criteria\nObserved production result\n' : ''),
      }];
      const comments = ['success', 'Verify'].includes(source) ? [{
        body: `Done: ${done}\nEvidence: release proof https://example.com/check\n${source === 'success' ? `Success check: ${success}\n` : ''}Closure key: ${key}`,
        created_at: '2026-09-23T12:00:00Z', html_url: `https://github.com/${REPO}/issues/46#issuecomment-9`,
      }] : source === 'PR' ? [{
        body: `Log · verified: AC2 ✔ production check passed https://github.com/${REPO}/pull/91`,
        created_at: '2026-09-23T12:00:00Z', html_url: `https://github.com/${REPO}/issues/46#issuecomment-9`,
      }] : [];
      const { deps, stdout } = reportDeps({ closed, open: [{ number: 88, title: 'quiet work' }] });
      const baseGh = deps.gh;
      deps.gh = routerGh([
        [(a) => a[1] === `repos/${REPO}/${source === 'PR' ? 'pulls/91' : 'issues/999'}`, failure],
        [(a) => a[1] === `repos/${REPO}/issues/46/comments`, okJson(comments)],
        [(a) => a[1] === `repos/${REPO}/issues/88/comments`, okJson([
          { body: 'Log · claimed: someone · repo', created_at: '2026-09-15T00:00:00Z' },
        ])],
        [() => true, (a) => baseGh(a)],
      ]);
      assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
      const data = JSON.parse(stdout.text());
      assert.equal(data.coverage.closedAsDone.complete, false);
      assert.equal(data.coverage.quietClaims.complete, true);
      assert.ok(data.truncatedSections.includes('closed-as-done review'));
      assert.equal(data.repairableFindings.length, 1);
      assert.equal(data.repairableFindings[0].kind, 'quiet-claim');
      assert.equal(data.repairableFindings[0].number, 88);
      assert.ok(deps.gh.calls.some((a) => a[1].endsWith(source === 'PR' ? '/pulls/91' : '/issues/999')));
    });
  }
}

for (const endpoint of ['issue', 'comments', 'timeline', 'terminal pointer']) {
  test(`report: deferred Verify ${endpoint} throttling leaves closed coverage incomplete`, async () => {
    const parent = completeSearchIssue({
      number: 7, title: 'deferred success', labels: [{ name: 'type:epic' }],
      body: '## Success criteria\nThe odds page loads correctly.\n',
    }, true);
    const child = {
      number: 99, state: 'closed', title: 'Verify: production success', labels: [{ name: 'type:task' }],
      closed_at: '2026-10-01T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/99/timeline`,
      body: '## What to confirm\nSuccess criteria for #7: odds page loads correctly\n## Check when\n2026-10-01\n## How to check\nOpen https://example.com/deployed and record pass, fail or inconclusive.\n',
      parent: { number: 7, html_url: `https://github.com/${REPO}/issues/7`, url: `https://api.github.com/repos/${REPO}/issues/7` },
    };
    const done = 'pass: production check passed #999';
    const key = createHash('sha256').update(`${REPO}\0${99}\0done:${done}\0success:\0deferred:`).digest('hex').slice(0, 16);
    const responses = {
      issue: okJson(child), comments: okJson([{
        body: `Done: ${done}\nEvidence: live check https://example.com/check\nClosure key: ${key}`,
        created_at: '2026-09-30T12:00:00Z', html_url: `https://github.com/${REPO}/issues/99#issuecomment-3`,
      }]), timeline: okJson([]), 'terminal pointer': okJson(completeSearchIssue({ number: 999, title: 'proof' })),
    };
    responses[endpoint] = { status: 1, stdout: '', stderr: 'HTTP 429: secondary rate limit' };
    const { deps, stdout } = reportDeps({ closed: [parent] });
    const baseGh = deps.gh;
    deps.gh = routerGh([
      [(a) => a[1] === `repos/${REPO}/issues/7/comments`, okJson([{
        body: 'Done: shipped\nEvidence: none recorded\nClosure key: caab6fd6285cbfba\nVerification deferred to #99',
        created_at: '2026-09-23T12:00:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-2`,
      }])],
      [(a) => a[1] === `repos/${REPO}/issues/99`, responses.issue],
      [(a) => a[1] === `repos/${REPO}/issues/99/comments`, responses.comments],
      [(a) => a[1] === `https://api.github.com/repos/${REPO}/issues/99/timeline`, responses.timeline],
      [(a) => a[1] === `repos/${REPO}/issues/999`, responses['terminal pointer']],
      [() => true, (a) => baseGh(a)],
    ]);
    assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
    const data = JSON.parse(stdout.text());
    assert.equal(data.coverage.closedAsDone.complete, false);
    assert.ok(data.truncatedSections.includes('closed-as-done review'));
    assert.deepEqual(data.repairableFindings, []);
    const failedPath = {
      issue: `repos/${REPO}/issues/99`, comments: `repos/${REPO}/issues/99/comments`,
      timeline: `https://api.github.com/repos/${REPO}/issues/99/timeline`, 'terminal pointer': `repos/${REPO}/issues/999`,
    }[endpoint];
    assert.ok(deps.gh.calls.some((a) => a[1] === failedPath));
  });
}

test('report: flattens multi-page open, closed and comment responses', async () => {
  const closedIssue = {
    number: 91, title: 'closed work', labels: [{ name: 'type:change' }], state_reason: 'completed',
    created_at: '2026-09-01T00:00:00Z', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z',
    events_url: `https://api.github.com/repos/${REPO}/issues/91/timeline`,
    body: '## Acceptance criteria\n- [ ] AC1: x\n',
  };
  const { deps, stdout } = makeDeps();
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen') && a.includes('--paginate'), validSearchEnvelope([[completeSearchIssue({ number: 1, title: 'a', body: '', labels: [], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-20T00:00:00Z' })], [completeSearchIssue({ number: 2, title: 'b', body: '', labels: [], created_at: '2026-09-02T00:00:00Z', updated_at: '2026-09-21T00:00:00Z' })]])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([[completeSearchIssue(closedIssue, true)], []])],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments') && a.includes('--paginate'), rawArrayPages([[{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/pull/91', created_at: '2026-09-23T00:00:00Z', html_url: 'https://github.com/acme/widgets/issues/91#issuecomment-1' }], []])],
    [(a) => isCmd(a, 'api') && a[1].includes('/pulls/91'), okPrJson(91, { merged_at: '2026-09-24T00:00:00Z', title: 'Fix #91', body: '' })],
  ]);
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(stdout.text(), /Backlog: 2 open/);
  assert.match(stdout.text(), /Quietest open work: #1 a \(5d\); #2 b \(4d\)/);
});

test('report: rejects mixed page shapes instead of treating them as an empty backlog', async () => {
  const { deps, stderr } = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), searchEnvelope([[], { number: 1 }])],
  ]) });
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stderr.text(), /malformed|expected search envelopes/);
});

test('report: malformed issue, comment, and PR JSON are incomplete', async (t) => {
  await t.test('issue JSON', async () => {
    const { deps, stderr } = makeDeps({ gh: routerGh([[(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), { status: 0, stdout: '{', stderr: '' }]]) });
    assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
    assert.match(stderr.text(), /malformed JSON/);
  });
  await t.test('comment JSON', async () => {
    const closed = { number: 91, title: 'closed', labels: [{ name: 'type:change' }], state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', body: '## Acceptance criteria\n- [ ] AC1: x\n' };
    const { deps } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue(closed, true)])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), { status: 0, stdout: '{', stderr: '' }],
    ]) });
    assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  });
  await t.test('PR JSON', async () => {
    const closed = { number: 91, title: 'closed', labels: [{ name: 'type:change' }], state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', body: '## Acceptance criteria\n- [ ] AC1: x\n' };
    const { deps, stdout } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue(closed, true)])],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([{ body: 'Log · verified: AC1 ✔ PR proof passed https://github.com/acme/widgets/pull/91', created_at: '2026-09-23T00:00:00Z', html_url: 'https://github.com/acme/widgets/issues/91#issuecomment-1' }])],
      [(a) => isCmd(a, 'api') && a[1].includes('/pulls/91'), { status: 0, stdout: '{', stderr: '' }],
    ]) });
    const code = await run(['report', '--repo', REPO], deps);
    assert.equal(code, EXIT_CODES.INCOMPLETE);
  });
});

test('report: nonzero, signaled and spawn-error GitHub reads are incomplete', async () => {
  for (const result of [
    { status: 1, stdout: '', stderr: 'network failed' },
    { status: null, signal: 'SIGPIPE', stdout: '', stderr: '' },
    { status: null, error: { code: 'ENOBUFS' }, stdout: '', stderr: '' },
  ]) {
    const { deps } = makeDeps({ gh: routerGh([[(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), result]]) });
    assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  }
});

test('report: failed PR lookup is incomplete, not clean evidence', async () => {
  const closed = { number: 91, title: 'closed', labels: [{ name: 'type:change' }], state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/91/timeline`, body: '## Acceptance criteria\n- [ ] AC1: x\n' };
  const { deps } = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue(closed, true)])],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([{ body: 'Log · verified: AC1 ✔ PR proof passed https://github.com/acme/widgets/pull/91', created_at: '2026-09-23T00:00:00Z' }])],
    [(a) => isCmd(a, 'api') && a[1].includes('/pulls/91'), { status: 1, stdout: '', stderr: 'gone' }],
  ]) });
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
});

test('report: missing Decide Answer is reported as incomplete', async () => {
  const issue = {
    number: 46,
    title: 'Decide: choose a path',
    labels: [{ name: 'type:task' }],
    body: '## Decision\nChoose option A.\n',
    closed_at: '2026-09-24T00:00:00Z',
    updated_at: '2026-09-24T00:00:00Z',
  };
  const { deps, stdout } = reportDeps({ closed: [issue] });
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
  assert.deepEqual(JSON.parse(stdout.text()).closedWithMissingEvidence, [{ number: 46, missing: ['decision answer'] }]);
});

test('report: malformed comments stop closed Decide answer validation safely', async () => {
  const issue = {
    number: 46,
    title: 'Decide: choose a path',
    labels: [{ name: 'type:task' }],
    body: '## Decision\nChoose option A.\n\nAnswer: https://github.com/' + REPO + '/issues/46#issuecomment-123\n',
    closed_at: '2026-09-24T00:00:00Z',
    updated_at: '2026-09-24T00:00:00Z',
  };
  const { deps } = reportDeps({ closed: [issue] });
  const baseGh = deps.gh;
  deps.gh = (args, options) => {
    if (isCmd(args, 'api') && args[1] === 'repos/' + REPO + '/issues/46/comments') return okJson({ malformed: true });
    return baseGh(args, options);
  };
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
});

test('report: a closed Decide answer can reference its canonical owner comment', async () => {
  const link = 'https://github.com/' + REPO + '/issues/46#issuecomment-123';
  const issue = {
    number: 46,
    title: 'Decide: choose a path',
    labels: [{ name: 'type:task' }],
    body: '## Decision\nChoose option A.\n\nAnswer: option A. ' + link + '\n',
    closed_at: '2026-09-24T00:00:00Z',
    updated_at: '2026-09-24T00:00:00Z',
  };
  const { deps, stdout } = reportDeps({ closed: [issue] });
  const baseGh = deps.gh;
  deps.gh = (args, options) => {
    if (isCmd(args, 'api') && args[1] === 'repos/' + REPO + '/issues/46/comments') {
      return okJson([ownerDecisionComment(46, 123)]);
    }
    return baseGh(args, options);
  };
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.OK);
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.closedWithMissingEvidence, []);
  assert.equal(data.coverage.closedAsDone.complete, true);
});

test('report: an ordinary Answer pointer alone leaves unproved acceptance open in the audit', async () => {
  const issue = {
    number: 47,
    title: 'Task: explicit owner decision',
    labels: [{ name: 'type:task' }],
    body: `Answer: owner decision https://github.com/${REPO}/issues/47#issuecomment-123\n\n${CLOSE_BODY}`,
    closed_at: '2026-09-24T00:00:00Z',
    updated_at: '2026-09-24T00:00:00Z',
  };
  const { deps, stdout } = reportDeps({ closed: [issue] });
  const base = deps.gh;
  deps.gh = (args, options) => {
    if (isCmd(args, 'api') && args[1] === `repos/${REPO}/issues/47/comments`) {
      return okJson([
        { ...ownerDecisionComment(47, 123), created_at: '2026-09-23T11:00:00Z' },
        { body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-23T12:00:00Z', html_url: `https://github.com/${REPO}/issues/47#issuecomment-124` },
      ]);
    }
    return base(args, options);
  };
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
  assert.deepEqual(JSON.parse(stdout.text()).closedWithMissingEvidence, [{ number: 47, missing: ['2'] }]);
});

test('report: a scoped owner disposition closes the evidence gap without counting as proof', async () => {
  const answer = `owner decision https://github.com/${REPO}/issues/48#issuecomment-123`;
  const issue = {
    number: 48,
    title: 'Task: explicit owner decision',
    labels: [{ name: 'type:task' }],
    body: `Answer: ${answer}\n\n## Acceptance decisions\n- AC2: dropped — owner decided this criterion is no longer required.\n\n${CLOSE_BODY}`,
    closed_at: '2026-09-24T00:00:00Z',
    updated_at: '2026-09-24T00:00:00Z',
  };
  const { deps, stdout } = reportDeps({ closed: [issue] });
  const base = deps.gh;
  deps.gh = (args, options) => {
    if (isCmd(args, 'api') && args[1] === `repos/${REPO}/issues/48/comments`) {
      return okJson([
        { ...ownerDecisionComment(48, 123), created_at: '2026-09-23T11:00:00Z' },
        { body: 'Log · verified: AC1 ✔ regression passed https://x/1', created_at: '2026-09-23T12:00:00Z', html_url: `https://github.com/${REPO}/issues/48#issuecomment-124` },
      ]);
    }
    return base(args, options);
  };
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.OK);
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.closedWithMissingEvidence, []);
  assert.equal(data.coverage.closedAsDone.complete, true);
});

test('report: text coverage completes 31 closures and exposes their evidence gaps', async () => {
  const closed = Array.from({ length: 31 }, (_, index) => ({ number: index + 1, title: `closed ${index}`, labels: [{ name: 'type:change' }], state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', body: '' }));
  const { deps, stdout } = reportDeps({ closed });
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Closed-as-done review coverage: 31\/31 examined \(63 gh invocations, complete\)/);
  assert.match(stdout.text(), /Repair #31:/);
  assert.doesNotMatch(stdout.text(), /Note: some sections were incomplete/);
});

test('report: completed typed issues without parseable criteria are not clean evidence', async () => {
  const { deps, stdout } = reportDeps({
    closed: [{ number: 7, title: 'completed without criteria', labels: [{ name: 'type:change' }], body: '' }],
  });
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
  assert.deepEqual(JSON.parse(stdout.text()).closedWithMissingEvidence, [{ number: 7, missing: ['acceptance criteria'] }]);
});

test('report: mixed acceptance criteria are not clean evidence', async () => {
  const { deps, stdout } = reportDeps({
    closed: [{ number: 7, title: 'mixed criteria', labels: [{ name: 'type:change' }], body: '## Acceptance criteria\n- [ ] AC1: fixed\n- [ ] this is not numbered\n' }],
  });
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
  assert.deepEqual(JSON.parse(stdout.text()).closedWithMissingEvidence, [{ number: 7, missing: ['acceptance criteria format'] }]);
});

test('report: closed success criteria need a success check or a valid deferred Verify issue', async () => {
  const { deps, stdout } = reportDeps({
    closed: [{ number: 7, title: 'missing success proof', labels: [{ name: 'type:change' }], body: '## Success criteria\nThe odds page loads correctly.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n' }],
  });
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
  assert.deepEqual(JSON.parse(stdout.text()).closedWithMissingEvidence, [{ number: 7, missing: ['1', 'success criteria evidence'] }]);
});

test('report: direct success requires the newest keyed closure record', async () => {
  const issue = {
    number: 46,
    title: 'direct success proof',
    labels: [{ name: 'type:change' }],
    created_at: '2026-09-01T00:00:00Z',
    updated_at: '2026-09-24T00:00:00Z',
    state_reason: 'completed',
    closed_at: '2026-09-24T00:00:00Z',
    events_url: `https://api.github.com/repos/${REPO}/issues/46/timeline`,
    body: '## Success criteria\nThe production page passes.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
  };
  const { deps, stdout } = reportDeps({ closed: [issue] });
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue({ ...issue, state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/46/timeline` }, true)])],
    [(a) => isCmd(a, 'api') && a[1] === `https://api.github.com/repos/${REPO}/issues/46/timeline`, okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/46/comments`, okJson([
      { body: 'Log · verified: AC1 ✔ scenario passed https://example.com/ac1', created_at: '2026-09-23T00:00:00Z', html_url: `https://github.com/${REPO}/issues/46#issuecomment-1` },
      { body: 'Done: shipped\nEvidence: forged assertion\nSuccess check: production page passed https://example.com/check', created_at: '2026-09-23T12:00:00Z', html_url: `https://github.com/${REPO}/issues/46#issuecomment-2` },
    ])],
  ]);
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
  assert.deepEqual(JSON.parse(stdout.text()).closedWithMissingEvidence, [{ number: 46, missing: ['success criteria evidence'] }]);
});

test('report: retains unfinished wording beside evidence pointers', async t => {
  for (const [success, missing] of [
    ['Observed production page response https://example.com/build/run', false],
    ['Verified production test was skipped https://example.com/check', true],
    ['Checked canary smoke timing https://example.com/passed', true],
    ['The canary smoke check passed https://example.com/failure', false],
    ['Verified the production smoke result https://example.com/when', false],
    ['Confirmed the production probe was omitted https://example.com/check', true],
    ['Observed HTTP 200 [preview proof](https://example.com/check\\()—unverified on production', true],
    ['The canary smoke check passed [preview proof](https://example.com/check\\)/failure)', false],
    ['Production smoke timing https://[bad/passed https://example.com/run', true],
    ['Observed the production deploy skipped unchanged jobs as configured https://example.com/run', false],
    ['Confirmed the production payload omitted the retired metadata field https://example.com/run', false],
    ['Verified the production smoke test was intentionally skipped https://example.com/run', true],
    ['Verified the team skipped the production smoke test https://example.com/run', true],
    ['Verified the team skipped the production smoke test [proof](https://example.com/check)', true],
    ['Verified the team skipped the production smoke test <https://example.com/check>', true],
    ['Confirmed preflight checks skipped unchanged jobs as configured https://example.com/run', false],
    ['Observed HTTP 200 proof](<https://example.com/proof\\>—unverified>)', true],
    ['The check passed [p](https://example.com/a)—[q](https://example.com/failure)', false],
    ['Observed the response omitted the test metadata https://example.com/proof', false],
    ['The canary smoke check passed [preview proof](<https://example.com/check\\>/failure>)', false],
    ['Checked production page response https://example.com/build/run', true],
    ['Observed HTTP 200 [preview proof](https://example.com/check)—unverified on production', true],
    ['Observed HTTP 200 <https://example.com/check>—unverified on production', true],
    ['Observed HTTP 200 (https://example.com/check)—unverified on production', true],
    ['Observed HTTP 200 [preview proof]( https://example.com/check)—unverified on production', true],
    ['Observed HTTP 200 <https://example.com/check\\>—unverified on production', true],
    ['Observed HTTP 200 (<https://example.com/check\\>—unverified;latency>2s)', true],
    ['Observed HTTP 200 (<https://example.com/check\\> — production unverified, latency > 2 s)', true],
    ['Observed HTTP 200 [preview proof](<https://example.com/check — production unverified, latency > 2 s)', true],
    ['Observed HTTP 200 preview proof](<https://example.com/check — production unverified>)', true],
    ['Observed HTTP 200 [preview proof\\](<https://example.com/check — production unverified>)', true],
    ['Observed HTTP 200 https://example.com/check;<https://example.org/preview>—unverified on production', true],
    ['Observed HTTP 200 [preview proof](https://example.com/check/(route(version)))—unverified on production', true],
  ]) await t.test(success, async () => {
    const issue = {
      number: 46, title: 'direct success proof', labels: [{ name: 'type:change' }],
      body: '## Success criteria\nThe production page passes.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
    };
    const key = createHash('sha256').update(`${REPO}\0${46}\0done:shipped\0success:${success}\0deferred:`).digest('hex').slice(0, 16);
    const { deps, stdout } = reportDeps({ closed: [issue] });
    const baseGh = deps.gh;
    deps.gh = routerGh([
      [(a) => a[1] === `repos/${REPO}/issues/46/comments`, okJson([
        { body: 'Log · verified: AC1 ✔ observed route result https://example.com/ac1',
          created_at: '2026-09-23T11:00:00Z', html_url: `https://github.com/${REPO}/issues/46#issuecomment-2` },
        { body: `Done: shipped\nEvidence: observed route https://example.com/run\nSuccess check: ${success}\nClosure key: ${key}`,
          created_at: '2026-09-23T12:00:00Z', html_url: `https://github.com/${REPO}/issues/46#issuecomment-1` },
      ])],
      [() => true, a => baseGh(a)],
    ]);
    await run(['report', '--repo', REPO, '--json'], deps);
    const report = JSON.parse(stdout.text());
    assert.equal(report.coverage.closedAsDone.complete, true);
    assert.deepEqual(report.closedWithMissingEvidence, missing ? [{ number: 46, missing: ['success criteria evidence'] }] : []);
  });
});

test('report: an older success cannot survive a newer failed closure', async () => {
  const issue = {
    number: 47,
    title: 'stale success proof',
    labels: [{ name: 'type:change' }],
    created_at: '2026-09-01T00:00:00Z',
    updated_at: '2026-09-24T00:00:00Z',
    state_reason: 'completed',
    closed_at: '2026-09-24T00:00:00Z',
    events_url: `https://api.github.com/repos/${REPO}/issues/47/timeline`,
    body: '## Success criteria\nThe production page passes.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
  };
  const { deps, stdout } = reportDeps({ closed: [issue] });
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue({ ...issue, state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/47/timeline` }, true)])],
    [(a) => isCmd(a, 'api') && a[1] === `https://api.github.com/repos/${REPO}/issues/47/timeline`, okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/47/comments`, okJson([
      { body: 'Log · verified: AC1 ✔ scenario passed https://example.com/ac1', created_at: '2026-09-23T00:00:00Z', html_url: `https://github.com/${REPO}/issues/47#issuecomment-1` },
      { body: 'Done: shipped\nEvidence: release proof https://example.com/release\nSuccess check: production page passed https://example.com/check\nClosure key: 42bc596e00deea94', created_at: '2026-09-23T12:00:00Z', html_url: `https://github.com/${REPO}/issues/47#issuecomment-2` },
      { body: 'Closed as not planned: superseded\nClosure key: 179d1499ac2af99f', created_at: '2026-09-23T23:00:00Z', html_url: `https://github.com/${REPO}/issues/47#issuecomment-3` },
    ])],
  ]);
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
  assert.deepEqual(JSON.parse(stdout.text()).closedWithMissingEvidence, [{ number: 47, missing: ['success criteria evidence'] }]);
});

test('report: duplicate or mixed-case closure markers fail closed', async () => {
  const issue = {
    number: 48,
    title: 'ambiguous closure markers',
    labels: [{ name: 'type:change' }],
    created_at: '2026-09-01T00:00:00Z',
    updated_at: '2026-09-24T00:00:00Z',
    state_reason: 'completed',
    closed_at: '2026-09-24T00:00:00Z',
    events_url: `https://api.github.com/repos/${REPO}/issues/48/timeline`,
    body: '## Success criteria\nThe production page passes.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
  };
  const { deps, stdout } = reportDeps({ closed: [issue] });
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue(issue, true)])],
    [(a) => isCmd(a, 'api') && a[1] === `https://api.github.com/repos/${REPO}/issues/48/timeline`, okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/48/comments`, okJson([
      { body: 'Log · verified: AC1 ✔ scenario passed https://example.com/ac1', created_at: '2026-09-23T00:00:00Z', html_url: `https://github.com/${REPO}/issues/48#issuecomment-1` },
      { body: 'Done: shipped\nDone: duplicate\nEvidence: release proof https://example.com/release\nSuccess check: production page passed https://example.com/check\nsuccess check: production page passed https://example.com/check\nClosure key: b6668a95137defc6', created_at: '2026-09-23T12:00:00Z', html_url: `https://github.com/${REPO}/issues/48#issuecomment-2` },
    ])],
  ]);
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
  assert.deepEqual(JSON.parse(stdout.text()).closedWithMissingEvidence, [{ number: 48, missing: ['success criteria evidence'] }]);
});

test('report: a deferred Verify may close later when its terminal result passes', async () => {
  const parent = {
    number: 7,
    state: 'closed',
    title: 'deferred success',
    labels: [{ name: 'type:change' }],
    created_at: '2026-09-01T00:00:00Z',
    updated_at: '2026-09-24T00:00:00Z',
    body: '## Success criteria\nThe odds page loads correctly.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
  };
  const verify = {
    number: 99,
    state: 'closed',
    title: 'Verify: post-deploy success check',
    labels: [{ name: 'type:task' }],
    closed_at: '2026-10-01T00:00:00Z',
    events_url: `https://api.github.com/repos/${REPO}/issues/99/timeline`,
    body: '## What to confirm\nSuccess criteria for #7: odds page loads correctly\n\n## Check when\n2026-10-01\n\n## How to check\nOpen https://example.com/deployed and record pass, fail or inconclusive.\n',
    parent: { number: 7, html_url: `https://github.com/${REPO}/issues/7`, url: `https://api.github.com/repos/${REPO}/issues/7` },
  };
  const childClose = parentLinkedVerifyDeps();
  const result = 'pass: production check passed https://example.com/proof';
  assert.equal(await run(['close', '99', '--done', result, '--repo', REPO], childClose.deps), EXIT_CODES.OK, childClose.stdout.text());
  const commentWrite = childClose.deps.gh.calls.find((args) => isCmd(args, 'issue', 'comment'));
  const body = commentWrite[commentWrite.indexOf('--body') + 1];
  assert.match(body, /^Evidence: https:\/\/example\.com\/proof$/m);
  const childComment = { body, created_at: '2026-09-30T12:00:00Z', html_url: `https://github.com/${REPO}/issues/99#issuecomment-3` };
  let childTimeline = [];
  const { deps, stdout } = reportDeps({ closed: [parent] });
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue({ ...parent, state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/7/timeline` }, true)])],
    [(a) => isCmd(a, 'api') && a[1] === `https://api.github.com/repos/${REPO}/issues/7/timeline`, okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7/comments`, okJson([
      { body: 'Log · verified: AC1 ✔ scenario passed https://x/ac1', created_at: '2026-09-23T00:00:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-1` },
      { body: 'Done: shipped\nEvidence: none recorded\nClosure key: caab6fd6285cbfba\nVerification deferred to #99', created_at: '2026-09-23T12:00:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-2` },
    ])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/99`, () => okJson(verify)],
    [(a) => isCmd(a, 'api') && a[1] === `https://api.github.com/repos/${REPO}/issues/99/timeline`, () => okJson(childTimeline)],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/99/comments`, () => okJson([childComment])],
  ]);
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.OK);
  childComment.body = body.replace(/^Evidence: .+$/m, 'Evidence: none recorded');
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.OK);
  childComment.html_url = 'https://github.com/other/widgets/issues/99#issuecomment-3';
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
  childComment.html_url = `https://github.com/${REPO}/issues/99#issuecomment-3`;
  childComment.created_at = verify.closed_at;
  const commentEvent = { id: 3, event: 'commented', created_at: verify.closed_at };
  const closeEvent = { event: 'closed', created_at: verify.closed_at };
  childTimeline = [commentEvent, closeEvent];
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.OK);
  childTimeline = [closeEvent, commentEvent];
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
  childTimeline = [commentEvent];
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
  delete verify.closed_at;
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
});

test('report: a deferred Verify can carry unresolved acceptance criteria consistently', async () => {
  const parent = {
    number: 7, state: 'closed', title: 'deferred acceptance transfer', labels: [{ name: 'type:change' }],
    created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-24T00:00:00Z',
    body: '## Acceptance criteria\n- [ ] AC1: fixed\n- [ ] AC2: covered\n',
  };
  const verify = {
    number: 99, state: 'open', title: 'Verify: unresolved acceptance transfer', labels: [{ name: 'type:task' }],
    body: '## What to confirm\nAC1 and AC2 for #7\n\n## Check when\n2026-10-01\n\n## How to check\nOpen https://example.com/deployed and record pass, fail or inconclusive.\n',
    parent: { number: 7, html_url: `https://github.com/${REPO}/issues/7`, url: `https://api.github.com/repos/${REPO}/issues/7` },
  };
  const { deps } = reportDeps({ closed: [parent] });
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), () => validSearchEnvelope([completeSearchIssue({ ...parent, state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/7/timeline` }, true)])],
    [(a) => isCmd(a, 'api') && a[1] === `https://api.github.com/repos/${REPO}/issues/7/timeline`, okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7/comments`, okJson([
      { body: 'Done: shipped\nEvidence: none recorded\nClosure key: caab6fd6285cbfba\nVerification deferred to #99', created_at: '2026-09-23T12:00:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-2` },
    ])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/99`, () => okJson(verify)],
  ]);
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.OK);
  const successTarget = 'Seven consecutive production refreshes show the source for every market.';
  parent.body += `\n## Success criteria\n${successTarget}\n`;
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  verify.body = verify.body.replace('AC1 and AC2 for #7', `AC1 and AC2 for #7\n${successTarget}`);
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.OK);
});

test('report: a deferred Verify child must have a current-epoch pass result', async () => {
  const parent = {
    number: 7, state: 'closed', title: 'deferred success', labels: [{ name: 'type:change' }],
    created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-24T00:00:00Z',
    body: '## Success criteria\nThe odds page loads correctly.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
  };
  const verify = {
    number: 99, state: 'closed', title: 'Verify: post-deploy success check', labels: [{ name: 'type:task' }],
    closed_at: '2026-10-01T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/99/timeline`,
    body: '## What to confirm\nSuccess criteria for #7: odds page loads correctly\n\n## Check when\n2026-10-01\n\n## How to check\nOpen https://example.com/deployed and record pass, fail or inconclusive.\n',
    parent: { number: 7, html_url: `https://github.com/${REPO}/issues/7`, url: `https://api.github.com/repos/${REPO}/issues/7` },
  };
  const { deps } = reportDeps({ closed: [parent] });
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue({ ...parent, state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/7/timeline` }, true)])],
    [(a) => isCmd(a, 'api') && a[1] === `https://api.github.com/repos/${REPO}/issues/7/timeline`, okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7/comments`, okJson([
      { body: 'Log · verified: AC1 ✔ scenario passed https://x/ac1', created_at: '2026-09-23T00:00:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-1` },
      { body: 'Done: shipped\nEvidence: release merged\nClosure key: 0123456789abcdef\nVerification deferred to #99', created_at: '2026-09-23T12:00:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-2` },
    ])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/99`, okJson(verify)],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/99/comments`, okJson([
      { body: 'Done: fail: production check failed https://example.com/proof\nEvidence: canonical live check', created_at: '2026-09-30T12:00:00Z', html_url: `https://github.com/${REPO}/issues/99#issuecomment-3` },
    ])],
    [(a) => isCmd(a, 'api') && a[1] === `https://api.github.com/repos/${REPO}/issues/99/timeline`, okJson([])],
  ]);
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
  assert.deepEqual(JSON.parse(deps.stdout.text()).closedWithMissingEvidence, [{ number: 7, missing: ['success criteria evidence'] }]);
});

test('report: a pre-reopen Verify pass cannot satisfy a later deferred parent', async () => {
  const parent = {
    number: 7, state: 'closed', title: 'deferred success', labels: [{ name: 'type:change' }],
    created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-24T00:00:00Z',
    body: '## Success criteria\nThe odds page loads correctly.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
  };
  const verify = {
    number: 99, state: 'closed', title: 'Verify: post-deploy success check', labels: [{ name: 'type:task' }],
    closed_at: '2026-10-01T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/99/timeline`,
    body: '## What to confirm\nSuccess criteria for #7: odds page loads correctly\n\n## Check when\n2026-10-01\n\n## How to check\nOpen https://example.com/deployed and record pass, fail or inconclusive.\n',
    parent: { number: 7, html_url: `https://github.com/${REPO}/issues/7`, url: `https://api.github.com/repos/${REPO}/issues/7` },
  };
  const { deps } = reportDeps({ closed: [parent] });
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue({ ...parent, state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/7/timeline` }, true)])],
    [(a) => isCmd(a, 'api') && a[1] === `https://api.github.com/repos/${REPO}/issues/7/timeline`, okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7/comments`, okJson([
      { body: 'Log · verified: AC1 ✔ scenario passed https://x/ac1', created_at: '2026-09-23T00:00:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-1` },
      { body: 'Done: shipped\nEvidence: release merged\nClosure key: 0123456789abcdef\nVerification deferred to #99', created_at: '2026-09-23T12:00:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-2` },
    ])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/99`, okJson(verify)],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/99/comments`, okJson([
      { body: 'Done: pass: production check passed https://example.com/proof\nEvidence: stale check\nClosure key: 1111111111111111', created_at: '2026-09-28T12:00:00Z', html_url: `https://github.com/${REPO}/issues/99#issuecomment-3` },
    ])],
    [(a) => isCmd(a, 'api') && a[1] === `https://api.github.com/repos/${REPO}/issues/99/timeline`, okJson([{ event: 'reopened', created_at: '2026-09-29T00:00:00Z' }])],
  ]);
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
  assert.deepEqual(JSON.parse(deps.stdout.text()).closedWithMissingEvidence, [{ number: 7, missing: ['success criteria evidence'] }]);
});

test('report: incidental deferral text is not authoritative closure evidence', async () => {
  const { deps, stdout } = reportDeps({
    closed: [{ number: 7, title: 'stale deferral', labels: [{ name: 'type:change' }], body: '## Success criteria\nThe odds page loads correctly.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n' }],
  });
  const baseGh = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'api') && args[1].includes('/comments')) {
      return okJson([{ body: 'Discussion only: Verification deferred to #99', created_at: '2026-09-24T00:00:00Z' }]);
    }
    return baseGh(args, opts);
  };
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
  assert.deepEqual(JSON.parse(stdout.text()).closedWithMissingEvidence, [{ number: 7, missing: ['1', 'success criteria evidence'] }]);
});

test('report: a deferred Verify parent must be in this repository', async () => {
  const { deps, stdout } = reportDeps({
    closed: [{ number: 7, title: 'cross-repo deferral', labels: [{ name: 'type:change' }], body: '## Success criteria\nThe odds page loads correctly.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n' }],
  });
  const baseGh = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'api') && args[1].includes('/issues/7/comments')) {
      return okJson([{ body: 'Done: deferred\nClosure key: 0123456789abcdef\nVerification deferred to #99', created_at: '2026-09-24T00:00:00Z' }]);
    }
    if (isCmd(args, 'api') && args[1] === `repos/${REPO}/issues/99`) {
      return okJson({
        number: 99,
        state: 'open',
        title: 'Verify: cross-repo parent',
        labels: [],
        body: '## What to confirm\nAC1 for #7\n\n## Check when\n2026-10-01\n\n## How to check\nOpen https://example.com and record pass, fail or inconclusive.\n',
        parent: { number: 7, html_url: 'https://github.com/other/widgets/issues/7', url: 'https://api.github.com/repos/other/widgets/issues/7' },
      });
    }
    return baseGh(args, opts);
  };
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
  assert.deepEqual(JSON.parse(stdout.text()).closedWithMissingEvidence, [{ number: 7, missing: ['1', 'success criteria evidence'] }]);
});

test('report: a closed epic without success criteria is incomplete', async () => {
  const { deps, stdout } = reportDeps({
    closed: [{ number: 7, title: 'initiative', labels: [{ name: 'type:epic' }], body: '## Acceptance criteria\n- [ ] AC1: children landed\n' }],
  });
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
  assert.deepEqual(JSON.parse(stdout.text()).closedWithMissingEvidence, [{ number: 7, missing: ['1', 'success criteria'] }]);
});

test('report: verified comments without durable comment URLs are incomplete', async () => {
  const closed = { number: 91, title: 'closed', labels: [{ name: 'type:change' }], state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/91/timeline`, body: '## Acceptance criteria\n- [ ] AC1: x\n' };
  const { deps } = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue(closed, true)])],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([{ body: 'Log · verified: AC1 ✔ scenario passed https://x/check', created_at: '2026-09-24T00:00:00Z' }])],
  ]) });
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
});

test('report: automation-prefixed closures are excluded consistently', async () => {
  const closed = [
    { number: 1, title: '[bot-alert] noise', labels: [{ name: 'type:change' }], state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', body: '## Acceptance criteria\n- [ ] AC1: x\n' },
    { number: 2, title: 'real', labels: [{ name: 'type:change' }], state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', body: '' },
  ];
  const { deps, stdout } = reportDeps({ closed, settingsJson: { automationTitlePrefixes: ['[bot-alert]'] } });
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.closedWithMissingEvidence, [{ number: 2, missing: ['acceptance criteria'] }]);
});

test('report: invalid automation prefixes fail closed instead of hiding the backlog', async () => {
  const { deps, stdout } = reportDeps({
    open: [{ number: 1, title: 'real work', labels: [] }],
    settingsJson: { automationTitlePrefixes: [''] },
  });
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /automationTitlePrefixes/);
});

test('report --json: invalid settings keep stdout parseable', async () => {
  const { deps, stdout, stderr } = reportDeps({
    settingsJson: { automationTitlePrefixes: [''], staleClaimDays: -1 },
  });
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
  assert.equal(JSON.parse(stdout.text()).incomplete, true);
  assert.match(stderr.text(), /track-work settings are incomplete/);
});

test('report: a JSON array at the settings root is incomplete', async () => {
  const { deps, stdout } = reportDeps({ settingsJson: [] });
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /settings root must be a JSON object/);
});

test('report: an explicit repository must match the current checkout', async () => {
  const { deps, stdout } = makeDeps({
    git: (args) => args[0] === 'config'
      ? { status: 0, stdout: 'https://github.com/acme/widgets.git\n', stderr: '' }
      : { status: 1, stdout: '', stderr: 'not a git repo' },
    gh: routerGh([]),
  });
  assert.equal(await run(['report', '--repo', 'other/widgets'], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /explicit --repo does not match the current checkout/);
});

test('report: negative numeric settings fail closed', async () => {
  const { deps } = reportDeps({ settingsJson: { openIssueBudget: -1 } });
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
});

test('report --json: prints promised quietest ordering', async () => {
  const { deps, stdout } = reportDeps({ open: [
    { number: 1, title: 'older', labels: [], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-10T00:00:00Z' },
    { number: 2, title: 'newer', labels: [], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-20T00:00:00Z' },
  ] });
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.OK);
  assert.deepEqual(JSON.parse(stdout.text()).quietestOpen.map((item) => item.number), [1, 2]);
});

test('report --claims-only: four-worker queue fully accounts for canonical candidates', async () => {
  const issues = Array.from({ length: 7 }, (_, index) => quietClaimIssue(index + 1));
  let active = 0;
  let peak = 0;
  const comments = new Map(issues.map((issue) => [issue.number, () => {
    active++;
    peak = Math.max(peak, active);
    return new Promise((resolve) => setTimeout(() => {
      active--;
      resolve(rawArrayPages([[], [quietClaimComment(issue.number, issue.number + 100, `Log · claimed: worker-${issue.number} · checkout`)]]));
    }, 4));
  }]));
  const searchResult = rawSearch([
    { incomplete_results: false, total_count: issues.length, items: issues.slice(0, 3) },
    { incomplete_results: false, total_count: issues.length, items: issues.slice(3) },
  ]);
  const { deps, stdout, calls } = claimsOnlyDeps({ issues, searchResult, comments });
  assert.equal(await run(['report', '--claims-only', '--json', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  const data = JSON.parse(stdout.text());
  assert.equal(data.auditScope, 'quiet-claims');
  assert.deepEqual(data.coverage.quietClaims, {
    eligible: 7,
    examined: 7,
    callsUsed: 16,
    discovery: { searchCalls: 1, commentBatchCalls: 1, commentCalls: 7 },
    history: { needed: 7, batchCalls: 1, batchConfirmedNoReopen: 0, timelineCalls: 7, witnessCalls: 0, callsUsed: 7 },
    complete: true,
  });
  assert.equal(calls.filter((args) => args[0] === 'api' && /\/issues\/\d+\/comments(?:\?|$)/.test(args[1])).length, 7);
  assert.equal(peak > 1, true);
  assert.equal(peak <= 4, true);
  assert.equal(data.claimedButQuiet.length, 7);
  assert.equal(data.repairableFindings.length, 7);
  assert.equal('backlog' in data, false);
  for (const args of calls.filter((item) => item[0] === 'api' && /\/issues\/\d+\/comments(?:\?|$)/.test(item[1]))) {
    assert.deepEqual(args, ['api', `repos/${REPO}/issues/${Number(args[1].match(/issues\/(\d+)/)[1])}/comments?per_page=100`, '--paginate']);
  }
});

test('report --claims-only filters claims from before reopen and keeps current claims', async () => {
  const issues = [quietClaimIssue(41), quietClaimIssue(42)];
  const comments = new Map([
    [41, okJson([quietClaimComment(41, 141, 'Log · claimed: old-worker\nClaim token: 11111111-1111-4111-8111-111111111111', '2026-09-10T11:00:00Z')])],
    [42, okJson([
      quietClaimComment(42, 241, 'Log · claimed: old-worker\nClaim token: 11111111-1111-4111-8111-111111111111', '2026-09-10T11:00:00Z'),
      quietClaimComment(42, 242, 'Log · claimed: new-worker\nClaim token: 22222222-2222-4222-8222-222222222222', '2026-09-21T12:00:00Z'),
    ])],
  ]);
  const timelines = new Map([[41, [{ event: 'reopened', created_at: '2026-09-20T11:30:00Z' }]], [42, [{ event: 'reopened', created_at: '2026-09-20T11:30:00Z' }]]]);
  const { deps, stdout } = claimsOnlyDeps({ issues, comments, timelines });
  assert.equal(await run(['report', '--claims-only', '--json', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.claimedButQuiet.map((claim) => claim.number), [42]);
  assert.deepEqual(data.coverage.quietClaims, {
    eligible: 2,
    examined: 2,
    callsUsed: 4,
    discovery: { searchCalls: 1, commentBatchCalls: 1, commentCalls: 0 },
    history: { needed: 2, batchCalls: 1, batchConfirmedNoReopen: 0, timelineCalls: 2, witnessCalls: 0, callsUsed: 2 },
    complete: true,
  });
});

test('report --claims-only withholds results when a claim timeline is unreadable', async () => {
  const issue = quietClaimIssue(43);
  const { deps, stdout } = claimsOnlyDeps({
    issues: [issue],
    comments: new Map([[43, okJson([quietClaimComment(43, 143, 'Log · claimed: worker · checkout')])]]),
    failTimeline: new Set([43]),
  });
  assert.equal(await run(['report', '--claims-only', '--json', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.coverage.quietClaims, {
    eligible: 1,
    examined: 1,
    callsUsed: 3,
    discovery: { searchCalls: 1, commentBatchCalls: 1, commentCalls: 0 },
    history: { needed: 1, batchCalls: 1, batchConfirmedNoReopen: 0, timelineCalls: 1, witnessCalls: 0, callsUsed: 1 },
    complete: false,
  });
  assert.deepEqual(data.failedCandidates, [{ number: 43, code: 'request-failed' }]);
  assert.deepEqual(data.claimedButQuiet, []);
});

test('report --claims-only: text output names its limited audit scope', async () => {
  const issue = quietClaimIssue(31);
  const { deps, stdout } = claimsOnlyDeps({
    issues: [issue],
    comments: new Map([[31, okJson([quietClaimComment(31, 131, 'Log · claimed: worker · checkout')])]]),
  });
  assert.equal(await run(['report', '--claims-only', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(stdout.text(), /quiet-claims only/);
  assert.match(stdout.text(), /not a full backlog or closure audit/);
  assert.match(stdout.text(), /Quiet-claims review coverage: 1\/1 examined \(2 gh invocations, complete\)/);
  assert.doesNotMatch(stdout.text(), /Backlog:|Closed-as-done review coverage/);
});

test('report --claims-only: incomplete search fails closed with finite coverage codes', async (t) => {
  const foreign = { ...quietClaimIssue(4), url: 'https://api.github.com/repos/elsewhere/repo/issues/4' };
  const cases = [
    ['process failure', { status: 1, stdout: '', stderr: 'PRIVATE-GH-DETAIL' }, 'process-failed'],
    ['malformed JSON', { status: 0, stdout: '{PRIVATE-GH-DETAIL', stderr: '' }, 'invalid-envelope'],
    ['truncated later search page', { status: 0, stdout: `${JSON.stringify({ incomplete_results: false, total_count: 0, items: [] })}{"incomplete_results":false`, stderr: '' }, 'invalid-envelope'],
    ['failed later search page with partial stdout', rawJsonDocuments([{ incomplete_results: false, total_count: 0, items: [] }], { status: 1, stderr: 'pagination request failed' }), 'process-failed'],
    ['incomplete results', rawSearch([{ incomplete_results: true, total_count: 0, items: [] }]), 'incomplete-results'],
    ['identity mismatch', validSearchEnvelope([foreign]), 'identity-mismatch'],
    ['page count mismatch', rawSearch([
      { incomplete_results: false, total_count: 2, items: [quietClaimIssue(1)] },
      { incomplete_results: false, total_count: 3, items: [quietClaimIssue(2)] },
    ]), 'count-mismatch'],
    ['over the search ceiling', rawSearch([{ incomplete_results: false, total_count: 1001, items: [] }]), 'over-ceiling'],
    ['rejected search', () => Promise.reject(new Error('PRIVATE-GH-DETAIL')), 'request-failed'],
  ];
  for (const [name, result, code] of cases) await t.test(name, async () => {
    const { deps, stdout, stderr, calls } = claimsOnlyDeps({ searchResult: typeof result === 'function' ? undefined : result });
    if (typeof result === 'function') deps.ghAsync = (args) => {
      calls.push([...args]);
      return result();
    };
    assert.equal(await run(['report', '--claims-only', '--json', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
    const data = JSON.parse(stdout.text());
    assert.equal(data.coverage.quietClaims.eligible, null);
    assert.equal(data.coverage.quietClaims.examined, 0);
    assert.equal(data.coverage.quietClaims.callsUsed, 1);
    assert.equal(data.coverage.quietClaims.complete, false);
    assert.equal(data.failedSearch.code, code);
    assert.deepEqual(data.failedCandidates, []);
    assert.deepEqual(data.claimedButQuiet, []);
    assert.deepEqual(data.repairableFindings, []);
    assert.doesNotMatch(stdout.text() + stderr.text(), /PRIVATE-GH-DETAIL/);
  });
});

test('report --claims-only: a failed candidate drains the queue and withholds all rows', async () => {
  const issues = [quietClaimIssue(1), quietClaimIssue(2), quietClaimIssue(3)];
  const comments = new Map([
    [1, () => Promise.reject(new Error('PRIVATE-COMMENT-DETAIL'))],
    [2, okJson([quietClaimComment(2, 102, 'Log · claimed: worker-2 · checkout')])],
    [3, okJson([quietClaimComment(3, 103, 'Log · claimed: worker-3 · checkout')])],
  ]);
  const { deps, stdout, stderr, calls } = claimsOnlyDeps({ issues, comments });
  assert.equal(await run(['report', '--claims-only', '--json', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.coverage.quietClaims, {
    eligible: 3,
    examined: 2,
    callsUsed: 3,
    discovery: { searchCalls: 1, commentBatchCalls: 1, commentCalls: 1 },
    history: { needed: 2, batchCalls: 1, batchConfirmedNoReopen: 2, timelineCalls: 0, witnessCalls: 0, callsUsed: 0 },
    complete: false,
  });
  assert.deepEqual(data.failedCandidates, [{ number: 1, code: 'request-failed' }]);
  assert.deepEqual(data.claimedButQuiet, []);
  assert.deepEqual(data.repairableFindings, []);
  assert.equal(calls.filter((args) => /\/issues\/\d+\/comments(?:\?|$)/.test(args[1] || '')).length, 1);
  assert.doesNotMatch(stdout.text() + stderr.text(), /PRIVATE-COMMENT-DETAIL/);
});

test('report --claims-only: comment pages validate target identity and fail closed', async (t) => {
  const issue = quietClaimIssue(18);
  const wrong = quietClaimComment(19, 119, 'Log · claimed: wrong · checkout');
  const malformed = { ...quietClaimComment(18, 118, 'Log · claimed: malformed · checkout'), created_at: 'not-a-date' };
  for (const [name, response, expectedCode] of [
    ['wrong issue', okJson([wrong]), 'identity-mismatch'],
    ['malformed JSON mentioning identity', { status: 0, stdout: '{"identity": 1, "x": identity}', stderr: '' }, 'invalid-comment-response'],
    ['malformed page', okJson([wrong, [quietClaimComment(18, 118, 'Log · claimed: nested · checkout')]]), 'invalid-comment-response'],
    ['malformed comment', okJson([malformed]), 'invalid-comment-response'],
    ['truncated later array page', { status: 0, stdout: '[][', stderr: '' }, 'invalid-comment-response'],
    ['failed later array page with partial stdout', rawArrayPages([[], [quietClaimComment(18, 118, 'Log · claimed: worker · checkout')]], { status: 1, stderr: 'pagination request failed' }), 'process-failed'],
  ]) await t.test(name, async () => {
    const { deps, stdout } = claimsOnlyDeps({ issues: [issue], comments: new Map([[18, response]]) });
    assert.equal(await run(['report', '--claims-only', '--json', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
    const data = JSON.parse(stdout.text());
    assert.equal(data.coverage.quietClaims.complete, false);
    assert.deepEqual(data.failedCandidates, [{ number: 18, code: expectedCode }]);
    assert.deepEqual(data.claimedButQuiet, []);
    assert.deepEqual(data.repairableFindings, []);
  });
});

test('report --claims-only: rejects --since before repository resolution', async () => {
  const { deps, stderr, calls } = claimsOnlyDeps();
  assert.equal(await run(['report', '--claims-only', '--since', '2026-09-01'], deps), EXIT_CODES.USAGE_ERROR);
  assert.equal(calls.length, 0);
  assert.match(stderr.text(), /--claims-only cannot be combined with --since/);
});

test('report --claims-only: repo inference failures are sanitized and contained', async (t) => {
  for (const [name, repoResult] of [
    ['nonzero', { status: 1, stdout: '', stderr: 'PRIVATE-REPO-DETAIL' }],
    ['synchronous throw', () => { throw new Error('PRIVATE-REPO-DETAIL'); }],
  ]) await t.test(name, async () => {
    const { deps, stderr, calls } = claimsOnlyDeps({ repoResult });
    if (typeof repoResult === 'function') deps.ghAsync = (args) => {
      calls.push([...args]);
      return repoResult();
    };
    else deps.ghAsync = (args) => { calls.push([...args]); return repoResult; };
    assert.equal(await run(['report', '--claims-only', '--json'], deps), EXIT_CODES.INCOMPLETE);
    assert.equal(calls.length, 1);
    assert.match(stderr.text(), /Quiet-claim repository lookup failed/);
    assert.doesNotMatch(stderr.text(), /PRIVATE-REPO-DETAIL/);
    assert.doesNotMatch(stderr.text(), /Command:|gh said|process error/);
  });
});

test('report --claims-only: misuse is rejected before help or command effects', async (t) => {
  for (const argv of [
    ['claim', '12', '--claims-only'],
    ['claim', '12', '--claims-only', '--help'],
  ]) await t.test(argv.join(' '), async () => {
    const { deps, stdout, stderr } = makeDeps();
    let gitCalls = 0;
    deps.gh = () => { throw new Error('unexpected GitHub call'); };
    deps.git = () => { gitCalls++; throw new Error('unexpected Git call'); };
    assert.equal(await run(argv, deps), EXIT_CODES.USAGE_ERROR);
    assert.equal(gitCalls, 0);
    assert.equal(stdout.text(), '');
    assert.match(stderr.text(), /--claims-only is only valid with report/);
  });
});

test('report: a scoped owner disposition clears only its named evidence gap', async () => {
  const issue = {
    number: 48,
    title: 'Task: owner decision',
    labels: [{ name: 'type:task' }],
    body: `Answer: owner decision https://example.com/decision\n\n## Acceptance decisions\n- AC2: dropped — owner decided this criterion is no longer required.\n\n${CLOSE_BODY}`,
    closed_at: '2026-09-24T00:00:00Z',
    updated_at: '2026-09-24T00:00:00Z',
  };
  const { deps, stdout } = reportDeps({ closed: [issue] });
  const base = deps.gh;
  deps.gh = (args, options) => {
    if (isCmd(args, 'api') && args[1] === `repos/${REPO}/issues/48/comments`) {
      return okJson([
        { body: 'Owner approved the scope', created_at: '2026-09-23T11:00:00Z', html_url: `https://github.com/${REPO}/issues/48#issuecomment-123` },
        { body: 'Log · verified: AC1 ✔ regression passed https://x/1', created_at: '2026-09-23T12:00:00Z', html_url: `https://github.com/${REPO}/issues/48#issuecomment-124` },
      ]);
    }
    return base(args, options);
  };
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.OK);
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.closedWithMissingEvidence, []);
  assert.equal(data.coverage.closedAsDone.complete, true);
});

test('report owner: round-trips exact tuples and flags invalid metadata under complete and incomplete coverage', async () => {
  const ctx = reportDeps({ open: [
    { number: 8, title: 'fresh' }, { number: 9, title: 'quiet legacy' }, { number: 10, title: 'bad metadata' },
  ] });
  const base = ctx.deps.gh;
  const comments = {
    8: [{ body: ownerBody(), created_at: '2026-09-25T11:00:00Z' }],
    9: [{ body: 'Log · claimed: legacy', created_at: '2026-09-01T00:00:00Z' }],
    10: [{ body: ownerBody() + '\nClaim owner: {}', created_at: '2026-09-01T00:00:00Z' }],
  };
  ctx.deps.gh = (args, opts) => {
    const match = args[1]?.match(/\/issues\/(\d+)\/comments$/);
    return match ? okJson(comments[match[1]]) : base(args, opts);
  };
  assert.equal(await run(['report', '--repo', REPO, '--json'], ctx.deps), EXIT_CODES.OK);
  let data = JSON.parse(ctx.stdout.text());
  assert.equal(data.coverage.quietClaims.complete, true);
  assert.deepEqual(data.activeClaims, [
    { number: 8, identity: 'shared display', owner: { version: 1, ...NATIVE_OWNER }, ownerStatus: 'valid' },
    { number: 9, identity: 'legacy', owner: null, ownerStatus: 'legacy' },
    { number: 10, identity: 'shared display', owner: null, ownerStatus: 'invalid' },
  ]);
  const partial = reportDeps({ open: [{ number: 8, title: 'fresh' }, { number: 9, title: 'unreadable' }] });
  const partialBase = partial.deps.gh;
  partial.deps.gh = (args, opts) => args[1]?.endsWith('/issues/8/comments') ? okJson(comments[8])
    : args[1]?.endsWith('/issues/9/comments') ? { status: 1, stdout: '', stderr: 'failed read' } : partialBase(args, opts);
  assert.equal(await run(['report', '--repo', REPO, '--json'], partial.deps), EXIT_CODES.INCOMPLETE);
  data = JSON.parse(partial.stdout.text());
  assert.equal(data.coverage.quietClaims.complete, false);
  assert.equal(data.activeClaims.length, 1);
  assert.deepEqual(data.repairableFindings, []);
});

test('flowMeasures: finished per day, claim-to-close, rework, open age and owner wait, with no gate', async () => {
  const { flowMeasures } = await import('./issue.mjs');
  const H = 3600000;
  const D = 24 * H;
  const flow = flowMeasures({
    rows: [
      { claimedAtMs: 0, closedAtMs: 2 * H, reopens: 0 },
      { claimedAtMs: 0, closedAtMs: 4 * H, reopens: 1 },
      { claimedAtMs: null, closedAtMs: 5 * H, reopens: 0 },
    ],
    unread: 0,
    openAgesDays: [1, 3, 5, 7, 9],
    ownerWaitDays: [2, 4],
    windowDays: 7,
  });
  assert.deepEqual(flow, {
    windowDays: 7,
    finished: 3,
    unread: 0,
    partial: false,
    finishedPerDay: 0.4,
    claimToCloseHoursMedian: 3,
    claimToCloseSamples: 2,
    reworkReopened: 1,
    openAgeDaysMedian: 5,
    openAgeDaysP90: 9,
    ownerWaitDaysMedian: 3,
    ownerWaitCount: 2,
  });
  const empty = flowMeasures({ rows: [], openAgesDays: [], ownerWaitDays: [], windowDays: 7 });
  assert.equal(empty.finished, 0);
  assert.equal(empty.claimToCloseHoursMedian, null);
  assert.equal(empty.openAgeDaysMedian, null);
});

test('report prints and exposes flow measures without changing its exit code', async () => {
  const { deps, stdout } = reportDeps({
    open: [
      { number: 1, title: 'a', labels: [], created_at: '2026-09-15T00:00:00Z', updated_at: '2026-09-24T00:00:00Z' },
      { number: 2, title: 'b', labels: [{ name: 'needs:owner' }], created_at: '2026-09-20T00:00:00Z', updated_at: '2026-09-24T00:00:00Z' },
    ],
  });
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.OK);
  const flow = JSON.parse(stdout.text()).flow;
  assert.equal(flow.openAgeDaysMedian, 8);
  assert.equal(flow.ownerWaitCount, 1);
  assert.equal(flow.ownerWaitDaysMedian, 5.5);
  const text = reportDeps({ open: [{ number: 1, title: 'a', labels: [], created_at: '2026-09-15T00:00:00Z', updated_at: '2026-09-24T00:00:00Z' }] });
  assert.equal(await run(['report', '--repo', REPO], text.deps), EXIT_CODES.OK);
  assert.match(text.stdout.text(), /^Flow \(/m);
});

test('flowMeasures counts closures whose reads failed as finished and says how many are unread', async () => {
  const { flowMeasures } = await import('./issue.mjs');
  const flow = flowMeasures({ rows: [{ claimedAtMs: 0, closedAtMs: 3600000, reopens: 0 }], unread: 2, openAgesDays: [], ownerWaitDays: [], windowDays: 7 });
  assert.equal(flow.finished, 3);
  assert.equal(flow.unread, 2);
  assert.equal(flow.claimToCloseSamples, 1);
});

test('report and report --json surface touchSurfaceCollisions and proseDependencies without changing EXIT_CODES.OK', async () => {
  const open = [
    {
      number: 10,
      title: 'Task: one',
      labels: [{ name: 'type:task' }],
      body: '## Touch surface\n- `scripts/shared.mjs` (`modify`) — edit\n- `scripts/ref.mjs` (`read-only`) — inspect',
      created_at: '2026-09-15T00:00:00Z',
      updated_at: '2026-09-24T00:00:00Z',
    },
    {
      number: 11,
      title: 'Task: two',
      labels: [{ name: 'type:task' }],
      body: '## Touch surface\n- `scripts/shared.mjs` (`create`) — create\n- `scripts/ref.mjs` (`modify`) — edit\n\nDepends on #99.',
      created_at: '2026-09-16T00:00:00Z',
      updated_at: '2026-09-24T00:00:00Z',
    },
    {
      number: 12,
      title: 'Task: serialized',
      labels: [{ name: 'type:task' }],
      body: '## Touch surface\n- `scripts/other.mjs` (`modify`) — edit',
      created_at: '2026-09-16T00:00:00Z',
      updated_at: '2026-09-24T00:00:00Z',
    },
    {
      number: 13,
      title: 'Task: waits on 12',
      labels: [{ name: 'type:task' }, { name: 'waiting' }],
      body: '## Touch surface\n- `scripts/other.mjs` (`modify`) — edit\n\nWaiting: Needs: #12',
      created_at: '2026-09-16T00:00:00Z',
      updated_at: '2026-09-24T00:00:00Z',
    },
  ];
  const jsonRun = reportDeps({ open });
  assert.equal(await run(['report', '--repo', REPO, '--json'], jsonRun.deps), EXIT_CODES.OK);
  const data = JSON.parse(jsonRun.stdout.text());
  assert.deepEqual(data.touchSurfaceCollisions, [{ path: 'scripts/shared.mjs', issues: [10, 11] }]);
  assert.deepEqual(data.proseDependencies, [{ number: 11, dependencies: [{ target: 99, kind: 'blocked-by' }] }]);

  const textRun = reportDeps({ open });
  assert.equal(await run(['report', '--repo', REPO], textRun.deps), EXIT_CODES.OK);
  assert.match(textRun.stdout.text(), /Touch-surface write collisions \(advisory\): 1 — `scripts\/shared\.mjs` \(#10, #11; link --blocked-by\)/);
  assert.match(textRun.stdout.text(), /Unlinked prose dependencies \(advisory\): 1 — #11 \(issue\.mjs link 11 --blocked-by 99\)/);
});
