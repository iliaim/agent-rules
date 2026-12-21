import test from 'node:test';
import searchFixtures from './issue-test-search-fixtures.mjs';
import coreFixtures from './issue-test-support.mjs';
import authoringFixtures from './issue-test-authoring-fixtures.mjs';
import claimFixtures from './issue-test-claim-fixtures.mjs';

const support = { ...coreFixtures, ...authoringFixtures, ...claimFixtures, ...searchFixtures };

const {
  assert,
  fs,
  os,
  join,
  fileURLToPath,
  pathToFileURL,
  run,
  runProcess,
  resolveGhBin,
  EXIT_CODES,
  REPO,
  MSG_SHAPE,
  TEMPLATES_DIR,
  KIND_NAMES,
  noDuplicates,
  zeroBacklog,
  GOOD_BUG_BODY,
  numericCases,
  malformedFlagCases,
  usageCases,
  isCmd,
  routerGh,
  makeDeps,
  okJson,
  rawArrayPages,
  writeFixture,
  newTaskOutput,
  claimGitMock,
  require_all_labels
} = support;

test('new: adds the kind title prefix when missing', () => {
  const { deps, repoDir } = makeDeps({
    gh: routerGh([
      noDuplicates,
      zeroBacklog,
      [(a) => isCmd(a, 'issue', 'create'), (a) => {
        assert.equal(a[a.indexOf('--title') + 1], 'Verify: Odds table check');
        return { status: 0, stdout: 'https://github.com/acme/widgets/issues/9\n', stderr: '' };
      }],
    ]),
  });
  const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY.replace('## What is wrong', '## What to confirm').replace('## Expected', '## Check when\n2026-10-01').replace('## Impact', '## How to check'));
  const code = run(['new', 'verify', 'Odds table check', '--repo', REPO, '--body-file', bodyPath], deps);
  return Promise.resolve(code).then((c) => assert.equal(c, EXIT_CODES.OK));
});

test('new: does not double the title prefix regardless of case', async () => {
  const { deps, repoDir } = makeDeps({
    gh: routerGh([
      noDuplicates, zeroBacklog,
      [(a) => isCmd(a, 'issue', 'create'), (a) => {
        assert.equal(a[a.indexOf('--title') + 1], 'verify: Odds table check');
        return { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' };
      }],
    ]),
  });
  const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY.replace('## What is wrong', '## What to confirm').replace('## Expected', '## Check when\n2026-10-01').replace('## Impact', '## How to check'));
  const code = await run(['new', 'verify', 'verify: Odds table check', '--repo', REPO, '--body-file', bodyPath], deps);
  assert.equal(code, EXIT_CODES.OK);
});

