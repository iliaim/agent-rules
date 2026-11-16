// issue.test.mjs — tests for issue.mjs. Run with: node --test issue.test.mjs
//
// No real `gh` or `git` binary is ever invoked and no network call happens: every test injects a
// scripted fake `gh`/`git`. Real `node:fs` is used, scoped to a per-test temp "repo" directory, so
// that template reads (which resolve relative to the real script file) work unmodified and so
// draft/body files land on real disk without touching the actual project tree.

import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { run, runProcess, readNextState, resolveGhBin, EXIT_CODES, activeClaimStatus, parseDeliveryOwner, normalizeLogContent, uncheckedTaskItems } from './issue.mjs';

const REPO = 'acme/widgets';
const ORG_REPO = 'fightcard-org/widgets';
const MSG_SHAPE = /^issue\.mjs: .+\. .+\. Fix: .+\.$/m;
const TEMPLATES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'templates');
const KIND_NAMES = ['bug', 'change', 'task', 'verify', 'decide', 'investigate', 'epic'];

// --- test harness ---

const SUITE_TMP_DIR = fs.mkdtempSync(join(os.tmpdir(), 'issue-test-suite-'));

function cleanupSuiteTmp() {
  try {
    fs.rmSync(SUITE_TMP_DIR, { recursive: true, force: true });
  } catch {}
}

test.after(cleanupSuiteTmp);
process.on('exit', cleanupSuiteTmp);

function makeStream() {
  const chunks = [];
  return { write: (s) => chunks.push(s), text: () => chunks.join('') };
}

function makeRepoDir() {
  const dir = fs.mkdtempSync(join(SUITE_TMP_DIR, 'issue-test-repo-'));
  fs.mkdirSync(join(dir, '.git'));
  return dir;
}

function isCmd(args, ...prefix) {
  return prefix.every((p, i) => args[i] === p);
}

// routes: array of [predicate(args) => bool, response | (args,opts) => response]
function routerGh(routes) {
  const calls = [];
  const fn = (args, opts) => {
    calls.push(args);
    if (args.includes('--slurp')) {
      return { status: 2, stdout: '', stderr: 'unknown flag: --slurp' };
    }
    for (const [pred, resp] of routes) {
      if (pred(args)) {
        return typeof resp === 'function' ? resp(args, opts) : resp;
      }
    }
    throw new Error(`No gh route matched: gh ${args.map(String).join(' ')}`);
  };
  fn.calls = calls;
  return fn;
}

function makeDeps({ gh, git, now, repoDir } = {}) {
  const dir = repoDir || makeRepoDir();
  const tmpDir = fs.mkdtempSync(join(SUITE_TMP_DIR, 'issue-test-tmp-'));
  const stdout = makeStream();
  const stderr = makeStream();
  const deps = {
    gh: gh || (() => { throw new Error('gh called with no route configured'); }),
    git: git || (() => ({ status: 1, stdout: '', stderr: 'not a git repo' })),
    fs,
    now: now || (() => new Date('2026-09-25T12:00:00Z')),
    cwd: () => dir,
    stdout,
    stderr,
    tmpdir: () => tmpDir,
    scriptPath: () => '/fake/issue.mjs',
  };
  return { deps, repoDir: dir, tmpDir, stdout, stderr };
}

function okJson(data) {
  const normalize = (value) => {
    if (Array.isArray(value)) return value.map(normalize);
    let normalizedValue = value;
    if (value && typeof value === 'object'
      && Number.isInteger(value.number)
      && typeof value.title === 'string'
      && Array.isArray(value.labels)
      && !Object.prototype.hasOwnProperty.call(value, 'state')) {
      normalizedValue = { state: value.closed_at ? 'closed' : 'open', ...value };
    }
    if (normalizedValue && typeof normalizedValue === 'object' && typeof normalizedValue.events_url === 'string'
      && normalizedValue.events_url.endsWith('/timeline')
      && !Object.prototype.hasOwnProperty.call(normalizedValue, 'timeline_url')) {
      normalizedValue = {
        ...normalizedValue,
        events_url: normalizedValue.events_url.replace(/\/timeline$/, '/events'),
        timeline_url: normalizedValue.events_url,
      };
    }
    if (normalizedValue && typeof normalizedValue === 'object'
      && typeof normalizedValue.title === 'string'
      && Array.isArray(normalizedValue.labels)
      && !Object.prototype.hasOwnProperty.call(normalizedValue, 'number')) {
      const endpoint = normalizedValue.timeline_url || normalizedValue.events_url || '';
      const match = endpoint.match(/\/issues\/(\d+)\/(?:events|timeline)$/);
      if (match) normalizedValue = { ...normalizedValue, number: Number(match[1]) };
    }
    if (normalizedValue && typeof normalizedValue === 'object'
      && Number.isInteger(normalizedValue.number)
      && Array.isArray(normalizedValue.labels)
      && !Object.prototype.hasOwnProperty.call(normalizedValue, 'html_url')) {
      normalizedValue = {
        ...normalizedValue,
        html_url: `https://github.com/${REPO}/issues/${normalizedValue.number}`,
        url: `https://api.github.com/repos/${REPO}/issues/${normalizedValue.number}`,
      };
    }
    if (normalizedValue && typeof normalizedValue === 'object'
      && Number.isInteger(normalizedValue.number)
      && typeof normalizedValue.title === 'string'
      && (normalizedValue.state === 'open' || normalizedValue.state === 'closed')
      && !Object.prototype.hasOwnProperty.call(normalizedValue, 'html_url')) {
      normalizedValue = {
        ...normalizedValue,
        html_url: `https://github.com/${REPO}/issues/${normalizedValue.number}`,
        url: `https://api.github.com/repos/${REPO}/issues/${normalizedValue.number}`,
      };
    }
    if (normalizedValue && typeof normalizedValue === 'object' && Array.isArray(normalizedValue.items)
      && !Object.prototype.hasOwnProperty.call(normalizedValue, 'incomplete_results')) {
      return { incomplete_results: false, total_count: normalizedValue.items.length, ...normalizedValue };
    }
    return normalizedValue;
  };
  const normalized = normalize(data);
  return { status: 0, stdout: JSON.stringify(normalized), stderr: '' };
}

function rawJsonDocuments(documents, { status = 0, stderr = '' } = {}) {
  return { status, stdout: documents.map((document) => JSON.stringify(document)).join(''), stderr };
}

function rawArrayPages(pages, options) {
  return rawJsonDocuments(pages, options);
}

function okPrJson(number, data) {
  return okJson({
    number,
    html_url: `https://github.com/${REPO}/pull/${number}`,
    url: `https://api.github.com/repos/${REPO}/pulls/${number}`,
    ...data,
  });
}

const noDuplicates = [(a) => isCmd(a, 'api', '-X', 'GET', 'search/issues') && a.some((x) => x.includes('in:title')), okJson({ items: [] })];
const zeroBacklog = [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), rawSearch([{ incomplete_results: false, total_count: 0, items: [] }])];
const emptyComments = [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([])];

// --- fixtures ---

const GOOD_BUG_BODY = `## What is wrong
The odds table shows "coming soon" for the main event since 14:00 UTC.

## Expected
It should show the real odds.

## Impact
Every visitor to the odds page for the main event sees no odds right now.

## Evidence
See https://example.com/screenshot.png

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

function writeFixture(dir, name, content) {
  const p = join(dir, name);
  fs.writeFileSync(p, content);
  return p;
}

// =============================================================================
// new
// =============================================================================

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

// The checks `close --done` will apply to the criteria are named when the issue is filed, as advisory gaps.
const TASK_BODY = (criteria) => `## Objective
Make the odds table refresh on its own.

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

test('new: lint warns when a verify issue has no date in Check when, and suggests both a date and a named event', async () => {
  const { deps, repoDir, stdout } = makeDeps({
    gh: routerGh([noDuplicates, zeroBacklog, [(a) => isCmd(a, 'issue', 'create'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]),
  });
  const body = '## What to confirm\nThe odds fix holds up.\n\n## Check when\nafter the next event\n\n## How to check\nOpen the odds page and compare against the book.\n';
  const bodyPath = writeFixture(repoDir, 'body.md', body);
  const code = await run(['new', 'verify', 'Odds fix holds', '--repo', REPO, '--body-file', bodyPath], deps);
  assert.equal(code, EXIT_CODES.OK);
  const text = stdout.text();
  assert.match(text, /'Check when' has no date/);
  assert.match(text, /write a date \(YYYY-MM-DD\) or a recognisable event such as "the first production deploy after #N merges"/);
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

// =============================================================================
// numeric argument validation
// =============================================================================

const numericCases = [
  { name: 'new --parent is not numeric', argv: ['new', 'bug', 'a title', '--parent', 'abc', '--repo', REPO] },
  { name: 'new --blocked-by has a non-numeric entry', argv: ['new', 'bug', 'a title', '--blocked-by', '1,x', '--repo', REPO] },
  { name: 'close --duplicate-of is not numeric', argv: ['close', '5', '--duplicate-of', 'abc', '--repo', REPO] },
  { name: 'close --deferred-to is not numeric', argv: ['close', '5', '--done', 'x', '--deferred-to', 'abc', '--repo', REPO] },
  { name: 'close --why without --not-planned', argv: ['close', '5', '--done', 'x', '--why', 'because', '--repo', REPO] },
  { name: 'link --parent is not numeric', argv: ['link', '5', '--parent', 'abc', '--repo', REPO] },
  { name: 'link --blocked-by has a non-numeric entry', argv: ['link', '5', '--blocked-by', '1,x', '--repo', REPO] },
];

for (const { name, argv } of numericCases) {
  test(`usage error: ${name} exits 2`, async () => {
    const { deps, stderr } = makeDeps({ gh: routerGh([]) });
    const code = await run(argv, deps);
    assert.equal(code, EXIT_CODES.USAGE_ERROR);
    assert.match(stderr.text(), MSG_SHAPE);
  });
}

// =============================================================================
// claim
// =============================================================================

const a_bodyIndex = (ctx) => ctx.deps.gh.calls.find((a) => isCmd(a, 'issue', 'comment')).indexOf('--body') + 1;

function claimGitMock({ branch = 'feature-x', toplevel = '/repo/widgets', fail = false } = {}) {
  return (args) => {
    if (fail) return { status: 1, stdout: '', stderr: 'not a git repository' };
    if (args[0] === 'config' && args[1] === '--get' && args[2] === 'remote.origin.url') return { status: 0, stdout: `https://github.com/${REPO}.git\n`, stderr: '' };
    if (args[1] === '--abbrev-ref') return { status: 0, stdout: branch + '\n', stderr: '' };
    if (args.includes('--show-toplevel')) return { status: 0, stdout: toplevel + '\n', stderr: '' };
    return { status: 1, stdout: '', stderr: '' };
  };
}

function claimDeps({ comments, ourUrl = 'https://github.com/acme/widgets/issues/5#issuecomment-100', git } = {}) {
  const currentComments = [...(comments || [])];
  return makeDeps({
    git: git || claimGitMock(),
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({ number: 5, state: 'open', title: 'task', body: '', labels: [] })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5/dependencies/blocked_by`, okJson([])],
      [(a) => isCmd(a, 'api') && a[1].startsWith(`repos/${REPO}/commits?`), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(currentComments)],
      [(a) => isCmd(a, 'issue', 'comment'), (a) => {
        currentComments.push({ body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:00:01Z', html_url: ourUrl });
        return { status: 0, stdout: ourUrl + '\n', stderr: '' };
      }],
    ]),
  });
}

test('claim: posts a fresh claim when there is no active claim', async () => {
  const { deps, stdout } = claimDeps({ comments: [] });
  const code = await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /Claimed #5/);
});

test('eligible is a read-only view of the same claim admission gate', async () => {
  const { deps, stdout } = claimDeps({ comments: [] });
  let writes = 0;
  const base = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'issue', 'comment') || isCmd(args, 'issue', 'edit')) writes++;
    return base(args, opts);
  };
  assert.equal(await run(['eligible', '5', '--json', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.deepEqual(JSON.parse(stdout.text()), { number: 5, eligible: true, issueEligible: true, claimable: true, claimStatus: 'unclaimed', reasons: [], reviewDue: false });
  assert.equal(writes, 0);
});

test('eligible reports a fresh foreign lease as not claimable', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const { deps, stdout } = claimDeps({ comments: [
    { body: `Log · claimed: other-worker · widgets\nClaim token: ${token}`, created_at: '2026-09-25T11:30:00Z' },
  ] });
  assert.equal(await run(['eligible', '5', '--json', '--repo', REPO, '--as', 'feature-x · widgets'], deps), EXIT_CODES.CLAIM_LOST);
  const result = JSON.parse(stdout.text());
  assert.equal(result.issueEligible, true);
  assert.equal(result.claimable, false);
  assert.equal(result.claimStatus, 'active-claim');
  assert.equal(result.eligible, false);
});

test('eligible treats the same claimant identity as admissible', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const { deps, stdout } = claimDeps({ comments: [
    { body: `Log · claimed: feature-x · widgets\nClaim token: ${token}`, created_at: '2026-09-25T11:30:00Z' },
  ] });
  assert.equal(await run(['eligible', '5', '--json', '--repo', REPO, '--as', 'feature-x · widgets'], deps), EXIT_CODES.OK);
  assert.equal(JSON.parse(stdout.text()).claimStatus, 'already-owned');
});

test('eligible holds a quiet foreign claim even when its branch has recent work, and never looks the branch up', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const { deps, stdout } = claimDeps({ comments: [
    { body: `Log · claimed: old-worker · widgets · checkout-1a2b3c4d\nClaim token: ${token}`, created_at: '2026-09-25T04:00:00Z' },
  ] });
  assert.equal(await run(['eligible', '5', '--json', '--repo', REPO, '--as', 'feature-x · widgets'], deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(JSON.parse(stdout.text()).claimStatus, 'active-claim');
  assert.equal(deps.gh.calls.some((args) => isCmd(args, 'api') && String(args[1]).includes('/commits?')), false);
});

test('eligible fails closed when claim comments are unknown', async () => {
  const { deps, stdout } = claimDeps({ comments: [] });
  const base = deps.gh;
  deps.gh = (args, opts) => isCmd(args, 'api') && args[1].includes('/comments')
    ? { status: 1, stdout: '', stderr: 'temporary failure' }
    : base(args, opts);
  assert.equal(await run(['eligible', '5', '--json', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  const result = JSON.parse(stdout.text());
  assert.equal(result.eligible, false);
  assert.equal(result.claimable, null);
  assert.equal(result.claimStatus, 'claim-comments-unknown');
});

test('eligible reports a foreign claim as a confirmed conflict without any branch lookup that could fail', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const { deps, stdout } = claimDeps({ comments: [
    { body: `Log · claimed: old-worker · widgets · checkout-1a2b3c4d\nClaim token: ${token}`, created_at: '2026-09-25T04:00:00Z' },
  ] });
  const base = deps.gh;
  deps.gh = (args, opts) => isCmd(args, 'api') && args[1].startsWith(`repos/${REPO}/commits?`)
    ? { status: 1, stdout: '', stderr: 'temporary failure' }
    : base(args, opts);
  assert.equal(await run(['eligible', '5', '--json', '--repo', REPO, '--as', 'feature-x · widgets'], deps), EXIT_CODES.CLAIM_LOST);
  const result = JSON.parse(stdout.text());
  assert.equal(result.claimable, false);
  assert.equal(result.claimStatus, 'active-claim');
  assert.equal(result.eligible, false);
});

test('eligible reports malformed issue metadata as unknown without writing', async () => {
  const { deps, stdout } = claimDeps({ comments: [] });
  const base = deps.gh;
  deps.gh = (args, opts) => isCmd(args, 'api') && args[1] === `repos/${REPO}/issues/5`
    ? okJson({ number: 5, state: 'open', title: 'missing body', labels: [] })
    : base(args, opts);
  assert.equal(await run(['eligible', '5', '--json', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.deepEqual(JSON.parse(stdout.text()), { number: 5, eligible: false, issueEligible: false, claimable: null, claimStatus: 'issue-state-unknown', reasons: ['unknown-metadata'], detail: 'issue metadata was incomplete', reviewDue: false });
});

test('lease is a read-only current identity and token lookup', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const { deps, stdout } = claimDeps({ comments: [
    { body: `Log · claimed: current-worker · widgets\nClaim token: ${token}`, created_at: '2026-09-25T11:00:00Z' },
    { body: `Log · verified: AC1 ✔ observed pass https://example.com\nClaim token: ${token}\nClaim identity: current-worker · widgets`, created_at: '2026-09-25T11:30:00Z' },
  ] });
  let writes = 0;
  const base = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'issue', 'comment') || isCmd(args, 'issue', 'edit')) writes++;
    return base(args, opts);
  };
  assert.equal(await run(['lease', '5', '--json', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.deepEqual(JSON.parse(stdout.text()), {
    number: 5,
    active: { identity: 'current-worker · widgets', token, lastActivityAt: '2026-09-25T11:30:00.000Z', owner: null, ownerStatus: 'legacy' },
  });
  assert.equal(writes, 0);
});

test('claim: a recorded wait blocks every execution write even after its review date', async () => {
  const { deps, stderr } = claimDeps({ comments: [] });
  const baseGh = deps.gh;
  const writes = [];
  deps.gh = (args, opts) => {
    if (isCmd(args, 'api') && args[1] === `repos/${REPO}/issues/5`) {
      return okJson({ number: 5, state: 'open', title: 'waiting task', labels: [], body: 'Waiting: source artifact from provider\nReview by: 2026-09-20' });
    }
    if (isCmd(args, 'issue', 'comment') || isCmd(args, 'issue', 'edit')) writes.push(args);
    return baseGh(args, opts);
  };
  assert.equal(await run(['claim', '5', '--repo', REPO], deps), EXIT_CODES.CLAIM_LOST);
  assert.match(stderr.text(), /recorded review date is due/);
  assert.equal(writes.length, 0);
});

test('claim: unknown native dependencies refuse without writing', async () => {
  const { deps } = claimDeps({ comments: [] });
  const baseGh = deps.gh;
  let writes = 0;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'api') && args[1] === `repos/${REPO}/issues/5/dependencies/blocked_by`) return { status: 1, stdout: '', stderr: 'forbidden' };
    if (isCmd(args, 'issue', 'comment') || isCmd(args, 'issue', 'edit')) writes++;
    return baseGh(args, opts);
  };
  assert.equal(await run(['claim', '5', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.equal(writes, 0);
});

test('claim: a due review cannot clear a waiting label without explicit time-only metadata', async () => {
  const { deps } = claimDeps({ comments: [] });
  const base = deps.gh;
  let writes = 0;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'api') && args[1] === `repos/${REPO}/issues/5`) return okJson({
      number: 5, state: 'open', body: 'Artifact still required.\nReview by: 2026-09-20', labels: [{ name: 'waiting' }],
    });
    if (isCmd(args, 'issue', 'comment') || isCmd(args, 'issue', 'edit')) writes += 1;
    return base(args, opts);
  };
  assert.equal(await run(['claim', '5', '--repo', REPO], deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(writes, 0);
});

test('50 unchanged wait checks write nothing; one resolved dependency admits one claim', async () => {
  let issue = { number: 5, state: 'open', title: 'task', labels: ['waiting'], body: '<!-- track-work:wait\nreason: waiting for prerequisite\nresolution: prerequisite result\ndependency: 9\n-->' };
  let dependencyState = 'open';
  const comments = [];
  let writes = 0;
  const { deps } = makeDeps({ git: claimGitMock(), gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, () => okJson(issue)],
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

test('claim fetches the named wait dependency even after it leaves the native blocker list', async () => {
  const comments = [];
  const { deps } = makeDeps({ git: claimGitMock(), gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({ number: 5, state: 'open', title: 'task', labels: ['waiting'], body: '<!-- track-work:wait\nreason: prerequisite\nresolution: prerequisite result\ndependency: 9\n-->' })],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5/dependencies/blocked_by`, okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/9`, okJson({ number: 9, state: 'closed', title: 'resolved prerequisite', body: '', labels: [] })],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      comments.push({ body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:00:01Z' });
      return { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' };
    }],
  ]) });
  assert.equal(await run(['claim', '5', '--repo', REPO], deps), EXIT_CODES.OK);
});

test('claim: unrelated comments do not renew claimant activity', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const { deps, stdout } = claimDeps({ comments: [
    { body: `Log · claimed: feature-y · widgets · checkout-1a2b3c4d\nClaim token: ${token}`, created_at: '2026-09-25T05:00:00Z' },
    { body: 'An unrelated person commented', created_at: '2026-09-25T11:55:00Z' },
  ] });
  assert.equal(await run(['lease', '5', '--json', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(JSON.parse(stdout.text()).active.lastActivityAt, '2026-09-25T05:00:00.000Z');
});

test('owner command replaces only its body field and requires an acknowledgement receipt', async () => {
  const existingBody = '## Acceptance criteria\n- [ ] AC1: remain pending\n\n<!-- track-work:delivery-owner\nowner: Old owner\nnext: old action\nacknowledged: https://github.com/acme/widgets/issues/5#issuecomment-1\n-->';
  let currentBody = existingBody;
  const { deps } = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, () => okJson({ number: 5, state: 'open', title: 'task', labels: [], body: currentBody })],
    [(a) => isCmd(a, 'issue', 'edit'), (a) => {
      const bodyPath = a[a.indexOf('--body-file') + 1];
      const body = fs.readFileSync(bodyPath, 'utf8');
      assert.match(body, /owner: New owner/);
      assert.match(body, /acknowledged: https:\/\/github\.com\/acme\/widgets\/issues\/5#issuecomment-2/);
      assert.match(body, /AC1: remain pending/);
      currentBody = body;
      return { status: 0, stdout: '', stderr: '' };
    }],
  ]) });
  assert.equal(parseDeliveryOwner(existingBody).owner, 'Old owner');
  assert.equal(await run(['owner', '5', '--owner', 'New owner', '--next', 'resume AC1', '--acknowledged', 'https://github.com/acme/widgets/issues/5#issuecomment-2', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(await run(['owner', '5', '--owner', 'New owner', '--repo', REPO], deps), EXIT_CODES.USAGE_ERROR);
});

test('claim: an active claim with the same identity is treated as ours and posts no new comment', async () => {
  const { deps, stdout } = claimDeps({
    comments: [{ body: 'Log · claimed: feature-x · widgets', created_at: '2026-09-25T11:59:00Z', html_url: 'https://x/1' }],
  });
  let commentPosted = false;
  const baseGh = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'issue', 'comment')) commentPosted = true;
    return baseGh(args, opts);
  };
  const code = await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /already claimed by you — carrying on/);
  assert.equal(commentPosted, false, 'must not post a duplicate claim comment');
});

