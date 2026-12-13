import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EXIT_CODES, run } from './issue.mjs';

const REPO = 'acme/widgets';

function okJson(data) {
  return { status: 0, stdout: JSON.stringify(data), stderr: '' };
}

function issueJson(number, overrides = {}) {
  return {
    number,
    state: 'open',
    title: `Issue #${number}`,
    body: '',
    labels: [],
    html_url: `https://github.com/${REPO}/issues/${number}`,
    url: `https://api.github.com/repos/${REPO}/issues/${number}`,
    ...overrides,
  };
}

function makeTestContext(routes) {
  const root = fs.mkdtempSync(join(os.tmpdir(), 'tw-advisory-'));
  const tmpDir = join(root, 'tmp');
  fs.mkdirSync(join(root, '.git'));
  fs.mkdirSync(tmpDir);
  const out = [];
  const err = [];
  const gh = (args) => {
    for (const [pred, resp] of routes) {
      if (pred(args)) return typeof resp === 'function' ? resp(args) : resp;
    }
    throw new Error(`No gh route matched: gh ${args.join(' ')}`);
  };
  return {
    root,
    stdout: () => out.join(''),
    stderr: () => err.join(''),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
    deps: {
      gh,
      git: () => ({ status: 1, stdout: '', stderr: '' }),
      fs,
      now: () => new Date('2026-12-06T01:00:00Z'),
      cwd: () => root,
      stdout: { write: (s) => out.push(s) },
      stderr: { write: (s) => err.push(s) },
      tmpdir: () => tmpDir,
      scriptPath: () => '/fake/issue.mjs',
    },
  };
}

const isCmd = (args, ...prefix) => prefix.every((p, i) => args[i] === p);
const noDuplicates = [(a) => isCmd(a, 'api', '-X', 'GET', 'search/issues') && a.some((x) => x.includes('in:title')), okJson({ items: [] })];
const zeroBacklog = [(a) => isCmd(a, 'api', '-X', 'GET', 'search/issues') && a.some((x) => x.includes('is:issue is:open')), okJson({ incomplete_results: false, total_count: 0, items: [] })];
const createOk = [(a) => isCmd(a, 'issue', 'create'), { status: 0, stdout: `https://github.com/${REPO}/issues/99\n`, stderr: '' }];
const editOk = [(a) => isCmd(a, 'issue', 'edit'), { status: 0, stdout: '', stderr: '' }];

