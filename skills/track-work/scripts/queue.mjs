#!/usr/bin/env node
// Advisory queue inventory. Fetch current evidence in batches without changing issue or claim state.

import * as nodeFs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { evaluateIssueEligibility, parseReviewInstant, parseWaitRecord } from './eligibility-core.mjs';
import { isIssueComment, isTimelineEvent, processSucceeded, readPaginated } from './github-response.mjs';
import { commentsAfterLatestReopen, currentClaimComments, latestReopenEpoch } from './issue-history.mjs';
import { isAutomationIssue } from './issue-backlog.mjs';
import { findRepoRoot, loadRepoSettings, localGitHubRepo } from './issue-gh.mjs';
import { readNextState } from './issue-log.mjs';
import { DEFAULT_SETTINGS } from './issue-shared.mjs';
import { activeClaimStatus, claimCustodyMetadata, isClaimComment, leaseProjection } from './lease.mjs';
import { resolveGhBin, runProcess } from './issue-runtime.mjs';

const REPOSITORY = /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/;
const PAGE_SIZE = 25;
const CONNECTION_LIMIT = 100;
const HISTORY_NODES = `totalCount pageInfo { hasNextPage endCursor }
  nodes {
    __typename
    ... on IssueComment { fullDatabaseId url body createdAt }
    ... on ReopenedEvent { id createdAt }
  }`;
const ISSUE_FIELDS = `
  number title body state createdAt comments { totalCount }
  labels(first: ${CONNECTION_LIMIT}) { totalCount pageInfo { hasNextPage } nodes { name } }
  blockedBy(first: ${CONNECTION_LIMIT}) {
    totalCount pageInfo { hasNextPage } nodes { number state repository { nameWithOwner } }
  }
  history: timelineItems(first: ${CONNECTION_LIMIT}, itemTypes: [ISSUE_COMMENT, REOPENED_EVENT]) {
    ${HISTORY_NODES}
  }
  references: timelineItems(first: ${CONNECTION_LIMIT}, itemTypes: [CROSS_REFERENCED_EVENT]) {
    totalCount pageInfo { hasNextPage }
    nodes { ... on CrossReferencedEvent {
      source { __typename ... on PullRequest { number mergedAt repository { nameWithOwner } } }
    } }
  }
`;
const SCOPED_ISSUES = `query($ids:[ID!]!) {
  nodes(ids:$ids) { ... on Issue { id repository { nameWithOwner } ${ISSUE_FIELDS} } }
  rateLimit { cost }
}`;
const OPEN_ISSUES = `query($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    issues(states: OPEN, first: ${PAGE_SIZE}, after: $endCursor,
      orderBy: {field: CREATED_AT, direction: ASC}) {
      totalCount pageInfo { hasNextPage endCursor }
      nodes { ${ISSUE_FIELDS} }
    }
  }
  rateLimit { cost }
}`;