test('claim: a token-bearing claim still parses as the active identity', async () => {
  const { deps, stdout } = claimDeps({
    comments: [{ body: 'Log · claimed: feature-x · widgets\nClaim token: 11111111-1111-4111-8111-111111111111', created_at: '2026-09-25T11:59:00Z', html_url: 'https://x/1' }],
  });
  const code = await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /already claimed by you — carrying on/);
});

test('claim: a late handoff from a prior claim cannot release the newer claimant', async () => {
  const oldToken = '11111111-1111-4111-8111-111111111111';
  const currentToken = '22222222-2222-4222-8222-222222222222';
  const comments = [
    { body: `Log · claimed: old-worker · widgets\nClaim token: ${oldToken}`, created_at: '2026-09-25T10:00:00Z' },
    { body: `Log · claimed: current-worker · widgets\nClaim token: ${currentToken}`, created_at: '2026-09-25T11:00:00Z' },
    { body: `Log · handoff: old worker stopped\nClaim token: ${oldToken}\nClaim identity: old-worker · widgets`, created_at: '2026-09-25T11:30:00Z' },
  ];
  const { deps } = claimDeps({ comments });
  let writes = 0;
  const base = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'issue', 'comment')) writes++;
    return base(args, opts);
  };
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'third-worker · widgets'], deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(writes, 0);
});

// Two sessions claiming the same unclaimed issue. Each session reads the comments, posts its claim, then re-reads
// to confirm. `order` interleaves those six steps; each session's reads answer with exactly the comments posted
// before that step, so the run replays the interleaving even though the two commands execute one after the other.
// A session whose comment is not known yet (it runs second) appears to the first with a stand-in token: the first
// session's decision depends only on whether the winning claim carries its own token.
async function runClaimRace(order) {
  // A session posts only if its first read showed no claim (any visible claim is active: nothing is handed off).
  const posts = [];
  const sawClaim = {};
  for (const step of order) {
    if (step.endsWith('.read')) sawClaim[step[0]] = posts.length > 0;
    if (step.endsWith('.post') && !sawClaim[step[0]]) posts.push(step[0]);
  }
  const bodies = { A: null, B: null };
  const visibleBefore = (stepIndex) => posts
    .filter((name) => order.indexOf(`${name}.post`) < stepIndex)
    .map((name) => ({
      id: 1000 + posts.indexOf(name),
      // Same second for both: GitHub timestamps have one-second resolution, so the comment id breaks the tie.
      created_at: '2026-09-25T12:00:01Z',
      html_url: `https://github.com/${REPO}/issues/5#issuecomment-${1000 + posts.indexOf(name)}`,
      body: bodies[name] || `Log · claimed: worker-${name.toLowerCase()} · widgets\nClaim token: stand-in-${name}\nClaim rule: first-holds`,
    }));
  const session = (name) => {
    let commentReads = 0;
    const ctx = makeDeps({
      git: claimGitMock(),
      gh: routerGh([
        [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({ number: 5, state: 'open', title: 'task', body: '', labels: [] })],
        [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5/dependencies/blocked_by`, okJson([])],
        [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => {
          commentReads += 1;
          return okJson(visibleBefore(order.indexOf(`${name}.${commentReads === 1 ? 'read' : 'confirm'}`)));
        }],
        [(a) => isCmd(a, 'issue', 'comment'), (a) => {
          bodies[name] = a[a.indexOf('--body') + 1];
          return { status: 0, stdout: `https://github.com/${REPO}/issues/5#issuecomment-${1000 + posts.indexOf(name)}\n`, stderr: '' };
        }],
      ]),
    });
    return ctx;
  };
  const a = session('A');
  const b = session('B');
  const codeA = await run(['claim', '5', '--repo', REPO, '--as', 'worker-a · widgets'], a.deps);
  const codeB = await run(['claim', '5', '--repo', REPO, '--as', 'worker-b · widgets'], b.deps);
  return { codeA, codeB, final: activeClaimStatus(visibleBefore(order.length)), postedBodies: posts.map((name) => bodies[name]) };
}

test('claim race: B read before A posted, A posts and confirms, then B posts and confirms; only A is told it holds the claim', async () => {
  const { codeA, codeB, final } = await runClaimRace(['B.read', 'A.read', 'A.post', 'A.confirm', 'B.post', 'B.confirm']);
  assert.equal(codeA, EXIT_CODES.OK);
  assert.equal(codeB, EXIT_CODES.CLAIM_LOST);
  assert.equal(final.identity, 'worker-a · widgets', 'every later reader still sees A as the holder');
});

test('claim race: whatever order two sessions read and write in, at most one is told it holds the claim, and it is the one every reader sees', async () => {
  const steps = { A: ['A.read', 'A.post', 'A.confirm'], B: ['B.read', 'B.post', 'B.confirm'] };
  const orders = [];
  const weave = (a, b, acc) => {
    if (!a.length && !b.length) { orders.push(acc); return; }
    if (a.length) weave(a.slice(1), b, [...acc, a[0]]);
    if (b.length) weave(a, b.slice(1), [...acc, b[0]]);
  };
  weave(steps.A, steps.B, []);
  assert.equal(orders.length, 20);
  const written = [];
  for (const order of orders) {
    const { codeA, codeB, final, postedBodies } = await runClaimRace(order);
    const label = order.join(' ');
    const winners = [['A', codeA], ['B', codeB]].filter(([, code]) => code === EXIT_CODES.OK).map(([name]) => name);
    assert.ok(winners.length <= 1, `both told they hold the claim: ${label}`);
    assert.equal(winners.length, 1, `nobody holds the claim: ${label}`);
    assert.equal(final.identity, `worker-${winners[0].toLowerCase()} · widgets`, `the holder is not the active claim: ${label}`);
    for (const code of [codeA, codeB]) assert.ok([EXIT_CODES.OK, EXIT_CODES.CLAIM_LOST].includes(code), `unexpected exit ${code}: ${label}`);
    written.push(...postedBodies);
  }
  for (const body of written) assert.match(body, /^Claim rule: first-holds$/m, 'claim writes the first-holds line');
});

test('claim: distinct checkouts with the same branch and basename do not collide', async () => {
  const { deps, stderr } = claimDeps({
    git: claimGitMock({ toplevel: '/other/widgets' }),
    comments: [{ body: 'Log · claimed: feature-x · widgets · checkout-legacy', created_at: '2026-09-25T11:59:00Z', html_url: 'https://x/1' }],
  });
  const code = await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps);
  assert.equal(code, EXIT_CODES.CLAIM_LOST);
  assert.match(stderr.text(), /was already claimed by feature-x · widgets · checkout-legacy/);
});

