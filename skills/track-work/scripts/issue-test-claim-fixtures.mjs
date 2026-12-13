import support from './issue-test-support.mjs';
import searchFixtures from './issue-test-search-fixtures.mjs';

const { REPO, run, activeClaimStatus, isCmd, makeDeps, routerGh, okJson, writeFixture, rawArrayPages } = support;
const { completeSearchIssue, validSearchEnvelope } = searchFixtures;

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

function claimDeps({ comments, ourUrl = 'https://github.com/acme/widgets/issues/5#issuecomment-100', git, issueState = 'open', issueBody = '', issueLabels = [], timelines = [], timelineResult } = {}) {
  const currentComments = [...(comments || [])];
  const initialCommentCount = currentComments.length;
  return makeDeps({
    git: git || claimGitMock(),
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({ number: 5, state: issueState, title: 'task', body: issueBody, labels: issueLabels, html_url: `https://github.com/${REPO}/issues/5`, url: `https://api.github.com/repos/${REPO}/issues/5` })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5/dependencies/blocked_by`, okJson([])],
      [(a) => isCmd(a, 'api') && a[1].startsWith(`repos/${REPO}/commits?`), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), timelineResult ?? (() => okJson([
        ...timelines,
        ...currentComments.slice(initialCommentCount).map((comment) => ({ ...comment, event: 'commented' })),
      ]))],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(currentComments)],
      [(a) => isCmd(a, 'issue', 'comment'), (a) => {
        const id = 1000 + currentComments.length;
        currentComments.push({ id, body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:00:01Z', html_url: `https://github.com/${REPO}/issues/5#issuecomment-${id}` });
        return { status: 0, stdout: ourUrl + '\n', stderr: '' };
      }],
    ]),
  });
}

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
        [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({ number: 5, state: 'open', title: 'task', body: '', labels: [], html_url: `https://github.com/${REPO}/issues/5`, url: `https://api.github.com/repos/${REPO}/issues/5` })],
        [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5/dependencies/blocked_by`, okJson([])],
        [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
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

// #17092: these two used to count an unpushed or unidentifiable branch as idle; since #17685 no claim is taken over on age.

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

// Every refusal names an achievable exit. A held claim whose session is shown to have ended is released by
// `log N handoff "stopped (session gone): ..." --as "<claim identity>" --claim-token "<token>"` (token from
// `lease N --json`), the same exact-identity-and-token route a worker-exit wrapper uses. Holds name it, and it works.

// The claimant identity is another agent's text. The printed command must stay inert when pasted into a shell.

// Past the stale window the claim waits on GitHub, not on more quiet days.

// #17092: the claim identity is written into line-oriented comment bodies and compared exactly, so a value with a
// line break or control character can forge a `Claim token:` line or never match its own handoff. Every command
// that reads --as refuses it before any git or GitHub call.

// #17092 legacy handoff: a claim written before tokens existed has no `Claim token:` line. Its lease carries a
// deterministic synthetic token, and only an exact identity-and-token handoff releases it.

// log

// close

const NATIVE_OWNER = { provider: 'codex', nativeId: 'chat-one', host: 'host-one', cwd: '/repo/widgets', projectId: 'project-one' };

const ownerBody = (owner = NATIVE_OWNER) => `Log · claimed: shared display\nClaim token: original\nClaim owner: ${JSON.stringify({ version: 1, ...owner })}`;

const ownerArgs = (ctx, owner = NATIVE_OWNER) => ['claim', '5', '--repo', REPO, '--as', 'shared display', '--owner-file', writeFixture(ctx.repoDir, 'owner.json', JSON.stringify(owner))];

const postedClaims = (ctx) => ctx.deps.gh.calls.filter((a) => isCmd(a, 'issue', 'comment'));

// A malformed or duplicate owner record never counts as "mine". Age does not free it either (#17685); it moves
// by a handoff under its identity and token, the same route as any other claim.

// --- claims command and optional claim fields (FightCard #17146 slice 2) ---

const claimsCommentsCalls = (calls) => calls.filter((args) => args[0] === 'api' && /\/issues\/\d+\/comments$/.test(args[1]));

const FIELD_COMMENT = (calls) => calls.map((args) => args[args.indexOf('--body') + 1]).find((body) => /^Log · claimed/.test(body || ''));

// --- ready: one ordered answer to "what can I start" (FightCard #17250 slice 1) ---

function handoffHarness(blockers = [{ number: 43 }]) {
  const identity = 'feature-x · widgets';
  const comments = [{ body: `Log · claimed: ${identity}\nClaim token: 11111111-1111-4111-8111-111111111111`, created_at: '2026-09-25T11:00:00Z' }];
  const posted = [];
  const made = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({ number: 5, state: 'open', title: 'task', body: '', labels: [], html_url: `https://github.com/${REPO}/issues/5`, url: `https://api.github.com/repos/${REPO}/issues/5` })],
    [(a) => isCmd(a, 'api') && a[1].endsWith('/dependencies/blocked_by'), blockers === null
      ? { status: 1, stderr: 'HTTP 502', stdout: '' } : okJson(blockers.map(item => ({ url: `https://api.github.com/repos/${REPO}/issues/${item.number}`, ...item })))],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      const body = a[a.indexOf('--body') + 1];
      posted.push(body);
      comments.push({ body, created_at: '2026-09-25T12:00:00Z' });
      return { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' };
    }],
  ]) });
  const handoff = (text, ...extra) => run(['log', '5', 'handoff', text, '--as', identity, '--repo', REPO, ...extra], made.deps);
  return { ...made, comments, posted, handoff, setBlockers: value => { blockers = value; } };
}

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