test('new: writes a draft to tmpdir and exits 3 when no --body-file is given', async () => {
  const { deps, tmpDir, stdout } = makeDeps({ gh: routerGh([noDuplicates]) });
  const code = await run(['new', 'bug', 'Odds table broken', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.DRAFT_WRITTEN);
  const text = stdout.text();
  assert.match(text, /Draft: /);
  const draftLine = text.split('\n').find((l) => l.startsWith('Draft: '));
  const draftPath = draftLine.slice('Draft: '.length);
  assert.ok(draftPath.startsWith(tmpDir), 'draft must be written under deps.tmpdir()');
  const content = fs.readFileSync(draftPath, 'utf8');
  assert.match(content, /^## What is wrong/);
  assert.doesNotMatch(content, /^---/); // front matter stripped
});

test('new: same-kind drafts written at the same time keep separate files', async () => {
  const { deps, stdout } = makeDeps({ gh: routerGh([noDuplicates]) });

  for (const title of ['First odds issue', 'Second odds issue']) {
    assert.equal(await run(['new', 'bug', title, '--repo', REPO], deps), EXIT_CODES.DRAFT_WRITTEN);
  }

  const drafts = stdout.text().split('\n')
    .filter((line) => line.startsWith('Draft: ')).map((line) => line.slice('Draft: '.length));
  assert.equal(drafts.length, 2);
  assert.notEqual(drafts[0], drafts[1], 'draft continuations must keep independent files');
});

test('new: an overlapping same-kind submission cannot replace the body passed to gh', async () => {
  const firstTitle = 'First odds issue';
  const secondTitle = 'Second odds issue';
  const second = makeDeps({ gh: routerGh([noDuplicates, zeroBacklog]) });
  let overlap;
  let firstPosted;
  let secondPosted;
  const first = makeDeps({ gh: routerGh([noDuplicates, zeroBacklog,
    [(a) => isCmd(a, 'issue', 'create'), (a) => {
      // Stage the second body before this simulated gh process opens the first one.
      overlap = run(['new', 'bug', secondTitle, '--repo', REPO, '--body-file', secondBody, '--dry-run'], second.deps);
      const retained = second.stdout.text().split('\n').find((line) => line.startsWith('Body file kept: '));
      secondPosted = fs.readFileSync(retained.slice('Body file kept: '.length), 'utf8');
      firstPosted = fs.readFileSync(a[a.indexOf('--body-file') + 1], 'utf8');
      return { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' };
    }],
  ]) });
  second.deps.tmpdir = first.deps.tmpdir;
  const firstBody = writeFixture(first.repoDir, 'first-body.md', GOOD_BUG_BODY + '\n' + firstTitle);
  const secondBody = writeFixture(second.repoDir, 'second-body.md', GOOD_BUG_BODY + '\n' + secondTitle);

  assert.equal(await run(['new', 'bug', firstTitle, '--repo', REPO, '--body-file', firstBody], first.deps), EXIT_CODES.OK);
  assert.equal(await overlap, EXIT_CODES.OK);
  assert.ok(firstPosted.includes(firstTitle), 'gh must receive the body for the first title');
  assert.ok(secondPosted.includes(secondTitle), 'the second staged body must retain its content');
});

test('new: the Re-run line echoes the script path, kind, title and original flags with --body-file appended', async () => {
  const { deps, stdout } = makeDeps({ gh: routerGh([noDuplicates]) });
  deps.scriptPath = () => '/repo/scripts/issue.mjs';
  const code = await run(['new', 'bug', 'Odds broken', '--priority', 'P1', '--parent', '10', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.DRAFT_WRITTEN);
  const text = stdout.text();
  const line = text.split('\n').find((l) => l.startsWith('Re-run: '));
  assert.ok(line, 'expected a Re-run line');
  assert.match(line, /^Re-run: node \/repo\/scripts\/issue\.mjs new bug 'Odds broken' --priority P1 --parent 10 --repo acme\/widgets --body-file \S+$/);
});

test('new --dry-run: following the printed draft rerun preserves no GitHub mutations', async () => {
  const { deps, stdout } = makeDeps({ gh: routerGh([noDuplicates, zeroBacklog]) });
  const code = await run(['new', 'bug', 'Odds-broken', '--repo', REPO, '--dry-run'], deps);
  assert.equal(code, EXIT_CODES.DRAFT_WRITTEN);
  const line = stdout.text().split('\n').find((value) => value.startsWith('Re-run: node '));
  assert.ok(line, 'expected the draft continuation');
  // This fixture uses simple tokens, without shell quoting, so its printed command can be replayed.
  const [, ...rerunArgs] = line.slice('Re-run: node '.length).split(' ');
  const bodyPath = rerunArgs[rerunArgs.indexOf('--body-file') + 1];
  fs.writeFileSync(bodyPath, GOOD_BUG_BODY);
  assert.equal(await run(rerunArgs, deps), EXIT_CODES.OK);
  assert.ok(rerunArgs.includes('--dry-run'), 'preparation scope must survive the continuation');
  assert.ok(deps.gh.calls.every((args) => isCmd(args, 'api')
    && (!args.includes('-X') || args[args.indexOf('-X') + 1] === 'GET')),
    'both phases may read GitHub but must not mutate it');
});

test('new: lint warns when Acceptance criteria is empty/placeholder', async () => {
  const { deps, repoDir, stdout } = makeDeps({
    gh: routerGh([noDuplicates, zeroBacklog, [(a) => isCmd(a, 'issue', 'create'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]),
  });
  const body = GOOD_BUG_BODY.replace(/## Acceptance criteria\n[\s\S]*?\n\n## Verification/, '## Acceptance criteria\n<fill this in>\n\n## Verification');
  const bodyPath = writeFixture(repoDir, 'body.md', body);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /'Acceptance criteria' still has the template placeholder/);
});

test('new: lint warns when a real line sits alongside a leftover placeholder line in the same section', async () => {
  const { deps, repoDir, stdout } = makeDeps({
    gh: routerGh([noDuplicates, zeroBacklog, [(a) => isCmd(a, 'issue', 'create'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]),
  });
  const body = GOOD_BUG_BODY.replace(
    '## Impact\nEvery visitor to the odds page for the main event sees no odds right now.',
    '## Impact\nEvery visitor to the odds page for the main event sees no odds right now.\n<who or what is affected; is it live for users right now? If yes, add priority:P0>'
  );
  const bodyPath = writeFixture(repoDir, 'body.md', body);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /'Impact' still has the template placeholder/);
});

test('new: a --body-file copied from a template has its front matter stripped before filing', async () => {
  let posted = null;
  const create = [(a) => isCmd(a, 'issue', 'create'), (a) => {
    posted = fs.readFileSync(a[a.indexOf('--body-file') + 1], 'utf8');
    return { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' };
  }];
  const { deps, repoDir } = makeDeps({ gh: routerGh([noDuplicates, zeroBacklog, create]) });
  const bodyPath = writeFixture(repoDir, 'body.md', '---\nname: Bug\nlabels: ["type:bug"]\n---\n\n' + GOOD_BUG_BODY);
  assert.equal(await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath], deps), EXIT_CODES.OK);
  assert.ok(posted, 'expected gh issue create to be called with a body file');
  assert.doesNotMatch(posted, /^---|name: Bug/m);
  assert.match(posted, /## What is wrong/);
});

test('new: angle brackets inside code are content, not a leftover placeholder', async () => {
  const { deps, repoDir, stdout } = makeDeps({
    gh: routerGh([noDuplicates, zeroBacklog, [(a) => isCmd(a, 'issue', 'create'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]),
  });
  const body = GOOD_BUG_BODY.replace(
    '- [ ] AC1: The odds table shows real numbers again',
    '- [ ] AC1: `/fights/<main-event-slug>/` shows real numbers again\n```\ncurl "https://x/api?bout=<boutId>"\n```'
  );
  const bodyPath = writeFixture(repoDir, 'body.md', body);
  assert.equal(await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath], deps), EXIT_CODES.OK);
  assert.doesNotMatch(stdout.text(), /'Acceptance criteria' still has the template placeholder/);
});

test('new: lint warns on an unnumbered acceptance-criteria checkbox', async () => {
  const { deps, repoDir, stdout } = makeDeps({
    gh: routerGh([noDuplicates, zeroBacklog, [(a) => isCmd(a, 'issue', 'create'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]),
  });
  const body = GOOD_BUG_BODY.replace('- [ ] AC1: The odds table shows real numbers again', '- [ ] fix the odds table');
  const bodyPath = writeFixture(repoDir, 'body.md', body);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /is not numbered: "- \[ \] fix the odds table"/);
});

test('new: criteria written as prose are filed, with a warning that close --done will refuse them', async () => {
  const { code, out, created } = await newTaskOutput('The odds refresh every 30 minutes and the page shows the time of the last refresh.');
  assert.equal(code, EXIT_CODES.OK);
  assert.ok(created, 'the issue is still filed');
  assert.match(out, /advisory — the issue will still be filed/);
  assert.match(out, /no numbered acceptance criteria.*close --done will refuse/);
  assert.match(out, /- \[ \] AC1: /);
});

test('new: criteria after a prose line are not read by close, so new warns', async () => {
  const { code, out } = await newTaskOutput('Both of these:\n- [ ] AC1: the odds refresh every 30 minutes\n- [ ] AC2: the page shows the last refresh time');
  assert.equal(code, EXIT_CODES.OK);
  assert.match(out, /no numbered acceptance criteria.*close --done will refuse/);
});

test('new: duplicate or non-dash criteria warn the way close will refuse them', async () => {
  const duplicate = await newTaskOutput('- [ ] AC1: the odds refresh every 30 minutes\n- [ ] AC1: the page shows the last refresh time');
  assert.equal(duplicate.code, EXIT_CODES.OK);
  assert.match(duplicate.out, /duplicate AC1.*close --done will refuse/);
  const star = await newTaskOutput('* [ ] AC1: the odds refresh every 30 minutes');
  assert.match(star.out, /is not in the form `- \[ \] AC<n>: <text>`: "\* \[ \] AC1: the odds refresh every 30 minutes".*close --done will refuse/);
});

test('new: a criterion with no text or the wrong spacing is named as not in the required form', async () => {
  const empty = await newTaskOutput('- [ ] AC1:\n- [ ] AC2: the page shows the last refresh time');
  assert.match(empty.out, /is not in the form `- \[ \] AC<n>: <text>`: "- \[ \] AC1:".*close --done will refuse/);
  assert.doesNotMatch(empty.out, /is not numbered/);
});

test('new: a malformed criterion is named even while another criterion is still a placeholder', async () => {
  const { out } = await newTaskOutput('- [ ] AC1: <observable result>\n* [ ] AC2: the page shows the last refresh time');
  assert.match(out, /'Acceptance criteria' still has the template placeholder/);
  assert.match(out, /"\* \[ \] AC2: the page shows the last refresh time".*close --done will refuse/);
});

test('new: a CRLF body reads criteria the way close does', async () => {
  const good = await newTaskOutput('- [ ] AC1: the odds refresh every 30 minutes\r\n- [ ] AC2: the page shows the last refresh time'.replace(/\n/g, '\r\n'));
  assert.doesNotMatch(good.out, /close --done will refuse/);
  const prose = await newTaskOutput('The odds refresh every 30 minutes.\r\nThe page shows the time.');
  assert.match(prose.out, /no numbered acceptance criteria.*close --done will refuse/);
});

test('new: a repo template that does not require criteria still hears that close will refuse a task without them', async () => {
  const { deps, repoDir, stdout } = makeDeps({
    gh: routerGh([noDuplicates, zeroBacklog, [(a) => isCmd(a, 'issue', 'create'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]),
  });
  const templateDir = join(repoDir, '.github', 'ISSUE_TEMPLATE');
  fs.mkdirSync(templateDir, { recursive: true });
  fs.writeFileSync(join(templateDir, 'task.md'), '---\nname: Task\nrequired: ["Objective"]\n---\n\n## Objective\n<fill this in>\n');
  for (const body of ['## Objective\nMake the odds refresh.\n', '## Objective\nMake the odds refresh.\n\n## Acceptance criteria\n<TBD later>\n']) {
    const bodyPath = writeFixture(repoDir, 'body.md', body);
    assert.equal(await run(['new', 'task', 'Custom task', '--repo', REPO, '--body-file', bodyPath], deps), EXIT_CODES.OK);
  }
  const warnings = stdout.text().match(/no numbered acceptance criteria.*close --done will refuse/g) || [];
  assert.equal(warnings.length, 2);
});

test('new: well-formed criteria, and kinds close does not hold to criteria, get no criteria warning', async () => {
  const good = await newTaskOutput('- [ ] AC1: the odds refresh every 30 minutes\n- [ ] AC2: the page shows the last refresh time');
  assert.equal(good.code, EXIT_CODES.OK);
  assert.doesNotMatch(good.out, /close --done will refuse|gaps? found/);
  const investigate = await newTaskOutput('The odds refresh every 30 minutes.', 'investigate');
  assert.equal(investigate.code, EXIT_CODES.OK);
  assert.doesNotMatch(investigate.out, /close --done will refuse/);
});

test('new: lint warns when a bug has no regression criterion, and not when it has one', async () => {
  const createOk = [(a) => isCmd(a, 'issue', 'create'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }];
  const missing = makeDeps({ gh: routerGh([noDuplicates, zeroBacklog, createOk]) });
  const body = GOOD_BUG_BODY.replace('- [ ] AC2: A regression test catches this before the next deploy', '- [ ] AC2: The odds refresh within 30 minutes');
  const bodyPath = writeFixture(missing.repoDir, 'body.md', body);
  assert.equal(await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath], missing.deps), EXIT_CODES.OK);
  assert.match(missing.stdout.text(), /no acceptance criterion says how a return of this bug would be caught/);

  const present = makeDeps({ gh: routerGh([noDuplicates, zeroBacklog, createOk]) });
  const goodPath = writeFixture(present.repoDir, 'body.md', GOOD_BUG_BODY);
  assert.equal(await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', goodPath], present.deps), EXIT_CODES.OK);
  assert.doesNotMatch(present.stdout.text(), /how a return of this bug would be caught/);
});

test('new: lint warns when Verification is vague', async () => {
  const { deps, repoDir, stdout } = makeDeps({
    gh: routerGh([noDuplicates, zeroBacklog, [(a) => isCmd(a, 'issue', 'create'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]),
  });
  const body = GOOD_BUG_BODY.replace(/## Verification\n[\s\S]*?\n\n## Out of scope/, '## Verification\ntest it\n\n## Out of scope');
  const bodyPath = writeFixture(repoDir, 'body.md', body);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /'Verification' is too vague to act on/);
});

test('new: lint warns for --priority P0 with an empty Impact', async () => {
  const { deps, repoDir, stdout } = makeDeps({
    gh: routerGh([noDuplicates, zeroBacklog, [(a) => isCmd(a, 'issue', 'create'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]),
  });
  const body = GOOD_BUG_BODY.replace(/## Impact\n[\s\S]*?\n\n## Evidence/, '## Impact\n<who or what is affected>\n\n## Evidence');
  const bodyPath = writeFixture(repoDir, 'body.md', body);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--priority', 'P0', '--body-file', bodyPath], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /priority:P0 was requested but 'Impact' is empty/);
});

test('new: Verify trigger lint accepts a named event and warns on TBD', async (t) => {
  for (const [trigger, warns] of [
    ['the first production deploy after #42 merges', false],
    ['2026-10-01', false],
    ['TBD', true],
    ['- **TODO**', true],
  ]) {
    await t.test(trigger, async () => {
      const { deps, repoDir, stdout } = makeDeps({
        gh: routerGh([noDuplicates, zeroBacklog]),
      });
      const body = [
        '## What to confirm\nThe deployed odds retain their source.',
        `## Check when\n${trigger}`,
        '## How to check\nOpen the deployed odds page and compare its source to the feed.',
        '## Who checks\nThe release operator.',
      ].join('\n\n');
      const bodyPath = writeFixture(repoDir, 'body.md', body);
      const code = await run(['new', 'verify', 'Odds source holds', '--repo', REPO, '--body-file', bodyPath, '--dry-run'], deps);
      assert.equal(code, EXIT_CODES.OK);
      assert.equal(stdout.text().includes("'Check when' has no concrete trigger"), warns);
      assert.doesNotMatch(stdout.text(), /'Check when' has no date/);
    });
  }
});

test('new: required headings come from the repo\'s own template when one exists', async () => {
  const { deps, repoDir, stdout } = makeDeps({
    gh: routerGh([noDuplicates, zeroBacklog, [(a) => isCmd(a, 'issue', 'create'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]),
  });
  const templateDir = join(repoDir, '.github', 'ISSUE_TEMPLATE');
  fs.mkdirSync(templateDir, { recursive: true });
  fs.writeFileSync(join(templateDir, 'task.md'), '---\nname: Task\nrequired: ["Only this"]\n---\n\n## Only this\n<fill this in>\n');
  const bodyPath = writeFixture(repoDir, 'body.md', '## Only this\n<fill this in>\n');
  const code = await run(['new', 'task', 'Custom task', '--repo', REPO, '--body-file', bodyPath], deps);
  assert.equal(code, EXIT_CODES.OK);
  const text = stdout.text();
  assert.match(text, /'Only this' still has the template placeholder/);
  assert.doesNotMatch(text, /Objective/);
});

for (const kind of KIND_NAMES) {
  test(`new --dry-run: the raw ${kind} template warns about its unfilled required sections`, async () => {
    const { deps, repoDir, stdout } = makeDeps({ gh: routerGh([noDuplicates, zeroBacklog]) });
    const rawTemplate = fs.readFileSync(join(TEMPLATES_DIR, `${kind}.md`), 'utf8');
    const bodyPath = writeFixture(repoDir, `${kind}-raw.md`, rawTemplate);
    const code = await run(['new', kind, `Untouched ${kind} title`, '--repo', REPO, '--body-file', bodyPath, '--dry-run'], deps);
    assert.equal(code, EXIT_CODES.OK);
    assert.match(stdout.text(), /\d+ gaps? found in/);
  });
}

test('new: passes --parent, --blocked-by and the priority label through to gh issue create', async () => {
  const { deps, repoDir } = makeDeps({
    gh: routerGh([
      noDuplicates, zeroBacklog,
      [(a) => isCmd(a, 'issue', 'create'), (a) => {
        assert.equal(a[a.indexOf('--parent') + 1], '10');
        assert.equal(a[a.indexOf('--blocked-by') + 1], '11,12');
        assert.equal(a[a.indexOf('--label') + 1], 'type:bug,priority:P1');
        return { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' };
      }],
    ]),
  });
  const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--priority', 'P1', '--parent', '10', '--blocked-by', '11,12', '--body-file', bodyPath], deps);
  assert.equal(code, EXIT_CODES.OK);
});

test('new: appends a Possible duplicates line to the filed body when candidates are found', async () => {
  let finalBody;
  const { deps, repoDir } = makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api', '-X', 'GET', 'search/issues') && a.some((x) => x.includes('in:title')), okJson({ items: [{ number: 42, state: 'open', title: 'Odds broken again', html_url: `https://github.com/${REPO}/issues/42`, url: `https://api.github.com/repos/${REPO}/issues/42` }] })],
      zeroBacklog,
      [(a) => isCmd(a, 'issue', 'create'), (a) => {
        // The temp body file is deleted right after a successful create (fix 12), so read it
        // here, inside the router, before that cleanup runs.
        finalBody = fs.readFileSync(a[a.indexOf('--body-file') + 1], 'utf8');
        return { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' };
      }],
    ]),
  });
  const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(finalBody, /Possible duplicates: #42/);
});

test('new: --dry-run prints the would-be command and never calls gh issue create', async () => {
  const { deps, repoDir, stdout } = makeDeps({ gh: routerGh([noDuplicates, zeroBacklog]) });
  const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath, '--dry-run'], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /gh issue create/);
});

test('new --dry-run: keeps the temp body file on disk and prints its path', async () => {
  const { deps, repoDir, stdout } = makeDeps({ gh: routerGh([noDuplicates, zeroBacklog]) });
  const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath, '--dry-run'], deps);
  assert.equal(code, EXIT_CODES.OK);
  const text = stdout.text();
  const line = text.split('\n').find((l) => l.startsWith('Body file kept: '));
  assert.ok(line, 'expected a "Body file kept" line');
  const keptPath = line.slice('Body file kept: '.length);
  assert.ok(fs.existsSync(keptPath), 'the temp create-body file must still exist after --dry-run');
});

test('new: deletes the temp create-body file after a successful create', async () => {
  let createdBodyPath;
  const { deps, repoDir } = makeDeps({
    gh: routerGh([
      noDuplicates, zeroBacklog,
      [(a) => isCmd(a, 'issue', 'create'), (a) => {
        createdBodyPath = a[a.indexOf('--body-file') + 1];
        return { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' };
      }],
    ]),
  });
  const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.ok(createdBodyPath, 'expected --body-file to have been passed to gh issue create');
  assert.ok(!fs.existsSync(createdBodyPath), 'the temp create-body file should be deleted after a successful create');
});

test('new: a failed mutation requires reconciliation and prints a targeted hint', async () => {
  const { deps, repoDir, stderr } = makeDeps({
    gh: routerGh([
      noDuplicates,
      [(a) => isCmd(a, 'issue', 'create'), { status: 1, stdout: '', stderr: "could not find label 'type:bug'" }],
    ]),
  });
  const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath], deps);
  assert.equal(code, EXIT_CODES.MUTATION_RECONCILE_REQUIRED);
  assert.match(stderr.text(), /issue\.mjs setup/);
});

test('new: an ambiguous create result refuses an automatic retry', async () => {
  const { deps, repoDir, stdout } = makeDeps({
    gh: routerGh([
      noDuplicates,
      [(a) => isCmd(a, 'issue', 'create'), { status: null, signal: 'SIGPIPE', stdout: '', stderr: '' }],
    ]),
  });
  const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath], deps);
  assert.equal(code, EXIT_CODES.MUTATION_RECONCILE_REQUIRED);
  assert.match(stdout.text(), /ambiguous; do not retry/);
  assert.match(stdout.text(), /--reconcile-key/);
});

test('new: an explicit reconciliation key finds an already-filed issue without creating another', async () => {
  const key = '11111111-1111-4111-8111-111111111111';
  const { deps, repoDir, stdout } = makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api', '-X', 'GET', 'search/issues') && a.some((x) => x.includes(`track-work submission-key: ${key}`)),
        okJson({ items: [{ number: 77, title: 'Bug: Odds broken', state: 'open', body: `track-work submission-key: ${key}`, html_url: `https://github.com/${REPO}/issues/77`, url: `https://api.github.com/repos/${REPO}/issues/77` }] })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/77`, okJson({ number: 77, state: 'open', title: 'Bug: Odds broken', labels: [], body: `<!-- track-work submission-key: ${key} -->`, events_url: `https://api.github.com/repos/${REPO}/issues/77/events`, timeline_url: `https://api.github.com/repos/${REPO}/issues/77/timeline` })],
      zeroBacklog,
      [(a) => isCmd(a, 'issue', 'create'), () => { throw new Error('reconciliation must prevent a second create'); }],
    ]),
  });
  const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath, '--reconcile-key', key], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /Reconciled existing issue #77/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'create')).length, 0);
});

test('new: reconciliation rejects a search hit whose canonical issue does not carry the exact marker', async () => {
  const key = '12111111-1111-4111-8111-111111111111';
  const { deps, repoDir, stderr } = makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api', '-X', 'GET', 'search/issues') && a.some((x) => x.includes(`track-work submission-key: ${key}`)),
        okJson({ items: [{ number: 77, title: 'Bug: Odds broken', state: 'open', body: `track-work submission-key: ${key}`, html_url: `https://github.com/${REPO}/issues/77`, url: `https://api.github.com/repos/${REPO}/issues/77` }] })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/77`, okJson({ number: 77, state: 'open', title: 'Bug: Odds broken', labels: [], body: `track-work submission-key: ${key}-suffix`, events_url: `https://api.github.com/repos/${REPO}/issues/77/events`, timeline_url: `https://api.github.com/repos/${REPO}/issues/77/timeline` })],
      [(a) => isCmd(a, 'issue', 'create'), () => { throw new Error('unverified reconciliation must not create'); }],
    ]),
  });
  const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath, '--reconcile-key', key], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stderr.text(), /unverified candidate/);
});