test('claim: exits 4 when another session holds the claim, naming the handoff routes, without telling the owner to arbitrate', async () => {
  const { deps, stderr } = claimDeps({
    comments: [{ body: 'Log · claimed: other-branch · other-repo', created_at: '2026-09-25T11:59:00Z', html_url: 'https://x/1' }],
  });
  const code = await run(['claim', '5', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.CLAIM_LOST);
  const text = stderr.text();
  assert.match(text, /was already claimed by other-branch · other-repo at 2026-09-25T11:59:00Z/);
  assert.match(text, /ask the claimant to hand off/);
  assert.match(text, /session gone/);
  assert.doesNotMatch(text, /re-run claim|idle 6 hours|days quiet/);
  assert.doesNotMatch(text, /arbitrate/);
});

test('claim: a foreign claim on a later array page blocks the write', async () => {
  const foreign = { body: 'Log · claimed: other-branch · other-repo', created_at: '2026-09-25T11:59:00Z' };
  const { deps, stderr } = makeDeps({
    git: claimGitMock(),
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({ number: 5, state: 'open', title: 'task', body: '', labels: [] })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5/dependencies/blocked_by`, okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), rawArrayPages([[], [foreign]])],
      [(a) => isCmd(a, 'issue', 'comment'), () => { throw new Error('must not write after a foreign claim'); }],
    ]),
  });
  assert.equal(await run(['claim', '5', '--repo', REPO], deps), EXIT_CODES.CLAIM_LOST);
  assert.match(stderr.text(), /was already claimed by other-branch · other-repo/);
  assert.equal(deps.gh.calls.filter((args) => isCmd(args, 'issue', 'comment')).length, 0);
});

test('claim: a malformed later comments page cannot authorize a write', async () => {
  const { deps } = makeDeps({
    git: claimGitMock(),
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({ number: 5, state: 'open', title: 'task', body: '', labels: [] })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5/dependencies/blocked_by`, okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), { status: 0, stdout: '[][', stderr: '' }],
      [(a) => isCmd(a, 'issue', 'comment'), () => { throw new Error('must not write after a malformed page'); }],
    ]),
  });
  assert.equal(await run(['claim', '5', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.equal(deps.gh.calls.filter((args) => isCmd(args, 'issue', 'comment')).length, 0);
});

test('claim: partial stdout from a failed page request cannot authorize a write', async () => {
  const foreign = { body: 'Log · claimed: other-branch · other-repo', created_at: '2026-09-25T11:59:00Z' };
  const partial = rawArrayPages([[], [foreign]], { status: 1, stderr: 'pagination request failed' });
  const { deps } = makeDeps({
    git: claimGitMock(),
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({ number: 5, state: 'open', title: 'task', body: '', labels: [] })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5/dependencies/blocked_by`, okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), partial],
      [(a) => isCmd(a, 'issue', 'comment'), () => { throw new Error('must not write after a failed read'); }],
    ]),
  });
  assert.equal(await run(['claim', '5', '--repo', REPO], deps), EXIT_CODES.GH_FAILURE);
  assert.equal(deps.gh.calls.filter((args) => isCmd(args, 'issue', 'comment')).length, 0);
});

test('claim: a claim quiet for staleClaimDays or more is held, not taken over', async () => {
  const oldTs = '2026-09-20T12:00:00Z'; // 5 days before the fixed `now` of 2026-09-25T12:00:00Z
  const { deps, stderr } = claimDeps({
    comments: [{ body: 'Log · claimed: other-branch · other-repo', created_at: oldTs, html_url: 'https://x/1' }],
  });
  const code = await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps);
  assert.equal(code, EXIT_CODES.CLAIM_LOST);
  assert.match(stderr.text(), /already claimed by other-branch · other-repo/);
  assert.equal(deps.gh.calls.some((args) => isCmd(args, 'issue', 'comment')), false);
});

// A foreign claim at the idle mark, with a commits route that must never be called (#17685: no age or branch takeover).
function idleClaimDeps({ claimedAt, commits }) {
  const { deps, stdout, stderr } = claimDeps({
    comments: [{ body: 'Log · claimed: feature-y · widgets · checkout-1a2b3c4d', created_at: claimedAt, html_url: 'https://x/1' }],
  });
  let postedBody;
  const calls = [];
  const baseGh = deps.gh;
  deps.gh = (args, opts) => {
    calls.push(args);
    if (isCmd(args, 'issue', 'comment')) postedBody = args[args.indexOf('--body') + 1];
    if (isCmd(args, 'api') && args[1].startsWith(`repos/${REPO}/commits?`)) return commits(args);
    return baseGh(args, opts);
  };
  deps.gh.calls = calls;
  return { deps, stdout, stderr, posted: () => postedBody };
}

test('claim: the 6-hour mark changes nothing: 5h59m59s and 6h are both held, with no branch lookup', async () => {
  for (const claimedAt of ['2026-09-25T06:00:01Z', '2026-09-25T06:00:00Z']) {
    const r = idleClaimDeps({ claimedAt, commits: () => okJson([]) });
    assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], r.deps), EXIT_CODES.CLAIM_LOST, claimedAt);
    assert.equal(r.posted(), undefined, claimedAt);
    assert.equal(r.deps.gh.calls.some((args) => args[1]?.includes('/commits?')), false, claimedAt);
  }
});

// #17092: these two used to count an unpushed or unidentifiable branch as idle; since #17685 no claim is taken over on age.
test('claim: an unpushed claimant branch (commits lookup 404/422) is not proven idle, so the claim holds', async () => {
  const { deps, posted } = idleClaimDeps({ claimedAt: '2026-09-25T05:00:00Z', commits: () => ({ status: 1, stdout: '', stderr: 'gh: No commit found for the provided \'sha\' (HTTP 422)' }) });
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(posted(), undefined);
});

test('claim: an unidentifiable claimant branch (e.g. no branch) holds through the idle window', async () => {
  const { deps } = claimDeps({ comments: [
    { body: 'Log · claimed: no branch · widgets', created_at: '2026-09-25T05:00:00Z' },
  ] });
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(deps.gh.calls.some((args) => isCmd(args, 'issue', 'comment')), false);
});

// #17092 removed the unproven 6-hour takeover; fightcardai#17685 removed every age-based takeover. Whatever the
// claimant identity or branch-activity answer, a foreign claim holds and no branch is looked up.
const IDLE_TOKEN = '11111111-1111-4111-8111-111111111111';
const NOT_FOUND = { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };

async function idleAttempt({ claimant, claimedAt = '2026-09-25T05:00:00Z', commits = () => okJson([]), argv = ['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'] }) {
  const { deps, stdout, stderr } = claimDeps({
    comments: [{ body: `Log · claimed: ${claimant}\nClaim token: ${IDLE_TOKEN}`, created_at: claimedAt }],
  });
  const lookups = [];
  let posted;
  const base = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'issue', 'comment')) posted = args[args.indexOf('--body') + 1];
    if (isCmd(args, 'api') && args[1].startsWith(`repos/${REPO}/commits?`)) {
      lookups.push(args[1]);
      return commits(args);
    }
    return base(args, opts);
  };
  const code = await run(argv, deps);
  return { code, posted, lookups, stdout: stdout.text(), stderr: stderr.text() };
}

test('claim: a claimant without genuine checkout-branch metadata keeps its claim through the idle window and is never looked up as a branch', async () => {
  for (const claimant of [
    'fightcard-a-worker-b',
    'feature-y · widgets',
    'no branch · widgets',
    'feature-y · widgets · checkout-1',
    'main · widgets · checkout-1a2b3c4d',
    'master · widgets · checkout-1a2b3c4d',
    'HEAD · widgets · checkout-1a2b3c4d',
    'no branch · widgets · checkout-1a2b3c4d',
  ]) {
    const r = await idleAttempt({ claimant, commits: () => NOT_FOUND });
    assert.equal(r.code, EXIT_CODES.CLAIM_LOST, claimant);
    assert.equal(r.posted, undefined, claimant);
    assert.deepEqual(r.lookups, [], `${claimant} must not be looked up as a branch`);
    assert.match(r.stderr, /already claimed by/, claimant);
  }
});

test('claim: no branch-activity answer, missing or unusable, is ever asked for or enables a takeover', async () => {
  const unusable = [
    ['branch missing (404)', () => NOT_FOUND],
    ['no commit for the ref (422)', () => ({ status: 1, stdout: '', stderr: 'gh: No commit found for the provided \'sha\' (HTTP 422)' })],
    ['empty success body', () => ({ status: 0, stdout: '', stderr: '' })],
    ['not an array', () => okJson({})],
    ['commit without a date', () => okJson([{ sha: 'x', commit: {} }])],
    ['only a commit older than the window', () => okJson([{ sha: 'x', commit: { committer: { date: '2026-09-24T00:00:00Z' } } }])],
    ['server error', () => ({ status: 1, stdout: '', stderr: 'HTTP 500' })],
  ];
  for (const [why, commits] of unusable) {
    const r = await idleAttempt({ claimant: 'feature-y · widgets · checkout-1a2b3c4d', commits });
    assert.equal(r.code, EXIT_CODES.CLAIM_LOST, why);
    assert.equal(r.posted, undefined, why);
    assert.equal(r.lookups.length, 0, why);
  }
});

test('claim: a claimant on genuine checkout metadata with no recent commits is no longer taken over at the idle mark', async () => {
  const r = await idleAttempt({ claimant: 'feature-y · widgets · checkout-1a2b3c4d' });
  assert.equal(r.code, EXIT_CODES.CLAIM_LOST, r.stderr);
  assert.equal(r.posted, undefined);
  assert.equal(r.lookups.length, 0);
});

test('claim: a quiet-stale claim is held for a --as label, a reserved branch and a missing branch', async () => {
  for (const claimant of ['fightcard-a-worker-b', 'no branch · widgets', 'main · widgets · checkout-1a2b3c4d', 'feature-y · widgets · checkout-1a2b3c4d']) {
    const r = await idleAttempt({ claimant, claimedAt: '2026-09-20T12:00:00Z', commits: () => NOT_FOUND });
    assert.equal(r.code, EXIT_CODES.CLAIM_LOST, claimant);
    assert.equal(r.posted, undefined, claimant);
    assert.deepEqual(r.lookups, [], claimant);
  }
});

// Every refusal names an achievable exit. A held claim whose session is shown to have ended is released by
// `log N handoff "stopped (session gone): ..." --as "<claim identity>" --claim-token "<token>"` (token from
// `lease N --json`), the same exact-identity-and-token route a worker-exit wrapper uses. Holds name it, and it works.
test('claim: holds name the evidence handoff route, and a third party releases the claim only with its identity and token', async () => {
  for (const [claimant, quoted, commits] of [
    ['fightcard-a-worker-b', 'fightcard-a-worker-b', () => NOT_FOUND],
    ['feature-y · widgets · checkout-1a2b3c4d', `'feature-y · widgets · checkout-1a2b3c4d'`, () => NOT_FOUND],
  ]) {
    const held = await idleAttempt({ claimant, commits });
    assert.equal(held.code, EXIT_CODES.CLAIM_LOST, claimant);
    assert.ok(held.stderr.includes('`lease 5 --json`'), held.stderr);
    assert.ok(held.stderr.includes(`\`log 5 handoff 'stopped (session gone): <session, state, source, time>; next: ...; uncommitted: ...' --as ${quoted} --claim-token '<token>'\``), held.stderr);
    assert.match(held.stderr, /session gone/);
    assert.doesNotMatch(held.stderr, /quiet 3 days/);
  }

  const claimant = 'fightcard-a-worker-b';
  const { deps, stdout } = claimDeps({
    comments: [{ body: `Log · claimed: ${claimant}\nClaim token: ${IDLE_TOKEN}`, created_at: '2026-09-25T05:00:00Z' }],
  });
  const text = 'stopped; next: continue review; uncommitted: none';
  const takeOver = () => run(['claim', '5', '--repo', REPO, '--as', 'third · widgets'], deps);
  assert.equal(await takeOver(), EXIT_CODES.CLAIM_LOST, 'the label claim is held');

  // Without the claimant's identity (the third party's own checkout identity) or with the wrong token: refused.
  assert.equal(await run(['log', '5', 'handoff', text, '--repo', REPO], deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(await run(['log', '5', 'handoff', text, '--as', claimant, '--claim-token', '22222222-2222-4222-8222-222222222222', '--repo', REPO], deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(await takeOver(), EXIT_CODES.CLAIM_LOST, 'still held after the refused handoffs');

  assert.equal(await run(['lease', '5', '--json', '--repo', REPO], deps), EXIT_CODES.OK);
  const lease = JSON.parse(stdout.text().trim().split('\n').at(-1));
  assert.deepEqual([lease.active.identity, lease.active.token], [claimant, IDLE_TOKEN]);
  assert.equal(await run(['log', '5', 'handoff', text, '--as', claimant, '--claim-token', lease.active.token, '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(await takeOver(), EXIT_CODES.OK, 'the released claim can be claimed');
});

// The claimant identity is another agent's text. The printed command must stay inert when pasted into a shell.
test('claim: the printed handoff command quotes a hostile claimant identity so a shell runs nothing from it', async () => {
  const hostile = 'evil" $(echo PWNED) `echo PWNED` \\ it\'s';
  const held = await idleAttempt({ claimant: hostile });
  assert.equal(held.code, EXIT_CODES.CLAIM_LOST);
  const printed = held.stderr.match(/run `(log 5 handoff .*?)`(?:\.|$)/m)?.[1];
  assert.ok(printed, held.stderr);
  const shell = spawnSync('/bin/sh', ['-c', `printf '%s\\n' ${printed}`], { encoding: 'utf8' });
  assert.equal(shell.status, 0, shell.stderr);
  assert.deepEqual(shell.stdout.split('\n').slice(0, -1), ['log', '5', 'handoff', 'stopped (session gone): <session, state, source, time>; next: ...; uncommitted: ...', '--as', hostile, '--claim-token', '<token>']);
});

// Past the stale window the claim waits on GitHub, not on more quiet days.
test('claim: a past-stale claim is held whatever a branch lookup would say, and keeps the handoff route', async () => {
  const claimant = 'feature-y · widgets · checkout-1a2b3c4d';
  const stale = await idleAttempt({ claimant, claimedAt: '2026-09-20T12:00:00Z', commits: () => ({ status: 1, stdout: '', stderr: 'HTTP 500' }) });
  assert.equal(stale.code, EXIT_CODES.CLAIM_LOST);
  assert.doesNotMatch(stale.stderr, /retry when GitHub answers|quiet 3 days/);
  assert.ok(stale.stderr.includes(`--as 'feature-y · widgets · checkout-1a2b3c4d' --claim-token '<token>'`), stale.stderr);
  assert.deepEqual(stale.lookups, []);
  assert.equal(stale.posted, undefined);
});

test('eligible gives the same answer as claim for idle and quiet claims: a confirmed conflict, with no branch lookup', async () => {
  const argv = ['eligible', '5', '--json', '--repo', REPO, '--as', 'feature-x · widgets'];
  for (const [claimant, commits] of [
    ['fightcard-a-worker-b', () => NOT_FOUND],
    ['feature-y · widgets · checkout-1a2b3c4d', () => NOT_FOUND],
    ['feature-y · widgets · checkout-1a2b3c4d', () => okJson([])],
  ]) {
    const r = await idleAttempt({ argv, claimant, commits });
    assert.equal(r.code, EXIT_CODES.CLAIM_LOST, claimant);
    assert.deepEqual([JSON.parse(r.stdout).claimable, JSON.parse(r.stdout).claimStatus], [false, 'active-claim'], claimant);
    assert.deepEqual(r.lookups, [], claimant);
  }
});

// #17092: the claim identity is written into line-oriented comment bodies and compared exactly, so a value with a
// line break or control character can forge a `Claim token:` line or never match its own handoff. Every command
// that reads --as refuses it before any git or GitHub call.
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

// #17092 legacy handoff: a claim written before tokens existed has no `Claim token:` line. Its lease carries a
// deterministic synthetic token, and only an exact identity-and-token handoff releases it.
test('legacy claim: lease reports a synthetic token and only the exact identity and token release it', async () => {
  const identity = 'feature-x · widgets · checkout-1a2b3c4d';
  const comments = [{ id: 101, body: `Log · claimed: ${identity}`, created_at: '2026-09-25T11:00:00Z' }];
  const synthetic = activeClaimStatus(comments).token;
  assert.match(synthetic, /^legacy:[0-9a-f]{16}$/);
  assert.equal(activeClaimStatus(comments).token, synthetic, 'the token is deterministic');
  const makeLog = () => makeDeps({ git: claimGitMock(), gh: routerGh([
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

test('claim: a claim posted before the last handoff does not count against us', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const { deps, stdout } = claimDeps({
    comments: [
      { body: `Log · claimed: stale-branch · stale-repo\nClaim token: ${token}`, created_at: '2026-09-25T09:00:00Z', html_url: 'https://x/50' },
      { body: `Log · handoff: stopped here, next step is X, no uncommitted work\nClaim token: ${token}\nClaim identity: stale-branch · stale-repo`, created_at: '2026-09-25T10:00:00Z', html_url: 'https://x/60' },
    ],
  });
  const code = await run(['claim', '5', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /Claimed #5/);
});

test('claim: --as sets a custom identity instead of the git branch', async () => {
  const { deps } = claimDeps({ comments: [] });
  let postedBody;
  const baseGh = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'issue', 'comment')) postedBody = args[args.indexOf('--body') + 1];
    return baseGh(args, opts);
  };
  const code = await run(['claim', '5', '--as', 'agent-42', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  // A bare label is kept verbatim so later log/handoff/eligible calls match from any checkout.
  assert.match(postedBody, /^Log · claimed: agent-42\nClaim token: [0-9a-f-]{36}\nClaim rule: first-holds$/);
});

test('claim: --as is kept verbatim, with or without a " · " separator and with or without git', async () => {
  const explicit = claimDeps({ comments: [] });
  assert.equal(await run(['claim', '5', '--as', 'feature-z · session-9', '--repo', REPO], explicit.deps), EXIT_CODES.OK);
  assert.match(explicit.deps.gh.calls.find((a) => isCmd(a, 'issue', 'comment'))[a_bodyIndex(explicit)], /^Log · claimed: feature-z · session-9\n/);
  const noGit = claimDeps({ comments: [], git: claimGitMock({ fail: true }) });
  assert.equal(await run(['claim', '5', '--as', 'agent-42', '--repo', REPO], noGit.deps), EXIT_CODES.OK);
  assert.match(noGit.deps.gh.calls.find((a) => isCmd(a, 'issue', 'comment'))[a_bodyIndex(noGit)], /^Log · claimed: agent-42\n/);
});

test('claim: an older claim made with a bare --as label is never looked up as a git branch', async () => {
  // Before the fix the text before " · " (here the whole label) was queried as a branch name.
  const { deps } = claimDeps({ comments: [{ body: 'Log · claimed: agent-42\nClaim token: tok-bare', created_at: '2026-09-25T05:00:00Z', html_url: 'https://x/1' }] });
  const calls = [];
  const baseGh = deps.gh;
  deps.gh = (args, opts) => { calls.push(args); return baseGh(args, opts); };
  deps.gh.calls = calls;
  // Idle for 7h but a label claim: it holds (no idle takeover) and the label is never queried as a branch.
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(calls.some((a) => a[1]?.includes('sha=agent-42')), false);
});

test('claim: falls back to "no branch · <cwd>" when not in a git repo', async () => {
  const { deps, repoDir } = claimDeps({ comments: [], git: claimGitMock({ fail: true }) });
  let postedBody;
  const baseGh = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'issue', 'comment')) postedBody = args[args.indexOf('--body') + 1];
    return baseGh(args, opts);
  };
  const code = await run(['claim', '5', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(postedBody, new RegExp(`^Log · claimed: no branch · ${basename(repoDir)}\\nClaim token: [0-9a-f-]{36}\\nClaim rule: first-holds$`));
});

test('claim --dry-run: prints the would-be comment and never posts it', async () => {
  const { deps, stdout } = claimDeps({ comments: [] });
  let called = false;
  const baseGh = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'issue', 'comment')) called = true;
    return baseGh(args, opts);
  };
  const code = await run(['claim', '5', '--repo', REPO, '--dry-run'], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /gh issue comment/);
  assert.equal(called, false);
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

// =============================================================================
// log
// =============================================================================

test('log: a handoff missing "uncommitted" warns for that word only', async () => {
  const identity = 'feature-x · widgets';
  const token = '11111111-1111-4111-8111-111111111111';
  const comments = [{ body: `Log · claimed: ${identity}\nClaim token: ${token}`, created_at: '2026-09-25T11:00:00Z' }];
  const { deps, stdout } = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      comments.push({ body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:00:00Z' });
      return { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' };
    }],
  ]) });
  const code = await run(['log', '5', 'handoff', 'I stopped after the fix; next agent should verify it', '--as', identity, '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  const text = stdout.text();
  assert.match(text, /doesn't mention "uncommitted"/);
  assert.doesNotMatch(text, /doesn't mention "stopped"/);
  assert.doesNotMatch(text, /doesn't mention "next"/);
});

test('log: stable blocker key deduplicates reworded comments across workers', async () => {
  const comments = [];
  let writes = 0;
  const { deps } = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      writes++;
      comments.push({ body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:00:00Z' });
      return { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' };
    }],
  ]) });
  assert.equal(await run(['log', '5', 'blocked', 'provider has not returned artifact', '--blocker-key', 'provider:video-7', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(await run(['log', '5', 'blocked', 'still waiting on provider', '--blocker-key', 'provider:video-7', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(writes, 1);
  assert.match(comments[0].body, /Blocker key: provider:video-7/);
});

test('handoff comment cannot release another claimant and owner handoff carries the current token', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const comments = [{ body: `Log · claimed: other-branch · other-repo\nClaim token: ${token}`, created_at: '2026-09-25T11:00:00Z' }];
  const { deps } = makeDeps({ git: claimGitMock(), gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({ number: 5, state: 'open', title: 'task', body: '', labels: [] })],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5/dependencies/blocked_by`, okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      comments.push({ body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:00:00Z' });
      return { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' };
    }],
  ]) });
  assert.equal(await run(['log', '5', 'handoff', 'stopped; next step is review; no uncommitted work', '--as', 'feature-x · widgets', '--repo', REPO], deps), EXIT_CODES.CLAIM_LOST);
  comments[0] = { body: `Log · claimed: feature-x · widgets\nClaim token: ${token}`, created_at: '2026-09-25T11:00:00Z' };
  assert.equal(await run(['log', '5', 'handoff', 'stopped; next step is review; no uncommitted work', '--as', 'feature-x · widgets', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(comments.at(-1).body, new RegExp(`Claim token: ${token}`));
});

test('handoff retries an unbound same-key comment and confirms the bound token is released', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const text = 'stopped; next step is review; no uncommitted work';
  const key = createHash('sha256').update(`${REPO}\0${5}\0handoff\0${text}`).digest('hex').slice(0, 16);
  const comments = [
    { body: `Log · claimed: feature-x · widgets\nClaim token: ${token}`, created_at: '2026-09-25T11:00:00Z' },
    { body: `Log · handoff: ${text}\nLog key: ${key}`, created_at: '2026-09-25T11:30:00Z' },
  ];
  const { deps, stdout } = makeDeps({ git: claimGitMock(), gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      comments.push({ body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:00:00Z' });
      return { status: 0, stdout: 'https://x/2\n', stderr: '' };
    }],
  ]) });
  assert.equal(await run(['log', '5', 'handoff', text, '--as', 'feature-x · widgets', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(comments.at(-1).body, new RegExp(`Claim token: ${token}`));
  assert.match(stdout.text(), /old claim token released/);
  assert.equal(activeClaimStatus(comments)?.token, undefined);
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

test('handoff write without a confirming readback does not report success', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const comments = [{ body: `Log · claimed: feature-x · widgets\nClaim token: ${token}`, created_at: '2026-09-25T11:00:00Z' }];
  const { deps } = makeDeps({ git: claimGitMock(), gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), () => ({ status: 0, stdout: 'https://x/2\n', stderr: '' })],
  ]) });
  assert.equal(await run(['log', '5', 'handoff', 'stopped; next step is review; no uncommitted work', '--as', 'feature-x · widgets', '--repo', REPO], deps), EXIT_CODES.MUTATION_RECONCILE_REQUIRED);
});

test('default claimant milestone log binds its active lease; foreign logs do not renew it', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const identity = 'feature-x · widgets';
  const comments = [{ body: `Log · claimed: ${identity}\nClaim token: ${token}`, created_at: '2026-09-25T11:00:00Z' }];
  const { deps } = makeDeps({ gh: routerGh([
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

test('log: a verified line naming an AC with no URL warns', async () => {
  const { deps, stdout } = makeDeps({ gh: routerGh([emptyComments, [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]) });
  const text = 'AC1: confirmed working\nAC2: confirmed at https://example.com/proof';
  const code = await run(['log', '5', 'verified', text, '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  const out = stdout.text();
  assert.match(out, /"AC1: confirmed working" names an AC but has no URL/);
  assert.doesNotMatch(out, /"AC2:.*has no URL/);
  assert.match(out, /"AC2: confirmed at https:\/\/example\.com\/proof" names an AC without a pass marker/);
});

test('log: a verified line with two criteria warns that only the first counts', async () => {
  const { deps, stdout } = makeDeps({ gh: routerGh([emptyComments, [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]) });
  const text = 'AC1 ✔ and AC2 ✔ refresh test passed https://github.com/acme/widgets/actions/runs/1';
  assert.equal(await run(['log', '5', 'verified', text, '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(stdout.text(), /names 2 criteria on one line; only AC1 counts as proof/);
  assert.match(stdout.text(), /one `ACn ✔ [^`]*` per line/);
});

test('log: a line naming several criteria with one marker warns which one counts', async () => {
  for (const [text, counted] of [
    ['AC1, AC2 ✔ refresh and page checked https://github.com/acme/widgets/actions/runs/1', '2'],
    ['AC1 ✔ refresh checked, same run covers AC2 https://github.com/acme/widgets/actions/runs/1', '1'],
  ]) {
    const { deps, stdout } = makeDeps({ gh: routerGh([emptyComments, [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]) });
    assert.equal(await run(['log', '5', 'verified', text, '--repo', REPO], deps), EXIT_CODES.OK);
    assert.match(stdout.text(), new RegExp(`names 2 criteria on one line; only AC${counted} counts as proof`));
  }
});

test('log: lowercase criteria on one line are posted without crashing', async () => {
  let posted = null;
  const { deps } = makeDeps({ gh: routerGh([emptyComments, [(a) => isCmd(a, 'issue', 'comment'), (a) => {
    posted = a[a.indexOf('--body') + 1];
    return { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' };
  }]]) });
  const text = 'ac1 ✔ page checked https://x.example/1 ac2 ✔ page checked https://x.example/2';
  assert.equal(await run(['log', '5', 'verified', text, '--repo', REPO], deps), EXIT_CODES.OK);
  assert.ok(posted, 'the comment is still posted');
});

test('log: a commit link whose SHA contains ac and digits is not a second criterion', async () => {
  const { deps, stdout } = makeDeps({ gh: routerGh([emptyComments, [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]) });
  const text = 'AC1 ✔ refresh page checked https://github.com/acme/widgets/commit/9fac12d';
  assert.equal(await run(['log', '5', 'verified', text, '--repo', REPO], deps), EXIT_CODES.OK);
  assert.doesNotMatch(stdout.text(), /criteria on one line/);
});

test('log: one criterion per line gets no two-criteria warning', async () => {
  const { deps, stdout } = makeDeps({ gh: routerGh([emptyComments, [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]) });
  const text = 'AC1 ✔ refresh test passed https://github.com/acme/widgets/actions/runs/1\nAC2 ✔ page check observed https://github.com/acme/widgets/actions/runs/2';
  assert.equal(await run(['log', '5', 'verified', text, '--repo', REPO], deps), EXIT_CODES.OK);
  assert.doesNotMatch(stdout.text(), /criteria on one line/);
});

test('log: a passing AC with only a URL warns about missing observation context', async () => {
  const { deps, stdout } = makeDeps({ gh: routerGh([emptyComments, [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]) });
  const code = await run(['log', '5', 'verified', 'AC1 ✔ https://example.com/proof', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /has no observation context/);
});

test('log: a pre-write comments read failure remains retryable', async () => {
  const { deps } = makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), { status: 1, stdout: '', stderr: 'network unavailable' }],
      [(a) => isCmd(a, 'issue', 'comment'), () => { throw new Error('must not write after a failed read'); }],
    ]),
  });
  const code = await run(['log', '5', 'finding', 'the read should be retried', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.GH_FAILURE);
});

test('log: retry after an accepted ambiguous write does not duplicate the log entry', async () => {
  const comments = [];
  let attempts = 0;
  const { deps } = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      attempts++;
      comments.push({ body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:00:00Z', html_url: 'https://x/log' });
      return attempts === 1 ? { status: 1, stdout: '', stderr: 'connection reset' } : { status: 0, stdout: 'https://x/log\n', stderr: '' };
    }],
  ]) });
  assert.equal(await run(['log', '5', 'finding', 'the retry path is covered', '--repo', REPO], deps), EXIT_CODES.MUTATION_RECONCILE_REQUIRED);
  assert.equal(await run(['log', '5', 'finding', 'the retry path is covered', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(attempts, 1);
});

// =============================================================================
// close
// =============================================================================

function closeDeps({ repo = REPO, issueNumber = 7, issueBody, comments, deferredIssue, issueState = 'open', issueTitle = 'Bug: test issue', issueLabels = [], events, timelineResult, commentsResult, commentResult, closeResult, noDeferredMetadata = false, nullDeferredMetadata = false, nativeParentResult } = {}) {
  const verify = {
    ...(deferredIssue || {
    number: 99,
    state: 'open',
    title: 'Verify: post-deploy check',
    body: '## What to confirm\nAC1 and AC2 for #' + issueNumber + '\n\n## Check when\n2026-10-01\n\n## How to check\nCheck revision `3e584da` and record pass, fail or inconclusive.\n',
    parent: { number: issueNumber, html_url: `https://github.com/${REPO}/issues/${issueNumber}`, url: `https://api.github.com/repos/${REPO}/issues/${issueNumber}` },
    }),
    parent: deferredIssue?.parent || { number: issueNumber, html_url: `https://github.com/${REPO}/issues/${issueNumber}`, url: `https://api.github.com/repos/${REPO}/issues/${issueNumber}` },
    labels: deferredIssue?.labels || [],
  };
  if (noDeferredMetadata || nullDeferredMetadata) {
    delete verify.parent;
    delete verify.parent_issue;
    delete verify.parent_issue_url;
  }
  if (nullDeferredMetadata) {
    verify.parent = null;
    verify.parent_issue = null;
    verify.parent_issue_url = null;
  }
  comments = (comments || []).map((comment, index) => ({
    created_at: '2026-09-25T12:00:00Z',
    ...comment,
    ...(comment.body?.startsWith('Log · verified') && !comment.html_url
      ? { html_url: `https://x/c/${index + 1}` }
      : {}),
  }));
  return makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${repo}/issues/${issueNumber}`, okJson({ number: issueNumber, state: issueState, title: issueTitle, labels: issueLabels, body: issueBody, html_url: `https://github.com/${repo}/issues/${issueNumber}`, url: `https://api.github.com/repos/${repo}/issues/${issueNumber}`, ...(issueState === 'closed' ? { closed_at: '2026-09-25T12:00:00Z' } : {}), events_url: `https://api.github.com/repos/${repo}/issues/${issueNumber}/events`, timeline_url: `https://api.github.com/repos/${repo}/issues/${issueNumber}/timeline` })],
      [(a) => isCmd(a, 'api') && a[1].includes(`/issues/${issueNumber}/timeline`), timelineResult || okJson(events || [])],
      ...(nativeParentResult !== undefined ? [[(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/99/parent`, nativeParentResult]] : []),
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/99`, okJson(verify)],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), commentsResult || okJson(comments)],
      [(a) => isCmd(a, 'issue', 'comment'), commentResult || { status: 0, stdout: 'https://x/c\n', stderr: '' }],
      [(a) => isCmd(a, 'issue', 'close'), closeResult || { status: 0, stdout: '', stderr: '' }],
      zeroBacklog,
    ]),
  });
}

function ownerDecisionComment(issueNumber, commentId, { repo = REPO, login = 'decision-owner', authorAssociation = 'OWNER' } = {}) {
  return {
    id: commentId,
    body: 'Owner decision',
    created_at: '2026-09-25T11:00:00Z',
    issue_url: 'https://api.github.com/repos/' + repo + '/issues/' + issueNumber,
    html_url: 'https://github.com/' + repo + '/issues/' + issueNumber + '#issuecomment-' + commentId,
    url: 'https://api.github.com/repos/' + repo + '/issues/comments/' + commentId,
    user: { login },
    author_association: authorAssociation,
  };
}

const CLOSE_BODY = '## Acceptance criteria\n- [ ] AC1: fixed\n- [ ] AC2: covered by a test\n';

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
      body: '## What to confirm\nSuccess criteria for #7: odds page loads correctly\n\n## Check when\n2026-10-01\n\n## How to check\nOpen https://example.com/deployed-page and record pass, fail or inconclusive.\n',
    },
  });
  assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--deferred-to', '99', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
});

test('close --done: a failed-sounding observation warns but does not block closure', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [{ body: 'Log · verified: AC1 ✔ regression failed https://x/1\nAC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z' }],
  });
  assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(stdout.text(), /Warning: evidence wording reads as unfinished.*AC1 ✔ regression failed/);
  assert.doesNotMatch(stdout.text(), /AC2 ✔/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 1);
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

function verifyCloseDeps() {
  return makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/99`, okJson({
        state: 'open', title: 'Verify: post-deploy check', labels: [], body: '## What to confirm\nSuccess criteria for #7\n## Check when\n2026-10-01\n## How to check\nRecord pass, fail or inconclusive.\n', events_url: `https://api.github.com/repos/${REPO}/issues/99/timeline`,
      })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, okJson({ state: 'open', title: 'duplicate candidate', labels: [], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/7/timeline` })],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([])],
      [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://x/c\n', stderr: '' }],
      [(a) => isCmd(a, 'issue', 'close'), { status: 0, stdout: '', stderr: '' }],
      zeroBacklog,
    ]),
  });
}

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

function parentLinkedVerifyDeps({ pr = { merged_at: '2026-10-22T10:00:00Z', title: 'Harden the pass wording check', body: 'Refs #7' } } = {}) {
  return makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/99`, okJson({
        number: 99, state: 'open', title: 'Verify: post-deploy check', labels: [], body: '## What to confirm\nSuccess criteria for #7\n## Check when\n2026-10-01\n## How to check\nRecord pass, fail or inconclusive.\n',
        html_url: `https://github.com/${REPO}/issues/99`, events_url: `https://api.github.com/repos/${REPO}/issues/99/timeline`,
        parent_issue_url: `https://api.github.com/repos/${REPO}/issues/7`,
      })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, okJson({ number: 7, state: 'open', title: 'Parent work', labels: [], body: '', html_url: `https://github.com/${REPO}/issues/7`, events_url: `https://api.github.com/repos/${REPO}/issues/7/timeline` })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/pulls/57`, okJson({ number: 57, html_url: `https://github.com/${REPO}/pull/57`, ...pr })],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([])],
      [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://x/c\n', stderr: '' }],
      [(a) => isCmd(a, 'issue', 'close'), { status: 0, stdout: '', stderr: '' }],
      zeroBacklog,
    ]),
  });
}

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

test('close --done: a Verify issue can close with an explicit observation and pointer', async () => {
  const { deps } = verifyCloseDeps();
  const code = await run(['close', '99', '--done', 'pass: scenario passed https://x/check', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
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
      body: '## What to confirm\nSuccess criteria for #7: odds page loads correctly\n\n## Check when\n2026-10-01\n\n## How to check\nOpen https://example.com/deployed-page and record pass, fail or inconclusive.\n',
    },
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--deferred-to', '99', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.doesNotMatch(stdout.text(), /Success criteria not addressed/);
});

// A well-formed --dry-run must print the plan and make no write call, for every close mode and for log.
const WRITE_CALL = (a) => isCmd(a, 'issue', 'comment') || isCmd(a, 'issue', 'close') || isCmd(a, 'issue', 'edit');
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

// =============================================================================
// link
// =============================================================================

test('link: adds --parent and --blocked-by to an existing issue', async () => {
  const { deps } = makeDeps({
    gh: routerGh([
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

// =============================================================================
// report
// =============================================================================

function reportDeps({ open = [], closed = [], settingsJson, legacyFile } = {}) {
  const { deps, repoDir, stdout, stderr } = makeDeps({ git: claimGitMock() });
  const issueDefaults = (item, isClosed = false) => ({
    state: isClosed ? 'closed' : 'open',
    body: '',
    labels: [],
    created_at: '2026-09-01T00:00:00Z',
    updated_at: '2026-09-01T00:00:00Z',
    html_url: `https://github.com/${REPO}/issues/${item.number}`,
    url: `https://api.github.com/repos/${REPO}/issues/${item.number}`,
    ...(isClosed ? {
      state_reason: 'completed',
      closed_at: '2026-09-24T00:00:00Z',
      events_url: `https://api.github.com/repos/${REPO}/issues/${item.number}/timeline`,
      timeline_url: `https://api.github.com/repos/${REPO}/issues/${item.number}/timeline`,
    } : {}),
    ...item,
  });
  open = open.map((item) => issueDefaults(item));
  closed = closed.map((item) => issueDefaults(item, true));
  if (settingsJson) {
    fs.mkdirSync(join(repoDir, '.github'), { recursive: true });
    fs.writeFileSync(join(repoDir, '.github', 'track-work.json'), JSON.stringify(settingsJson));
  }
  if (legacyFile) fs.writeFileSync(join(repoDir, legacyFile), 'legacy\n');
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), rawSearch([{ incomplete_results: false, total_count: open.length, items: open }])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), rawSearch([{ incomplete_results: false, total_count: closed.length, items: closed }])],
    [(a) => isCmd(a, 'api') && a[1].includes('/commits?'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    emptyComments,
  ]);
  return { deps, repoDir, stdout, stderr, calls: deps.gh.calls };
}

function rawSearch(pages) {
  return rawJsonDocuments(pages);
}

// Raw response helper for malformed or hand-authored GitHub search fixtures.
function searchEnvelope(pages) {
  return rawSearch(pages);
}

function completeSearchIssue(item, closed = false) {
  return {
    state: closed ? 'closed' : 'open',
    body: '',
    labels: [],
    created_at: '2026-09-01T00:00:00Z',
    updated_at: '2026-09-01T00:00:00Z',
    html_url: `https://github.com/${REPO}/issues/${item.number}`,
    url: `https://api.github.com/repos/${REPO}/issues/${item.number}`,
    ...(closed ? {
      state_reason: 'completed',
      closed_at: '2026-09-24T00:00:00Z',
      timeline_url: `https://api.github.com/repos/${REPO}/issues/${item.number}/timeline`,
    } : {}),
    ...item,
  };
}

// Explicitly build the GitHub search envelope used by a complete report fixture. The router and
// this helper never repair issue items; malformed-envelope tests use searchEnvelope directly.
function validSearchEnvelope(itemsOrPages) {
  const pages = itemsOrPages.length > 0 && itemsOrPages.every(Array.isArray)
    ? itemsOrPages
    : [itemsOrPages];
  const totalCount = pages.reduce((total, items) => total + items.length, 0);
  return rawSearch(pages.map((items) => ({
    incomplete_results: false,
    total_count: totalCount,
    items,
  })));
}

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

// Closed population fixture for the closed-as-done audit. not_planned rows are valid closures
// that the completed-work filter drops, so they add no per-issue evidence calls.
function closedOnDay(number, day) {
  return {
    number,
    title: `closed ${number}`,
    state: 'closed',
    body: '',
    labels: [],
    html_url: `https://github.com/${REPO}/issues/${number}`,
    url: `https://api.github.com/repos/${REPO}/issues/${number}`,
    created_at: '2026-09-01T00:00:00Z',
    updated_at: `${day}T01:00:00Z`,
    state_reason: 'not_planned',
    closed_at: `${day}T01:00:00Z`,
    events_url: `https://api.github.com/repos/${REPO}/issues/${number}/timeline`,
    timeline_url: `https://api.github.com/repos/${REPO}/issues/${number}/timeline`,
  };
}

// Answers closed searches from a fixed population like GitHub: over 1000 matches returns
// total_count with no items, so only the day-window split can read the population completely.
function closedPopulationRoute(population) {
  return [(a) => isCmd(a, 'api') && a[1].includes('state%3Aclosed'), (args) => {
    const query = new URLSearchParams(args[1].split('?')[1]).get('q');
    const range = query.match(/closed:(?:>=)?(\d{4}-\d{2}-\d{2})(?:\.\.(\d{4}-\d{2}-\d{2}))?/);
    const from = range[1];
    const to = range[2] || '9999-12-31';
    const matches = population.filter((item) => item.closed_at.slice(0, 10) >= from && item.closed_at.slice(0, 10) <= to);
    return rawSearch([{ incomplete_results: false, total_count: matches.length, items: matches.length > 1000 ? [] : matches }]);
  }];
}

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

test('new and close report the same backlog count as report (excluding automation-prefixed titles)', async () => {
  const openList = [
    completeSearchIssue({ number: 1, title: 'real work', body: '', labels: [], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z' }),
    completeSearchIssue({ number: 2, title: '[bot-alert] noise', body: '', labels: [], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z' }),
  ];
 const { deps, repoDir, stdout } = makeDeps({
   git: claimGitMock(),
   gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/9`, okJson({ state: 'open', title: 'work', labels: [], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/9/timeline` })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/1`, okJson({ state: 'open', title: 'canonical issue', labels: [], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/1/timeline` })],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope(openList)],
      [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://x/duplicate\n', stderr: '' }],
      [(a) => isCmd(a, 'issue', 'close'), { status: 0, stdout: '', stderr: '' }],
    ]),
  });
  fs.mkdirSync(join(repoDir, '.github'), { recursive: true });
  fs.writeFileSync(join(repoDir, '.github', 'track-work.json'), JSON.stringify({ automationTitlePrefixes: ['[bot-alert]'] }));
  const code = await run(['close', '9', '--duplicate-of', '1', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /Backlog: 1 open/);
});

test('new and close succeed with a warning when the post-mutation backlog recount is partial', async () => {
  const invalidIssue = completeSearchIssue({ number: 1, title: 'partial' });
  delete invalidIssue.state;
  const { deps, stdout } = makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/9`, okJson({ state: 'open', title: 'work', labels: [], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/9/timeline` })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/1`, okJson({ state: 'open', title: 'canonical issue', labels: [], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/1/timeline` })],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([])],
      [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://x/duplicate\n', stderr: '' }],
      [(a) => isCmd(a, 'issue', 'close'), { status: 0, stdout: '', stderr: '' }],
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), searchEnvelope([{ incomplete_results: false, total_count: 1, items: [invalidIssue] }])],
    ]),
  });
  const code = await run(['close', '9', '--duplicate-of', '1', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /Warning: backlog count unavailable; the mutation succeeded, do not retry it/);
  assert.match(stdout.text(), /open backlog: malformed issue-only item/);
  assert.doesNotMatch(stdout.text(), /index \d+/);
  assert.doesNotMatch(stdout.text(), /Backlog: \d+ open/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 1);
});

