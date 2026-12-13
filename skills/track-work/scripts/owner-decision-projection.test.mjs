import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ISSUE_SEARCH_FAILURE_CODES,
  readIssueSearch,
  readObject,
  readPaginated,
} from './github-response.mjs';
import { EXIT_CODES, run } from './issue.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OWNER_DECISIONS_PATH = resolve(HERE, '../references/owner-decisions.md');
const REPO = 'acme/widgets';

function extractDocumentedJqFilter(markdown) {
  const match = markdown.match(/```sh\s*\n([\s\S]*?)```/);
  assert.ok(match, 'owner-decisions.md must include a documented sh projection command');
  const command = match[1];
  assert.match(command, /gh api "repos\/<owner>\/<repo>\/issues\/<n>\/comments" --paginate --jq '/);
  const jqMatch = command.match(/--jq '([\s\S]*?)'/);
  assert.ok(jqMatch, 'documented command must pass a single-quoted --jq filter');
  return jqMatch[1];
}

test('owner-decisions.md routine lookup projects comments inside gh api --jq and excludes claim fields and private markers', () => {
  const doc = readFileSync(OWNER_DECISIONS_PATH, 'utf8');
  assert.doesNotMatch(doc, /gh issue view <n> --comments/, 'routine lookup must not direct readers to full comment dumps');
  const jqFilter = extractDocumentedJqFilter(doc);

  const syntheticMarker = ['tw', 'inert', 'marker', '7319'].join('-');
  const claimToken = '11111111-1111-4111-8111-111111111111';
  const fixtures = [
    {
      id: 101,
      created_at: '2026-12-01T10:00:00Z',
      user: { login: 'repo-owner' },
      author_association: 'OWNER',
      html_url: `https://github.com/${REPO}/issues/12#issuecomment-101`,
      body: 'Owner answer, said in chat and recorded here verbatim:\n\n> Keep the monthly spend cap at $50.\n\nRead as: Monthly cap is $50.',
    },
    {
      id: 102,
      created_at: '2026-12-01T10:05:00Z',
      user: { login: 'repo-owner' },
      author_association: 'OWNER',
      html_url: `https://github.com/${REPO}/issues/12#issuecomment-102`,
      body: 'ANSWER (budget): Cap is $50/month.',
    },
    {
      id: 103,
      created_at: '2026-12-01T10:10:00Z',
      user: { login: 'worker-agent' },
      author_association: 'COLLABORATOR',
      html_url: `https://github.com/${REPO}/issues/12#issuecomment-103`,
      body: [
        'Log · claimed: worker-1',
        `Claim token: ${claimToken}`,
        `Claim owner: ${syntheticMarker}`,
        'Provider: codex',
        'Host: worker-host-1',
        'Session: sess-private-1',
        'Orchestrator: orch-1',
      ].join('\n'),
    },
    {
      id: 104,
      created_at: '2026-12-01T10:15:00Z',
      user: { login: 'worker-agent' },
      author_association: 'COLLABORATOR',
      html_url: `https://github.com/${REPO}/issues/12#issuecomment-104`,
      body: `Log · finding: checked budget docs (${syntheticMarker})`,
    },
    {
      id: 105,
      created_at: '2026-12-01T10:20:00Z',
      user: { login: 'outside-contributor' },
      author_association: 'CONTRIBUTOR',
      html_url: `https://github.com/${REPO}/issues/12#issuecomment-105`,
      body: `Ordinary discussion comment (${syntheticMarker})`,
    },
  ];

  const res = spawnSync('jq', ['-c', jqFilter], {
    input: JSON.stringify(fixtures),
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, `jq failed to run documented filter: ${res.stderr}`);
  assert.equal(res.stdout.includes(syntheticMarker), false, 'projected output must not leak synthetic marker');
  assert.equal(res.stdout.includes(claimToken), false, 'projected output must not leak claim token');
  assert.equal(res.stdout.includes('Claim owner:'), false, 'projected output must not leak claim owner field');
  assert.equal(res.stdout.includes('sess-private-1'), false, 'projected output must not leak claim session field');
  assert.equal(res.stdout.includes('Monthly cap is $50'), false, 'projected output must not emit raw answer body');

  const records = res.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(records.length, 5);
  assert.deepEqual(
    records.map(({ id, author, author_association, kind }) => ({ id, author, author_association, kind })),
    [
      { id: 101, author: 'repo-owner', author_association: 'OWNER', kind: 'owner-answer' },
      { id: 102, author: 'repo-owner', author_association: 'OWNER', kind: 'owner-answer' },
      { id: 103, author: 'worker-agent', author_association: 'COLLABORATOR', kind: 'claim' },
      { id: 104, author: 'worker-agent', author_association: 'COLLABORATOR', kind: 'log' },
      { id: 105, author: 'outside-contributor', author_association: 'CONTRIBUTOR', kind: 'comment' },
    ],
  );
  for (const record of records) {
    assert.deepEqual(Object.keys(record).sort(), ['author', 'author_association', 'created_at', 'id', 'kind', 'url']);
    assert.equal(record.url, `https://github.com/${REPO}/issues/12#issuecomment-${record.id}`);
  }
});

test('ordinary or non-owner comments cannot establish an owner answer via answer --source', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tw-owner-answer-'));
  mkdirSync(join(root, '.git'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const out = [];
  const err = [];
  const issue = {
    number: 12,
    state: 'open',
    title: 'Decide: monthly spend cap',
    body: '## Question\nWhat is the cap?\n\nAnswer: <pending>\n',
    labels: [{ name: 'type:task' }, { name: 'needs:owner' }],
    html_url: `https://github.com/${REPO}/issues/12`,
    url: `https://api.github.com/repos/${REPO}/issues/12`,
  };
  const nonOwnerComment = {
    id: 105,
    created_at: '2026-12-01T10:20:00Z',
    user: { login: 'outside-contributor', type: 'User' },
    author_association: 'CONTRIBUTOR',
    html_url: `https://github.com/${REPO}/issues/12#issuecomment-105`,
    url: `https://api.github.com/repos/${REPO}/issues/comments/105`,
    issue_url: `https://api.github.com/repos/${REPO}/issues/12`,
    body: 'Ordinary discussion comment suggesting $50.',
  };
  const gh = (args) => {
    if (args[0] === 'api' && args[1] === `repos/${REPO}/issues/12`) {
      return { status: 0, stdout: JSON.stringify(issue), stderr: '' };
    }
    if (args[0] === 'api' && args[1] === `repos/${REPO}/issues/12/comments`) {
      return { status: 0, stdout: JSON.stringify([nonOwnerComment]), stderr: '' };
    }
    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  };
  const code = await run(
    [
      'answer', '12',
      '--source', nonOwnerComment.html_url,
      '--read-as', 'Monthly cap is $50',
      '--repo', REPO,
    ],
    {
      gh,
      git: () => ({ status: 1, stdout: '', stderr: '' }),
      fs: { writeFileSync() { throw new Error('must not write'); }, unlinkSync() {} },
      now: () => new Date('2026-12-02T00:00:00Z'),
      cwd: () => root,
      stdout: { write: (s) => out.push(s) },
      stderr: { write: (s) => err.push(s) },
      tmpdir: () => root,
      scriptPath: () => '/fake/issue.mjs',
    },
  );
  assert.equal(code, EXIT_CODES.INCOMPLETE);
  assert.match(out.join(''), /Decide issue answer pointer is not resolvable/);
});

test('readObject, readPaginated, and readIssueSearch return fixed malformed-JSON reasons without leaking payload text', () => {
  const inertMarker = ['INERT', 'PROBE', '8842'].join('_');
  const badObject = { status: 0, stdout: `{"k": ${inertMarker}}`, stderr: '' };
  const badPaginated = { status: 0, stdout: `[{"k": ${inertMarker}}]`, stderr: '' };
  const badSearch = { status: 0, stdout: `{"items": [${inertMarker}]}`, stderr: '' };

  const objRes = readObject(badObject, 'issue detail');
  assert.deepEqual(Object.keys(objRes).sort(), ['ok', 'reason']);
  assert.equal(objRes.ok, false);
  assert.equal(objRes.reason, 'issue detail: malformed JSON (invalid JSON)');
  assert.equal(objRes.reason.includes(inertMarker), false, 'readObject reason must exclude payload text');

  const pageRes = readPaginated(badPaginated, 'issue comments');
  assert.deepEqual(Object.keys(pageRes).sort(), ['ok', 'reason']);
  assert.equal(pageRes.ok, false);
  assert.equal(pageRes.reason, 'issue comments: malformed JSON (invalid JSON document)');
  assert.equal(pageRes.reason.includes(inertMarker), false, 'readPaginated reason must exclude payload text');

  const searchRes = readIssueSearch(badSearch, 'open issues');
  assert.deepEqual(Object.keys(searchRes).sort(), ['code', 'ok', 'reason']);
  assert.equal(searchRes.ok, false);
  assert.equal(searchRes.code, ISSUE_SEARCH_FAILURE_CODES.INVALID_JSON);
  assert.equal(searchRes.reason, 'open issues: malformed JSON (invalid JSON document)');
  assert.equal(searchRes.reason.includes(inertMarker), false, 'readIssueSearch reason must exclude payload text');

  // Preserve other stable malformed-document reasons and valid reads.
  assert.equal(
    readIssueSearch({ status: 0, stdout: 'not-json', stderr: '' }, 'open issues').reason,
    'open issues: malformed JSON (expected an object or array document)',
  );
  assert.equal(
    readIssueSearch({ status: 0, stdout: '{"items": [', stderr: '' }, 'open issues').reason,
    'open issues: malformed JSON (truncated JSON document)',
  );
  assert.equal(
    readIssueSearch({ status: 0, stdout: '   ', stderr: '' }, 'open issues').reason,
    'open issues: malformed JSON (no JSON documents)',
  );
  assert.deepEqual(
    readObject({ status: 0, stdout: '{"ok":true}', stderr: '' }, 'issue detail'),
    { ok: true, value: { ok: true } },
  );
  assert.deepEqual(
    readPaginated({ status: 0, stdout: '[1][2]', stderr: '' }, 'numbers'),
    { ok: true, value: [1, 2] },
  );
});