test('new: reconciliation refuses multiple canonical issues carrying the same submission marker', async () => {
  const key = '13111111-1111-4111-8111-111111111111';
  const marker = `<!-- track-work submission-key: ${key} -->`;
  const { deps, repoDir, stderr } = makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api', '-X', 'GET', 'search/issues') && a.some((x) => x.includes(`track-work submission-key: ${key}`)),
        okJson({ items: [
          { number: 77, title: 'Bug: Odds broken', state: 'open', body: `track-work submission-key: ${key}`, html_url: `https://github.com/${REPO}/issues/77`, url: `https://api.github.com/repos/${REPO}/issues/77` },
          { number: 78, title: 'Bug: Odds broken duplicate', state: 'open', body: `track-work submission-key: ${key}`, html_url: `https://github.com/${REPO}/issues/78`, url: `https://api.github.com/repos/${REPO}/issues/78` },
        ] })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/77`, okJson({ number: 77, state: 'open', title: 'Bug: Odds broken', labels: [], body: marker, events_url: `https://api.github.com/repos/${REPO}/issues/77/events`, timeline_url: `https://api.github.com/repos/${REPO}/issues/77/timeline` })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/78`, okJson({ number: 78, state: 'open', title: 'Bug: Odds broken duplicate', labels: [], body: marker, events_url: `https://api.github.com/repos/${REPO}/issues/78/events`, timeline_url: `https://api.github.com/repos/${REPO}/issues/78/timeline` })],
    ]),
  });
  const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath, '--reconcile-key', key], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stderr.text(), /reconciliation is ambiguous/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'create')).length, 0);
});