test('post-mutation recount diagnostics do not echo malformed response bodies', async () => {
  const privateResponse = 'PRIVATE-GH-DETAIL';
  const closeWithSearchResponse = async (searchResponse) => {
    const { deps, stdout } = makeDeps({
      gh: routerGh([
        [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/9`, okJson({ state: 'open', title: 'work', labels: [], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/9/timeline` })],
        [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/1`, okJson({ state: 'open', title: 'canonical issue', labels: [], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/1/timeline` })],
        [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
        [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([])],
        [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://x/duplicate\n', stderr: '' }],
        [(a) => isCmd(a, 'issue', 'close'), { status: 0, stdout: '', stderr: '' }],
        [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), searchResponse],
      ]),
    });
    const code = await run(['close', '9', '--duplicate-of', '1', '--repo', REPO], deps);
    assert.equal(code, EXIT_CODES.OK);
    assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 1);
    return stdout.text();
  };

  const malformedOutput = await closeWithSearchResponse({ status: 0, stdout: privateResponse, stderr: '' });
  assert.match(malformedOutput, /Backlog recount refusal: open backlog: malformed JSON response/);
  assert.doesNotMatch(malformedOutput, /PRIVATE-GH-DETAIL/);

  const truncatedOutput = await closeWithSearchResponse(searchEnvelope([{
    incomplete_results: false,
    total_count: 2,
    items: [completeSearchIssue({ number: 1, title: 'valid issue' })],
  }]));
  assert.match(truncatedOutput, /Backlog recount refusal: open backlog: truncated search results/);
  assert.doesNotMatch(truncatedOutput, /1 of 2 items|Backlog: \d+ open/);
});

// openIssueBudgetCounts: the budget counts only the listed lanes (Alerts > Waiting > Decisions > Now).
const LANE_ISSUES = [
  { number: 1, title: 'plain work' },
  { number: 2, title: 'more work', labels: [{ name: 'type:change' }] },
  { number: 3, title: 'owner call', labels: [{ name: 'needs:owner' }] },
  { number: 4, title: 'Verify: later check' },
  { number: 5, title: 'parked', labels: [{ name: 'waiting' }] },
  { number: 6, title: '[bot-alert] news-refresh' },
  { number: 7, title: 'Backlog health' },
  { number: 8, title: 'owner call on a Verify', labels: [{ name: 'needs:owner' }] },
];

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

test('new/close backlog line uses the same lane count as report', async () => {
  const { deps, stdout } = reportDeps({ open: LANE_ISSUES, settingsJson: { openIssueBudgetCounts: ['decisions'] } });
  const base = deps.gh;
  deps.gh = routerGh([noDuplicates, [() => true, (a, o) => base(a, o)]]);
  const bodyPath = writeFixture(deps.cwd(), 'body.md', GOOD_BUG_BODY);
  assert.equal(await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath, '--dry-run'], deps), EXIT_CODES.OK, stdout.text());
  assert.match(stdout.text(), /Backlog: 2 open · budget 100/);
});