function issueNumber(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function sameRepo(actual, expected) {
  return typeof actual === 'string' && actual.toLowerCase() === expected.toLowerCase();
}

function fullConnection(connection) {
  return connection?.pageInfo?.hasNextPage === false && Array.isArray(connection.nodes)
    && connection.nodes.length === connection.totalCount && connection.nodes.length <= CONNECTION_LIMIT;
}

function timestamp(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function parseObject(result) {
  if (!processSucceeded(result)) return null;
  try { return JSON.parse(result.stdout); } catch { return null; }
}

function graphqlReader(gh, usage) {
  return (query, variables) => {
    usage.graphqlRequests++;
    const result = parseObject(gh(['api', 'graphql', '-f', `query=${query}`, ...variables]));
    const cost = result?.data?.rateLimit?.cost;
    if (Number.isSafeInteger(cost) && cost >= 0) usage.reportedGraphqlPoints += cost;
    else usage.unreportedGraphqlCosts++;
    return result?.errors?.length ? null : result?.data;
  };
}

function openIssues(repo, read) {
  const [owner, name] = repo.split('/');
  const variables = ['-f', `owner=${owner}`, '-f', `name=${name}`];
  const issues = new Map();
  const cursors = new Set();
  let count = null;
  let cursor = null;
  do {
    const repository = read(OPEN_ISSUES, cursor ? [...variables, '-f', `endCursor=${cursor}`] : variables)?.repository;
    const page = repository?.issues;
    if (!sameRepo(repository?.nameWithOwner, repo) || !Array.isArray(page?.nodes)
      || !Number.isSafeInteger(page.totalCount) || page.totalCount < 0
      || page.nodes.length > PAGE_SIZE || typeof page.pageInfo?.hasNextPage !== 'boolean'
      || (count !== null && count !== page.totalCount)) return null;
    count = page.totalCount;
    for (const issue of page.nodes) {
      if (!issueNumber(issue?.number) || issue.state !== 'OPEN' || issues.has(issue.number)) return null;
      issues.set(issue.number, issue);
    }
    if (!page.pageInfo.hasNextPage) return issues.size === count ? issues : null;
    cursor = page.pageInfo.endCursor;
    if (!cursor || typeof cursor !== 'string' || cursors.has(cursor) || !page.nodes.length || issues.size >= count) return null;
    cursors.add(cursor);
  } while (cursor);
  return null;
}

// The caller owns complete scope enumeration. A missing or changed member invalidates the snapshot.
function scopedIssues(repo, read, scope) {
  if (!Array.isArray(scope)) return null;
  const expected = new Map();
  const allIds = new Set();
  for (const row of scope) {
    if (!issueNumber(row?.number) || typeof row.id !== 'string' || !row.id
      || expected.has(row.number) || allIds.has(row.id)) return null;
    expected.set(row.number, row.id);
    allIds.add(row.id);
  }
  const issues = new Map();
  for (let start = 0; start < scope.length; start += PAGE_SIZE) {
    const batch = scope.slice(start, start + PAGE_SIZE);
    const ids = new Set(batch.map(row => row.id));
    const nodes = read(SCOPED_ISSUES, batch.flatMap(({ id }) => ['-f', `ids[]=${id}`]))?.nodes;
    if (!Array.isArray(nodes) || nodes.length !== batch.length) return null;
    for (const issue of nodes) {
      if (!ids.delete(issue?.id) || expected.get(issue.number) !== issue.id || issue.state !== 'OPEN'
        || !sameRepo(issue.repository?.nameWithOwner, repo)) return null;
      issues.set(issue.number, issue);
    }
  }
  return new Map(scope.map(({ number }) => [number, issues.get(number)]));
}

function appendHistoryPage(issue, next) {
  const page = next?.history;
  if (next?.number !== issue.number || next.state !== 'OPEN'
    || !Array.isArray(issue.history.nodes) || !Array.isArray(page?.nodes)
    || !page.nodes.length || page.nodes.length > CONNECTION_LIMIT
    || page.totalCount !== issue.history.totalCount || typeof page.pageInfo?.hasNextPage !== 'boolean') return null;

  const nodes = [...issue.history.nodes, ...page.nodes];
  const invalidCount = page.pageInfo.hasNextPage ? nodes.length >= page.totalCount : nodes.length !== page.totalCount;
  return invalidCount ? null : { ...page, nodes };
}

function fillClaimHistory(issues, repo, read) {
  const [owner, name] = repo.split('/');
  const continuing = [...issues.values()].filter(issue => issue.history?.pageInfo?.hasNextPage);
  for (let start = 0; start < continuing.length; start += PAGE_SIZE) {
    let batch = continuing.slice(start, start + PAGE_SIZE);
    const seen = new Map(batch.map(issue => [issue.number, new Set()]));
    while (batch.length) {
      const requested = [];
      for (const issue of batch) {
        const cursor = issue.history.pageInfo.endCursor;
        const cursors = seen.get(issue.number);
        if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) continue;
        cursors.add(cursor);
        requested.push(issue);
      }
      if (!requested.length) break;
      const definitions = requested.map(({ number }) => `$c${number}: String!`).join(', ');
      const fields = requested.map(({ number }) => `n${number}: issue(number: ${number}) {
        number state history: timelineItems(first: ${CONNECTION_LIMIT}, after: $c${number},
          itemTypes: [ISSUE_COMMENT, REOPENED_EVENT]) { ${HISTORY_NODES} }
      }`).join('\n');
      const variables = requested.flatMap(issue => ['-f', `c${issue.number}=${issue.history.pageInfo.endCursor}`]);
      const data = read(`query($owner:String!, $name:String!, ${definitions}) {
        repository(owner:$owner,name:$name) { nameWithOwner ${fields} }
        rateLimit { cost }
      }`, ['-f', `owner=${owner}`, '-f', `name=${name}`, ...variables])?.repository;
      if (!sameRepo(data?.nameWithOwner, repo)) break;
      batch = [];
      for (const issue of requested) {
        const history = appendHistoryPage(issue, data[`n${issue.number}`]);
        if (!history) continue;
        issue.history = history;
        if (history.pageInfo.hasNextPage) batch.push(issue);
      }
    }
  }
}

// Only queued issues' wait records are read; any observed open issue is a known target.
function readWaitTargets(queued, issues, repo, read) {
  const targets = new Set();
  for (const issue of queued.values()) {
    const dependency = parseWaitRecord(issue.body)?.dependency;
    if (issueNumber(dependency) && !issues.has(dependency)) targets.add(dependency);
  }
  const [owner, name] = repo.split('/');
  const result = new Map();
  const numbers = [...targets];
  for (let index = 0; index < numbers.length; index += PAGE_SIZE) {
    const batch = numbers.slice(index, index + PAGE_SIZE);
    const selections = batch.map(number => `n${number}: issue(number: ${number}) { number state }`).join('\n');
    const repository = read(`query($owner:String!, $name:String!){repository(owner:$owner,name:$name){
      nameWithOwner ${selections}
    } rateLimit { cost }}`, ['-f', `owner=${owner}`, '-f', `name=${name}`])?.repository;
    if (!sameRepo(repository?.nameWithOwner, repo)) continue;
    for (const number of batch) {
      const issue = repository[`n${number}`];
      if (issue?.number === number && ['OPEN', 'CLOSED'].includes(issue.state)) result.set(number, issue.state.toLowerCase());
    }
  }
  return result;
}

function issueEligibility(issue, issues, waitTargets, repo, now) {
  if (typeof issue.title !== 'string' || typeof issue.body !== 'string' || !timestamp(issue.createdAt)
    || !fullConnection(issue.labels) || issue.labels.nodes.some(label => typeof label?.name !== 'string' || !label.name)) {
    return { eligible: null, reasons: ['issue-metadata-unknown'] };
  }
  if (!fullConnection(issue.blockedBy) || issue.blockedBy.nodes.some(dependency =>
    !issueNumber(dependency?.number) || !['OPEN', 'CLOSED'].includes(dependency.state)
      || !sameRepo(dependency.repository?.nameWithOwner, repo))) {
    return { eligible: null, reasons: ['dependency-evidence-unknown'] };
  }
  const dependencies = new Map(issue.blockedBy.nodes.map(({ number, state }) => [number, state.toLowerCase()]));
  const waitingOn = parseWaitRecord(issue.body)?.dependency;
  if (waitingOn && !dependencies.has(waitingOn)) {
    const state = issues.has(waitingOn) ? 'open' : waitTargets.get(waitingOn);
    if (!state) return { eligible: null, reasons: ['wait-target-unknown'] };
    dependencies.set(waitingOn, state);
  }
  const decision = evaluateIssueEligibility({
    issue: { number: issue.number, title: issue.title, body: issue.body, state: 'open', labels: issue.labels.nodes },
    dependencies: [...dependencies].map(([number, state]) => ({ number, state })),
    now,
  });
  return decision.reasons.some(reason => reason.startsWith('unknown-'))
    ? { ...decision, eligible: null }
    : decision;
}

function githubCommentUrl(repo, issue, id) {
  return `https://github.com/${repo}/issues/${issue}#issuecomment-${id}`;
}

function isIssueCommentUrl(value, repo, issue, id) {
  return typeof value === 'string' && value.toLowerCase() === githubCommentUrl(repo, issue, id).toLowerCase();
}

function graphHistory(issue, repo) {
  if (issue.history?.pageInfo?.hasNextPage !== false || !Array.isArray(issue.history.nodes)
    || issue.history.nodes.length !== issue.history.totalCount) return null;
  const events = [];
  const comments = [];
  const commentIds = new Set();
  const reopenIds = new Set();
  for (const event of issue.history.nodes) {
    if (!timestamp(event?.createdAt)) return null;
    if (event.__typename === 'ReopenedEvent') {
      if (typeof event.id !== 'string' || !event.id || reopenIds.has(event.id)) return null;
      reopenIds.add(event.id);
      events.push({ event: 'reopened', created_at: event.createdAt });
      continue;
    }
    const id = Number(event.fullDatabaseId);
    if (event.__typename !== 'IssueComment' || typeof event.body !== 'string' || !issueNumber(id)
      || String(id) !== String(event.fullDatabaseId) || commentIds.has(id)
      || !isIssueCommentUrl(event.url, repo, issue.number, id)) return null;
    const comment = { event: 'commented', id, html_url: event.url, body: event.body, created_at: event.createdAt };
    commentIds.add(id);
    events.push(comment);
    comments.push(comment);
  }
  // The REST timeline remains the exact ordering route for a same-second reopen and claim.
  if (events.some(event => event.event === 'reopened' && comments.some(comment => Date.parse(comment.created_at) === Date.parse(event.created_at)))) return null;
  return comments.length === issue.comments?.totalCount ? { events, comments } : null;
}

function restHistory(issue, repo, readRest) {
  const endpoint = `repos/${repo}/issues/${issue.number}`;
  const timeline = readPaginated(readRest(`${endpoint}/timeline`), 'issue timeline', isTimelineEvent);
  if (!timeline.ok) return null;
  const comments = timeline.value.filter(event => event.event === 'commented');
  const ids = new Set();
  for (const comment of comments) {
    if (!isIssueComment(comment) || !issueNumber(comment.id) || ids.has(comment.id)
      || !isIssueCommentUrl(comment.html_url, repo, issue.number, comment.id)) return null;
    ids.add(comment.id);
  }
  const reopens = timeline.value.filter(event => event.event === 'reopened');
  if (reopens.some(event => !timestamp(event.created_at)) || comments.length !== issue.comments?.totalCount) return null;
  const observedCount = issue.history?.totalCount;
  if (Number.isSafeInteger(observedCount) && observedCount !== comments.length + reopens.length) return null;
  const reopenTimes = reopens.map(event => Date.parse(event.created_at));
  const observedEvents = issue.history?.nodes;
  for (const event of Array.isArray(observedEvents) ? observedEvents : []) {
    if (event?.__typename !== 'ReopenedEvent') continue;
    const match = reopenTimes.indexOf(Date.parse(event.createdAt));
    if (match < 0) return null;
    reopenTimes.splice(match, 1);
  }
  return { events: timeline.value, comments };
}

function priorStart(issue, history) {
  if (history?.comments.some(comment => isClaimComment(comment) && /^Log · claimed: \S/m.test(comment.body))) return true;
  const references = issue.references?.nodes;
  if (Array.isArray(references) && references.some(reference => {
    const source = reference?.source;
    return source?.__typename === 'PullRequest' && issueNumber(source.number) && timestamp(source.mergedAt)
      && REPOSITORY.test(source.repository?.nameWithOwner || '');
  })) return true;
  if (history?.events.some(event => event.event === 'cross-referenced'
    && timestamp(event.source?.issue?.pull_request?.merged_at)
    && issueNumber(event.source.issue.number))) return true;
  if (!history || !fullConnection(issue.references) || references.some(reference => {
    const source = reference?.source;
    return !source || !['Issue', 'PullRequest'].includes(source.__typename)
      || (source.__typename === 'PullRequest' && (!issueNumber(source.number)
        || typeof source.repository?.nameWithOwner !== 'string' || !(source.mergedAt === null || timestamp(source.mergedAt))));
  })) return null;
  return false;
}

// Comment state can expose drift. Only canonical body/native evidence governs admission.
function unbackedDependencyWait(issue, comments, repo) {
  for (const comment of [...comments].reverse()) {
    const state = readNextState(comment.body);
    const handoff = comment.body.startsWith('Log · handoff:');
    const recorded = /^waiting #([1-9]\d{0,8})$/.exec(state ?? '')?.[1];
    const unverified = handoff ? /(?:^|\n)Unverified dependency wait: #([1-9]\d{0,8})\s*$/.exec(comment.body)?.[1] : null;
    const dependency = Number(recorded ?? unverified);
    if (!dependency) {
      if (state || handoff) return null;
      continue;
    }
    if (parseWaitRecord(issue.body)?.dependency === dependency) return null;
    if (issue.blockedBy?.nodes?.some(node => node?.number === dependency
      && sameRepo(node.repository?.nameWithOwner, repo))) return null;
    const backingKnown = fullConnection(issue.blockedBy) && issue.blockedBy.nodes.every(node =>
      issueNumber(node?.number) && typeof node.repository?.nameWithOwner === 'string');
    const backing = backingKnown ? 'missing' : 'unknown';
    const repair = backing === 'missing' ? `link ${issue.number} --blocked-by ${dependency} --repo ${repo}` : null;
    return { dependency, url: comment.html_url, backing, repair };
  }
  return null;
}

function auditClaim(issue, history, now, repo) {
  const unknown = { custody: 'unknown', claimStatus: 'unknown', active: null, lastRelease: null, commentWait: null, dependencyWaitDiscrepancy: null };
  if (!history) return unknown;
  const current = currentClaimComments({ state: 'open' }, history.comments, history.events);
  if (!current.ok) return unknown;
  let lastRelease = null;
  const active = activeClaimStatus(current.comments, (event, released) => {
    lastRelease = { at: event.created_at, url: event.html_url, claimedAt: released.earliest.created_at, claimUrl: released.earliest.html_url };
  });
  const next = [...current.comments].reverse().map(comment => readNextState(comment.body)).find(Boolean);
  const waitUntil = next?.startsWith('waiting until ') ? parseReviewInstant(next.slice('waiting until '.length)) : null;
  const commentWait = waitUntil === null ? null : { until: new Date(waitUntil).toISOString(), due: waitUntil <= now.getTime() };
  const dependencyWaitDiscrepancy = unbackedDependencyWait(issue, commentsAfterLatestReopen(history.comments, history.events, latestReopenEpoch(history.events)), repo);
  if (!active) return { custody: 'unclaimed', claimStatus: 'unclaimed', active: null, lastRelease, commentWait, dependencyWaitDiscrepancy };
  if (!active.token || !active.identity || !Number.isFinite(active.lastActivityAt)) return unknown;
  const lease = leaseProjection(active, now.getTime());
  const releaseOnly = active.releaseOnly ? claimCustodyMetadata(active, now.getTime()).activity : null;
  const claimStatus = lease?.state === 'expired' ? 'lease-expired'
    : lease?.state === 'stale' ? 'lease-stale' : 'active-claim';
  return {
    custody: active.releaseOnly ? 'release-only' : 'held',
    claimStatus,
    active: {
      claimedAt: active.earliest.created_at,
      claimUrl: active.earliest.html_url,
      lastActivityAt: new Date(active.lastActivityAt).toISOString(),
      lastActivityUrl: active.activityComment.html_url,
      activityAgeMs: now.getTime() - active.lastActivityAt,
      lease, releaseOnly,
    },
    lastRelease, commentWait, dependencyWaitDiscrepancy,
  };
}

// Malformed settings could hide work behind an unintended prefix, so they fail closed before any fetch.
function validSettings(settings) {
  return settings !== null && typeof settings === 'object' && settings.invalid !== true
    && Array.isArray(settings.automationTitlePrefixes)
    && settings.automationTitlePrefixes.every(prefix => typeof prefix === 'string' && prefix.length > 0);
}

// Optional scope is an independently enumerated complete list of open { id, number } pairs.
// Settings follow .github/track-work.json; automation-prefixed issues are left out as in claims and backlog.
export function readQueue({ repo, gh, scope, clock = () => new Date(), settings = DEFAULT_SETTINGS }) {
  if (!REPOSITORY.test(repo)) throw new TypeError('expected a GitHub owner/name');
  const beganAt = clock();
  const requests = { graphqlRequests: 0, reportedGraphqlPoints: 0, unreportedGraphqlCosts: 0, restPaginatedInvocations: 0 };
  const read = graphqlReader(gh, requests);
  const failed = () => ({ repo, beganAt: beganAt.toISOString(), endedAt: clock().toISOString(),
    coverage: 'population-unknown', open: null, rows: [], requests });
  if (!validSettings(settings)) return failed();
  const issues = scope === undefined ? openIssues(repo, read) : scopedIssues(repo, read, scope);
  if (!issues) return failed();
  // Excluded issues stay in the full map so they still resolve as wait targets.
  const queued = new Map([...issues].filter(([, issue]) => !isAutomationIssue(issue, settings)));
  fillClaimHistory(queued, repo, read);
  const waitTargets = readWaitTargets(queued, issues, repo, read);
  const readRest = endpoint => {
    requests.restPaginatedInvocations++;
    return gh(['api', endpoint, '--paginate']);
  };
  const now = clock();
  const rows = [];
  for (const issue of queued.values()) {
    const eligibility = issueEligibility(issue, issues, waitTargets, repo, now);
    const history = graphHistory(issue, repo) || restHistory(issue, repo, readRest);
    const audit = auditClaim(issue, history, now, repo);
    // Match ready's conservative discovery semantics. An expired unreleased claim
    // can be claimed under exact admission without becoming unclaimed in this report.
    const ready = eligibility.eligible === false || ['held', 'release-only'].includes(audit.custody) || audit.commentWait?.due === false
      ? false : eligibility.eligible === null || audit.custody === 'unknown' ? null : true;
    rows.push({
      number: issue.number,
      title: typeof issue.title === 'string' ? issue.title : null,
      labels: fullConnection(issue.labels) ? issue.labels.nodes.map(label => label?.name).filter(name => typeof name === 'string') : null,
      eligibility, ...audit, startedBefore: priorStart(issue, history), ready,
    });
  }
  const unknown = rows.filter(row => row.ready === null || row.eligibility.eligible === null
    || row.custody === 'unknown' || row.startedBefore === null).length;
  return {
    repo, beganAt: beganAt.toISOString(), evaluatedAt: now.toISOString(), endedAt: clock().toISOString(),
    coverage: unknown ? 'partial' : 'complete',
    open: queued.size, ready: rows.filter(row => row.ready === true).length, unknown, rows, requests,
  };
}

let invokedDirectly = false;
try {
  invokedDirectly = Boolean(process.argv[1]) && nodeFs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
} catch { /* importing from an entrypoint without a resolved file */ }
if (invokedDirectly) {
  const [flag, repo, ...extra] = process.argv.slice(2);
  if (flag !== '--repo' || !repo || !REPOSITORY.test(repo) || extra.length) {
    console.error('Usage: node queue.mjs --repo owner/name');
    process.exitCode = 2;
  } else {
    const ghBin = resolveGhBin();
    // Only the target repository's own checkout supplies settings; elsewhere the defaults apply.
    const deps = { fs: nodeFs, cwd: () => process.cwd(), git: (args, opts) => runProcess('git', args, opts) };
    const settings = localGitHubRepo(deps) === repo.toLowerCase()
      ? loadRepoSettings(deps, findRepoRoot(deps), process.stderr) : DEFAULT_SETTINGS;
    const snapshot = readQueue({ repo, gh: args => runProcess(ghBin, args, { timeoutMs: 30000 }), settings });
    console.log(JSON.stringify(snapshot));
    if (snapshot.coverage !== 'complete') process.exitCode = 6;
  }
}