// --- #71: whoever read an issue nobody holds can record its next state, in the same exact form, with no claim ---

const STATE_VALUES = ['ready', 'waiting #43', 'waiting until 2026-12-01', 'owner', 'verify #99'];

function stateHarness(initialComments = [], issueState = 'open', timeline = [], blockers = [{ number: 43 }]) {
  const comments = [...initialComments];
  const posted = [];
  const made = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, () => okJson({ number: 5, title: 'A started issue', labels: [], body: '', state: issueState, html_url: `https://github.com/${REPO}/issues/5`, url: `https://api.github.com/repos/${REPO}/issues/5` })],
    [(a) => isCmd(a, 'api') && a[1].endsWith('/dependencies/blocked_by'), blockers === null
      ? { status: 1, stderr: 'HTTP 502', stdout: '' } : okJson(blockers.map(item => ({ url: `https://api.github.com/repos/${REPO}/issues/${item.number}`, ...item })))],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson(timeline)],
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

// A claim can land while `state` runs; GitHub has no conditional comment, so the helper checks again right before
// the post and once after it.

function racingStateHarness(claimAppearsOnRead, failReadFrom = Infinity) {
  const claim = HELD_BY_SOMEONE[0];
  const posted = [];
  let reads = 0;
  const made = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, () => okJson({ number: 5, title: 'A started issue', labels: [], body: '', state: 'open', html_url: `https://github.com/${REPO}/issues/5`, url: `https://api.github.com/repos/${REPO}/issues/5` })],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => { reads += 1; if (reads >= failReadFrom) return { status: 1, stdout: '', stderr: 'HTTP 502' }; return okJson(reads >= claimAppearsOnRead ? [claim, ...posted.map((body) => ({ body, created_at: '2026-09-25T12:00:00Z' }))] : posted.map((body) => ({ body, created_at: '2026-09-25T12:00:00Z' }))); }],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => { posted.push(a[a.indexOf('--body') + 1]); return { status: 0, stdout: 'https://github.com/acme/widgets/issues/5#issuecomment-1\n', stderr: '' }; }],
  ]) });
  return { ...made, posted, run: () => run(['state', '5', 'ready', '--repo', REPO], made.deps) };
}

export default { a_bodyIndex, claimGitMock, claimDeps, runClaimRace, idleClaimDeps, IDLE_TOKEN, NOT_FOUND, idleAttempt, NATIVE_OWNER, ownerBody, ownerArgs, postedClaims, claimsCommentsCalls, FIELD_COMMENT, handoffHarness, HOSTILE_PROSE, STATE_VALUES, stateHarness, HELD_BY_SOMEONE, racingStateHarness };