const CHANGE_BASE = [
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

const CHANGE_WITH_OUTCOME = `## Outcome\nOperators see a clear advisory when an epic child lacks an outcome.\n\n${CHANGE_BASE}`;
const CHANGE_EMPTY_OUTCOME = `## Outcome\n<fill in outcome>\n\n${CHANGE_BASE}`;

test('new --parent and link --parent: epic ancestry checks substantive ## Outcome and distinguishes wrong vs unknown without blocking', async (t) => {
  const epic10 = okJson(issueJson(10, { title: 'Epic', labels: [{ name: 'type:epic' }] }));
  const change20UnderEpic10 = okJson(issueJson(20, {
    title: 'Mid change',
    body: CHANGE_WITH_OUTCOME,
    labels: [{ name: 'type:change' }],
    parent: { number: 10, html_url: `https://github.com/${REPO}/issues/10`, url: `https://api.github.com/repos/${REPO}/issues/10` },
  }));

  // 1. Valid multi-hop epic ancestry + substantive ## Outcome -> no advisory.
  {
    const ctx = makeTestContext([
      noDuplicates,
      zeroBacklog,
      [(a) => isCmd(a, 'api', `repos/${REPO}/issues/20`), change20UnderEpic10],
      [(a) => isCmd(a, 'api', `repos/${REPO}/issues/10`), epic10],
      createOk,
    ]);
    t.after(ctx.cleanup);
    const bodyPath = join(ctx.root, 'valid.md');
    fs.writeFileSync(bodyPath, CHANGE_WITH_OUTCOME);
    assert.equal(await run(['new', 'change', 'Child outcome', '--parent', '20', '--repo', REPO, '--body-file', bodyPath], ctx.deps), EXIT_CODES.OK);
    assert.doesNotMatch(ctx.stdout(), /Advisory/);
  }

  // 2. Missing / empty ## Outcome under known native epic -> non-blocking advisory.
  for (const [label, body] of [['missing', CHANGE_BASE], ['empty', CHANGE_EMPTY_OUTCOME]]) {
    const ctx = makeTestContext([
      noDuplicates,
      zeroBacklog,
      [(a) => isCmd(a, 'api', `repos/${REPO}/issues/10`), epic10],
      createOk,
    ]);
    t.after(ctx.cleanup);
    const bodyPath = join(ctx.root, `${label}.md`);
    fs.writeFileSync(bodyPath, body);
    assert.equal(await run(['new', 'change', 'Child outcome', '--parent', '10', '--repo', REPO, '--body-file', bodyPath], ctx.deps), EXIT_CODES.OK);
    assert.match(ctx.stdout(), /Advisory \(missing substantive ## Outcome\):/, label);
  }

  // 3. Standalone / legacy parent (404 on /parent) -> no advisory.
  {
    const ctx = makeTestContext([
      noDuplicates,
      zeroBacklog,
      [(a) => isCmd(a, 'api', `repos/${REPO}/issues/30`), okJson(issueJson(30, { labels: [{ name: 'type:task' }] }))],
      [(a) => isCmd(a, 'api', `repos/${REPO}/issues/30/parent`), { status: 1, stdout: '', stderr: 'HTTP 404: Not Found' }],
      createOk,
    ]);
    t.after(ctx.cleanup);
    const bodyPath = join(ctx.root, 'standalone.md');
    fs.writeFileSync(bodyPath, CHANGE_BASE);
    assert.equal(await run(['new', 'change', 'Standalone', '--parent', '30', '--repo', REPO, '--body-file', bodyPath], ctx.deps), EXIT_CODES.OK);
    assert.doesNotMatch(ctx.stdout(), /Advisory/);
  }

  // 4. Malformed ancestry (wrong) -> malformed URL and cycle.
  {
    const ctx = makeTestContext([
      noDuplicates,
      zeroBacklog,
      [(a) => isCmd(a, 'api', `repos/${REPO}/issues/40`), okJson(issueJson(40, { parent_issue_url: 'not-a-url' }))],
      createOk,
    ]);
    t.after(ctx.cleanup);
    const bodyPath = join(ctx.root, 'malformed.md');
    fs.writeFileSync(bodyPath, CHANGE_BASE);
    assert.equal(await run(['new', 'change', 'Bad parent', '--parent', '40', '--repo', REPO, '--body-file', bodyPath], ctx.deps), EXIT_CODES.OK);
    assert.match(ctx.stdout(), /Advisory \(wrong parent ancestry\):/);
  }
  {
    const ctx = makeTestContext([
      [(a) => isCmd(a, 'api', `repos/${REPO}/issues/51`), okJson(issueJson(51, {
        parent: { number: 50, html_url: `https://github.com/${REPO}/issues/50`, url: `https://api.github.com/repos/${REPO}/issues/50` },
      }))],
      editOk,
    ]);
    t.after(ctx.cleanup);
    assert.equal(await run(['link', '50', '--parent', '51', '--repo', REPO], ctx.deps), EXIT_CODES.OK);
    assert.match(ctx.stdout(), /Advisory \(wrong parent ancestry\):.*loops back to #50/);
  }

  // 5. Uncertain / unreadable ancestry (unknown) -> non-404 /parent failure.
  {
    const ctx = makeTestContext([
      [(a) => isCmd(a, 'api', `repos/${REPO}/issues/60`), okJson(issueJson(60, { labels: [{ name: 'type:task' }] }))],
      [(a) => isCmd(a, 'api', `repos/${REPO}/issues/60/parent`), { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' }],
      editOk,
    ]);
    t.after(ctx.cleanup);
    assert.equal(await run(['link', '61', '--parent', '60', '--repo', REPO], ctx.deps), EXIT_CODES.OK);
    assert.match(ctx.stdout(), /Advisory \(unknown parent ancestry\):/);
  }

  // 6. link --parent on existing type:change missing ## Outcome under epic #10 -> advisory.
  {
    const ctx = makeTestContext([
      [(a) => isCmd(a, 'api', `repos/${REPO}/issues/10`), epic10],
      [(a) => isCmd(a, 'api', `repos/${REPO}/issues/70`), okJson(issueJson(70, { body: CHANGE_BASE, labels: [{ name: 'type:change' }] }))],
      editOk,
    ]);
    t.after(ctx.cleanup);
    assert.equal(await run(['link', '70', '--parent', '10', '--repo', REPO], ctx.deps), EXIT_CODES.OK);
    assert.match(ctx.stdout(), /Advisory \(missing substantive ## Outcome\):/);
  }
});

test('ready lists an eligible issue after reading its claim comments and timeline', async (t) => {
  const issue = issueJson(7, { created_at: '2026-12-05T12:00:00Z', updated_at: '2026-12-05T12:00:00Z' });
  const issueRoute = `repos/${REPO}/issues/7`;
  const ctx = makeTestContext([
    [(a) => isCmd(a, 'api') && a[1].startsWith('search/issues?'), okJson({
      incomplete_results: false, total_count: 1, items: [issue],
    })],
    [(a) => isCmd(a, 'api', `${issueRoute}/dependencies/blocked_by`), okJson([])],
    [(a) => isCmd(a, 'api', `${issueRoute}/comments`), okJson([])],
    [(a) => isCmd(a, 'api', `${issueRoute}/timeline`), okJson([])],
  ]);
  t.after(ctx.cleanup);

  const code = await run(['ready', '--limit', '1', '--json', '--repo', REPO], ctx.deps);

  assert.equal(code, EXIT_CODES.OK, ctx.stderr());
  const result = JSON.parse(ctx.stdout());
  assert.equal(result.complete, true);
  assert.deepEqual(result.ready.map(({ number, startedBefore }) => ({ number, startedBefore })), [
    { number: 7, startedBefore: false },
  ]);
});
