import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { citesOwnerDecisionWithoutWords } from './issue-log.mjs';
import { EXIT_CODES, run } from './issue.mjs';

const REPO = 'acme/widgets';
const OWNER_WORDS = 'https://github.com/acme/widgets/issues/5#issuecomment-123456';

const okJson = (data) => ({ status: 0, stdout: JSON.stringify(data), stderr: '' });

// A recorded fake of the two reads `state` and `log` make; any other gh call fails the test loudly.
function context({ body = '', comments = [] }) {
  const root = fs.mkdtempSync(join(os.tmpdir(), 'tw-owner-hold-'));
  fs.mkdirSync(join(root, '.git'));
  const out = [];
  const err = [];
  const issue = {
    number: 7, state: 'open', title: 'Apply migration 0034', body, labels: [],
    html_url: `https://github.com/${REPO}/issues/7`, url: `https://api.github.com/repos/${REPO}/issues/7`,
  };
  const gh = (args) => {
    if (args[0] === 'api' && args[1] === `repos/${REPO}/issues/7`) return okJson(issue);
    if (args[0] === 'api' && args[1] === `repos/${REPO}/issues/7/comments`) return okJson(comments);
    throw new Error(`unexpected gh call: gh ${args.join(' ')}`);
  };
  return {
    root,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
    stdout: () => out.join(''),
    stderr: () => err.join(''),
    deps: {
      gh, git: () => ({ status: 1, stdout: '', stderr: '' }), fs, now: () => new Date('2026-12-10T01:00:00Z'),
      cwd: () => root, stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => err.push(s) },
      tmpdir: () => root, scriptPath: () => '/fake/issue.mjs',
    },
  };
}

const WARNING = /WARNING: .*cites an owner decision but links none of the owner's words[\s\S]*link the owner's words[\s\S]*or remove the hold/;

test('citesOwnerDecisionWithoutWords flags the citation only when no owner words are linked', () => {
  assert.equal(citesOwnerDecisionWithoutWords('Apply after release v2.0 (owner decision).'), true);
  assert.equal(citesOwnerDecisionWithoutWords("per the owner's decision, wait"), true);
  assert.equal(citesOwnerDecisionWithoutWords('decided by the owner'), true);
  assert.equal(citesOwnerDecisionWithoutWords('both owner decisions say wait'), true);
  assert.equal(citesOwnerDecisionWithoutWords('a decision by the owner'), true);
  assert.equal(citesOwnerDecisionWithoutWords('two decisions by the owner'), true);
  assert.equal(citesOwnerDecisionWithoutWords(`Held (owner decision).\n\nUnrelated: ${OWNER_WORDS}`), true);
  assert.equal(citesOwnerDecisionWithoutWords('Held (owner decision).\n> remove all artificial blockers and delays\n\nOther paragraph.'), false);
  assert.equal(citesOwnerDecisionWithoutWords(`Owner decision: ${OWNER_WORDS}`), false);
  assert.equal(citesOwnerDecisionWithoutWords('owner decision\n> remove all artificial blockers and delays'), false);
  assert.equal(citesOwnerDecisionWithoutWords('owner decision, said "remove all artificial blockers"'), false);
  assert.equal(citesOwnerDecisionWithoutWords('owner decision on Decide: #5'), false);
  assert.equal(citesOwnerDecisionWithoutWords('waiting until the quiet window after release v2.0'), false);
  assert.equal(citesOwnerDecisionWithoutWords(undefined), false);
});

test('state "waiting until" warns when the issue cites an owner decision with no owner words, and still succeeds', async (t) => {
  const ctx = context({ body: 'Apply 0034 in a quiet window after release v2.0 (owner decision).' });
  t.after(ctx.cleanup);
  const code = await run(['state', '7', 'waiting until 2026-12-20', '--repo', REPO, '--dry-run'], ctx.deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(ctx.stderr(), WARNING);
  assert.match(ctx.stdout(), /Next state: waiting until 2026-12-20/);
});

test('state "waiting until" still warns when an unrelated owner-comment link sits elsewhere in the body', async (t) => {
  const ctx = context({ body: `Apply 0034 in a quiet window (owner decision).\n\nUnrelated background: ${OWNER_WORDS}` });
  t.after(ctx.cleanup);
  assert.equal(await run(['state', '7', 'waiting until 2026-12-20', '--repo', REPO, '--dry-run'], ctx.deps), EXIT_CODES.OK);
  assert.match(ctx.stderr(), WARNING);
});

test('state "waiting until" also reads the latest comment', async (t) => {
  const ctx = context({ comments: [{ id: 1, body: 'Held per the owner decision.', user: { login: 'agent' }, created_at: '2026-12-10T00:00:00Z' }] });
  t.after(ctx.cleanup);
  assert.equal(await run(['state', '7', 'waiting until 2026-12-20', '--repo', REPO, '--dry-run'], ctx.deps), EXIT_CODES.OK);
  assert.match(ctx.stderr(), WARNING);
});

test('state "waiting until" is quiet when the owner words are linked, when no owner decision is cited, and for other states', async (t) => {
  const linked = context({ body: `Owner decision: ${OWNER_WORDS}` });
  t.after(linked.cleanup);
  assert.equal(await run(['state', '7', 'waiting until 2026-12-20', '--repo', REPO, '--dry-run'], linked.deps), EXIT_CODES.OK);
  assert.doesNotMatch(linked.stderr(), /WARNING/);

  const plain = context({ body: 'Review on the release date.' });
  t.after(plain.cleanup);
  assert.equal(await run(['state', '7', 'waiting until 2026-12-20', '--repo', REPO, '--dry-run'], plain.deps), EXIT_CODES.OK);
  assert.doesNotMatch(plain.stderr(), /WARNING/);

  const ready = context({ body: 'Apply later (owner decision).' });
  t.after(ready.cleanup);
  assert.equal(await run(['state', '7', 'ready', '--repo', REPO, '--dry-run'], ready.deps), EXIT_CODES.OK);
  assert.doesNotMatch(ready.stderr(), /WARNING/);
});

test('log handoff and log blocked warn on an unlinked owner decision, keep their exit code, and stay quiet when linked', async (t) => {
  const text = 'stopped; next: apply 0034 after release v2.0 per the owner decision; uncommitted: none';
  // A handoff with no claim ends in the helper's own usual refusal; the warning must not change that code.
  const handoff = context({});
  t.after(handoff.cleanup);
  const handoffCode = await run(['log', '7', 'handoff', text, '--state', 'waiting until 2026-12-20', '--repo', REPO, '--dry-run'], handoff.deps);
  assert.match(handoff.stderr(), WARNING);

  const linked = context({});
  t.after(linked.cleanup);
  const linkedCode = await run(['log', '7', 'handoff', `${text} ${OWNER_WORDS}`, '--state', 'waiting until 2026-12-20', '--repo', REPO, '--dry-run'], linked.deps);
  assert.doesNotMatch(linked.stderr(), /WARNING/);
  assert.equal(handoffCode, EXIT_CODES.CLAIM_LOST);
  assert.equal(linkedCode, EXIT_CODES.CLAIM_LOST);

  const blocked = context({});
  t.after(blocked.cleanup);
  assert.equal(await run(['log', '7', 'blocked', 'waiting on the owner decision about the quiet window', '--repo', REPO, '--dry-run'], blocked.deps), EXIT_CODES.OK);
  assert.match(blocked.stdout(), WARNING);
});
