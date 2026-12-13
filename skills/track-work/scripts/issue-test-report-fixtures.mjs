import support from './issue-test-support.mjs';
import claimFixtures from './issue-test-claim-fixtures.mjs';
import searchFixtures from './issue-test-search-fixtures.mjs';
import { hasCanonicalIssueCommentIdentity } from './github-response.mjs';

const { REPO, fs, join, isCmd, makeDeps, routerGh, okJson, rawArrayPages, rawJsonDocuments, emptyComments } = support;
const { rawSearch, completeSearchIssue, validSearchEnvelope } = searchFixtures;
const { claimGitMock } = claimFixtures;

function claimsScenario(entries) {
  const issues = entries.map((entry) => completeSearchIssue({ number: entry.number, title: entry.title, labels: [], body: '' }));
  const comments = new Map(entries.map((entry) => [entry.number, okJson(entry.comments)]));
  const timelines = new Map(entries.filter((entry) => entry.timeline).map((entry) => [entry.number, entry.timeline]));
  return claimsOnlyDeps({ issues, comments, timelines });
}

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

// setup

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

function extractMockComments(response, repo, number) {
  if (Array.isArray(response)) {
    return response.every((item) => hasCanonicalIssueCommentIdentity(item, repo, number)) ? response : null;
  }
  if (!response || typeof response === 'function' || response.status !== 0 || response.error || response.signal) {
    return null;
  }
  try {
    const parsed = JSON.parse(response.stdout);
    if (!Array.isArray(parsed)) return null;
    return parsed.every((item) => hasCanonicalIssueCommentIdentity(item, repo, number)) ? parsed : null;
  } catch {
    return null;
  }
}

function toGraphqlCommentNode(comment) {
  return {
    databaseId: comment.id,
    body: comment.body,
    createdAt: comment.created_at,
    updatedAt: comment.updated_at || comment.created_at,
    url: comment.html_url,
    author: comment.user === null ? null : { login: comment.user?.login || 'worker-bot' },
  };
}

function claimsBatchResponse(args, { comments = new Map(), timelines = new Map(), failTimeline = new Set(), repo = REPO } = {}) {
  const queryArg = args.find((arg) => typeof arg === 'string' && arg.startsWith('query='));
  const query = queryArg ? queryArg.slice('query='.length) : '';
  const includesComments = query.includes('comments(first:');
  const repository = { nameWithOwner: repo };
  for (const match of query.matchAll(/n(\d+):\s*issue\(number:\s*(\d+)\)/g)) {
    const number = Number(match[2]);
    if (!includesComments) {
      if (failTimeline.has(number)) {
        repository[`n${number}`] = null;
        continue;
      }
      const reopens = (timelines.get(number) || []).filter((event) => String(event?.event || '').toLowerCase() === 'reopened');
      repository[`n${number}`] = {
        number,
        state: 'OPEN',
        reopens: {
          totalCount: reopens.length,
          pageInfo: { hasNextPage: false },
          nodes: reopens.length ? [{ __typename: 'ReopenedEvent' }] : [],
        },
      };
      continue;
    }
    const list = comments.has(number) ? extractMockComments(comments.get(number), repo, number) : null;
    if (!list) {
      repository[`n${number}`] = null;
      continue;
    }
    const reopens = (timelines.get(number) || []).filter((event) => String(event?.event || '').toLowerCase() === 'reopened');
    repository[`n${number}`] = {
      number,
      state: 'OPEN',
      url: `https://github.com/${repo}/issues/${number}`,
      createdAt: '2026-09-01T00:00:00Z',
      updatedAt: '2026-09-25T11:00:00Z',
      comments: {
        totalCount: list.length,
        pageInfo: { hasNextPage: list.length > 100 },
        nodes: list.slice(0, 100).map(toGraphqlCommentNode),
      },
      reopens: failTimeline.has(number) ? null : {
        totalCount: reopens.length,
        pageInfo: { hasNextPage: false },
        nodes: reopens.length ? [{ __typename: 'ReopenedEvent' }] : [],
      },
    };
  }
  return okJson({ data: { repository } });
}

function claimsOnlyDeps({ issues = [], searchResult, comments = new Map(), repoResult, timelines = new Map(), failTimeline = new Set(), graphqlBatch } = {}) {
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
    if (args[0] === 'api' && args[1] === 'graphql') {
      if (graphqlBatch !== undefined) return typeof graphqlBatch === 'function' ? graphqlBatch(args) : graphqlBatch;
      return claimsBatchResponse(args, { comments, timelines, failTimeline });
    }
    if (args[0] === 'api' && String(args[1]).includes('/commits?')) return okJson([]);
    const timeline = String(args[1] || '').match(/\/issues\/(\d+)\/timeline(?:\?|$)/);
    if (timeline) {
      const number = Number(timeline[1]);
      return failTimeline.has(number) ? { status: 1, stdout: '', stderr: 'boom' } : okJson(timelines.get(number) || []);
    }
    const match = String(args[1] || '').match(/\/issues\/(\d+)\/comments(?:\?|$)/);
    if (match) {
      const response = comments.get(Number(match[1]));
      return typeof response === 'function' ? response(args) : response;
    }
    throw new Error('unplanned async GitHub route');
  };
  return { deps, stdout, stderr, calls };
}

// --- answer ---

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

// --- sweep: list held quiet claims (never releases) and finished parents ---

function sweepDeps({ claims = new Map(), parents = [], subIssues = new Map(), commits = [], parentBodies = new Map(), timelines = new Map(), failTimeline = new Set() } = {}) {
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
    [(a) => isCmd(a, 'api') && a[1] === 'graphql', (a) => claimsBatchResponse(a, { comments, timelines, failTimeline })],
    [(a) => isCmd(a, 'api') && /issues\/(\d+)\/timeline/.test(a[1]), (a) => {
      const number = Number(a[1].match(/issues\/(\d+)\/timeline/)[1]);
      return failTimeline.has(number) ? { status: 1, stdout: '', stderr: 'boom' } : okJson(timelines.get(number) || []);
    }],
    [(a) => isCmd(a, 'api') && /issues\/\d+\/comments/.test(a[1]) && parentBodies.has(Number(a[1].match(/issues\/(\d+)\//)[1])), (a) => rawArrayPages([parentBodies.get(Number(a[1].match(/issues\/(\d+)\//)[1])).comments || []])],
    [(a) => isCmd(a, 'api') && /\/sub_issues$/.test(a[1]), (a) => okJson(subIssues.get(Number(a[1].match(/issues\/(\d+)\//)[1])) || [])],
    [(a) => isCmd(a, 'api') && /\/comments(?:\?|$)/.test(a[1]), (a) => rawArrayPages([comments.get(Number(a[1].match(/issues\/(\d+)\//)[1])) || []])],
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

// --- flow measures: report-only numbers from history ---

// Reports, never fails: growth of the skill text must not block a push. The message names the fix.

// --- claim holds: a claim moves on evidence about its session, never on age, silence or a lookup ---
// The helper never decides a session is gone. Another session's claim moves only by a handoff under its exact
// identity and token: the holder's own, or one recorded by someone holding evidence that the session ended.

// --- #67: a stop names what the issue waits for; read commands show started work nobody holds ---

// A handoff states its next state in one exact form: `--state <value>`. The helper checks only that value;
// nothing is recognised from the handoff prose.

export default { claimsScenario, reportDeps, closedOnDay, closedPopulationRoute, LANE_ISSUES, report59Candidates, quietClaimComment, quietClaimIssue, claimsOnlyDeps, readyDeps, readyIssue, lbl, sweepDeps, sweepClaim, SWEEP_PARENT };