test('new: an explicit reconciliation key fails closed when no issue matches', async () => {
  const key = '22222222-2222-4222-8222-222222222222';
  const { deps, repoDir, stdout } = makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api', '-X', 'GET', 'search/issues') && a.some((x) => x.includes('track-work submission-key:')),
        okJson({ items: [] })],
      [(a) => isCmd(a, 'issue', 'create'), () => { throw new Error('an unresolved reconciliation must not create'); }],
    ]),
  });
  const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath, '--reconcile-key', key], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /no new issue was filed/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'create')).length, 0);
});

test('new: malformed reconciliation matches fail closed', async () => {
  const key = '33333333-3333-4333-8333-333333333333';
  const { deps, repoDir, stderr } = makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api', '-X', 'GET', 'search/issues') && a.some((x) => x.includes('track-work submission-key:')),
        okJson({ items: [{ number: 0, title: 'bad match', state: 'unknown' }] })],
      [(a) => isCmd(a, 'issue', 'create'), () => { throw new Error('malformed reconciliation must not create'); }],
    ]),
  });
  const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath, '--reconcile-key', key], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stderr.text(), /submission-key reconciliation returned incomplete data/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'create')).length, 0);
});

test('new: incomplete GitHub search results fail closed during reconciliation', async () => {
  const key = '44444444-4444-4444-8444-444444444444';
  const { deps, repoDir, stderr } = makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api', '-X', 'GET', 'search/issues') && a.some((x) => x.includes('track-work submission-key:')),
        okJson({ incomplete_results: true, items: [] })],
      [(a) => isCmd(a, 'issue', 'create'), () => { throw new Error('incomplete reconciliation must not create'); }],
    ]),
  });
  const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath, '--reconcile-key', key], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stderr.text(), /submission-key reconciliation returned incomplete data/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'create')).length, 0);
});

test('new: truncated reconciliation search results fail closed even when incomplete_results is false', async () => {
  const key = '45444444-4444-4444-8444-444444444444';
  const { deps, repoDir, stderr } = makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api', '-X', 'GET', 'search/issues') && a.some((x) => x.includes('track-work submission-key:')),
        okJson({ total_count: 2, items: [{ number: 77, title: 'Bug: Odds broken', state: 'open', body: `track-work submission-key: ${key}`, html_url: `https://github.com/${REPO}/issues/77`, url: `https://api.github.com/repos/${REPO}/issues/77` }] })],
      [(a) => isCmd(a, 'issue', 'create'), () => { throw new Error('truncated reconciliation must not create'); }],
    ]),
  });
  const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath, '--reconcile-key', key], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stderr.text(), /submission-key reconciliation returned incomplete data/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'create')).length, 0);
});

test('new: a 404-style gh failure hints at the issue number and --repo', async () => {
  const { deps, repoDir, stderr } = makeDeps({
    gh: routerGh([
      noDuplicates,
      [(a) => isCmd(a, 'issue', 'create'), { status: 1, stdout: '', stderr: 'HTTP 404: Not Found' }],
    ]),
  });
  const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath], deps);
  assert.equal(code, EXIT_CODES.MUTATION_RECONCILE_REQUIRED);
  assert.match(stderr.text(), /check the issue number and --repo owner\/name/);
});

test('new: a "not a git repository" gh failure hints at passing --repo', async () => {
  const { deps, repoDir, stderr } = makeDeps({
    gh: routerGh([
      noDuplicates,
      [(a) => isCmd(a, 'issue', 'create'), { status: 1, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories)' }],
    ]),
  });
  const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath], deps);
  assert.equal(code, EXIT_CODES.MUTATION_RECONCILE_REQUIRED);
  assert.match(stderr.text(), /pass --repo owner\/name/);
});

test('new: a rate-limit gh failure hints at waiting and retrying', async () => {
  const { deps, repoDir, stderr } = makeDeps({
    gh: routerGh([
      noDuplicates,
      [(a) => isCmd(a, 'issue', 'create'), { status: 1, stdout: '', stderr: 'API rate limit exceeded' }],
    ]),
  });
  const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath], deps);
  assert.equal(code, EXIT_CODES.MUTATION_RECONCILE_REQUIRED);
  assert.match(stderr.text(), /wait a few minutes and retry/);
});

test('new: no message ever contains a doubled ".."', async () => {
  const { deps, repoDir, stderr } = makeDeps({
    gh: routerGh([
      noDuplicates,
      [(a) => isCmd(a, 'issue', 'create'), { status: 1, stdout: '', stderr: 'some gh error.' }],
    ]),
  });
  const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath], deps);
  assert.equal(code, EXIT_CODES.MUTATION_RECONCILE_REQUIRED);
  assert.doesNotMatch(stderr.text(), /\.\./);
});

for (const { name, argv } of numericCases) {
  test(`usage error: ${name} exits 2`, async () => {
    const { deps, stderr } = makeDeps({ gh: routerGh([]) });
    const code = await run(argv, deps);
    assert.equal(code, EXIT_CODES.USAGE_ERROR);
    assert.match(stderr.text(), MSG_SHAPE);
  });
}

test('close dry-run and mutation do not request the open backlog', async t => {
  for (const dryRun of [true, false]) await t.test(dryRun ? 'dry run' : 'close', async () => {
    const { deps, stdout } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/9`, okJson({ state: 'open',
        title: 'work', labels: [], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/9/timeline` })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/1`, okJson({ state: 'open',
        title: 'canonical issue', labels: [], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/1/timeline` })],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([])],
      [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://x/duplicate\n', stderr: '' }],
      [(a) => isCmd(a, 'issue', 'close'), { status: 0, stdout: '', stderr: '' }],
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'),
        { status: 1, stdout: '', stderr: 'inconsistent backlog' }],
    ]) });
    const argv = ['close', '9', '--duplicate-of', '1', '--repo', REPO];
    if (dryRun) argv.push('--dry-run');
    assert.equal(await run(argv, deps), EXIT_CODES.OK);
    assert.ok(!deps.gh.calls.some(a => a[1]?.includes('search/issues?q=') && a[1].includes('state%3Aopen')));
    assert.equal(deps.gh.calls.filter(a => isCmd(a, 'issue', 'close')).length, dryRun ? 0 : 1);
    if (!dryRun) assert.match(stdout.text(), /Closed #9/);
  });
});

test('new warns on malformed advisory search and setup rejects malformed label envelopes', async (t) => {
  await t.test('search envelope remains advisory', async () => {
    const { deps, repoDir, stderr } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api', '-X', 'GET', 'search/issues'), { status: 0, stdout: '[]', stderr: '' }],
      [(a) => isCmd(a, 'issue', 'create'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }],
      zeroBacklog,
    ]) });
    const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
    assert.equal(await run(['new', 'bug', 'broken', '--repo', REPO, '--body-file', bodyPath], deps), EXIT_CODES.OK);
    assert.match(stderr.text(), /duplicate search returned incomplete data/);
  });
  await t.test('label envelope', async () => {
    const { deps, stderr } = makeDeps({ gh: routerGh([[(a) => isCmd(a, 'api') && a[1].includes('/labels'), okJson({ labels: [] })]]) });
    assert.equal(await run(['setup', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
    assert.match(stderr.text(), /label list returned incomplete data/);
  });
});

test('setup: creates only the labels that do not already exist', async () => {
  const created = [];
  const { deps } = makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1].startsWith('repos/') && a[1].includes('/labels'), rawArrayPages([[{ name: 'type:bug' }], [{ name: 'type:change' }]])],
      [(a) => isCmd(a, 'label', 'create'), (a) => { created.push(a[2]); return { status: 0, stdout: '', stderr: '' }; }],
    ]),
  });
  const code = await run(['setup', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.ok(!created.includes('type:bug'), 'must not recreate an existing label');
  assert.ok(!created.includes('type:change'), 'must recognize a label returned by the later page');
  assert.ok(created.includes('needs:owner'));
  assert.equal(created.length, 5);
});

test('setup: never overwrites an existing issue template file', async () => {
  const { deps, repoDir } = makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1].includes('/labels'), okJson(require_all_labels())],
    ]),
  });
  const templateDir = join(repoDir, '.github', 'ISSUE_TEMPLATE');
  fs.mkdirSync(templateDir, { recursive: true });
  fs.writeFileSync(join(templateDir, 'bug.md'), 'SENTINEL — do not touch');
  const code = await run(['setup', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.equal(fs.readFileSync(join(templateDir, 'bug.md'), 'utf8'), 'SENTINEL — do not touch');
  assert.ok(fs.existsSync(join(templateDir, 'change.md')), 'a missing template should still be created');
});

