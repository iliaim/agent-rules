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
import { run, runProcess, EXIT_CODES } from './issue.mjs';

const REPO = 'acme/widgets';
const MSG_SHAPE = /^issue\.mjs: .+\. .+\. Fix: .+\.$/m;
const TEMPLATES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'templates');
const KIND_NAMES = ['bug', 'change', 'task', 'verify', 'decide', 'investigate', 'epic'];

// --- test harness ---

function makeStream() {
  const chunks = [];
  return { write: (s) => chunks.push(s), text: () => chunks.join('') };
}

function makeRepoDir() {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'issue-test-repo-'));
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
  const tmpDir = fs.mkdtempSync(join(os.tmpdir(), 'issue-test-tmp-'));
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
  const slurped = Array.isArray(normalized) && !normalized.every(Array.isArray) ? [normalized] : normalized;
  return { status: 0, stdout: JSON.stringify(slurped), stderr: '' };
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

test('claim: an active claim with the same identity is treated as ours and posts no new comment', async () => {
  const { deps, stdout } = claimDeps({
    comments: [{ body: 'Log · claimed: feature-x · widgets', created_at: '2026-09-25T11:59:00Z', html_url: 'https://github.com/acme/widgets/issues/1' }],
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
    comments: [{ body: 'Log · claimed: feature-x · widgets\nClaim token: 11111111-1111-4111-8111-111111111111', created_at: '2026-09-25T11:59:00Z', html_url: 'https://github.com/acme/widgets/issues/1' }],
  });
  const code = await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /already claimed by you — carrying on/);
});

test('claim: distinct checkouts with the same branch and basename do not collide', async () => {
  const { deps, stderr } = claimDeps({
    git: claimGitMock({ toplevel: '/other/widgets' }),
    comments: [{ body: 'Log · claimed: feature-x · widgets · checkout-legacy', created_at: '2026-09-25T11:59:00Z', html_url: 'https://github.com/acme/widgets/issues/1' }],
  });
  const code = await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps);
  assert.equal(code, EXIT_CODES.CLAIM_LOST);
  assert.match(stderr.text(), /was already claimed by feature-x · widgets · checkout-legacy/);
});

test('claim: exits 4 when a fresh (not stale) claim by someone else is active, without telling the owner to arbitrate', async () => {
  const { deps, stderr } = claimDeps({
    comments: [{ body: 'Log · claimed: other-branch · other-repo', created_at: '2026-09-25T11:59:00Z', html_url: 'https://github.com/acme/widgets/issues/1' }],
  });
  const code = await run(['claim', '5', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.CLAIM_LOST);
  const text = stderr.text();
  assert.match(text, /was already claimed by other-branch · other-repo at 2026-09-25T11:59:00Z/);
  assert.match(text, /idle 6 hours \(no comment or commit\) or 3 days quiet and re-run claim/);
  assert.doesNotMatch(text, /arbitrate/);
});

test('claim: takes over a claim that has been quiet for staleClaimDays or more', async () => {
  const oldTs = '2026-09-20T12:00:00Z'; // 5 days before the fixed `now` of 2026-09-25T12:00:00Z
  const { deps, stdout } = claimDeps({
    comments: [{ body: 'Log · claimed: other-branch · other-repo', created_at: oldTs, html_url: 'https://github.com/acme/widgets/issues/1' }],
  });
  let postedBody;
  const baseGh = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'issue', 'comment')) postedBody = args[args.indexOf('--body') + 1];
    return baseGh(args, opts);
  };
  const code = await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /is quiet/);
  assert.match(postedBody, /^Log · claimed: feature-x · widgets \(took over a claim quiet since \d{4}-\d{2}-\d{2}\)\nClaim token: [0-9a-f-]{36}$/);
});

// Idle claims yield: a claim inside staleClaimDays is taken over after 6 hours with no comment
// and no commit on the claimant's branch.
function idleClaimDeps({ claimedAt, commits }) {
  const { deps, stdout, stderr } = claimDeps({
    comments: [{ body: 'Log · claimed: feature-y · widgets · checkout-1', created_at: claimedAt, html_url: 'https://github.com/acme/widgets/issues/1' }],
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

test('claim: a claim idle for 6 hours with no commits is taken over inside staleClaimDays, with a note', async () => {
  const { deps, stdout, posted } = idleClaimDeps({ claimedAt: '2026-09-25T05:00:00Z', commits: () => okJson([]) });
  const code = await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /is idle/);
  assert.match(posted(), /^Log · claimed: feature-x · widgets \(took over a claim quiet since 2026-09-25 05:00Z; idle 6h\+, previously claimed by feature-y · widgets · checkout-1\)\nClaim token: /);
  assert.ok(deps.gh.calls.some((a) => a[1]?.startsWith(`repos/${REPO}/commits?sha=feature-y`)));
});

test('claim: an idle claim is held when the claimant branch has a recent commit, a lookup fails, or it is under 6 hours', async () => {
  for (const [claimedAt, commits, why] of [
    ['2026-09-25T05:00:00Z', () => okJson([{ sha: 'abc' }]), 'recent commit'],
    ['2026-09-25T05:00:00Z', () => ({ status: 1, stdout: '', stderr: 'HTTP 500' }), 'lookup error'],
    ['2026-09-25T07:00:00Z', () => okJson([]), 'under 6 hours'],
  ]) {
    const { deps, stderr, posted } = idleClaimDeps({ claimedAt, commits });
    assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps), EXIT_CODES.CLAIM_LOST, why);
    assert.match(stderr.text(), /idle 6 hours/, why);
    assert.equal(posted(), undefined, why);
  }
});