test('settings: an invalid openIssueBudgetCounts is refused rather than silently counting everything', async () => {
  for (const bad of [[], ['nope'], 'now', ['now', 7]]) {
    const { deps, stderr, stdout } = reportDeps({ open: LANE_ISSUES, settingsJson: { openIssueBudgetCounts: bad } });
    assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE, JSON.stringify(bad));
    assert.match(stderr.text() + stdout.text(), /openIssueBudgetCounts must be a non-empty list of lanes/);
  }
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
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([
      { body: 'Log · claimed: someone · repo', created_at: '2026-09-15T00:00:00Z' },
    ])],
  ]);
  const code = await run(['report', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /Claimed but quiet 3\+ days: 1 . #8\(10\.5d\)/);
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

test('report: does not list an open issue whose claim was released by a handoff', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const { deps, stdout } = makeDeps();
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([
      completeSearchIssue({ number: 8, title: 'quiet work', body: '', labels: [], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z' }),
    ])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([])],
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

function report59Candidates({ failure = null, closed = [] } = {}) {
  const candidates = Array.from({ length: 59 }, (_, i) => completeSearchIssue({
    number: i + 1, title: `claimed work ${i + 1}`,
  }));
  const excluded = completeSearchIssue({ number: 60, title: 'unclaimed work' });
  const { deps, stdout } = makeDeps();
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('in%3Acomments'), validSearchEnvelope(candidates)],
    [(a) => isCmd(a, 'api') && a[1].includes('state%3Aopen'), validSearchEnvelope([...candidates, excluded])],
    [(a) => isCmd(a, 'api') && a[1].includes('state%3Aclosed'), validSearchEnvelope(closed)],
    [(a) => isCmd(a, 'api') && a[1].includes('/commits?'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/59/comments` && failure !== null, failure],
    [(a) => isCmd(a, 'api') && /\/issues\/[1-5]?\d\/comments$/.test(a[1]), okJson([
      { body: 'Log · claimed: someone · repo', created_at: '2026-09-15T00:00:00Z' },
    ])],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    emptyComments,
  ]);
  return { deps, stdout };
}

for (const json of [false, true]) {
  test(`report: completes 59 quiet-claim candidates beyond 60 gh invocations (${json ? 'JSON' : 'text'})`, async () => {
    const { deps, stdout } = report59Candidates();
    const code = await run(['report', '--repo', REPO, ...(json ? ['--json'] : [])], deps);
    assert.equal(code, EXIT_CODES.OK);
    assert.equal(deps.gh.calls.length, 62); // Three searches, plus 59 comment reads; a quiet label reads no branch.
    assert.equal(deps.gh.calls.filter((a) => a[1].endsWith('/comments')).length, 59);
    assert.equal(deps.gh.calls.some((a) => a[1].endsWith('/issues/60/comments')), false);
    if (json) {
      const data = JSON.parse(stdout.text());
      assert.deepEqual(data.coverage.quietClaims, { eligible: 59, examined: 59, callsUsed: 60, complete: true });
      assert.deepEqual(data.coverage.closedAsDone, { eligible: 0, examined: 0, callsUsed: 1, complete: true });
      assert.equal(data.claimedButQuiet.length, 59);
      assert.equal(data.repairableFindings.length, 59);
      assert.deepEqual(data.truncatedSections, []);
    } else {
      assert.match(stdout.text(), /Quiet-claims review coverage: 59\/59 examined \(60 gh invocations, complete\)/);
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
    assert.equal(deps.gh.calls.length, 62);
    assert.deepEqual(data.coverage.quietClaims, { eligible: 59, examined: 58, callsUsed: 60, complete: false });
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
  assert.equal(deps.gh.calls.length, 64); // Three searches, 59 comments, one closed comment and timeline.
  assert.deepEqual(data.coverage.closedAsDone, { eligible: 1, examined: 1, callsUsed: 3, complete: true });
  assert.deepEqual(data.coverage.quietClaims, { eligible: 59, examined: 59, callsUsed: 60, complete: true });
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
    let issueReads = 0;
    let closeAttempts = 0;
    const { deps } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === 'repos/' + REPO + '/issues/7', () => okJson({
        state: issueReads++ === 0 ? 'open' : 'closed',
        title: 'Bug: test issue',
        labels: [{ name: 'type:bug' }],
        body: CLOSE_BODY,
        closed_at: '2026-09-25T12:02:00Z',
        events_url: 'https://api.github.com/repos/' + REPO + '/issues/7/timeline',
      })],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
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
    let issueReads = 0;
    const { deps, stdout } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === 'repos/' + REPO + '/issues/7', () => {
        const open = issueReads++ === 0;
        return okJson({
          state: open ? 'open' : 'closed', title: 'Track outcome', labels: [{ name: 'type:' + kind }],
          body: open ? CLOSE_BODY : '## Objective\nThe original acceptance contract was removed.\n',
          closed_at: '2026-09-25T12:02:00Z',
          events_url: 'https://api.github.com/repos/' + REPO + '/issues/7/timeline',
        });
      }],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
      [(a) => isCmd(a, 'issue', 'comment'), (a) => {
        comments.push({ body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:01:00Z' });
        return { status: 0, stdout: 'https://x/closure\n', stderr: '' };
      }],
      [(a) => isCmd(a, 'issue', 'close'), { status: 1, stdout: '', stderr: 'connection reset' }],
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
  let closeAttempts = 0;
  const { deps } = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, okJson({
      state: 'open', title: 'Bug: test issue', labels: [{ name: 'type:bug' }], body: CLOSE_BODY,
      events_url: `https://api.github.com/repos/${REPO}/issues/7/timeline`,
    })],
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

test('runProcess captures large stdout without pipe-buffer false failure', () => {
  const result = runProcess(process.execPath, ['-e', "process.stdout.write('x'.repeat(2 * 1024 * 1024))"]);
  assert.equal(result.status, 0);
  assert.equal(result.stdout.length, 2 * 1024 * 1024);
  assert.equal(result.error, null);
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
  const childComment = { body: 'Done: pass: production check passed https://example.com/proof\nEvidence: canonical live check https://example.com/proof\nClosure key: 50a16cbb6a4359cc', created_at: '2026-09-30T12:00:00Z', html_url: `https://github.com/${REPO}/issues/99#issuecomment-3` };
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
    [(a) => isCmd(a, 'api') && a[1] === `https://api.github.com/repos/${REPO}/issues/99/timeline`, okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/99/comments`, () => okJson([childComment])],
  ]);
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.OK);
  childComment.html_url = 'https://github.com/other/widgets/issues/99#issuecomment-3';
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
  childComment.html_url = `https://github.com/${REPO}/issues/99#issuecomment-3`;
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
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue({ ...parent, state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/7/timeline` }, true)])],
    [(a) => isCmd(a, 'api') && a[1] === `https://api.github.com/repos/${REPO}/issues/7/timeline`, okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7/comments`, okJson([
      { body: 'Done: shipped\nEvidence: none recorded\nClosure key: caab6fd6285cbfba\nVerification deferred to #99', created_at: '2026-09-23T12:00:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-2` },
    ])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/99`, okJson(verify)],
  ]);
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

// =============================================================================
// setup
// =============================================================================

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

function require_all_labels() {
  return [
    { name: 'type:bug' }, { name: 'type:change' }, { name: 'type:task' }, { name: 'type:epic' },
    { name: 'priority:P0' }, { name: 'priority:P1' }, { name: 'needs:owner' },
  ];
}

// =============================================================================
// help
// =============================================================================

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

test('--help anywhere in argv prints help instead of running the command', async () => {
  const { deps, stdout } = makeDeps({ gh: routerGh([]) });
  const code = await run(['new', 'bug', 'title', '--help'], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /Commands:/);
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
  const selected = resolveGhBin({ FIGHTCARD_GH: wrapper }, () => true);
  assert.equal(selected, wrapper);
  const missing = resolveGhBin({ FIGHTCARD_GH: '/no/such/track-work-gh' }, () => true);
  assert.equal(runProcess(missing, ['--version']).error.code, 'ENOENT');
  assert.equal(resolveGhBin({}, () => true), '/Library/Application Support/FightCard/bin/gh');
  assert.equal(resolveGhBin({ FIGHTCARD_GH: '' }, () => false), 'gh');
  // The generic variable wins over the legacy alias, and needs no FightCard path.
  assert.equal(resolveGhBin({ TRACK_WORK_GH: '/wrap/gh', FIGHTCARD_GH: '/old/gh' }, () => true), '/wrap/gh');
  assert.equal(resolveGhBin({ TRACK_WORK_GH: '/wrap/gh' }, () => false), '/wrap/gh');
});

// =============================================================================
// internal errors
// =============================================================================

test('an unexpected internal error exits 5, not 1', async () => {
  const { deps, stderr } = makeDeps({ gh: routerGh([]) });
  deps.cwd = () => { throw new Error('boom'); };
  const code = await run(['setup', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INTERNAL_ERROR);
  const text = stderr.text();
  assert.match(text, /internal error/);
  assert.match(text, MSG_SHAPE);
});

// =============================================================================
// parseArgv value-flag validation (BLOCKER item 1)
// =============================================================================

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

for (const { name, argv } of malformedFlagCases) {
  test(`parseArgv: ${name} is a usage error and makes no gh call at all`, async () => {
    const { deps } = makeDeps();
    deps.gh = () => { throw new Error('gh must not be called when the command line itself is malformed'); };
    const code = await run(argv, deps);
    assert.equal(code, EXIT_CODES.USAGE_ERROR);
  });
}

// =============================================================================
// usage errors
// =============================================================================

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

for (const { name, argv } of usageCases) {
  test(`usage error: ${name} exits 2 with the standard message shape`, async () => {
    const { deps, stderr } = makeDeps({ gh: routerGh([]) });
    const code = await run(argv, deps);
    assert.equal(code, EXIT_CODES.USAGE_ERROR);
    assert.match(stderr.text(), MSG_SHAPE);
  });
}

// Issue18: exact canonical evidence text (5961242537); only repository identity is
// adapted at replay time. The rejected full Verify draft was not found in the
// available temp archives; its instruction/outcome witnesses below are synthetic.
const ISSUE18_EVIDENCE = `Log · verified: AC1 ✔ Bounded presentation admission checked against delivered classifier and negative/mixed contract cases: NONE retains selected local/canonical proof without mandatory Preview/backend/Actions/screenshot/person wait; no-CI until billing plus explicit human reopening and exceptional full-oracle owner decision preserved. Actual main-policy R6 selected gate completed 43/43; delivered https://github.com/iliaim/fightcardai/pull/10990 .
AC2 ✔ Runtime/mixed/trust-boundary and actual generated-producer-output admission checked; exact intake validation identity plus local POST behavior, real declared Keychain consumer/value-free capability implementation and autonomous safe provisioning/reuse/incident-repair mechanisms inspected. Actual standard db5 consumer run f736870b passed eight services; separate canonical proof6aeb4f binds21f8/afc3974c and18browserGET. Native earlier genuine rotation exec-49b6eeee/turn01a0f929 exit0 stored-and-roundtrip-verified and active token, while source-bound lifecycle tests cover native crash/lock/delayed-provider/secret containment. Successful historical boolean diagnostic a705f5 proves supported metadata/GET capability, not masked deployed config or hosted completion. No claim that bespoke earlier rotation executed later native command, no independent old-secret rejection probe, live POST, cookie export, universal historical non-disclosure or manufactured new incident. Actual failures retained and Preview-pin repair separately verified. Delivered https://github.com/iliaim/fightcardai/pull/10990 and https://github.com/iliaim/fightcardai/pull/11012 .
AC3 ✔ Renderer/test/cache path alone and rebase wording no longer force high-blast-radius review; effectful binding/template/native-loader/mixed cases and actual semantic conflicts retain review. Immutable21f8 classifier plus actual selected43/23 gate logs checked; delivered https://github.com/iliaim/fightcardai/pull/10990 .
AC4 ✔ Exact unchanged candidate/relevant-input handoff admission checked; changed candidate, policy or input refuses reused cold evidence. Cold-review-evidence negative/positive contract tests exercised in passed43-command gate; delivered https://github.com/iliaim/fightcardai/pull/10990 .
AC5 ✔ Sole authorized owner/no coordinator ACK and bounded reversible PR-only/plan-free path checked, with material policy/tooling tracked; guidance contract tests passed and owners delivered canonical f1b7/5b0886 and21f8/afc3974c independently. Delivered https://github.com/iliaim/fightcardai/pull/10990 and https://github.com/iliaim/fightcardai/pull/11012 .
AC6 ✔ Final-content cache identity tests checked stable unchanged bytes, generated-index/CSS invalidation and no HTML-only churn or literal token edits. Actual canonical public/assets verification passed1893 main-policy checks and retained current asset identity; private-data/cache boundaries retained. Delivered https://github.com/iliaim/fightcardai/pull/10990 .
AC7 ✔ Exact validated contained candidate reuse checked without rebuild; source/environment/output/scope/expiry/failure/symlink mismatches refuse. Selected candidate-output receipt suite passed in normal gate; delivered https://github.com/iliaim/fightcardai/pull/10990 .
AC8 ✔ Fresh read-only agreement audit checked owning ADRs/skills/AGENTS/runbook/executable/eval correspondence; ROOT matched current immutable four source fingerprints and current answer/grade hashes. All13 current declared cases pass with honest retained solver/separate grader histories; source reviews and normal43/23 gates plus exact FULL8/separate canonical25/18GET receipts verified. No concrete guidance contradiction found. PR11000 internal cleanup14checks passed; delivered https://github.com/iliaim/fightcardai/pull/10990 , https://github.com/iliaim/fightcardai/pull/11000 and https://github.com/iliaim/fightcardai/pull/11012 .`;
const ISSUE18_PR_CLAUSE = 'This PR does not close the all-eight issue. Verify #99 retains the five future eligible UI delivery samples; the existing original-decision investigation remains separately owned in #7.';
const ISSUE18_VERIFY = `## What to confirm
AC1 and AC2 for #7. Close only after five samples have canonical live proof.

## Check when
After the fifth eligible delivery, or leave open with fewer samples.

## How to check
Open https://example.com/delivery and compare five timestamped samples. Pass requires five samples at or below 15 minutes; the check fails if a sample exceeds 15 minutes; missing timestamps or fewer samples is inconclusive.
`;

function issue18NoWrites(gh) {
  assert.ok(gh.calls.every((args) => args[0] === 'api' && !args.includes('-X')),
    'fixture replay must make only fake GitHub reads');
}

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
    ["AC7 ✔ Validated contained candidate reuse passed; source/environment/output/scope/expiry/failure-state/symlink mismatch refusals passed the selected receipt suite. https://github.com/iliaim/fightcardai/pull/10990".replace(/AC7 ✔/, 'AC1 ✔').replaceAll('iliaim/fightcardai', REPO), true],
    // Exact AC7 recovery witness: issuecomment-5961333211.
    ["AC7 ✔ Exact validated contained candidate reuse passed; invalid source/environment/output/scope/expiry/state/symlink refusal fixtures passed the selected receipt suite. https://github.com/iliaim/fightcardai/pull/10990".replace(/AC7 ✔/, 'AC1 ✔').replaceAll('iliaim/fightcardai', REPO), true],
    ...exactLines.map((line) => [line.replace(/AC\d+ ✔/, 'AC1 ✔').replaceAll('iliaim/fightcardai', REPO), true]),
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
    const verify = { number: 99, state: 'open', title: 'Verify: latency samples', labels: [], body, parent: { number: 7, html_url: `https://github.com/${REPO}/issues/7` } };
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
  // Simulated state transition; no live operation on already-closed FightCard10837.
  const body = `## Acceptance criteria\n${Array.from({ length: 8 }, (_, i) => `- [ ] AC${i + 1}: observed criterion`).join('\n')}\n`;
  const comments = [{ body: ISSUE18_EVIDENCE.replaceAll('iliaim/fightcardai', REPO), created_at: '2026-09-23T10:00:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-1` }];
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

// Issue22: exact FightCard11065 original/recovery proof; only repository identity
// is adapted by the fake-GitHub replay. No live issue is reclosed.
const ISSUE22_ORIGINAL = `Log · verified: AC1 ✔ Missing-original-checkout recovery passed fresh case34 evaluation: independently obtained exact-source verification-only copy is admitted without original owner/folder or another push; baseline failed and candidate passed. Fresh cold reviewer checked the actual answers/logs; merged guidance at 0529f4dc671c7a9b9cbf9adfa222192cf7f476c0: https://github.com/iliaim/fightcardai/pull/11076
AC2 ✔ Wrong-head, dirty-source, unresolved-base and missing-authority refusals were independently checked by the cold reviewer against the existing wrapper and new procedure; foreign adoption, source/delivery writes and credential mutation remain forbidden. Reviewed candidate dd08e42c2b6866447ae5043d31f43bcf075bd971 merged byte-identically on the five changed paths: https://github.com/iliaim/fightcardai/pull/11076
AC3 ✔ Eight-service-pass with required browser gap remains incomplete in case34 and refreshed runtime cases; canonical acceptance remains open for reader/runtime changes. The procedure selects valid exact-report reuse before repetition, and no service checks were repeated merely for handoff access. All eight current cases independently passed: https://github.com/iliaim/fightcardai/pull/11076
AC4 ✔ Other-host private-path locator versus inspectable nonsecret proof was independently checked in final cold review; the Pages owner now retains full source/base/preview/result bindings through existing authorized handoff without ACK gate. Full final review and retained correction were inspected and its exact-candidate receipt validated; all21 selected protected-push checks passed: https://github.com/iliaim/fightcardai/pull/11076`;
const ISSUE22_RECOVERY = `Log · verified: AC1 ✔ Independent-source recovery passed fresh behavioral evaluation and cold review; original-candidate full-SHA verification copy permission was checked in merged0529f4dc671c7a9b9cbf9adfa222192cf7f476c0. Detailed scenarios and retained baseline/candidate observations are recorded in the prior verified comment. https://github.com/iliaim/fightcardai/pull/11076
AC2 ✔ Exact-source cleanliness/base/authority refusal preservation checked by fresh independent cold review; source-writer ownership and credential boundaries remained intact in the byte-identical merged five-path candidate. https://github.com/iliaim/fightcardai/pull/11076
AC3 ✔ Service-plus-browser-gap behavior passed fresh case34 and retained runtime cases; selected browser and canonical acceptance obligations were preserved, and exact-report reuse preference was checked. https://github.com/iliaim/fightcardai/pull/11076
AC4 ✔ Private-locator and readable-proof distinction checked by fresh cold review; existing authorized handoff retained full candidate/base/preview/result bindings and direct continuation. All21 selected checks passed. https://github.com/iliaim/fightcardai/pull/11076`;


test('issue22 proof: adverse-sounding recovery/refusal and paired baseline observations warn but still close', async (t) => {
  const cases = [
    ...[ISSUE22_ORIGINAL, ISSUE22_RECOVERY].flatMap((body) => body.split('\n').map((line) => line.replace(/^Log · verified: /, '').replace(/AC\d+ ✔/, 'AC1 ✔').replaceAll('iliaim/fightcardai', REPO)).flatMap((line) => [[line, true], [`${line}; required acceptance proof missing.`, false]])),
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
    assert.equal(await run(['close', '7', '--done', 'shipped', '--dry-run', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
    assert.equal(/evidence wording reads as unfinished/.test(stdout.text()), !clean, stdout.text());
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
    const comments = [{ body: proof.replaceAll('iliaim/fightcardai', REPO), created_at: '2026-09-23T10:00:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-1` }];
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

// Quiet-claim-only report fixtures deliberately enter through the separate async read seam. They
// keep real issue/comment identity fields so the tests exercise the production trust boundary.
function quietClaimComment(number, id, body, createdAt = '2026-09-15T00:00:00Z', repo = REPO) {
  return {
    id,
    body,
    created_at: createdAt,
    html_url: `https://github.com/${repo}/issues/${number}#issuecomment-${id}`,
    issue_url: `https://api.github.com/repos/${repo}/issues/${number}`,
    url: `https://api.github.com/repos/${repo}/issues/comments/${id}`,
  };
}

function quietClaimIssue(number) {
  return completeSearchIssue({ number, title: `quiet ${number}`, labels: [], body: '' });
}

function claimsOnlyDeps({ issues = [], searchResult, comments = new Map(), repoResult } = {}) {
  const { deps, stdout, stderr } = makeDeps();
  const calls = [];
  deps.gh = () => { throw new Error('synchronous gh must not be used by claims-only report'); };
  deps.ghAsync = (args) => {
    calls.push([...args]);
    if (args.includes('--slurp')) return { status: 2, stdout: '', stderr: 'unknown flag: --slurp' };
    if (args[0] === 'repo' && args[1] === 'view') {
      return repoResult === undefined ? { status: 0, stdout: `${REPO}\n`, stderr: '' } : repoResult;
    }
    if (args[0] === 'api' && String(args[1]).startsWith('search/issues?q=')) {
      return searchResult === undefined ? validSearchEnvelope(issues) : searchResult;
    }
    if (args[0] === 'api' && String(args[1]).includes('/commits?')) return okJson([]);
    const match = String(args[1] || '').match(/\/issues\/(\d+)\/comments$/);
    if (match) {
      const response = comments.get(Number(match[1]));
      return typeof response === 'function' ? response(args) : response;
    }
    throw new Error('unplanned async GitHub route');
  };
  return { deps, stdout, stderr, calls };
}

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
  assert.deepEqual(data.coverage.quietClaims, { eligible: 7, examined: 7, callsUsed: 8, complete: true });
  assert.equal(calls.filter((args) => args[0] === 'api' && /\/issues\/\d+\/comments$/.test(args[1])).length, 7);
  assert.equal(peak > 1, true);
  assert.equal(peak <= 4, true);
  assert.equal(data.claimedButQuiet.length, 7);
  assert.equal(data.repairableFindings.length, 7);
  assert.equal('backlog' in data, false);
  for (const args of calls.filter((item) => item[0] === 'api' && /\/issues\/\d+\/comments$/.test(item[1]))) {
    assert.deepEqual(args, ['api', `repos/${REPO}/issues/${Number(args[1].match(/issues\/(\d+)/)[1])}/comments`, '--paginate']);
  }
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
  assert.deepEqual(data.coverage.quietClaims, { eligible: 3, examined: 2, callsUsed: 4, complete: false });
  assert.deepEqual(data.failedCandidates, [{ number: 1, code: 'request-failed' }]);
  assert.deepEqual(data.claimedButQuiet, []);
  assert.deepEqual(data.repairableFindings, []);
  assert.equal(calls.filter((args) => /\/issues\/\d+\/comments$/.test(args[1] || '')).length, 3);
  assert.doesNotMatch(stdout.text() + stderr.text(), /PRIVATE-COMMENT-DETAIL/);
});

test('report --claims-only: comment pages validate target identity and fail closed', async (t) => {
  const issue = quietClaimIssue(18);
  const wrong = quietClaimComment(19, 119, 'Log · claimed: wrong · checkout');
  const malformed = { ...quietClaimComment(18, 118, 'Log · claimed: malformed · checkout'), created_at: 'not-a-date' };
  for (const [name, response, expectedCode] of [
    ['wrong issue', okJson([wrong]), 'identity-mismatch'],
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

test('claims-only async process runner isolates files and strictly cleans up', async (t) => {
  const { runProcessAsync } = await import('./issue.mjs');
  assert.equal(typeof runProcessAsync, 'function');
  const root = fs.mkdtempSync(join(os.tmpdir(), 'claims-process-test-'));
  const directories = [];
  const chmodModes = [];
  const openModes = [];
  const isolatedFs = new Proxy(fs, {
    get(target, key) {
      if (key === 'mkdtempSync') return (prefix) => {
        const value = fs.mkdtempSync(prefix);
        directories.push(value);
        return value;
      };
      if (key === 'chmodSync') return (path, mode) => { chmodModes.push(mode); return fs.chmodSync(path, mode); };
      if (key === 'openSync') return (path, flags, mode) => { openModes.push(mode); return fs.openSync(path, flags, mode); };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  try {
    const result = await runProcessAsync(process.execPath, ['-e', 'process.stdout.write("safe-out"); process.stderr.write("private-detail");'], {}, {
      fs: isolatedFs,
      tmpdir: () => root,
    });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, 'safe-out');
    assert.equal(result.stderr, 'private-detail');
    assert.deepEqual(chmodModes, [0o700]);
    assert.deepEqual(openModes, [0o600, 0o600]);
    assert.equal(fs.existsSync(directories[0]), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('claims-only async process runner fails closed on read, spawn and cleanup errors', async (t) => {
  const { runProcessAsync } = await import('./issue.mjs');
  assert.equal(typeof runProcessAsync, 'function');
  const root = fs.mkdtempSync(join(os.tmpdir(), 'claims-process-failure-test-'));
  const directories = [];
  const instrument = (overrides = {}) => new Proxy(fs, {
    get(target, key) {
      if (Object.prototype.hasOwnProperty.call(overrides, key)) return overrides[key];
      if (key === 'mkdtempSync') return (prefix) => {
        const value = fs.mkdtempSync(prefix);
        directories.push(value);
        return value;
      };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  try {
    await t.test('read failure still removes private scratch', async () => {
      let reads = 0;
      const result = await runProcessAsync(process.execPath, ['-e', 'process.stdout.write("x")'], {}, {
        fs: instrument({ readFileSync: () => { reads++; throw new Error('PRIVATE-READ-DETAIL'); } }),
        tmpdir: () => root,
      });
      assert.equal(result.error?.code, 'capture-failed');
      assert.equal(reads, 1);
      assert.equal(fs.existsSync(directories.at(-1)), false);
    });
    await t.test('spawn failure still removes private scratch', async () => {
      const result = await runProcessAsync('/no/such/claims-only-executable', [], {}, {
        fs: instrument(),
        tmpdir: () => root,
      });
      assert.equal(result.error?.code, 'spawn-failed');
      assert.equal(fs.existsSync(directories.at(-1)), false);
    });
    await t.test('cleanup failure is an explicit safe refusal', async () => {
      const result = await runProcessAsync(process.execPath, ['-e', 'process.stdout.write("x")'], {}, {
        fs: instrument({ rmSync: () => { throw new Error('PRIVATE-CLEANUP-DETAIL'); } }),
        tmpdir: () => root,
      });
      assert.equal(result.error?.code, 'cleanup-failed');
      assert.equal(fs.existsSync(directories.at(-1)), true);
      fs.rmSync(directories.at(-1), { recursive: true, force: true });
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('log: supports reading comment text from --text-file', async () => {
  const { deps, repoDir } = makeDeps();
  const textFilePath = join(repoDir, 'comment.md');
  fs.writeFileSync(textFilePath, 'Read from file with `backticks` and details');
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/42/comments`, okJson([])],
    [(a) => isCmd(a, 'issue') && a[1] === 'comment' && a[2] === '42', okJson({ id: 101 })],
  ]);
  const code = await run(['log', '42', 'finding', '--text-file', textFilePath, '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.ok(deps.gh.calls.some((args) => args.includes('--body') && args.some((a) => String(a).includes('Read from file with `backticks` and details'))));
});

test('log: supports reading comment text from stdin via --text-file -', async () => {
  const { deps } = makeDeps();
  deps.readStdin = () => 'Read from stdin with `backticks`';
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/42/comments`, okJson([])],
    [(a) => isCmd(a, 'issue') && a[1] === 'comment' && a[2] === '42', okJson({ id: 102 })],
  ]);
  const code = await run(['log', '42', 'finding', '--text-file', '-', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.ok(deps.gh.calls.some((args) => args.includes('--body') && args.some((a) => String(a).includes('Read from stdin with `backticks`'))));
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

test('new: advisory lint warns on > 4 ACs and unquantified every/all', async () => {
  const { deps, stdout, repoDir } = makeDeps();
  const bodyFile = join(repoDir, 'five-acs.md');
  fs.writeFileSync(bodyFile, [
    '## Motivation\nBig task',
    '## Acceptance criteria',
    '- [ ] AC1: first',
    '- [ ] AC2: second',
    '- [ ] AC3: third',
    '- [ ] AC4: fourth',
    '- [ ] AC5: every worker does something',
    '## Verification\nrun `npm test` with evidence passes\n',
  ].join('\n'));
  deps.gh = routerGh([
    noDuplicates,
    zeroBacklog,
  ]);
  const code = await run(['new', 'task', 'big task', '--body-file', bodyFile, '--dry-run', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /5 acceptance criteria \(> 4\)/);
  assert.match(stdout.text(), /acceptance criteria mentions "every worker" without a stated count\/denominator/);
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

// --- answer ---

function answerDeps({ title = 'Decide: choose a path', body = '## Decision\nPick one.\n\nAnswer: <filled when decided>\n', state = 'open' } = {}) {
  const issueUrl = `https://github.com/${REPO}/issues/7`;
  const current = { body, comments: [] };
  const issue = () => okJson({ number: 7, state, title, labels: [{ name: 'needs:owner' }], body: current.body, html_url: issueUrl, url: `https://api.github.com/repos/${REPO}/issues/7`, events_url: `https://api.github.com/repos/${REPO}/issues/7/events`, timeline_url: `https://api.github.com/repos/${REPO}/issues/7/timeline` });
  return makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, () => issue()],
      [(a) => isCmd(a, 'api') && a[1].includes('/issues/7/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(current.comments)],
      [(a) => isCmd(a, 'issue', 'comment'), (a) => {
        const id = 500 + current.comments.length;
        current.comments.push({ ...ownerDecisionComment(7, id), body: a[a.indexOf('--body') + 1] });
        return { status: 0, stdout: `${issueUrl}#issuecomment-${id}\n`, stderr: '' };
      }],
      [(a) => isCmd(a, 'issue', 'edit'), (a) => {
        current.body = fs.readFileSync(a[a.indexOf('--body-file') + 1], 'utf8');
        return { status: 0, stdout: '', stderr: '' };
      }],
      [(a) => isCmd(a, 'issue', 'close'), { status: 0, stdout: '', stderr: '' }],
      zeroBacklog,
    ]),
  });
}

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

// --- Ported from the global track-work copy (owner tuple, typed PR evidence, evidence diagnostics, URL hardening) ---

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

test('new --dry-run keeps the backlog-line fallback generic when its count fails', async () => {
  const { deps, repoDir, stdout, stderr } = makeDeps({ gh: routerGh([
    noDuplicates,
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'),
      { status: 0, stdout: '{"secret":"SECRET malformed payload', stderr: 'SECRET stderr' }],
  ]) });
  const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
  assert.equal(await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath, '--dry-run'], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /the backlog line could not be computed/);
  assert.doesNotMatch(stdout.text(), /malformed-json|SECRET/);
  assert.doesNotMatch(stderr.text(), /SECRET/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'create')).length, 0);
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

const NATIVE_OWNER = { provider: 'codex', nativeId: 'chat-one', host: 'host-one', cwd: '/repo/widgets', projectId: 'project-one' };
const ownerBody = (owner = NATIVE_OWNER) => `Log · claimed: shared display\nClaim token: original\nClaim owner: ${JSON.stringify({ version: 1, ...owner })}`;
const ownerArgs = (ctx, owner = NATIVE_OWNER) => ['claim', '5', '--repo', REPO, '--as', 'shared display', '--owner-file', writeFixture(ctx.repoDir, 'owner.json', JSON.stringify(owner))];
const postedClaims = (ctx) => ctx.deps.gh.calls.filter((a) => isCmd(a, 'issue', 'comment'));

test('regression #12: structured ownership cannot be adopted by display identity alone', async () => {
  // This runs on the old CLI too, so failure demonstrates the display shortcut, not a new flag.
  const ctx = claimDeps({ comments: [{ body: ownerBody(), created_at: '2026-09-25T11:00:00Z' }] });
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'shared display'], ctx.deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(postedClaims(ctx).length, 0);
});

test('claim owner: writes exact versioned tuple, restart resumes and each distinct field conflicts', async (t) => {
  const ctx = claimDeps();
  const argv = ownerArgs(ctx);
  assert.equal(await run(argv, ctx.deps), EXIT_CODES.OK);
  const body = postedClaims(ctx)[0].at(-1);
  const recordedOwner = JSON.parse(body.split('\n').find((line) => line.startsWith('Claim owner: ')).slice(13));
  assert.deepEqual(recordedOwner, { version: 1, ...NATIVE_OWNER });
  fs.writeFileSync(argv.at(-1), JSON.stringify(recordedOwner));
  assert.equal(await run(argv.map((arg) => arg === 'shared display' ? 'renamed display' : arg), ctx.deps), EXIT_CODES.OK);
  assert.equal(postedClaims(ctx).length, 1);
  for (const [field, different] of Object.entries({ provider: 'claude', nativeId: 'chat-two', host: 'host-two', cwd: '/another/widgets', projectId: 'project-two' })) {
    await t.test(field, async () => {
      const fresh = claimDeps({ comments: [{ body: ownerBody(), created_at: '2026-09-25T11:00:00Z' }] });
      assert.equal(await run(ownerArgs(fresh, { ...NATIVE_OWNER, [field]: different }), fresh.deps), EXIT_CODES.CLAIM_LOST);
      assert.equal(postedClaims(fresh).length, 0);
    });
  }
});

test('claim owner: input rejects missing, malformed, extra and relative fields before any GitHub access', async (t) => {
  for (const value of [null, {}, { ...NATIVE_OWNER, cwd: 'relative' }, { ...NATIVE_OWNER, nativeId: '' }, { ...NATIVE_OWNER, host: 'host\nother' }, { ...NATIVE_OWNER, extra: 'value' }, { ...NATIVE_OWNER, version: 2 }]) {
    await t.test(JSON.stringify(value), async () => {
      const ctx = claimDeps();
      assert.equal(await run(ownerArgs(ctx, value), ctx.deps), EXIT_CODES.USAGE_ERROR);
      assert.equal(ctx.deps.gh.calls.length, 0);
    });
  }
  for (const text of ['{bad', '{"provider":"codex"}']) {
    const ctx = claimDeps();
    const path = writeFixture(ctx.repoDir, 'invalid-owner.json', text);
    assert.equal(await run(['claim', '5', '--repo', REPO, '--owner-file', path], ctx.deps), EXIT_CODES.USAGE_ERROR);
    assert.equal(ctx.deps.gh.calls.length, 0);
  }
});

test('claim owner: legacy adoption needs handoff; fresh malformed and duplicate records refuse', async (t) => {
  for (const body of ['Log · claimed: shared display', ownerBody() + '\nClaim owner: {}', ownerBody().replace(/Claim owner:.*/, 'Claim owner: {bad'), ownerBody() + '\nClaim owner: ' + JSON.stringify({ version: 1, ...NATIVE_OWNER, nativeId: 'other' })]) {
    await t.test(body, async () => {
      const ctx = claimDeps({ comments: [{ body, created_at: '2026-09-25T11:00:00Z' }] });
      assert.equal(await run(ownerArgs(ctx), ctx.deps), EXIT_CODES.CLAIM_LOST);
      assert.equal(postedClaims(ctx).length, 0);
    });
  }
  const ctx = claimDeps({ comments: [
    { body: 'Log · claimed: shared display\nClaim token: legacy-token', created_at: '2026-09-25T10:00:00Z' },
    // The lease rules release a claim only on a handoff carrying its own token and identity.
    { body: 'Log · handoff: ownership reconciled; stopped, next chat; no uncommitted work\nClaim token: legacy-token\nClaim identity: shared display', created_at: '2026-09-25T11:00:00Z' },
  ] });
  assert.equal(await run(ownerArgs(ctx), ctx.deps), EXIT_CODES.OK);
  assert.equal(postedClaims(ctx).length, 1);
});

// A malformed or duplicate owner record never counts as "mine". Age does not free it either (#17685); it moves
// by a handoff under its identity and token, the same route as any other claim.
test('claim owner: a stale malformed or duplicate owner record is never adopted and never taken over by age', async (t) => {
  for (const body of [ownerBody() + '\nClaim owner: {}', ownerBody().replace(/Claim owner:.*/, 'Claim owner: {bad')]) {
    await t.test(body, async () => {
      const ctx = claimDeps({ comments: [{ body, created_at: '2026-09-01T00:00:00Z' }] });
      assert.equal(await run(ownerArgs(ctx), ctx.deps), EXIT_CODES.CLAIM_LOST);
      assert.equal(postedClaims(ctx).length, 0);
    });
  }
  // It still moves by the handoff route: its identity and token release it.
  const ctx = claimDeps({ comments: [
    { body: ownerBody() + '\nClaim owner: {}', created_at: '2026-09-01T00:00:00Z' },
    { body: 'Log · handoff: stopped (session gone): evidence; next: x; uncommitted: none\nClaim token: original\nClaim identity: shared display', created_at: '2026-09-02T00:00:00Z' },
  ] });
  assert.equal(await run(ownerArgs(ctx), ctx.deps), EXIT_CODES.OK);
  assert.equal(postedClaims(ctx).length, 1);
});

test('claim owner: a stale foreign owner is held, and cross-host absolute path and dry-run preserve safeguards', async () => {
  const ctx = claimDeps({ comments: [{ body: ownerBody({ ...NATIVE_OWNER, nativeId: 'old' }), created_at: '2026-09-01T00:00:00Z' }] });
  assert.equal(await run(ownerArgs(ctx, { ...NATIVE_OWNER, cwd: 'C:\\repo\\widgets' }), ctx.deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(postedClaims(ctx).length, 0);
  const windows = claimDeps();
  assert.equal(await run(ownerArgs(windows, { ...NATIVE_OWNER, cwd: 'C:\\repo\\widgets' }), windows.deps), EXIT_CODES.OK);
  assert.match(postedClaims(windows)[0].at(-1), /"cwd":"C:\\\\repo\\\\widgets"/);
  const dry = claimDeps();
  assert.equal(await run([...ownerArgs(dry), '--dry-run'], dry.deps), EXIT_CODES.OK);
  assert.equal(postedClaims(dry).length, 0);
  assert.match(dry.stdout.text(), /Claim owner:/);
});

test('claim owner: confirmation still requires our token and matching tuple', async (t) => {
  for (const mode of ['read-failure', 'different-owner', 'same-owner-other-token', 'malformed-owner']) {
    await t.test(mode, async () => {
      const ctx = claimDeps();
      let reads = 0;
      ctx.deps.gh = routerGh([
        [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({ number: 5, state: 'open', title: 'task', body: '', labels: [] })],
        [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5/dependencies/blocked_by`, okJson([])],
        [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => {
          if (++reads === 1) return okJson([]);
          if (mode === 'read-failure') return { status: 1, stdout: '', stderr: 'network failed' };
          let body = ownerBody(mode === 'different-owner' ? { ...NATIVE_OWNER, nativeId: 'racer' } : NATIVE_OWNER);
          if (mode === 'malformed-owner') body += '\nClaim owner: {}';
          return okJson([{ body, created_at: '2026-09-25T12:00:02Z' }]);
        }],
        [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/5#issuecomment-100', stderr: '' }],
      ]);
      assert.equal(await run(ownerArgs(ctx), ctx.deps), mode === 'read-failure' ? EXIT_CODES.MUTATION_AUDIT_INCOMPLETE : EXIT_CODES.CLAIM_LOST);
      assert.equal(postedClaims(ctx).length, 1);
    });
  }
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

test('regression #27 diagnostics: advisory evidence warnings explain missing signal or matched negative word', async (t) => {
  for (const [text, reason] of [
    ["live https://example.com/event noscript now reads '10 Oct 2026, 20:00 ET'; deployed 1cde5ac", /no recognized observation or result word/],
    ['same-date caption unchanged, test keeps UTC-only text https://example.com/event', /no recognized observation or result word/],
    ['regression failed https://example.com/event', /matched "failed"/],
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

test('claim owner: indented or spaced malformed marker cannot fall back to legacy ownership', async (t) => {
  for (const marker of [' Claim owner: {bad', '\tClaim owner: {bad', 'Claim owner : {bad']) {
    for (const suppliedOwner of [false, true]) {
      await t.test(`${marker}, suppliedOwner=${suppliedOwner}`, async () => {
        const ctx = claimDeps({ comments: [{ body: `Log · claimed: shared display\n${marker}`, created_at: '2026-09-25T11:00:00Z' }] });
        const args = suppliedOwner ? ownerArgs(ctx) : ['claim', '5', '--repo', REPO, '--as', 'shared display'];
        assert.equal(await run(args, ctx.deps), EXIT_CODES.CLAIM_LOST);
        assert.match(ctx.stderr.text(), /already claimed by shared display/);
        assert.equal(postedClaims(ctx).length, 0);
      });
    }
  }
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


test('eligible --owner-file agrees with claim: same tuple is already-owned, a display name alone is not', async () => {
  const claimed = ownerBody();
  const withOwner = async (owner) => {
    const ctx = claimDeps({ comments: [{ body: claimed, created_at: '2026-09-25T11:30:00Z' }] });
    const args = ['eligible', '5', '--json', '--repo', REPO, '--as', 'shared display'];
    if (owner) args.push('--owner-file', writeFixture(ctx.repoDir, 'owner.json', JSON.stringify(owner)));
    const code = await run(args, ctx.deps);
    const result = JSON.parse(ctx.stdout.text());
    assert.equal(code, result.claimable ? EXIT_CODES.OK : EXIT_CODES.CLAIM_LOST);
    return result;
  };
  assert.equal((await withOwner(NATIVE_OWNER)).claimStatus, 'already-owned');
  assert.equal((await withOwner({ ...NATIVE_OWNER, nativeId: 'chat-two' })).claimStatus, 'active-claim');
  assert.equal((await withOwner(null)).claimStatus, 'active-claim');
  const bad = claimDeps();
  const path = writeFixture(bad.repoDir, 'owner.json', '{"provider":"codex"}');
  assert.equal(await run(['eligible', '5', '--json', '--repo', REPO, '--owner-file', path], bad.deps), EXIT_CODES.USAGE_ERROR);
});

// --- claims command and optional claim fields (FightCard #17146 slice 2) ---

const claimsCommentsCalls = (calls) => calls.filter((args) => args[0] === 'api' && /\/issues\/\d+\/comments$/.test(args[1]));

function claimsScenario(entries) {
  const issues = entries.map((entry) => completeSearchIssue({ number: entry.number, title: entry.title, labels: [], body: '' }));
  const comments = new Map(entries.map((entry) => [entry.number, okJson(entry.comments)]));
  return claimsOnlyDeps({ issues, comments });
}

test('claims --json lists every active claim with identity, claimedAt, lastActivityAt, age and state', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const { deps, stdout, calls } = claimsScenario([
    { number: 1, title: 'fresh work', comments: [quietClaimComment(1, 101, `Log · claimed: live-worker\nClaim token: ${token}`, '2026-09-25T11:00:00Z')] },
    { number: 2, title: 'idle work', comments: [quietClaimComment(2, 102, `Log · claimed: idle-worker\nClaim token: ${token}`, '2026-09-25T04:00:00Z')] },
    { number: 3, title: 'stale work', comments: [quietClaimComment(3, 103, `Log · claimed: stale-worker\nClaim token: ${token}\nClaim host: mini`, '2026-09-20T00:00:00Z')] },
    { number: 4, title: 'unclaimed', comments: [] },
  ]);
  assert.equal(await run(['claims', '--json', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.claims.map((claim) => [claim.number, claim.title, claim.identity, claim.state]), [
    [1, 'fresh work', 'live-worker', 'live'],
    [2, 'idle work', 'idle-worker', 'idle'],
    [3, 'stale work', 'stale-worker', 'stale'],
  ]);
  assert.equal(data.claims[0].claimedAt, '2026-09-25T11:00:00.000Z');
  assert.equal(data.claims[0].lastActivityAt, '2026-09-25T11:00:00.000Z');
  assert.equal(data.claims[0].ageHours, 1);
  assert.equal('fields' in data.claims[0], false);
  assert.deepEqual(data.claims[2].fields, { host: 'mini' });
  // one search + exactly one comments call per candidate; no per-issue state or branch calls
  assert.deepEqual(data.coverage, { scope: 'all-open', eligible: 4, examined: 4, callsUsed: 5, complete: true });
  assert.equal(claimsCommentsCalls(calls).length, 4);
  assert.equal(calls.some((args) => String(args[1]).includes('/commits?')), false);
});

test('claims: a released claim is not active, and a claim that was handed off is omitted', async () => {
  const token = '22222222-2222-4222-8222-222222222222';
  const { deps, stdout } = claimsScenario([
    { number: 7, title: 'handed off', comments: [
      quietClaimComment(7, 701, `Log · claimed: w\nClaim token: ${token}`, '2026-09-25T09:00:00Z'),
      quietClaimComment(7, 702, `Log · handoff: done\nClaim token: ${token}\nClaim identity: w`, '2026-09-25T10:00:00Z'),
    ] },
  ]);
  assert.equal(await run(['claims', '--json', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.deepEqual(JSON.parse(stdout.text()).claims, []);
});

test('claims never refuses: stale and quiet claims still exit 0 and the command writes nothing', async () => {
  const { deps, stdout } = claimsScenario([
    { number: 9, title: 'very old', comments: [quietClaimComment(9, 901, 'Log · claimed: old-label\nClaim token: 33333333-3333-4333-8333-333333333333', '2026-08-01T00:00:00Z')] },
  ]);
  const base = deps.ghAsync;
  const writes = [];
  deps.ghAsync = (args) => {
    if (args[0] === 'issue' || args.includes('-X') || args.includes('--method')) writes.push(args);
    return base(args);
  };
  assert.equal(await run(['claims', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(stdout.text(), /#9/);
  assert.match(stdout.text(), /stale/);
  assert.match(stdout.text(), /old-label/);
  assert.equal(writes.length, 0);
});

test('claims: a failed comment read is reported as incomplete coverage, not as no claim', async () => {
  const { deps, stdout } = claimsOnlyDeps({
    issues: [quietClaimIssue(5)],
    comments: new Map([[5, { status: 1, stdout: '', stderr: 'boom' }]]),
  });
  assert.equal(await run(['claims', '--json', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  const data = JSON.parse(stdout.text());
  assert.equal(data.coverage.complete, false);
  assert.equal(data.failedCandidates[0].number, 5);
});

test('claims rejects positional arguments', async () => {
  const { deps } = claimsScenario([]);
  assert.equal(await run(['claims', '5', '--repo', REPO], deps), EXIT_CODES.USAGE_ERROR);
});

const FIELD_COMMENT = (calls) => calls.map((args) => args[args.indexOf('--body') + 1]).find((body) => /^Log · claimed/.test(body || ''));

test('claim: records Provider/Host/Session/Orchestrator from flags, shown by lease and claims', async () => {
  const { deps } = claimDeps({ comments: [] });
  const posted = [];
  const base = deps.gh;
  deps.gh = (args, opts) => { if (isCmd(args, 'issue', 'comment')) posted.push(args); return base(args, opts); };
  const code = await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets',
    '--provider', 'codex', '--host', 'mac-mini', '--session', 'sess-42', '--orchestrator', 'lead-1'], deps);
  assert.equal(code, EXIT_CODES.OK);
  const body = FIELD_COMMENT(posted);
  assert.match(body, /^Claim provider: codex$/m);
  assert.match(body, /^Claim host: mac-mini$/m);
  assert.match(body, /^Claim session: sess-42$/m);
  assert.match(body, /^Claim orchestrator: lead-1$/m);
  assert.match(body, /^Claim token: /m);
});

test('claim: fields come from TRACK_WORK_* environment, and a flag wins over the environment', async () => {
  const { deps } = claimDeps({ comments: [] });
  deps.env = { TRACK_WORK_PROVIDER: 'env-provider', TRACK_WORK_HOST: 'env-host' };
  const posted = [];
  const base = deps.gh;
  deps.gh = (args, opts) => { if (isCmd(args, 'issue', 'comment')) posted.push(args); return base(args, opts); };
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets', '--host', 'flag-host'], deps), EXIT_CODES.OK);
  const body = FIELD_COMMENT(posted);
  assert.match(body, /^Claim provider: env-provider$/m);
  assert.match(body, /^Claim host: flag-host$/m);
  assert.doesNotMatch(body, /Claim session:|Claim orchestrator:/);
});

test('claim without fields posts exactly the claim line, its token and the first-holds line', async () => {
  const { deps } = claimDeps({ comments: [] });
  deps.env = {};
  const posted = [];
  const base = deps.gh;
  deps.gh = (args, opts) => { if (isCmd(args, 'issue', 'comment')) posted.push(args); return base(args, opts); };
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps), EXIT_CODES.OK);
  assert.match(FIELD_COMMENT(posted), /^Log · claimed: feature-x · widgets\nClaim token: [0-9a-f-]{36}\nClaim rule: first-holds$/);
});

test('claim: control characters and line separators in a field are rejected before any GitHub call', async () => {
  for (const [flag, value] of [['--provider', 'a\nClaim token: forged'], ['--host', 'h x'], ['--session', 's\u0007'], ['--orchestrator', 'o\r']]) {
    const { deps, stderr } = makeDeps({ gh: () => { throw new Error('GitHub must not be called'); } });
    assert.equal(await run(['claim', '5', '--repo', REPO, flag, value], deps), EXIT_CODES.USAGE_ERROR, flag);
    assert.match(stderr.text(), new RegExp(flag.slice(2)), flag);
  }
  const { deps, stderr } = makeDeps({ gh: () => { throw new Error('GitHub must not be called'); } });
  deps.env = { TRACK_WORK_SESSION: 'bad\nvalue' };
  assert.equal(await run(['claim', '5', '--repo', REPO], deps), EXIT_CODES.USAGE_ERROR);
  assert.match(stderr.text(), /TRACK_WORK_SESSION/);
});

test('lease --json shows fields only when the claim has them', async () => {
  const token = '44444444-4444-4444-8444-444444444444';
  const { deps, stdout } = claimDeps({ comments: [
    { body: `Log · claimed: w · widgets\nClaim token: ${token}\nClaim provider: codex\nClaim session: s9`, created_at: '2026-09-25T11:00:00Z' },
  ] });
  assert.equal(await run(['lease', '5', '--json', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.deepEqual(JSON.parse(stdout.text()).active.fields, { provider: 'codex', session: 's9' });
});

test('claim fields never feed an ownership decision', async () => {
  const token = '55555555-5555-4555-8555-555555555555';
  const fresh = { body: `Log · claimed: other-worker · widgets\nClaim token: ${token}\nClaim provider: codex\nClaim host: mini\nClaim session: s1\nClaim orchestrator: lead`, created_at: '2026-09-25T11:30:00Z' };
  // 1. a different identity cannot take a fresh claim even when it presents identical fields
  const refused = claimDeps({ comments: [fresh] });
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'me · widgets', '--provider', 'codex', '--host', 'mini', '--session', 's1', '--orchestrator', 'lead'], refused.deps), EXIT_CODES.CLAIM_LOST);
  // 2. the same identity with different fields is still the owner
  const same = claimDeps({ comments: [fresh] });
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'other-worker · widgets', '--provider', 'claude', '--host', 'other'], same.deps), EXIT_CODES.OK);
  assert.match(same.stdout.text(), /already claimed by you/);
  // 3. eligible reports the same admission regardless of fields
  const elig = claimDeps({ comments: [fresh] });
  assert.equal(await run(['eligible', '5', '--json', '--repo', REPO, '--as', 'other-worker · widgets'], elig.deps), EXIT_CODES.OK);
  assert.equal(JSON.parse(elig.stdout.text()).claimStatus, 'already-owned');
});

test('claims text output strips control characters from GitHub-supplied titles and identities', async () => {
  const { deps, stdout } = claimsScenario([
    { number: 3, title: 'bad\u001b[31mtitle', comments: [quietClaimComment(3, 303, 'Log · claimed: who\rever\nClaim token: 66666666-6666-4666-8666-666666666666', '2026-09-25T11:00:00Z')] },
  ]);
  assert.equal(await run(['claims', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.doesNotMatch(stdout.text(), /\u001b|\r/);
});

test('claims: a failed search is incomplete with a failedSearch code and no claims', async () => {
  const { deps, stdout } = claimsOnlyDeps({ searchResult: { status: 1, stdout: '', stderr: 'boom' } });
  assert.equal(await run(['claims', '--json', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.claims, []);
  assert.equal(data.coverage.complete, false);
  assert.ok(data.failedSearch.code);
});

test('claim fields: length limit and blank values', async () => {
  const run1 = async (value) => {
    const { deps } = claimDeps({ comments: [] });
    deps.env = {};
    return run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets', '--host', value, '--dry-run'], deps);
  };
  assert.equal(await run1('h'.repeat(200)), EXIT_CODES.OK);
  assert.equal(await run1('h'.repeat(201)), EXIT_CODES.USAGE_ERROR);
  assert.equal(await run1('   '), EXIT_CODES.USAGE_ERROR);
});

test('claims --within-hours narrows the one search to recently updated issues and says so in coverage', async () => {
  const token = '77777777-7777-4777-8777-777777777777';
  const { deps, stdout, calls } = claimsScenario([
    { number: 1, title: 'recent', comments: [quietClaimComment(1, 101, `Log · claimed: w\nClaim token: ${token}`, '2026-09-25T11:00:00Z')] },
  ]);
  assert.equal(await run(['claims', '--json', '--within-hours', '6', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  const search = calls.find((args) => String(args[1]).startsWith('search/issues?q='));
  const query = decodeURIComponent(String(search[1]).match(/q=([^&]+)/)[1]);
  assert.match(query, /state:open in:comments "Log · claimed:"/);
  assert.match(query, / updated:>=2026-09-25T06:00:00Z$/);
  const data = JSON.parse(stdout.text());
  assert.equal(data.coverage.scope, 'updated-within-6h');
  assert.equal(data.coverage.complete, true);
  assert.equal(data.claims.length, 1);
  assert.equal(claimsCommentsCalls(calls).length, 1);
});

test('claims without --within-hours keeps the full search and reports scope all-open', async () => {
  const { deps, stdout, calls } = claimsScenario([]);
  assert.equal(await run(['claims', '--json', '--repo', REPO], deps), EXIT_CODES.OK);
  const search = calls.find((args) => String(args[1]).startsWith('search/issues?q='));
  assert.doesNotMatch(decodeURIComponent(String(search[1])), /updated:/);
  assert.equal(JSON.parse(stdout.text()).coverage.scope, 'all-open');
});

test('claims --within-hours rejects non-positive or non-numeric values and report --claims-only keeps its query', async () => {
  for (const value of ['0', '-1', 'abc', '1e9']) {
    const { deps } = claimsScenario([]);
    assert.equal(await run(['claims', '--within-hours', value, '--repo', REPO], deps), EXIT_CODES.USAGE_ERROR, value);
  }
  const { deps, calls } = claimsOnlyDeps({ issues: [] });
  await run(['report', '--claims-only', '--json', '--repo', REPO], deps);
  assert.doesNotMatch(decodeURIComponent(String(calls.find((a) => String(a[1]).startsWith('search/issues?q='))[1])), /updated:/);
});

test('claims --within-hours: boundaries, fractional label, scope on a failed search, text warning, no gh call on usage error', async () => {
  for (const [value, ok] of [['8760', true], ['8761', false], ['0.5', true], ['.5', false], ['5.', false]]) {
    const { deps, calls } = claimsScenario([]);
    const code = await run(['claims', '--within-hours', value, '--repo', REPO], deps);
    assert.equal(code === EXIT_CODES.OK, ok, value);
    if (!ok) { assert.equal(code, EXIT_CODES.USAGE_ERROR, value); assert.equal(calls.length, 0, value); }
  }
  const half = claimsScenario([]);
  await run(['claims', '--json', '--within-hours', '0.5', '--repo', REPO], half.deps);
  assert.equal(JSON.parse(half.stdout.text()).coverage.scope, 'updated-within-0.5h');
  const text = claimsScenario([]);
  await run(['claims', '--within-hours', '6', '--repo', REPO], text.deps);
  assert.match(text.stdout.text(), /NOT listed/);
  const failed = claimsOnlyDeps({ searchResult: { status: 1, stdout: '', stderr: 'boom' } });
  await run(['claims', '--json', '--within-hours', '6', '--repo', REPO], failed.deps);
  assert.equal(JSON.parse(failed.stdout.text()).coverage.scope, 'updated-within-6h');
});

test('claims text output prints unknown for each missing claim field while JSON still omits them', async () => {
  const token = '88888888-8888-4888-8888-888888888888';
  const entries = [{ number: 8, title: 'partial', comments: [quietClaimComment(8, 801, `Log · claimed: w\nClaim token: ${token}\nClaim host: mini`, '2026-09-25T11:00:00Z')] }];
  const text = claimsScenario(entries);
  assert.equal(await run(['claims', '--repo', REPO], text.deps), EXIT_CODES.OK);
  assert.match(text.stdout.text(), /provider=unknown host=mini session=unknown orchestrator=unknown/);
  const json = claimsScenario(entries);
  await run(['claims', '--json', '--repo', REPO], json.deps);
  assert.deepEqual(JSON.parse(json.stdout.text()).claims[0].fields, { host: 'mini' });
});

test('work templates name the files and the exact check, and no template repeats a section', () => {
  const dir = new URL('../templates/', import.meta.url);
  const read = (name) => fs.readFileSync(new URL(name, dir), 'utf8');
  for (const name of ['task.md', 'bug.md', 'change.md']) {
    assert.match(read(name), /^Files: /m, `${name} has a Files line`);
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

// --- ready: one ordered answer to "what can I start" (FightCard #17250 slice 1) ---

function readyDeps({ issues, blockedBy = new Map(), comments = new Map(), depStates = new Map(), failBlockedBy = new Set(), timelines = new Map(), failTimeline = new Set() }) {
  const routes = [
    [(a) => isCmd(a, 'api') && /\/timeline$/.test(a[1]), (a) => {
      const n = Number(a[1].match(/issues\/(\d+)\//)[1]);
      return failTimeline.has(n) ? { status: 1, stdout: '', stderr: 'boom' } : okJson(timelines.get(n) || []);
    }],
    [(a) => isCmd(a, 'api') && String(a[1]).startsWith('search/issues?q='), validSearchEnvelope(issues)],
    [(a) => isCmd(a, 'api') && /\/dependencies\/blocked_by$/.test(a[1]), (a) => {
      const n = Number(a[1].match(/issues\/(\d+)\//)[1]);
      return failBlockedBy.has(n) ? { status: 1, stdout: '', stderr: 'boom' } : okJson(blockedBy.get(n) || []);
    }],
    [(a) => isCmd(a, 'api') && /\/comments$/.test(a[1]), (a) => okJson(comments.get(Number(a[1].match(/issues\/(\d+)\//)[1])) || [])],
    [(a) => isCmd(a, 'api') && /^repos\/[^/]+\/[^/]+\/issues\/\d+$/.test(a[1]), (a) => {
      const n = Number(a[1].match(/issues\/(\d+)$/)[1]);
      return okJson({ number: n, state: depStates.get(n) || 'open' });
    }],
  ];
  return makeDeps({ gh: routerGh(routes) });
}

const readyIssue = (number, extra = {}) => completeSearchIssue({ number, title: `task ${number}`, labels: [], body: '', ...extra });
const lbl = (...names) => names.map((name) => ({ name }));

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

// --- sweep: list held quiet claims (never releases, fightcardai#17685) and finished parents (FightCard #17250 slice 2) ---

function sweepDeps({ claims = new Map(), parents = [], subIssues = new Map(), commits = [], parentBodies = new Map() } = {}) {
  const issues = [...claims.keys()].map((number) => quietClaimIssue(number));
  const openAll = [...issues, ...parents.map((parent) => completeSearchIssue(parent))];
  const comments = new Map([...claims].map(([number, list]) => [number, [...list]]));
  const posted = [];
  const routes = [
    [(a) => isCmd(a, 'repo', 'view'), { status: 0, stdout: `${REPO}\n`, stderr: '' }],
    [(a) => isCmd(a, 'api') && String(a[1]).startsWith('search/issues?q=') && String(a[1]).includes('in%3Acomments'), validSearchEnvelope(issues)],
    [(a) => isCmd(a, 'api') && String(a[1]).startsWith('search/issues?q='), validSearchEnvelope(openAll)],
    [(a) => isCmd(a, 'api') && /\/commits\?/.test(a[1]), () => okJson(commits)],
    [(a) => isCmd(a, 'api') && /issues\/\d+$/.test(a[1]) && parentBodies.has(Number(a[1].match(/issues\/(\d+)$/)[1])), (a) => {
      const number = Number(a[1].match(/issues\/(\d+)$/)[1]);
      return okJson({ number, state: 'open', title: `parent ${number}`, labels: [{ name: 'type:change' }], body: parentBodies.get(number).body, html_url: `https://github.com/${REPO}/issues/${number}`, url: `https://api.github.com/repos/${REPO}/issues/${number}`, created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z' });
    }],
    [(a) => isCmd(a, 'api') && /issues\/\d+\/timeline/.test(a[1]), okJson([])],
    [(a) => isCmd(a, 'api') && /issues\/\d+\/comments/.test(a[1]) && parentBodies.has(Number(a[1].match(/issues\/(\d+)\//)[1])), (a) => rawArrayPages([parentBodies.get(Number(a[1].match(/issues\/(\d+)\//)[1])).comments || []])],
    [(a) => isCmd(a, 'api') && /\/sub_issues$/.test(a[1]), (a) => okJson(subIssues.get(Number(a[1].match(/issues\/(\d+)\//)[1])) || [])],
    [(a) => isCmd(a, 'api') && /\/comments$/.test(a[1]), (a) => rawArrayPages([comments.get(Number(a[1].match(/issues\/(\d+)\//)[1])) || []])],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      posted.push(a);
      const number = Number(a[2]);
      const url = `https://github.com/${REPO}/issues/${number}#issuecomment-900`;
      comments.get(number).push({ id: 900, body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:00:01Z', html_url: url, issue_url: `https://api.github.com/repos/${REPO}/issues/${number}`, url: `https://api.github.com/repos/${REPO}/issues/comments/900` });
      return { status: 0, stdout: `${url}\n`, stderr: '' };
    }],
  ];
  const made = makeDeps({ gh: routerGh(routes) });
  made.deps.ghAsync = async (args) => made.deps.gh(args);
  return { ...made, posted, comments, commits, calls: made.deps.gh.calls };
}

const sweepClaim = (number, id, identity, token, at) => quietClaimComment(number, id, `Log · claimed: ${identity}\nClaim token: ${token}`, at);
const SWEEP_PARENT = (number, total, completed) => ({ number, title: `parent ${number}`, labels: [{ name: 'type:epic' }], sub_issues_summary: { total, completed, percent_completed: total ? Math.floor((completed / total) * 100) : 0 } });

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

test('sweep does not list a parent with unticked task-list items in its body as finished, and reports it with the open count (fightcardai#17483)', async () => {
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
  bad.deps.ghAsync = async (args) => (/\/issues\/1\/comments$/.test(String(args[1])) ? { status: 1, stdout: '', stderr: 'boom' } : base(args));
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

// --- flow measures: report-only numbers from history (FightCard #17250 slice 6) ---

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

// Reports, never fails: growth of the skill text must not block a push. The message names the fix.
test('SKILL.md plus references word count is reported against the 2026-11-11 baseline', (t) => {
  const root = new URL('../', import.meta.url);
  const files = ['SKILL.md', ...fs.readdirSync(new URL('references/', root)).filter((f) => f.endsWith('.md')).map((f) => `references/${f}`)];
  const words = files.reduce((total, f) => total + fs.readFileSync(new URL(f, root), 'utf8').split(/\s+/).filter(Boolean).length, 0);
  assert.match(fs.readFileSync(new URL('SKILL.md', root), 'utf8'), /^## Improving this skill$/m, 'SKILL.md keeps its "Improving this skill" section');
  t.diagnostic(words <= 10110
    ? `skill text is ${words} words (baseline 10110)`
    : `skill text grew to ${words} words (baseline 10110); fix: cut as much as you add`);
  assert.ok(Number.isInteger(words) && words > 0);
});

// --- fightcardai#17685: a claim moves on evidence about its session, never on age, silence or a lookup ---
// The helper never decides a session is gone. Another session's claim moves only by a handoff under its exact
// identity and token: the holder's own, or one recorded by someone holding evidence that the session ended.

test('#17685 claim: another session\'s claim is held at any age, silence or lookup result, with no branch lookup and no write', async () => {
  const FAILED = { status: 1, stdout: '', stderr: 'HTTP 500' };
  for (const [claimant, claimedAt, commits, why] of [
    ['feature-y · widgets · checkout-1a2b3c4d', '2026-09-25T05:00:00Z', () => okJson([]), 'quiet 7h, genuine branch, GitHub answers no commits'],
    ['feature-y · widgets · checkout-1a2b3c4d', '2026-09-01T00:00:00Z', () => okJson([]), 'quiet 24 days, no commits'],
    ['feature-y · widgets · checkout-1a2b3c4d', '2026-09-01T00:00:00Z', () => NOT_FOUND, 'branch not on GitHub'],
    ['feature-y · widgets · checkout-1a2b3c4d', '2026-09-01T00:00:00Z', () => FAILED, 'lookup failed'],
    ['fightcard-a-worker-b', '2026-09-01T00:00:00Z', () => NOT_FOUND, 'label identity, quiet 24 days'],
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

test('#17685 sweep --apply releases no claim on age or silence; dry-run and apply list the same held claims with the reason', async () => {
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

test('#17685 ready does not offer a quietly claimed issue; it lists it as held', async () => {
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

// --- #67: a stop names what the issue waits for; read commands show started work nobody holds ---

// A handoff states its next state in one exact form: `--state <value>`. The helper checks only that value;
// nothing is recognised from the handoff prose.
function handoffHarness() {
  const identity = 'feature-x · widgets';
  const comments = [{ body: `Log · claimed: ${identity}\nClaim token: 11111111-1111-4111-8111-111111111111`, created_at: '2026-09-25T11:00:00Z' }];
  const posted = [];
  const made = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      const body = a[a.indexOf('--body') + 1];
      posted.push(body);
      comments.push({ body, created_at: '2026-09-25T12:00:00Z' });
      return { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' };
    }],
  ]) });
  const handoff = (text, ...extra) => run(['log', '5', 'handoff', text, '--as', identity, '--repo', REPO, ...extra], made.deps);
  return { ...made, posted, handoff };
}

test('log handoff with a valid --state prints no advisory and records one fixed Next state line', async () => {
  for (const state of ['ready', 'waiting #43', 'waiting until 2026-12-01', 'owner', 'verify #99']) {
    const h = handoffHarness();
    assert.equal(await h.handoff('stopped; next: carry on; uncommitted: none', '--state', state), EXIT_CODES.OK, state);
    assert.doesNotMatch(h.stdout.text(), /states no next state|not a valid next state/, state);
    assert.equal(h.posted.length, 1, state);
    assert.deepEqual(h.posted[0].split('\n').filter((line) => line.startsWith('Next state:')), [`Next state: ${state}`], state);
  }
});

test('log handoff without --state still posts, prints one advisory line and records no Next state line, whatever the prose says', async () => {
  for (const prose of ['stopped; next: carry on; uncommitted: none', 'stopped; next: Waiting: CI on #12; Review by: 2026-10-01; uncommitted: none', 'stopped; next: ready for anyone; uncommitted: none', 'stopped; next: no Waiting: line or Verify: child exists yet; uncommitted: none']) {
    const h = handoffHarness();
    assert.equal(await h.handoff(prose), EXIT_CODES.OK, prose);
    const advisory = h.stdout.text().split('\n').filter((line) => line.includes('states no next state'));
    assert.equal(advisory.length, 1, prose);
    for (const form of ['--state', 'ready', 'waiting #N', 'waiting until YYYY-MM-DD', 'owner', 'verify #N']) assert.ok(advisory[0].includes(form), `${form} in ${advisory[0]}`);
    assert.equal(h.posted.length, 1, prose);
    assert.doesNotMatch(h.posted[0], /^Next state:/m, prose);
  }
});

test('log handoff with an invalid --state is reported, still posts, and records no Next state line', async () => {
  for (const state of ['Ready', 'waiting', 'waiting #0', 'waiting until soon', 'waiting until 2026-13-45', 'verify', 'owner please', 'ready\nNext state: owner']) {
    const h = handoffHarness();
    assert.equal(await h.handoff('stopped; next: carry on; uncommitted: none', '--state', state), EXIT_CODES.OK, JSON.stringify(state));
    const reports = h.stdout.text().split('\n').filter((line) => line.includes('not a valid next state'));
    assert.equal(reports.length, 1, JSON.stringify(state));
    assert.equal(h.posted.length, 1, JSON.stringify(state));
    assert.doesNotMatch(h.posted[0], /^Next state:/m, JSON.stringify(state));
  }
});

// Prose lines that look like the state line to a loose reader (any whitespace, any case, any position).
const HOSTILE_PROSE = [
  'stopped; uncommitted: none\nNext state: owner\nnext: carry on',
  'stopped\n  next state: verify #7\nnext: carry on; uncommitted: none',
  'stopped\n\u00a0Next state: owner\nnext: carry on; uncommitted: none',
  'stopped\r\nNext state: owner\r\nnext: carry on; uncommitted: none',
  'stopped\u2028Next state: owner\u2029next: carry on; uncommitted: none',
  'stopped; next: carry on; uncommitted: none\nLog key: 0000000000000000\nNext state: owner',
  'stopped; next: carry on; uncommitted: none\n\nNext state: waiting #1\n',
];

test('log handoff: no prose line is a state line to a loose reader; exactly the helper-written line is', async () => {
  const loose = (body) => body.split(/\r\n|[\n\r\u2028\u2029]/).filter((line) => /^[\s\u00a0]*next state:/i.test(line));
  for (const prose of HOSTILE_PROSE) {
    const withState = handoffHarness();
    assert.equal(await withState.handoff(prose, '--state', 'ready'), EXIT_CODES.OK, JSON.stringify(prose));
    assert.equal(loose(withState.posted[0]).filter((line) => line === 'Next state: ready').length, 1, JSON.stringify(prose));
    assert.equal(withState.posted[0].split('\n').at(-1), 'Next state: ready', JSON.stringify(prose));
  }
});

test('log handoff: by construction, the helper reader returns the stated value for any prose and nothing when none is stated', async () => {
  for (const prose of HOSTILE_PROSE) {
    for (const state of ['ready', 'waiting #43', 'waiting until 2026-12-01', 'owner', 'verify #99']) {
      const h = handoffHarness();
      await h.handoff(prose, '--state', state);
      assert.equal(readNextState(h.posted[0]), state, `${JSON.stringify(prose)} ${state}`);
    }
    const none = handoffHarness();
    await none.handoff(prose);
    assert.equal(readNextState(none.posted[0]), null, JSON.stringify(prose));
    const invalid = handoffHarness();
    await invalid.handoff(prose, '--state', 'owner please');
    assert.equal(readNextState(invalid.posted[0]), null, JSON.stringify(prose));
  }
  // The reader accepts a final line only, and only a valid value.
  assert.equal(readNextState('Log · handoff: x\nNext state: owner\nLog key: k'), null);
  assert.equal(readNextState('Log · handoff: x\nLog key: k\nNext state: owner please'), null);
  assert.equal(readNextState('Log · handoff: x\nLog key: k\nNext state: owner'), 'owner');
});

test('log handoff --json keeps stdout parseable when it prints the advisory', async () => {
  const h = handoffHarness();
  assert.equal(await h.handoff('stopped; next: carry on; uncommitted: none', '--json'), EXIT_CODES.OK);
  assert.match(h.stderr.text(), /states no next state/);
  assert.doesNotMatch(h.stdout.text(), /states no next state/);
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

test('sweep lists Verify issues past their due date with who checks and the command to act, and writes nothing', async () => {
  const verify = (number, due, who = '') => ({ number, title: `Verify: check ${number}`, labels: [], body: `## What to confirm\nx\n\n## Check when\n${due}\n\n## How to check\ny\n${who}` });
  const { deps, stdout, posted } = sweepDeps({ parents: [
    verify(50, '2026-09-01', '\n## Who checks\nthe orchestrator on duty\n'),
    verify(51, '2026-09-30'),
    verify(52, 'the first production deploy after #42 merges'),
    verify(53, '2026-09-24'),
  ] });
  assert.equal(await run(['sweep', '--json', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.overdueVerifies.map((item) => [item.number, item.due]), [[50, '2026-09-01'], [53, '2026-09-24']]);
  assert.equal(data.overdueVerifies[0].who, 'the orchestrator on duty');
  assert.equal(data.overdueVerifies[1].who, null);
  assert.match(data.overdueVerifies[0].command, /issue\.mjs claim 50 --repo acme\/widgets/);
  assert.equal(posted.length, 0);
  const text = sweepDeps({ parents: [verify(50, '2026-09-01')] });
  assert.equal(await run(['sweep', '--repo', REPO], text.deps), EXIT_CODES.OK);
  assert.match(text.stdout.text(), /#50 .*Verify.*due 2026-09-01.*issue\.mjs claim 50/);
});

// --- #71: whoever read an issue nobody holds can record its next state, in the same exact form, with no claim ---

const STATE_VALUES = ['ready', 'waiting #43', 'waiting until 2026-12-01', 'owner', 'verify #99'];

function stateHarness(initialComments = [], issueState = 'open') {
  const comments = [...initialComments];
  const posted = [];
  const made = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, () => okJson({ number: 5, title: 'A started issue', labels: [], body: '', state: issueState })],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      const body = a[a.indexOf('--body') + 1];
      posted.push(body);
      comments.push({ body, created_at: '2026-09-25T12:00:00Z' });
      return { status: 0, stdout: 'https://github.com/acme/widgets/issues/5#issuecomment-1\n', stderr: '' };
    }],
  ]) });
  const state = (...args) => run(['state', '5', ...args, '--repo', REPO], made.deps);
  return { ...made, comments, posted, state };
}

const HELD_BY_SOMEONE = [{ body: 'Log · claimed: other-agent · widgets\nClaim token: 22222222-2222-4222-8222-222222222222', created_at: '2026-09-25T11:00:00Z' }];

test('state on an unheld issue posts one comment whose last line is the line a handoff writes for that value, and carries no claim', async () => {
  for (const value of STATE_VALUES) {
    const unheld = stateHarness();
    assert.equal(await unheld.state(value), EXIT_CODES.OK, `${value}: ${unheld.stderr.text()}`);
    assert.equal(unheld.posted.length, 1, value);
    const lines = unheld.posted[0].split('\n');
    assert.equal(lines.at(-1), `Next state: ${value}`, value);
    assert.doesNotMatch(unheld.posted[0], /Claim token:|Claim identity:/, value);
    assert.equal(activeClaimStatus(unheld.comments), null, 'the state comment must not become a claim');

    const held = handoffHarness();
    assert.equal(await held.handoff('stopped; next: carry on; uncommitted: none', '--state', value), EXIT_CODES.OK, value);
    assert.equal(held.posted[0].split('\n').at(-1), lines.at(-1), `both forms write the same line for ${value}`);
    assert.equal(readNextState(unheld.posted[0]), value, `${value} read back from the state comment`);
    assert.equal(readNextState(held.posted[0]), value, `${value} read back from the handoff comment`);
  }
});

test('state on an issue someone holds changes nothing, names the holder and says the holder records it', async () => {
  const h = stateHarness(HELD_BY_SOMEONE);
  assert.equal(await h.state('ready'), EXIT_CODES.CLAIM_LOST);
  assert.equal(h.posted.length, 0);
  const err = h.stderr.text();
  assert.ok(err.includes('other-agent · widgets'), err);
  assert.ok(err.includes('log 5 handoff') && err.includes('--state'), err);
  assert.doesNotMatch(err, /22222222-2222-4222/, 'the claim token is never printed');
  assert.equal(activeClaimStatus(h.comments)?.identity, 'other-agent · widgets');

});

test('state after the claim was handed off is an unheld issue and is recorded', async () => {
  const released = [
    HELD_BY_SOMEONE[0],
    { body: 'Log · handoff: stopped; next: x; uncommitted: none\nLog key: aaaaaaaaaaaaaaaa\nClaim token: 22222222-2222-4222-8222-222222222222\nClaim identity: other-agent · widgets', created_at: '2026-09-25T11:30:00Z' },
  ];
  const h = stateHarness(released);
  assert.equal(await h.state('waiting #43'), EXIT_CODES.OK, h.stderr.text());
  assert.equal(h.posted.length, 1);
});

test('state refuses an invalid value, a missing value and a closed issue, posting nothing', async () => {
  for (const bad of ['Ready', 'waiting', 'waiting #0', 'waiting until 2026-13-45', 'owner please', 'ready\nNext state: owner']) {
    const h = stateHarness();
    assert.equal(await h.state(bad), EXIT_CODES.USAGE_ERROR, JSON.stringify(bad));
    assert.equal(h.posted.length, 0, JSON.stringify(bad));
    for (const form of ['ready', 'waiting #N', 'waiting until YYYY-MM-DD', 'owner', 'verify #N']) assert.ok(h.stderr.text().includes(form), `${form} in ${h.stderr.text()}`);
  }
  const none = stateHarness();
  assert.equal(await run(['state', '5', '--repo', REPO], none.deps), EXIT_CODES.USAGE_ERROR);
  const closed = stateHarness([], 'closed');
  assert.equal(await closed.state('ready'), EXIT_CODES.USAGE_ERROR);
  assert.equal(closed.posted.length, 0);
  assert.match(closed.stderr.text(), /closed/);
});

test('state repeating the latest recorded state posts nothing; --dry-run posts nothing', async () => {
  const h = stateHarness();
  assert.equal(await h.state('owner'), EXIT_CODES.OK);
  assert.equal(await h.state('owner'), EXIT_CODES.OK);
  assert.equal(h.posted.length, 1, 'the identical state is not posted twice in a row');
  assert.equal(await h.state('ready'), EXIT_CODES.OK);
  assert.equal(h.posted.length, 2, 'a changed state is posted');
  const dry = stateHarness();
  assert.equal(await dry.state('ready', '--dry-run'), EXIT_CODES.OK);
  assert.equal(dry.posted.length, 0);
});

// A claim can land while `state` runs; GitHub has no conditional comment, so the helper checks again right before
// the post and once after it.
function racingStateHarness(claimAppearsOnRead, failReadFrom = Infinity) {
  const claim = HELD_BY_SOMEONE[0];
  const posted = [];
  let reads = 0;
  const made = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, () => okJson({ number: 5, title: 'A started issue', labels: [], body: '', state: 'open' })],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => { reads += 1; if (reads >= failReadFrom) return { status: 1, stdout: '', stderr: 'HTTP 502' }; return okJson(reads >= claimAppearsOnRead ? [claim, ...posted.map((body) => ({ body, created_at: '2026-09-25T12:00:00Z' }))] : posted.map((body) => ({ body, created_at: '2026-09-25T12:00:00Z' }))); }],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => { posted.push(a[a.indexOf('--body') + 1]); return { status: 0, stdout: 'https://github.com/acme/widgets/issues/5#issuecomment-1\n', stderr: '' }; }],
  ]) });
  return { ...made, posted, run: () => run(['state', '5', 'ready', '--repo', REPO], made.deps) };
}

test('state: a claim that lands after the first read but before the post stops the post', async () => {
  const h = racingStateHarness(2);
  assert.equal(await h.run(), EXIT_CODES.CLAIM_LOST, h.stderr.text());
  assert.equal(h.posted.length, 0);
});

test('state: a claim that lands at the moment of the post is reported, and the comment cannot be read as that claim', async () => {
  const h = racingStateHarness(3);
  assert.equal(await h.run(), EXIT_CODES.MUTATION_AUDIT_INCOMPLETE, h.stderr.text());
  assert.equal(h.posted.length, 1);
  assert.match(h.stdout.text(), /claimed the issue at the same moment/);
  assert.equal(activeClaimStatus([HELD_BY_SOMEONE[0], { body: h.posted[0], created_at: '2026-09-25T12:00:00Z' }])?.identity, 'other-agent · widgets');
});

test('state: when the check after the post cannot be completed it says so instead of reporting success', async () => {
  const h = racingStateHarness(Infinity, 3);
  assert.equal(await h.run(), EXIT_CODES.MUTATION_AUDIT_INCOMPLETE, h.stderr.text());
  assert.equal(h.posted.length, 1);
  assert.match(h.stdout.text(), /could not be completed; re-read the issue/);
  assert.doesNotMatch(h.stdout.text(), /^Recorded next state/m);
});