test('setup --dry-run: writes no files and calls gh only for the read-only labels lookup', async () => {
  const { deps, repoDir, stdout } = makeDeps({
    gh: routerGh([[(a) => isCmd(a, 'api') && a[1].includes('/labels'), okJson([])]]),
  });
  const code = await run(['setup', '--repo', REPO, '--dry-run'], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /label create/);
  const templateDir = join(repoDir, '.github', 'ISSUE_TEMPLATE');
  assert.ok(!fs.existsSync(templateDir), 'setup --dry-run must not write any template files');
});

test('help: prints commands, flags and exit codes and never calls gh', async () => {
  const { deps, stdout } = makeDeps({ gh: routerGh([]) });
  let called = false;
  deps.gh = () => { called = true; return { status: 0, stdout: '', stderr: '' }; };
  const code = await run(['help'], deps);
  assert.equal(code, EXIT_CODES.OK);
  const text = stdout.text();
  assert.match(text, /Commands:/);
  assert.match(text, /new <kind>/);
  assert.match(text, /claim <N>/);
  assert.match(text, /link <N>/);
  assert.match(text, /Exit codes:/);
  assert.match(text, /5 internal error/);
  assert.match(text, /6 incomplete proof or coverage/);
  assert.match(text, /8 mutation outcome ambiguous/);
  assert.equal(called, false);
});