test('claim: an unpushed claimant branch (commits lookup 404) counts as idle', async () => {
  const { deps, posted } = idleClaimDeps({ claimedAt: '2026-09-25T05:00:00Z', commits: () => ({ status: 1, stdout: '', stderr: 'gh: No commit found for the provided \'sha\' (HTTP 422)' }) });
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps), EXIT_CODES.OK);
  assert.match(posted(), /idle 6h\+/);
});

test('claim: a claim posted before the last handoff does not count against us', async () => {
  const { deps, stdout } = claimDeps({
    comments: [
      { body: 'Log · claimed: stale-branch · stale-repo', created_at: '2026-09-25T09:00:00Z', html_url: 'https://x/50' },
      { body: 'Log · handoff: stopped here, next step is X, no uncommitted work', created_at: '2026-09-25T10:00:00Z', html_url: 'https://x/60' },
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
  assert.match(postedBody, /^Log · claimed: agent-42\nClaim token: [0-9a-f-]{36}$/);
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
  assert.match(postedBody, new RegExp(`^Log · claimed: no branch · ${basename(repoDir)}\\nClaim token: [0-9a-f-]{36}$`));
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

test('settings: staleClaimDays from .github/track-work.json changes the claim staleness threshold', async () => {
  const { deps, stdout, repoDir } = claimDeps({
    comments: [{ body: 'Log · claimed: other-branch · other-repo', created_at: '2026-09-24T12:00:00Z', html_url: 'https://github.com/acme/widgets/issues/1' }],
  });
  fs.mkdirSync(join(repoDir, '.github'), { recursive: true });
  fs.writeFileSync(join(repoDir, '.github', 'track-work.json'), JSON.stringify({
    staleClaimDays: 1, protectedLabels: ['ignored'], priorityMeaning: { P0: 'ignored' },
  }));
  const code = await run(['claim', '5', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /is quiet/);
});

// =============================================================================
// log
// =============================================================================

test('log: a handoff missing "uncommitted" warns for that word only', async () => {
  const { deps, stdout } = makeDeps({ gh: routerGh([emptyComments, [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]) });
  const code = await run(['log', '5', 'handoff', 'I stopped after the fix; next agent should verify it', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  const text = stdout.text();
  assert.match(text, /doesn't mention "uncommitted"/);
  assert.doesNotMatch(text, /doesn't mention "stopped"/);
  assert.doesNotMatch(text, /doesn't mention "next"/);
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

function closeDeps({ issueBody, comments, deferredIssue, issueNumber = 7, issueState = 'open', issueTitle = 'Bug: test issue', issueLabels = [], events, commentResult, closeResult } = {}) {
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
  comments = (comments || []).map((comment, index) => ({
    created_at: '2026-09-25T12:00:00Z',
    ...comment,
    ...(comment.body?.startsWith('Log · verified') && !comment.html_url
      ? { html_url: `https://x/c/${index + 1}` }
      : {}),
  }));
  return makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/${issueNumber}`, okJson({ state: issueState, title: issueTitle, labels: issueLabels, body: issueBody, ...(issueState === 'closed' ? { closed_at: '2026-09-25T12:00:00Z' } : {}), events_url: `https://api.github.com/repos/${REPO}/issues/${issueNumber}/events`, timeline_url: `https://api.github.com/repos/${REPO}/issues/${issueNumber}/timeline` })],
      [(a) => isCmd(a, 'api') && a[1].includes(`/issues/${issueNumber}/timeline`), okJson(events || [])],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/99`, okJson(verify)],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson(comments)],
      [(a) => isCmd(a, 'issue', 'comment'), commentResult || { status: 0, stdout: 'https://x/c\n', stderr: '' }],
      [(a) => isCmd(a, 'issue', 'close'), closeResult || { status: 0, stdout: '', stderr: '' }],
      zeroBacklog,
    ]),
  });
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

test('close --done: a failed-sounding observation warns but does not block closure', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [{ body: 'Log · verified: AC1 ✔ regression failed https://github.com/acme/widgets/issues/1\nAC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z' }],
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
    issueBody: `Answer: owner decision recorded in #99\n\n${CLOSE_BODY}`,
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1', created_at: '2026-09-25T12:00:00Z' }],
  });
  assert.equal(await run(['close', '7', '--done', 'shipped per the owner decision', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /AC2 has no verified evidence linked/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'comment') || isCmd(a, 'issue', 'close')).length, 0);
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

test('close --done: an unresolvable or placeholder Answer line does not waive the ACs', async () => {
  for (const answer of ['TBD', '#12345']) {
    const { deps, stdout } = closeDeps({ issueBody: `Answer: ${answer}\n\n${CLOSE_BODY}`, comments: [] });
    const base = deps.gh;
    deps.gh = (a, o) => (a[1] === `repos/${REPO}/issues/12345` ? { status: 1, stdout: '', stderr: 'HTTP 404' } : base(a, o));
    assert.equal(await run(['close', '7', '--done', 'shipped', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE, answer);
    assert.match(stdout.text(), /AC1 has no verified evidence linked/);
  }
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
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1\nAC2 partly: passing run https://x/2, no failing run found', created_at: '2026-09-25T12:00:00Z' }],
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /AC2 has no verified evidence linked/);
  assert.doesNotMatch(stdout.text(), /AC1 has no verified evidence linked/);
});

test('close --done: a passing AC with only a URL — warns, does not block', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [{ body: 'Log · verified: AC1 ✔ https://github.com/acme/widgets/issues/1\nAC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z' }],
  });
  assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(stdout.text(), /evidence wording reads as unfinished.*AC1 ✔/);
  assert.doesNotMatch(stdout.text(), /AC2 ✔/);
});

test('close --done: arbitrary words with a URL lack observation context — warns, does not block', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [{ body: 'Log · verified: AC1 ✔ foo bar https://github.com/acme/widgets/issues/1\nAC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z' }],
  });
  assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(stdout.text(), /evidence wording reads as unfinished.*AC1 ✔/);
  assert.doesNotMatch(stdout.text(), /AC2 ✔/);
});

test('close --done: placeholder evidence context lacks observation context — warns, does not block', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [{ body: 'Log · verified: AC1 ✔ passed TBD https://github.com/acme/widgets/issues/1\nAC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z' }],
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
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1', created_at: '2026-09-25T12:00:00Z' }],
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
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1\nAC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z' }],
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
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1', created_at: '2026-09-25T12:00:00Z' }],
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--success', 'observed the odds check passing in #7', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Success check has no durable evidence pointer/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 0);
});

test('close --done --success: rejects a self-referential GitHub issue URL', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: '## Success criteria\nThe odds page loads correctly.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1', created_at: '2026-09-25T12:00:00Z' }],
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
      comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1', created_at: '2026-09-25T12:00:00Z' }],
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
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1', created_at: '2026-09-25T12:00:00Z' }],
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
    comments: [{ body: `Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1\nAC2 ✔ regression passed https://github.com/${REPO}/pull/12`, created_at: '2026-09-25T12:00:00Z' }],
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
      comments: [{ body: `Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1\nAC2 ✔ regression passed https://github.com/${REPO}/pull/12` }],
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

test('close --done --success: refuses a free-text success assertion without a pointer', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: '## Success criteria\nThe odds page loads correctly.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1', created_at: '2026-09-25T12:00:00Z' }],
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--success', 'ran the odds check in prod', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Success check has no durable evidence pointer/);
});

test('close --done --success: rejects an invalid URL pointer', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: '## Success criteria\nThe odds page loads correctly.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1', created_at: '2026-09-25T12:00:00Z' }],
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--success', 'prod check https://%zz', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Success check has no durable evidence pointer/);
});