test('CLI runs through a symlink, while importing the module stays silent', () => {
  const issuePath = fileURLToPath(new URL('./issue.mjs', import.meta.url));
  const tempDir = fs.mkdtempSync(join(os.tmpdir(), 'issue-entrypoint-test-'));
  const symlinkPath = join(tempDir, 'issue.mjs');
  const unrelatedPath = join(tempDir, 'unrelated.mjs');
  const unrelatedSymlinkPath = join(tempDir, 'unrelated-entry.mjs');
  try {
    fs.symlinkSync(issuePath, symlinkPath);

    const cli = runProcess(process.execPath, [symlinkPath, '--help']);
    assert.equal(cli.status, 0);
    assert.match(cli.stdout, /Commands:/);

    const importCode = `await import(${JSON.stringify(pathToFileURL(issuePath).href)})`;
    const importModule = (args, argvPath) => runProcess(process.execPath, [...args, argvPath]);
    fs.writeFileSync(unrelatedPath, '');
    fs.symlinkSync(unrelatedPath, unrelatedSymlinkPath);
    for (const args of [
      ['--input-type=module', '-e', importCode],
      ['--input-type=module', `--eval=${importCode}`],
      ['--print', `import(${JSON.stringify(pathToFileURL(issuePath).href)})`],
    ]) {
      const imported = importModule(args, symlinkPath);
      assert.equal(imported.status, 0);
      assert.doesNotMatch(imported.stdout, /Commands:|issue\.mjs: /);
      assert.equal(imported.stderr, '');
    }
    const importedWithUnrelatedArg = importModule(
      ['--input-type=module', '-e', importCode], unrelatedSymlinkPath,
    );
    assert.equal(importedWithUnrelatedArg.status, 0);
    assert.equal(importedWithUnrelatedArg.stdout, '');
    assert.equal(importedWithUnrelatedArg.stderr, '');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('configured GitHub wrapper wins over installed system gh and never falls back on failure', () => {
  const wrapper = '/configured host/authenticated gh';
  const selected = resolveGhBin({ TRACK_WORK_GH: wrapper }, () => true);
  assert.equal(selected, wrapper);
  const missing = resolveGhBin({ TRACK_WORK_GH: '/no/such/track-work-gh' }, () => true);
  assert.equal(runProcess(missing, ['--version']).error.code, 'ENOENT');
  assert.equal(resolveGhBin({}, () => true), '/opt/homebrew/bin/gh');
  assert.equal(resolveGhBin({ HOME: '/example-home' }, () => true), '/example-home/.local/bin/gh');
  assert.equal(resolveGhBin({ HOME: '/example-home' }, (path) => path === '/usr/bin/gh'), '/usr/bin/gh');
  assert.equal(resolveGhBin({ HOME: '/example-home', TRACK_WORK_GH: '/wrap/gh' }, () => true), '/wrap/gh');
  assert.equal(resolveGhBin({ TRACK_WORK_GH: '' }, () => false), 'gh');
  assert.equal(resolveGhBin({ TRACK_WORK_GH: '/wrap/gh' }, () => false), '/wrap/gh');
});

for (const { name, argv } of malformedFlagCases) {
  test(`parseArgv: ${name} is a usage error and makes no gh call at all`, async () => {
    const { deps } = makeDeps();
    deps.gh = () => { throw new Error('gh must not be called when the command line itself is malformed'); };
    const code = await run(argv, deps);
    assert.equal(code, EXIT_CODES.USAGE_ERROR);
  });
}

for (const { name, argv } of usageCases) {
  test(`usage error: ${name} exits 2 with the standard message shape`, async () => {
    const { deps, stderr } = makeDeps({ gh: routerGh([]) });
    const code = await run(argv, deps);
    assert.equal(code, EXIT_CODES.USAGE_ERROR);
    assert.match(stderr.text(), MSG_SHAPE);
  });
}

test('new: inherits parent priority when --priority is omitted', async () => {
  const { deps, stdout, repoDir } = makeDeps();
  const bodyFile = join(repoDir, 'task.md');
  fs.writeFileSync(bodyFile, '## Motivation\nNeed subtask\n## Acceptance criteria\n- [ ] AC1: child done\n## Verification\nrun `test` passes with evidence\n');
  const parentIssue = {
    number: 10, title: 'parent', state: 'open', labels: [{ name: 'priority:P0' }, { name: 'type:epic' }],
    body: '## Motivation\nEpic\n',
  };
  deps.gh = routerGh([
    noDuplicates,
    zeroBacklog,
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/10`, okJson(parentIssue)],
  ]);
  const code = await run(['new', 'task', 'child task', '--parent', '10', '--body-file', bodyFile, '--dry-run', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /Inherited priority:P0 from parent #10/);
  assert.match(stdout.text(), /--label type:task,priority:P0/);
});

test('new: advisory lint warns on more than four ACs', async () => {
  const { deps, stdout, repoDir } = makeDeps();
  const bodyFile = join(repoDir, 'five-acs.md');
  fs.writeFileSync(bodyFile, [
    '## Motivation\nBig task',
    '## Acceptance criteria',
    '- [ ] AC1: first',
    '- [ ] AC2: second',
    '- [ ] AC3: third',
    '- [ ] AC4: fourth',
    '- [ ] AC5: fifth',
    '## Verification\nrun `npm test` with evidence passes\n',
  ].join('\n'));
  deps.gh = routerGh([
    noDuplicates,
    zeroBacklog,
  ]);
  const code = await run(['new', 'task', 'big task', '--body-file', bodyFile, '--dry-run', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /5 acceptance criteria \(> 4\)/);
});

test('new: wording about an entire population does not produce a spurious count warning', async () => {
  const { code, out } = await newTaskOutput(
    '- [ ] AC1: All providers in the tracked registry expose their profiles.',
  );
  assert.equal(code, EXIT_CODES.OK);
  assert.doesNotMatch(out, /without a stated count\/denominator/);
});

test('new: successful create requires one canonical issue URL and reconciles invalid output', async (t) => {
  const invalidOutputs = [
    ['empty output', ''],
    ['multiple URLs', 'https://github.com/acme/widgets/issues/1\nhttps://github.com/acme/widgets/issues/2\n'],
    ['pull request URL', 'https://github.com/acme/widgets/pull/1\n'],
    ['foreign repository', 'https://github.com/other/repo/issues/1\n'],
    ['alternate host', 'https://example.com/acme/widgets/issues/1\n'],
    ['explicit port', 'https://github.com:443/acme/widgets/issues/1\n'],
    ['API host', 'https://api.github.com/repos/acme/widgets/issues/1\n'],
    ['HTTP protocol', 'http://github.com/acme/widgets/issues/1\n'],
    ['query string', 'https://github.com/acme/widgets/issues/1?x=1\n'],
    ['fragment', 'https://github.com/acme/widgets/issues/1#details\n'],
    ['zero issue number', 'https://github.com/acme/widgets/issues/0\n'],
    ['dot segment changes repository', 'https://github.com/foreign/../acme/widgets/issues/123\n'],
    ['dot segment changes issue path', 'https://github.com/acme/widgets/./issues/123\n'],
  ];
  for (const [name, output] of invalidOutputs) {
    await t.test(name, async () => {
      const { deps, repoDir, stdout } = makeDeps({
        gh: routerGh([
          noDuplicates,
          zeroBacklog,
          [(a) => isCmd(a, 'issue', 'create'), { status: 0, stdout: output, stderr: '' }],
        ]),
      });
      const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
      const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath], deps);
      assert.equal(code, EXIT_CODES.MUTATION_RECONCILE_REQUIRED);
      assert.match(stdout.text(), /ambiguous; do not retry/);
      const reconciliation = stdout.text().match(/Reconciliation key: ([0-9a-f-]{36}) \(retry only with --reconcile-key ([0-9a-f-]{36}); it will search before creating\)/);
      assert.ok(reconciliation, 'invalid output must retain the reconciliation key');
      assert.equal(reconciliation[1], reconciliation[2]);
      assert.doesNotMatch(stdout.text(), /https?:\/\//);
      assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'create')).length, 1);
      assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen')).length, 0,
        'invalid create output must not trigger the post-mutation count audit');
    });
  }
});

test('new: accepts one canonical positive issue URL from a successful create', async () => {
  const { deps, repoDir, stdout } = makeDeps({
    gh: routerGh([noDuplicates, zeroBacklog, [(a) => isCmd(a, 'issue', 'create'), {
      status: 0, stdout: 'https://github.com/acme/widgets/issues/42\n', stderr: '',
    }]]),
  });
  const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
  const code = await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /^https:\/\/github\.com\/acme\/widgets\/issues\/42$/m);
});

test('new dry-run and create do not request the open backlog', async t => {
  for (const dryRun of [true, false]) await t.test(dryRun ? 'dry run' : 'create', async () => {
    const { deps, repoDir, stdout } = makeDeps({ gh: routerGh([
      noDuplicates,
      [(a) => isCmd(a, 'issue', 'create'), { status: 0,
        stdout: 'https://github.com/acme/widgets/issues/42\n', stderr: '' }],
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'),
        { status: 1, stdout: '', stderr: 'inconsistent backlog' }],
    ]) });
    const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
    const argv = ['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath];
    if (dryRun) argv.push('--dry-run');
    const code = await run(argv, deps);
    assert.ok(!deps.gh.calls.some(a => a[1]?.includes('search/issues?q=') && a[1].includes('state%3Aopen')));
    assert.equal(code, EXIT_CODES.OK);
    assert.equal(deps.gh.calls.filter(a => isCmd(a, 'issue', 'create')).length, dryRun ? 0 : 1);
    if (!dryRun) assert.match(stdout.text(), /issues\/42$/m);
  });
});

test('new verify: names who performs the check when none is given (advisory), and the template carries the heading', async () => {
  const body = (extra) => `## What to confirm\nThe odds fix holds up.\n\n## Check when\n2026-10-01\n\n## How to check\nOpen the odds page and compare against the book.\n${extra}`;
  for (const [extra, warned] of [['', true], ['\n## Who checks\n<who performs the check>\n', true], ['\n## Who checks\nthe orchestrator session on duty\n', false]]) {
    const { deps, repoDir, stdout } = makeDeps({
      gh: routerGh([noDuplicates, zeroBacklog, [(a) => isCmd(a, 'issue', 'create'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]),
    });
    const bodyPath = writeFixture(repoDir, 'body.md', body(extra));
    assert.equal(await run(['new', 'verify', 'Odds fix holds', '--repo', REPO, '--body-file', bodyPath], deps), EXIT_CODES.OK);
    assert.equal(/Who checks/.test(stdout.text()), warned, stdout.text());
  }
  assert.match(fs.readFileSync(new URL('../templates/verify.md', import.meta.url), 'utf8'), /^## Who checks$/m);
});

// --- iliaim/agent-rules#85: a Search words line also searches bodies and comments, open and closed, as advice ---

const DECIDE_BODY = (extra) => `## Background
The odds provider changed its terms.
${extra}
## Objective
Keep spend predictable.

## Decision
Which monthly cap applies?

## Options
- A — cap at 50 · cheap · slower refresh · none
- B — cap at 200 · fast · costs more · none

## Blocked until answered
#7
`;

const isWordsSearch = (a) => isCmd(a, 'api', '-X', 'GET', 'search/issues') && !a.some((x) => x.includes('in:title'));

function decideHarness({ wordsSearch, titleItems = [] } = {}) {
  const created = [];
  const made = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api', '-X', 'GET', 'search/issues') && a.some((x) => x.includes('in:title')), okJson({ items: titleItems })],
    ...(wordsSearch ? [[isWordsSearch, wordsSearch]] : []),
    zeroBacklog,
    [(a) => isCmd(a, 'issue', 'create'), (a) => { created.push(fs.readFileSync(a[a.indexOf('--body-file') + 1], 'utf8')); return { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }; }],
  ]) });
  const file = (extra) => writeFixture(made.repoDir, 'decide.md', DECIDE_BODY(extra));
  const fileDecide = (extra) => run(['new', 'decide', 'Monthly cap for odds spend', '--repo', REPO, '--body-file', file(extra)], made.deps);
  const wordsCalls = () => made.deps.gh.calls.filter(isWordsSearch);
  return { ...made, created, fileDecide, wordsCalls };
}

const related = (number, state, title) => ({ number, state, title, labels: [], html_url: `https://github.com/${REPO}/issues/${number}` });

test('new decide with a Search words line searches bodies and comments, open and closed, and prints the matches as advice', async () => {
  const h = decideHarness({
    titleItems: [related(11, 'open', 'Decide: odds spend')],
    wordsSearch: okJson({ items: [related(11, 'open', 'Decide: odds spend'), related(12, 'closed', 'Decide: provider budget'), related(13, 'open', 'Track provider cost')] }),
  });
  assert.equal(await h.fileDecide('Search words: budget, spending limit, cap\n'), EXIT_CODES.OK, h.stdout.text());
  assert.equal(h.wordsCalls().length, 1);
  const query = h.wordsCalls()[0].join(' ');
  assert.match(query, /repo:acme\/widgets is:issue/);
  assert.match(query, /budget/);
  assert.match(query, /"budget" OR "spending limit" OR "cap"/);
  assert.match(query, /OR/);
  assert.doesNotMatch(query, /in:title|in:body|state:/, 'bodies, comments, open and closed are all searched');
  const out = h.stdout.text();
  assert.match(out, /Related issues for your Search words \(open and closed, advice only/);
  assert.match(out, /#12 \[closed\] Decide: provider budget/);
  assert.match(out, /#13 \[open\] Track provider cost/);
  assert.equal((out.match(/#11 /g) || []).length, 1, 'a match the title search already listed is not printed twice');
  assert.equal(h.created.length, 1, 'filing went ahead');
});

test('new decide: the Search words matches are advice only and are not written into the filed body', async () => {
  const h = decideHarness({ wordsSearch: okJson({ items: [related(12, 'closed', 'Decide: provider budget')] }) });
  assert.equal(await h.fileDecide('Search words: budget\n'), EXIT_CODES.OK);
  const filed = h.created[0];
  assert.doesNotMatch(filed, /Possible duplicates:/, 'report reads that line; word matches must not feed it');
  assert.doesNotMatch(filed, /#12/);
});

test('new decide: no Search words line, an empty one or the template placeholder makes no extra search', async () => {
  for (const extra of ['', 'Search words:\n', 'Search words: <keywords and synonyms a later reader would search for>\n', 'search words are budget\n']) {
    const h = decideHarness();
    assert.equal(await h.fileDecide(extra), EXIT_CODES.OK, JSON.stringify(extra));
    assert.equal(h.wordsCalls().length, 0, JSON.stringify(extra));
    assert.doesNotMatch(h.stdout.text(), /Related issues/, JSON.stringify(extra));
    assert.equal(h.created.length, 1);
  }
});

test('new decide: a failed, incomplete or empty Search words search never blocks filing', async () => {
  for (const wordsSearch of [{ status: 1, stdout: '', stderr: 'HTTP 502' }, { status: 0, stdout: 'not json', stderr: '' }, okJson({ items: 'nope' }), okJson({ items: [] })]) {
    const h = decideHarness({ wordsSearch });
    assert.equal(await h.fileDecide('Search words: budget\n'), EXIT_CODES.OK, h.stderr.text());
    assert.equal(h.created.length, 1);
    assert.equal(h.wordsCalls().length, 1);
  }
});

test('the decide template and the owner-decisions guide tell a filer to write the Search words line, once each', () => {
  const template = fs.readFileSync(join(TEMPLATES_DIR, 'decide.md'), 'utf8');
  assert.equal((template.match(/^Search words:/gm) || []).length, 1);
  const guide = fs.readFileSync(join(TEMPLATES_DIR, '..', 'references', 'owner-decisions.md'), 'utf8');
  assert.match(guide, /`Search words:`/);
});

test('new decide: search words are literal terms; operators and qualifiers in them do nothing', async () => {
  const h = decideHarness({ wordsSearch: okJson({ items: [] }) });
  assert.equal(await h.fileDecide('Search words: OR, -secret, repo:other/x, label:bug, AND\n'), EXIT_CODES.OK);
  const query = decodeURIComponent(h.wordsCalls()[0].join(' '));
  assert.match(query, /^api -X GET search\/issues -f q=repo:acme\/widgets is:issue "OR" OR "-secret" OR "repo other\/x" OR "label bug" OR "AND" -f per_page=10$/);
});

test('new decide: a part-edited template placeholder searches only the real words; the real template line searches nothing', async () => {
  const partial = decideHarness({ wordsSearch: okJson({ items: [] }) });
  assert.equal(await partial.fileDecide('Search words: budget, <more words, later>, spend limit\n'), EXIT_CODES.OK);
  assert.match(partial.wordsCalls()[0].join(' '), /"budget" OR "spend limit" -f/);
  const templateLine = fs.readFileSync(join(TEMPLATES_DIR, 'decide.md'), 'utf8').split('\n').find((line) => line.startsWith('Search words:'));
  const untouched = decideHarness();
  assert.equal(await untouched.fileDecide(`${templateLine}\n`), EXIT_CODES.OK);
  assert.equal(untouched.wordsCalls().length, 0);
});

test('new decide: a Search words search that throws never stops filing, including under --dry-run', async () => {
  for (const extra of [[], ['--dry-run']]) {
    const h = decideHarness({ wordsSearch: () => { throw new Error('gh exploded'); } });
    const file = writeFixture(h.repoDir, 'decide.md', DECIDE_BODY('Search words: budget\n'));
    assert.equal(await run(['new', 'decide', 'Monthly cap for odds spend', '--repo', REPO, '--body-file', file, ...extra], h.deps), EXIT_CODES.OK, h.stderr.text());
    assert.equal(h.created.length, extra.length ? 0 : 1);
    assert.match(h.stdout.text(), /the Search words search failed/);
  }
});

// --- iliaim/agent-rules#89: an incomplete or slow Search words search is reported in one line and never delays filing ---

test('new decide: an incomplete Search words result still lists its matches and says, in one line, that it was incomplete', async () => {
  const items = [related(12, 'closed', 'Decide: provider budget')];
  for (const wordsSearch of [okJson({ incomplete_results: true, items }), { status: 0, stdout: JSON.stringify({ items }), stderr: '' }]) {
    const h = decideHarness({ wordsSearch });
    assert.equal(await h.fileDecide('Search words: budget\n'), EXIT_CODES.OK, h.stderr.text());
    assert.equal(h.created.length, 1);
    assert.match(h.stdout.text(), /#12 \[closed\] Decide: provider budget/);
    assert.equal(h.stdout.text().split('\n').filter((line) => /search was incomplete/.test(line)).length, 1, h.stdout.text());
  }
  const complete = decideHarness({ wordsSearch: okJson({ incomplete_results: false, items }) });
  assert.equal(await complete.fileDecide('Search words: budget\n'), EXIT_CODES.OK);
  assert.doesNotMatch(complete.stdout.text(), /incomplete/);
});

test('runProcess stops a process that outlives its time limit, and leaves one without a limit alone', () => {
  const started = Date.now();
  const slow = runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { timeoutMs: 300 });
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
  assert.equal(slow.error?.code, 'ETIMEDOUT');
  const quick = runProcess(process.execPath, ['-e', 'process.stdout.write("ok")']);
  assert.equal(quick.status, 0);
  assert.equal(quick.stdout, 'ok');
});

test('new decide: a Search words search that times out says so in one line and the filing goes ahead; only that call has a limit', async () => {
  const timedOut = { status: null, signal: 'SIGKILL', error: { code: 'ETIMEDOUT' }, stdout: '', stderr: '' };
  const h = decideHarness({ wordsSearch: timedOut });
  const seen = [];
  const inner = h.deps.gh;
  h.deps.gh = (args, opts) => { seen.push([args, opts]); return inner(args, opts); };
  h.deps.gh.calls = inner.calls;
  assert.equal(await h.fileDecide('Search words: budget\n'), EXIT_CODES.OK, h.stderr.text());
  assert.equal(h.created.length, 1);
  assert.equal(h.stdout.text().split('\n').filter((line) => /did not return within 15 seconds/.test(line)).length, 1, h.stdout.text());
  const limited = seen.filter(([, opts]) => opts?.timeoutMs !== undefined);
  assert.equal(limited.length, 1, 'only the Search words search carries a time limit');
  assert.equal(limited[0][1].timeoutMs, 15000);
  assert.ok(isWordsSearch(limited[0][0]));
});

test('parseTouchSurface: parses all 8 ops, None, globs, normalization, and flags malformed lines', async () => {
  const { parseTouchSurface } = await import('./issue-content.mjs');
  const body = [
    '## Touch surface',
    '- `./scripts//a.mjs` (`create`) — new script',
    '- `scripts/b.mjs` (`modify`) — edit script',
    '- `scripts/old.mjs` (`delete`) — remove old',
    '- `infra/db/001.sql` (`migrate`) — schema change',
    '- `package.json` (`config`) — bump script',
    '- `docs/guide.md` (`docs`) — update docs',
    '- `scripts/build/*.mjs` (`read-only`) — contract ref',
    '<!-- - `ignored.mjs` (`modify`) — inside comment -->',
    '```markdown',
    '- `fenced.mjs` (`modify`) — inside fence',
    '```',
    '- `<placeholder/path>` (`<create|modify>`) — <ignored>',
    '- `bad/broad/*` (`modify`) — valid folder glob',
    '- `*` (`modify`) — overly broad',
    '- `https://example.com/a` (`modify`) — URL rejected',
    '- `scripts/c.mjs` (`bogus`) — invalid op',
  ].join('\n');
  const parsed = parseTouchSurface(body);
  assert.equal(parsed.present, true);
  assert.equal(parsed.hasNone, false);
  assert.equal(parsed.entries.length, 8);
  assert.equal(parsed.entries[0].path, 'scripts/a.mjs');
  assert.equal(parsed.entries[0].isWrite, true);
  assert.equal(parsed.entries[6].isGlob, true);
  assert.equal(parsed.entries[6].isWrite, false);
  assert.equal(parsed.malformed.length, 3);

  const noneParsed = parseTouchSurface('## Touch surface\n* None — GitHub-only label cleanup');
  assert.equal(noneParsed.present, true);
  assert.equal(noneParsed.hasNone, true);
  assert.equal(noneParsed.entries.length, 1);
  assert.equal(noneParsed.entries[0].op, 'none');
  assert.equal(noneParsed.entries[0].isWrite, false);
  assert.deepEqual(noneParsed.malformed, []);
});

test('findProseDependencies: detects blocked-by and parent prose while ignoring safe contexts', async () => {
  const { findProseDependencies } = await import('./issue-content.mjs');
  const body = [
    '## Objective',
    'This depends on #10 and is blocked by #11, #12.',
    'Also part of #20 and after #10.',
    'Related: #30',
    'Refs #31',
    'Waiting: Needs: #32',
    '<!-- depends on #40 -->',
    '```',
    'depends on #41',
    '```',
    '## Verification',
    'Run after #50 lands.',
    '## Acceptance decisions',
    '- AC1: dropped — depends on #60',
  ].join('\n');
  const deps = findProseDependencies(body);
  assert.deepEqual(
    deps.map((d) => ({ number: d.number, kind: d.kind })),
    [
      { number: 10, kind: 'blocked-by' },
      { number: 11, kind: 'blocked-by' },
      { number: 12, kind: 'blocked-by' },
      { number: 20, kind: 'parent' },
    ],
  );
});

test('new: warns on malformed Touch surface and unlinked prose dependencies without blocking, and suppresses when linked', async () => {
  const createOk = [(a) => isCmd(a, 'issue', 'create'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }];
  const badTs = makeDeps({ gh: routerGh([noDuplicates, zeroBacklog, createOk]) });
  const badBody = GOOD_BUG_BODY.replace(
    '- `scripts/check-odds.mjs` (`modify`) — restore odds feed',
    '- `https://example.com` (`bogus`) — bad'
  ) + '\nDepends on #42 and part of #9.\n';
  const badPath = writeFixture(badTs.repoDir, 'bad.md', badBody);
  assert.equal(await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', badPath], badTs.deps), EXIT_CODES.OK);
  assert.match(badTs.stdout.text(), /Touch surface.*malformed line/);
  assert.match(badTs.stdout.text(), /prose dependency \(Depends on #42\) is not linked via --blocked-by/);
  assert.match(badTs.stdout.text(), /prose dependency \(part of #9\) is not linked via --parent/);

  const linked = makeDeps({
    gh: routerGh([
      noDuplicates,
      zeroBacklog,
      [(a) => isCmd(a, 'api') && a[1] === 'repos/acme/widgets/issues/9', okJson({ number: 9, state: 'open', title: 'Parent epic', body: '', labels: [] })],
      createOk,
    ]),
  });
  const linkedBody = GOOD_BUG_BODY + '\nDepends on #42 and part of #9.\n';
  const linkedPath = writeFixture(linked.repoDir, 'linked.md', linkedBody);
  assert.equal(await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--blocked-by', '42', '--parent', '9', '--body-file', linkedPath], linked.deps), EXIT_CODES.OK);
  assert.doesNotMatch(linked.stdout.text(), /prose dependency/);
});

test('new: --domain validates against domainLabels, inherits domain with --parent even when --priority is set, and warns when omitted', async () => {
  const createOk = [(a) => isCmd(a, 'issue', 'create'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }];
  const withDomains = (routes) => {
    const ctx = makeDeps({ gh: routerGh(routes), git: (args) => args[0] === 'config' ? { status: 0, stdout: 'https://github.com/acme/widgets.git\n', stderr: '' } : { status: 0, stdout: '', stderr: '' } });
    ctx.deps.fs.mkdirSync(join(ctx.repoDir, '.github'), { recursive: true });
    ctx.deps.fs.writeFileSync(join(ctx.repoDir, '.github', 'track-work.json'), JSON.stringify({
      domainLabels: ['domain:picks', 'domain:site-ui', 'domain:agents'],
    }));
    return ctx;
  };

  for (const flagVal of ['picks', 'domain:site-ui']) {
    const ctx = withDomains([noDuplicates, zeroBacklog, createOk]);
    const bodyPath = writeFixture(ctx.repoDir, 'bug.md', GOOD_BUG_BODY);
    assert.equal(await run(['new', 'bug', 'Odds broken', '--domain', flagVal, '--repo', REPO, '--body-file', bodyPath], ctx.deps), EXIT_CODES.OK);
    const createCall = ctx.deps.gh.calls.find((a) => isCmd(a, 'issue', 'create'));
    const labels = createCall[createCall.indexOf('--label') + 1].split(',');
    assert.ok(labels.includes(flagVal.startsWith('domain:') ? flagVal : `domain:${flagVal}`), `expected domain label in ${labels}`);
    assert.doesNotMatch(ctx.stdout.text(), /no domain label set/);
  }

  const bad = withDomains([noDuplicates, zeroBacklog, createOk]);
  const badPath = writeFixture(bad.repoDir, 'bug.md', GOOD_BUG_BODY);
  assert.equal(await run(['new', 'bug', 'Odds broken', '--domain', 'needs:owner', '--repo', REPO, '--body-file', badPath], bad.deps), EXIT_CODES.USAGE_ERROR);
  assert.equal(bad.deps.gh.calls.filter((a) => isCmd(a, 'issue', 'create')).length, 0);

  const inherited = withDomains([
    noDuplicates,
    zeroBacklog,
    [(a) => isCmd(a, 'api', 'repos/acme/widgets/issues/9'), okJson({
      number: 9, state: 'open', title: 'Parent epic', body: '', html_url: `https://github.com/${REPO}/issues/9`, url: `https://api.github.com/repos/${REPO}/issues/9`, labels: [{ name: 'priority:P1' }, { name: 'domain:site-ui' }, { name: 'domain:agents' }],
    })],
    createOk,
  ]);
  const inhPath = writeFixture(inherited.repoDir, 'bug.md', GOOD_BUG_BODY);
  assert.equal(await run(['new', 'bug', 'Odds broken', '--parent', '9', '--priority', 'P0', '--repo', REPO, '--body-file', inhPath], inherited.deps), EXIT_CODES.OK);
  const inhCreate = inherited.deps.gh.calls.find((a) => isCmd(a, 'issue', 'create'));
  const inhLabels = inhCreate[inhCreate.indexOf('--label') + 1].split(',');
  assert.ok(inhLabels.includes('priority:P0'));
  assert.ok(!inhLabels.includes('priority:P1'));
  assert.ok(inhLabels.includes('domain:agents'), `expected deterministic sorted domain:agents in ${inhLabels}`);
  assert.match(inherited.stdout.text(), /Inherited domain:agents from parent #9/);

  const omitted = withDomains([noDuplicates, zeroBacklog, createOk]);
  const omPath = writeFixture(omitted.repoDir, 'bug.md', GOOD_BUG_BODY);
  assert.equal(await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', omPath], omitted.deps), EXIT_CODES.OK);
  assert.match(omitted.stdout.text(), /no domain label set/);
});

test('new --parent and link --parent: epic ancestry checks substantive ## Outcome on type:change and distinguishes wrong from unknown without blocking', async () => {
  const createOk = [(a) => isCmd(a, 'issue', 'create'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/99\n', stderr: '' }];
  const editOk = [(a) => isCmd(a, 'issue', 'edit'), { status: 0, stdout: '', stderr: '' }];
  const changeBaseBody = [
    '## Objective',
    'Ship native epic outcome advisory.',
    '## Proposed change',
    'Inspect parent ancestry on new/link --parent.',
    '## Touch surface',
    '- `skills/track-work/scripts/issue.mjs` (`modify`) — advisory check',
    '## Success criteria',
    'Advisories fire on missing outcome or bad ancestry.',
    '## Acceptance criteria',
    '- [ ] AC1: advisory check runs without blocking',
    '## Verification',
    'node --test skills/track-work/scripts/*.test.mjs passes',
  ].join('\n');
  const changeWithOutcome = `## Outcome\nOperators see a clear advisory when an epic child lacks an outcome.\n\n${changeBaseBody}`;
  const changeWithEmptyOutcome = `## Outcome\n<fill in outcome>\n\n${changeBaseBody}`;

  const epic10 = okJson({ number: 10, state: 'open', title: 'Epic', body: '', labels: [{ name: 'type:epic' }] });
  const change20UnderEpic10 = okJson({
    number: 20,
    state: 'open',
    title: 'Mid change',
    body: changeWithOutcome,
    labels: [{ name: 'type:change' }],
    parent: { number: 10, html_url: `https://github.com/${REPO}/issues/10`, url: `https://api.github.com/repos/${REPO}/issues/10` },
  });

  // 1. Valid multi-hop epic ancestry + substantive ## Outcome -> no advisory.
  const validNew = makeDeps({
    gh: routerGh([
      noDuplicates,
      zeroBacklog,
      [(a) => isCmd(a, 'api', `repos/${REPO}/issues/20`), change20UnderEpic10],
      [(a) => isCmd(a, 'api', `repos/${REPO}/issues/10`), epic10],
      createOk,
    ]),
  });
  const validPath = writeFixture(validNew.repoDir, 'valid-change.md', changeWithOutcome);
  assert.equal(await run(['new', 'change', 'Child outcome', '--parent', '20', '--repo', REPO, '--body-file', validPath], validNew.deps), EXIT_CODES.OK);
  assert.doesNotMatch(validNew.stdout.text(), /Advisory/);

  // 2. Missing / placeholder ## Outcome under known native epic -> non-blocking advisory.
  for (const [label, body] of [['missing', changeBaseBody], ['empty/placeholder', changeWithEmptyOutcome]]) {
    const ctx = makeDeps({
      gh: routerGh([
        noDuplicates,
        zeroBacklog,
        [(a) => isCmd(a, 'api', `repos/${REPO}/issues/10`), epic10],
        createOk,
      ]),
    });
    const p = writeFixture(ctx.repoDir, `${label.replace(/\W+/g, '-')}.md`, body);
    assert.equal(await run(['new', 'change', 'Child outcome', '--parent', '10', '--repo', REPO, '--body-file', p], ctx.deps), EXIT_CODES.OK);
    assert.match(ctx.stdout.text(), /Advisory \(missing substantive ## Outcome\):/, label);
  }

  // 3. Standalone / legacy parent (not an epic, 404 on /parent) -> no advisory.
  const standaloneNew = makeDeps({
    gh: routerGh([
      noDuplicates,
      zeroBacklog,
      [(a) => isCmd(a, 'api', `repos/${REPO}/issues/30`), okJson({ number: 30, state: 'open', title: 'Standalone parent', body: '', labels: [{ name: 'type:task' }] })],
      [(a) => isCmd(a, 'api', `repos/${REPO}/issues/30/parent`), { status: 1, stdout: '', stderr: 'HTTP 404: Not Found' }],
      createOk,
    ]),
  });
  const standalonePath = writeFixture(standaloneNew.repoDir, 'standalone-change.md', changeBaseBody);
  assert.equal(await run(['new', 'change', 'Standalone change', '--parent', '30', '--repo', REPO, '--body-file', standalonePath], standaloneNew.deps), EXIT_CODES.OK);
  assert.doesNotMatch(standaloneNew.stdout.text(), /Advisory/);

  // 4. Malformed ancestry (wrong): malformed parent_issue_url and cyclic ancestry.
  const malformedNew = makeDeps({
    gh: routerGh([
      noDuplicates,
      zeroBacklog,
      [(a) => isCmd(a, 'api', `repos/${REPO}/issues/40`), okJson({
        number: 40,
        state: 'open',
        title: 'Bad parent',
        body: '',
        labels: [{ name: 'type:task' }],
        parent_issue_url: 'not-a-github-issue-url',
      })],
      createOk,
    ]),
  });
  const malPath = writeFixture(malformedNew.repoDir, 'malformed-change.md', changeBaseBody);
  assert.equal(await run(['new', 'change', 'Bad parent change', '--parent', '40', '--repo', REPO, '--body-file', malPath], malformedNew.deps), EXIT_CODES.OK);
  assert.match(malformedNew.stdout.text(), /Advisory \(wrong parent ancestry\):/);

  const cyclicLink = makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api', `repos/${REPO}/issues/51`), okJson({
        number: 51, state: 'open', title: 'Node 51', body: '', labels: [{ name: 'type:task' }],
        parent: { number: 50, html_url: `https://github.com/${REPO}/issues/50`, url: `https://api.github.com/repos/${REPO}/issues/50` },
      })],
      editOk,
    ]),
  });
  assert.equal(await run(['link', '50', '--parent', '51', '--repo', REPO], cyclicLink.deps), EXIT_CODES.OK);
  assert.match(cyclicLink.stdout.text(), /Advisory \(wrong parent ancestry\):.*loops back to #50/);

  // 5. Uncertain / unreadable ancestry (unknown): API failure on /parent lookup.
  const unknownLink = makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api', `repos/${REPO}/issues/60`), okJson({ number: 60, state: 'open', title: 'Unreadable parent chain', body: '', labels: [{ name: 'type:task' }] })],
      [(a) => isCmd(a, 'api', `repos/${REPO}/issues/60/parent`), { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' }],
      editOk,
    ]),
  });
  assert.equal(await run(['link', '61', '--parent', '60', '--repo', REPO], unknownLink.deps), EXIT_CODES.OK);
  assert.match(unknownLink.stdout.text(), /Advisory \(unknown parent ancestry\):/);

  // 6. link --parent on an existing type:change missing ## Outcome under epic #10 -> advisory.
  const linkMissingOutcome = makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api', `repos/${REPO}/issues/10`), epic10],
      [(a) => isCmd(a, 'api', `repos/${REPO}/issues/70`), okJson({ number: 70, state: 'open', title: 'Outcome child', body: changeBaseBody, labels: [{ name: 'type:change' }] })],
      editOk,
    ]),
  });
  assert.equal(await run(['link', '70', '--parent', '10', '--repo', REPO], linkMissingOutcome.deps), EXIT_CODES.OK);
  assert.match(linkMissingOutcome.stdout.text(), /Advisory \(missing substantive ## Outcome\):/);
});