test('close --done --success: requires a durable pointer without a Success criteria section', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1\nAC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z' }],
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--success', 'the check passed', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Success check has no durable evidence pointer/);
});

test('close --done --success: requires observation context as well as a pointer', async () => {
  const { deps, stdout } = closeDeps({
    issueBody: CLOSE_BODY,
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1\nAC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z' }],
  });
  const code = await run(['close', '7', '--done', 'shipped the fix', '--success', 'https://x/success', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(stdout.text(), /Success check has no observation context/);
});

function verifyCloseDeps() {
  return makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/99`, okJson({
        state: 'open', title: 'Verify: post-deploy check', labels: [], body: '## What to confirm\nSuccess criteria for #7\n## Check when\n2026-10-01\n## How to check\nRecord pass, fail or inconclusive.\n', events_url: `https://api.github.com/repos/${REPO}/issues/99/events`,
      })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, okJson({ state: 'open', title: 'duplicate candidate', labels: [], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/7/events` })],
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
  const { deps, stdout } = closeDeps({ issueBody: bodyWithSuccess, comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1', created_at: '2026-09-25T12:00:00Z' }] });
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
  ['log verified', ['log', '7', 'verified', 'AC1 ✔ https://github.com/acme/widgets/issues/1']],
  ['close --done', ['close', '7', '--done', 'shipped the fix']],
  ['close --not-planned', ['close', '7', '--not-planned', '--why', 'superseded by #9']],
  ['close --duplicate-of', ['close', '7', '--duplicate-of', '42']],
]) {
  test(`${name} --dry-run: prints the plan and makes no write call`, async () => {
    const comments = name === 'close --done'
      ? [{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1\nAC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z' }]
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
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, okJson({ state: 'open', title: 'duplicate candidate', labels: [], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/7/events` })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/42`, okJson({ state: 'open', title: 'canonical issue', labels: [], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/42/events` })],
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
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, okJson({ state: 'open', title: 'duplicate candidate', labels: [], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/7/events` })],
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
    events_url: `https://api.github.com/repos/${REPO}/issues/42/events`, body: '## Acceptance criteria\n- [ ] AC1: x\n',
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
      events_url: `https://api.github.com/repos/${REPO}/issues/${item.number}/events`,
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
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    emptyComments,
  ]);
  return { deps, repoDir, stdout, stderr, calls: deps.gh.calls };
}

function rawSearch(pages) {
  return {
    _rawFixture: true,
    status: 0,
    stdout: JSON.stringify(pages),
    stderr: '',
  };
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
      events_url: `https://api.github.com/repos/${REPO}/issues/${item.number}/events`,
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
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([
      { body: 'Log · claimed: someone · repo', created_at: '2026-09-15T00:00:00Z' },
    ])],
  ]);
  const code = await run(['report', '--repo', REPO, '--json'], deps);
  assert.equal(code, EXIT_CODES.OK);
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.claimedButQuiet, [{ number: 8, ageDays: 10 }]);
  assert.equal(data.coverage.quietClaims.complete, true);
  assert.deepEqual(data.repairableFindings, [{
    kind: 'quiet-claim',
    number: 8,
    ageDays: 10,
    repair: 'run "issue.mjs claim 8 --repo acme/widgets"; it will refuse a fresh claim and allow takeover only when the configured quiet threshold is met.',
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
    status: 0,
    stdout: JSON.stringify([{ incomplete_results: false, total_count: items.length, items }]),
    stderr: '',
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
      status: 0, stdout: JSON.stringify(pages), stderr: '',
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
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/9`, okJson({ state: 'open', title: 'work', labels: [], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/9/events` })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/1`, okJson({ state: 'open', title: 'canonical issue', labels: [], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/1/events` })],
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
  const { deps, stdout } = makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/9`, okJson({ state: 'open', title: 'work', labels: [], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/9/events` })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/1`, okJson({ state: 'open', title: 'canonical issue', labels: [], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/1/events` })],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([])],
      [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://x/duplicate\n', stderr: '' }],
      [(a) => isCmd(a, 'issue', 'close'), { status: 0, stdout: '', stderr: '' }],
      [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), searchEnvelope([{ incomplete_results: false, total_count: 1, items: [{ number: 1, title: 'partial', labels: [], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z' }] }])],
    ]),
  });
  const code = await run(['close', '9', '--duplicate-of', '1', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /Warning: backlog count unavailable \(invalid-item\); the mutation succeeded, do not retry it/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 1);
});

function closeWithBacklogFailure(searchFailure) {
  const { deps, stdout, stderr } = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/9`, okJson({ state: 'open', title: 'work', labels: [], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/9/events` })],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/1`, okJson({ state: 'open', title: 'canonical issue', labels: [], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/1/events` })],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([])],
    [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://x/duplicate\n', stderr: '' }],
    [(a) => isCmd(a, 'issue', 'close'), { status: 0, stdout: '', stderr: '' }],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), searchFailure],
  ]) });
  return { deps, stdout, stderr };
}

test('new: bounded post-create count failure preserves success and does not create twice', async () => {
  const { deps, repoDir, stdout, stderr } = makeDeps({ gh: routerGh([
    noDuplicates,
    [(a) => isCmd(a, 'issue', 'create'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/123\n', stderr: '' }],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'),
      { status: 0, stdout: '{"secret":"SECRET malformed payload', stderr: 'SECRET stderr' }],
  ]) });
  const bodyPath = writeFixture(repoDir, 'body.md', GOOD_BUG_BODY);
  assert.equal(await run(['new', 'bug', 'Odds broken', '--repo', REPO, '--body-file', bodyPath], deps), EXIT_CODES.OK);
  assert.match(stdout.text(), /Warning: backlog count unavailable \(malformed-json\); the mutation succeeded, do not retry it/);
  assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'create')).length, 1);
  assert.doesNotMatch(stdout.text() + stderr.text(), /SECRET/);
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

for (const [name, failure, reason] of [
  ['missing process result', null, 'process-no-result'],
  ['nonzero status', { status: 17, stdout: '', stderr: 'SECRET transport text' }, 'process-exit-17'],
  ['signal', { status: null, signal: 'SIGTERM', stdout: '', stderr: 'SECRET signal text' }, 'process-signal-SIGTERM'],
  ['spawn error', { status: null, error: { code: 'ENOENT', message: 'SECRET spawn text' }, stdout: '', stderr: 'SECRET spawn text' }, 'process-error-ENOENT'],
  ['malformed JSON', { status: 0, stdout: '{"secret":"SECRET parser text', stderr: '' }, 'malformed-json'],
  ['malformed envelope', searchEnvelope([{}]), 'malformed-envelope'],
  ['invalid item', searchEnvelope([{ incomplete_results: false, total_count: 1, items: [{ number: 1 }] }]), 'invalid-item'],
  ['duplicate item', validSearchEnvelope([
    completeSearchIssue({ number: 4, title: 'same' }), completeSearchIssue({ number: 4, title: 'same' }),
  ]), 'duplicate'],
  ['truncated result', searchEnvelope([{ incomplete_results: false, total_count: 1, items: [] }]), 'truncated'],
  ['incomplete result', searchEnvelope([{ incomplete_results: true, total_count: 0, items: [] }]), 'incomplete'],
  ['1000 result ceiling', searchEnvelope([{ incomplete_results: false, total_count: 1001, items: [] }]), 'over1000'],
  ['unrecognized process error code', { status: null, error: { code: 'SECRET_INJECTION', message: 'SECRET spawn text' }, stdout: '', stderr: '' }, 'process-error-unknown'],
  ['unrecognized signal', { status: null, signal: 'SECRET_SIGNAL', stdout: '', stderr: '' }, 'process-signal-unknown'],
  ['out-of-range process status', { status: 4096, stdout: '', stderr: '' }, 'process-exit-unknown'],
]) {
  test(`post-mutation backlog recount reports bounded ${name} code without retrying`, async () => {
    const { deps, stdout, stderr } = closeWithBacklogFailure(failure);
    assert.equal(await run(['close', '9', '--duplicate-of', '1', '--repo', REPO], deps), EXIT_CODES.OK);
    assert.ok(stdout.text().includes(`Warning: backlog count unavailable (${reason}); the mutation succeeded, do not retry it`));
    assert.equal(deps.gh.calls.filter((a) => isCmd(a, 'issue', 'close')).length, 1);
    assert.doesNotMatch(stdout.text() + stderr.text(), /SECRET/);
  });
}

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
    created_at: '2026-09-01T00:00:00Z', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/42/events`, body: '## Acceptance criteria\n- [ ] AC1: x\n',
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
    created_at: '2026-09-01T00:00:00Z', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/42/events`, body: '## Acceptance criteria\n- [ ] AC1: x\n',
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
    created_at: '2026-09-01T00:00:00Z', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/42/events`, body: '## Acceptance criteria\n- [ ] AC1: x\n',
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
    created_at: '2026-09-01T00:00:00Z', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/42/events`, body: '## Acceptance criteria\n- [ ] AC1: x\n- [ ] AC2: y\n',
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
    created_at: '2026-09-01T00:00:00Z', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/42/events`, body: '## Acceptance criteria\n- [ ] AC1: x\n',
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
    events_url: `https://api.github.com/repos/${REPO}/issues/42/events`, body: '## Acceptance criteria\n- [ ] AC1: x\n',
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
    events_url: `https://api.github.com/repos/${REPO}/issues/43/events`, body: '## Acceptance criteria\n- [ ] AC1: x\n',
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
    events_url: `https://api.github.com/repos/${REPO}/issues/44/events`, body: '## What to confirm\nThe production check\n',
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
    events_url: `https://api.github.com/repos/${REPO}/issues/45/events`, body: '## What to confirm\nThe production check\n',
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
    events_url: 'https://api.github.com/repos/' + REPO + '/issues/46/events', body: '## Decision\nChoose the path.\n\nAnswer: #999\n',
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
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([
      { body: 'Log · claimed: someone · repo', created_at: '2026-09-15T00:00:00Z' },
    ])],
  ]);
  const code = await run(['report', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /Claimed but quiet 3\+ days: 1 . #8\(10d\)/);
});

test('report: does not list an open issue whose claim was released by a handoff', async () => {
  const { deps, stdout } = makeDeps();
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([
      completeSearchIssue({ number: 8, title: 'quiet work', body: '', labels: [], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z' }),
    ])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([
      { body: 'Log · claimed: someone · repo', created_at: '2026-09-10T00:00:00Z' },
      { body: 'Log · handoff: stopped here, next up X, no uncommitted work', created_at: '2026-09-11T00:00:00Z' },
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
    assert.equal(deps.gh.calls.length, 62); // Three searches plus 59 candidate comment reads.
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
      closed_at: '2026-10-01T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/99/events`,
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
    events_url: `https://api.github.com/repos/${REPO}/issues/91/events`,
    body: '## Acceptance criteria\n- [ ] AC1: x\n',
  };
  const { deps, stdout } = makeDeps();
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen') && a.includes('--paginate') && a.includes('--slurp'), validSearchEnvelope([[completeSearchIssue({ number: 1, title: 'a', body: '', labels: [], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-20T00:00:00Z' })], [completeSearchIssue({ number: 2, title: 'b', body: '', labels: [], created_at: '2026-09-02T00:00:00Z', updated_at: '2026-09-21T00:00:00Z' })]])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([[completeSearchIssue(closedIssue, true)], []])],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments') && a.includes('--paginate') && a.includes('--slurp'), okJson([[{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/pull/91', created_at: '2026-09-23T00:00:00Z', html_url: 'https://github.com/acme/widgets/issues/91#issuecomment-1' }], []])],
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
  assert.match(stderr.text(), /malformed|expected slurped/);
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
  const { deps, stdout } = closeDeps({ issueBody: '## Acceptance criteria\n- [ ] AC1: fixed\n\n## Success criteria\nThe live page passes.\n', comments: [{ body: 'Log · verified: AC1 ✔ regression passed https://github.com/acme/widgets/issues/1' }] });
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
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1\nLog · verified: AC2 ✔ regression passed https://x/2', created_at: '2026-09-20T12:00:00Z' }],
    events: [{ event: 'reopened', created_at: '2026-09-24T12:00:00Z' }],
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
    comments: [{ body: `Done: shipped the fix\nEvidence: prior proof https://github.com/acme/widgets/issues/1\nClosure key: ${closureKey}`, created_at: '2026-09-20T12:00:00Z' }],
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
    comments: [{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1\nLog · verified: AC2 ✔ regression passed https://x/2' }],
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
        { body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1', created_at: '2026-09-25T12:00:00Z', html_url: 'https://github.com/acme/widgets/issues/1' },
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
        events_url: 'https://api.github.com/repos/' + REPO + '/issues/7/events',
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
    { body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1', created_at: '2026-09-25T12:00:00Z', html_url: 'https://github.com/acme/widgets/issues/1' },
    { body: 'Log · verified: AC2 ✔ regression passed https://x/2', created_at: '2026-09-25T12:00:00Z', html_url: 'https://x/2' },
  ];
  let closeAttempts = 0;
  const { deps } = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, okJson({
      state: 'open', title: 'Bug: test issue', labels: [{ name: 'type:bug' }], body: CLOSE_BODY,
      events_url: `https://api.github.com/repos/${REPO}/issues/7/events`,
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
    comments: [{ body: 'Log · verified: AC1 ✔ regression passed https://github.com/acme/widgets/issues/1' }],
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
      events_url: 'https://api.github.com/repos/' + REPO + '/issues/7/events',
    })],
    [(a) => isCmd(a, 'api') && a[1] === 'repos/' + REPO + '/issues/42', okJson({ state: 'open', title: 'canonical issue', labels: [], body: '', events_url: 'https://api.github.com/repos/' + REPO + '/issues/42/events' })],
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
      events_url: `https://api.github.com/repos/${REPO}/issues/7/events`,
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
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, okJson({ state: 'open', title: 'Bug: test issue', labels: [{ name: 'type:bug' }], body: CLOSE_BODY, events_url: `https://api.github.com/repos/${REPO}/issues/7/events` })],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1', created_at: '2026-09-25T12:00:00Z' }])],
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
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, okJson({ state: 'open', title: 'Bug: test issue', labels: [], body: CLOSE_BODY, events_url: `https://api.github.com/repos/${REPO}/issues/7/events` })],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1', created_at: '2026-09-25T12:00:00Z', html_url: '' }])],
    ]) });
    assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  });
  await t.test('close rejects malformed issue-detail labels', async () => {
    const { deps } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, okJson({ state: 'open', title: 'Bug: malformed labels', labels: [{ name: 42 }], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/7/events` })],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([])],
    ]) });
    assert.equal(await run(['close', '7', '--done', 'shipped the fix', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  });
  await t.test('close rejects an invalid evidence URL', async () => {
    const { deps } = makeDeps({ gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, okJson({ state: 'open', title: 'Bug: invalid proof', labels: [{ name: 'type:bug' }], body: CLOSE_BODY, events_url: `https://api.github.com/repos/${REPO}/issues/7/events` })],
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
  const closed = { number: 91, title: 'closed', labels: [{ name: 'type:change' }], state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/91/events`, body: '## Acceptance criteria\n- [ ] AC1: x\n' };
  const { deps } = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue(closed, true)])],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([{ body: 'Log · verified: AC1 ✔ PR proof passed https://github.com/acme/widgets/pull/91', created_at: '2026-09-23T00:00:00Z' }])],
    [(a) => isCmd(a, 'api') && a[1].includes('/pulls/91'), { status: 1, stdout: '', stderr: 'gone' }],
  ]) });
  assert.equal(await run(['report', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
});

test('report: an ordinary Answer pointer alone leaves unproved acceptance open in the audit', async () => {
  const issue = {
    number: 47,
    title: 'Task: owner decision',
    labels: [{ name: 'type:task' }],
    body: `Answer: owner decision https://example.com/decision\n\n${CLOSE_BODY}`,
    closed_at: '2026-09-24T00:00:00Z',
    updated_at: '2026-09-24T00:00:00Z',
  };
  const { deps, stdout } = reportDeps({ closed: [issue] });
  const base = deps.gh;
  deps.gh = (args, options) => {
    if (isCmd(args, 'api') && args[1] === `repos/${REPO}/issues/47/comments`) {
      return okJson([
        { body: 'Owner approved the scope', created_at: '2026-09-23T11:00:00Z', html_url: `https://github.com/${REPO}/issues/47#issuecomment-123` },
        { body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-23T12:00:00Z', html_url: `https://github.com/${REPO}/issues/47#issuecomment-124` },
      ]);
    }
    return base(args, options);
  };
  assert.equal(await run(['report', '--repo', REPO, '--json'], deps), EXIT_CODES.INCOMPLETE);
  assert.deepEqual(JSON.parse(stdout.text()).closedWithMissingEvidence, [{ number: 47, missing: ['2'] }]);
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
    events_url: `https://api.github.com/repos/${REPO}/issues/46/events`,
    body: '## Success criteria\nThe production page passes.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
  };
  const { deps, stdout } = reportDeps({ closed: [issue] });
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue({ ...issue, state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/46/events` }, true)])],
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
    events_url: `https://api.github.com/repos/${REPO}/issues/47/events`,
    body: '## Success criteria\nThe production page passes.\n\n## Acceptance criteria\n- [ ] AC1: fixed\n',
  };
  const { deps, stdout } = reportDeps({ closed: [issue] });
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue({ ...issue, state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/47/events` }, true)])],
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
    events_url: `https://api.github.com/repos/${REPO}/issues/48/events`,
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
    events_url: `https://api.github.com/repos/${REPO}/issues/99/events`,
    body: '## What to confirm\nSuccess criteria for #7: odds page loads correctly\n\n## Check when\n2026-10-01\n\n## How to check\nOpen https://example.com/deployed and record pass, fail or inconclusive.\n',
    parent: { number: 7, html_url: `https://github.com/${REPO}/issues/7`, url: `https://api.github.com/repos/${REPO}/issues/7` },
  };
  const childComment = { body: 'Done: pass: production check passed https://example.com/proof\nEvidence: canonical live check https://example.com/proof\nClosure key: 50a16cbb6a4359cc', created_at: '2026-09-30T12:00:00Z', html_url: `https://github.com/${REPO}/issues/99#issuecomment-3` };
  const { deps, stdout } = reportDeps({ closed: [parent] });
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue({ ...parent, state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/7/events` }, true)])],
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
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue({ ...parent, state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/7/events` }, true)])],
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
    closed_at: '2026-10-01T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/99/events`,
    body: '## What to confirm\nSuccess criteria for #7: odds page loads correctly\n\n## Check when\n2026-10-01\n\n## How to check\nOpen https://example.com/deployed and record pass, fail or inconclusive.\n',
    parent: { number: 7, html_url: `https://github.com/${REPO}/issues/7`, url: `https://api.github.com/repos/${REPO}/issues/7` },
  };
  const { deps } = reportDeps({ closed: [parent] });
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue({ ...parent, state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/7/events` }, true)])],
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
    closed_at: '2026-10-01T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/99/events`,
    body: '## What to confirm\nSuccess criteria for #7: odds page loads correctly\n\n## Check when\n2026-10-01\n\n## How to check\nOpen https://example.com/deployed and record pass, fail or inconclusive.\n',
    parent: { number: 7, html_url: `https://github.com/${REPO}/issues/7`, url: `https://api.github.com/repos/${REPO}/issues/7` },
  };
  const { deps } = reportDeps({ closed: [parent] });
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), validSearchEnvelope([])],
    [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aclosed'), validSearchEnvelope([completeSearchIssue({ ...parent, state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/7/events` }, true)])],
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
  const closed = { number: 91, title: 'closed', labels: [{ name: 'type:change' }], state_reason: 'completed', closed_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', events_url: `https://api.github.com/repos/${REPO}/issues/91/events`, body: '## Acceptance criteria\n- [ ] AC1: x\n' };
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
      [(a) => isCmd(a, 'api') && a[1].startsWith('repos/') && a[1].includes('/labels'), okJson([{ name: 'type:bug' }])],
      [(a) => isCmd(a, 'label', 'create'), (a) => { created.push(a[2]); return { status: 0, stdout: '', stderr: '' }; }],
    ]),
  });
  const code = await run(['setup', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.ok(!created.includes('type:bug'), 'must not recreate an existing label');
  assert.ok(created.includes('type:change'));
  assert.ok(created.includes('needs:owner'));
  assert.equal(created.length, 6);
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
      body: `Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1
AC2 ✔ regression passed https://github.com/${REPO}/pull/12`,
    }] });
    const gh = deps.gh;
    deps.gh = (args, opts) => args[1] === `repos/${REPO}/pulls/12`
      ? okPrJson(12, { title: 'Deliver the fix', body, merged_at: '2026-09-25T11:00:00Z' }) : gh(args, opts);
    assert.equal(await run(['close', '7', '--done', 'shipped', '--dry-run', '--repo', REPO], deps), accepted ? EXIT_CODES.OK : EXIT_CODES.INCOMPLETE);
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
    const verified = options.success ? [{ body: 'Log · verified: AC1 ✔ scenario passed https://github.com/acme/widgets/issues/1\nAC2 ✔ regression passed https://x/2', created_at: '2026-09-23T10:00:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-1` }] : [];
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

// Regression coverage for issues #10, #12 and #27.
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

test('claim owner: legacy adoption needs handoff; malformed and duplicate records refuse even stale', async (t) => {
  for (const body of ['Log · claimed: shared display', ownerBody() + '\nClaim owner: {}', ownerBody().replace(/Claim owner:.*/, 'Claim owner: {bad'), ownerBody() + '\nClaim owner: ' + JSON.stringify({ version: 1, ...NATIVE_OWNER, nativeId: 'other' })]) {
    await t.test(body, async () => {
      const isLegacy = !body.includes('Claim owner:');
      const ctx = claimDeps({ comments: [{ body, created_at: isLegacy ? '2026-09-25T11:00:00Z' : '2026-09-01T00:00:00Z' }] });
      assert.equal(await run(ownerArgs(ctx), ctx.deps), EXIT_CODES.CLAIM_LOST);
      assert.equal(postedClaims(ctx).length, 0);
    });
  }
  const ctx = claimDeps({ comments: [
    { body: 'Log · claimed: shared display', created_at: '2026-09-25T10:00:00Z' },
    { body: 'Log · handoff: ownership reconciled; stopped, next chat; no uncommitted work', created_at: '2026-09-25T11:00:00Z' },
  ] });
  assert.equal(await run(ownerArgs(ctx), ctx.deps), EXIT_CODES.OK);
  assert.equal(postedClaims(ctx).length, 1);
});

test('claim owner: stale takeover, cross-host absolute path and dry-run preserve safeguards', async () => {
  const ctx = claimDeps({ comments: [{ body: ownerBody({ ...NATIVE_OWNER, nativeId: 'old' }), created_at: '2026-09-01T00:00:00Z' }] });
  assert.equal(await run(ownerArgs(ctx, { ...NATIVE_OWNER, cwd: 'C:\\repo\\widgets' }), ctx.deps), EXIT_CODES.OK);
  assert.match(postedClaims(ctx)[0].at(-1), /took over a claim quiet since/);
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
        const ctx = claimDeps({ comments: [{ body: `Log · claimed: shared display\n${marker}`, created_at: '2026-09-01T00:00:00Z' }] });
        const args = suppliedOwner ? ownerArgs(ctx) : ['claim', '5', '--repo', REPO, '--as', 'shared display'];
        assert.equal(await run(args, ctx.deps), EXIT_CODES.CLAIM_LOST);
        assert.match(ctx.stderr.text(), /invalid or conflicting Claim owner/);
        assert.equal(postedClaims(ctx).length, 0);
      });
    }
  }
});


test('verifier F001: internal whitespace in owner marker refuses legacy admission', async (t) => {
  for (const separator of ['  ', '\t']) {
    for (const suppliedOwner of [false, true]) {
      await t.test(`separator=${JSON.stringify(separator)}, suppliedOwner=${suppliedOwner}`, async () => {
        const ctx = claimDeps({ comments: [{ body: `Log · claimed: shared display\nClaim${separator}owner: {bad`, created_at: '2026-09-01T00:00:00Z' }] });
        const args = suppliedOwner ? ownerArgs(ctx) : ['claim', '5', '--repo', REPO, '--as', 'shared display'];
        assert.equal(await run(args, ctx.deps), EXIT_CODES.CLAIM_LOST);
        assert.match(ctx.stderr.text(), /invalid or conflicting Claim owner/);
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
