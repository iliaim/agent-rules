import { readObject } from './github-response.mjs';
import { isClaimComment } from './lease.mjs';

export function latestReopenEpoch(events) {
  let latest = null;
  events.forEach((event, index) => {
    if (typeof event?.event !== 'string' || event.event.toLowerCase() !== 'reopened') return;
    const time = Date.parse(event.created_at);
    if (!Number.isFinite(time)) return;
    if (!latest || time >= latest.time) latest = { time, index };
  });
  const count = events.filter((event) => typeof event?.event === 'string' && event.event.toLowerCase() === 'reopened').length;
  return latest ? { ...latest, count } : { time: -Infinity, index: -1, count: 0 };
}

// Check high-volume histories, including first claims on issues with long comment lists.
export function needsReopenWitness(entries) {
  return entries.length >= 500;
}

export const REOPEN_CHECK_BATCH_SIZE = 25;

const REOPEN_WITNESS = `query($owner:String!, $repository:String!, $number:Int!) {
  repository(owner:$owner, name:$repository) {
    nameWithOwner
    issue(number:$number) {
      number state
      reopens: timelineItems(last:1, itemTypes:[REOPENED_EVENT]) {
        totalCount nodes { __typename ... on ReopenedEvent { id createdAt } }
      }
    }
  }
}`;

export function reopenWitnessArgs(repo, number) {
  const [owner, repository] = repo.split('/');
  return ['api', 'graphql', '-f', `query=${REOPEN_WITNESS}`,
    '-f', `owner=${owner}`, '-f', `repository=${repository}`, '-F', `number=${number}`];
}

// Bounded GraphQL pre-check for read-only fleet claims audits. Only an explicit zero-reopen
// connection with complete pagination and matching repository/issue identity avoids REST timeline.
export function reopenBatchCheckArgs(repo, numbers) {
  const [owner, repository] = repo.split('/');
  const valid = numbers.filter((number) => Number.isSafeInteger(number) && number > 0);
  const selections = valid.map((number) => (
    `    n${number}: issue(number:${number}) { number state reopens: timelineItems(itemTypes:[REOPENED_EVENT], first:1) { totalCount pageInfo { hasNextPage } nodes { __typename } } }`
  )).join('\n');
  const query = `query($owner:String!, $repository:String!) {\n  repository(owner:$owner, name:$repository) {\n    nameWithOwner\n${selections}\n  }\n}`;
  return ['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `repository=${repository}`];
}

export function parseNoReopenBatch(repo, numbers, result) {
  const confirmed = new Set();
  const parsed = readObject(result, 'reopen batch');
  if (!parsed.ok) return confirmed;
  if (parsed.value.errors !== undefined
    && (!Array.isArray(parsed.value.errors) || parsed.value.errors.length > 0)) {
    return confirmed;
  }
  const repository = parsed.value.data?.repository;
  if (typeof repository?.nameWithOwner !== 'string'
    || repository.nameWithOwner.toLowerCase() !== repo.toLowerCase()) {
    return confirmed;
  }
  for (const number of numbers) {
    if (!Number.isSafeInteger(number) || number <= 0) continue;
    const observed = repository[`n${number}`];
    const reopens = observed?.reopens;
    if (observed?.number !== number
      || observed.state !== 'OPEN'
      || reopens?.totalCount !== 0
      || reopens.pageInfo?.hasNextPage !== false
      || !Array.isArray(reopens.nodes)
      || reopens.nodes.length !== 0) {
      continue;
    }
    confirmed.add(number);
  }
  return confirmed;
}

export function corroboratesClaimTimeline(issue, repo, comments, events, result) {
  const parsed = readObject(result, 'reopen history');
  if (!parsed.ok || (parsed.value.errors !== undefined
    && (!Array.isArray(parsed.value.errors) || parsed.value.errors.length))) return false;
  const repository = parsed.value.data?.repository;
  const observed = repository?.issue;
  const reopens = observed?.reopens;
  const epoch = latestReopenEpoch(events);
  if ((typeof repository?.nameWithOwner !== 'string' || repository.nameWithOwner.toLowerCase() !== repo.toLowerCase()) || observed?.number !== issue.number
    || observed.state !== 'OPEN' || reopens?.totalCount !== epoch.count
    || !Array.isArray(reopens.nodes) || reopens.nodes.length !== Math.min(epoch.count, 1)) return false;
  if (!epoch.count) return true;
  const latest = reopens.nodes[0];
  if (latest?.__typename !== 'ReopenedEvent' || typeof latest.id !== 'string' || !latest.id
    || latest.id !== events[epoch.index]?.node_id || Date.parse(latest.createdAt) !== epoch.time
    || events.some(event => event.event.toLowerCase() === 'reopened' && !Number.isFinite(Date.parse(event.created_at)))) {
    return false;
  }
  const tiedCommentCounts = new Map();
  for (const event of events) {
    if (event.event !== 'commented' || Date.parse(event.created_at) !== epoch.time) continue;
    tiedCommentCounts.set(event.id, (tiedCommentCounts.get(event.id) ?? 0) + 1);
  }
  return comments.every(comment => Date.parse(comment.created_at) !== epoch.time
    || tiedCommentCounts.get(commentId(comment)) === 1);
}

function commentId(comment) {
  if (Number.isSafeInteger(comment?.id)) return comment.id;
  return Number(comment?.html_url?.match(/#issuecomment-(\d+)$/)?.[1]) || null;
}

export function commentsAfterLatestReopen(comments, events, epoch) {
  if (epoch.count === 0) return comments;
  return comments.filter((comment) => {
    const time = Date.parse(comment.created_at);
    if (time > epoch.time) return true;
    if (time < epoch.time) return false;
    const id = commentId(comment);
    if (id === null) return false;
    return events.some((event, index) => index > epoch.index
      && typeof event?.event === 'string' && event.event.toLowerCase() === 'commented' && event.id === id);
  });
}

// Filter to the current open period before replaying claims. A handoff for an old claim can
// make a full-history replay look unclaimed even though a later epoch has its own active claim.
export function currentClaimComments(issue, comments, timelineEvents = null) {
  if (issue?.state === 'closed') return { ok: true, comments: [] };
  if (issue?.state !== 'open') return { ok: false, reason: 'issue-state-unknown' };
  const hasClaim = comments.some(isClaimComment);
  if (!Array.isArray(timelineEvents) && (hasClaim || needsReopenWitness(comments))) {
    return { ok: false, reason: 'timeline-required' };
  }
  if (!hasClaim) return { ok: true, comments };
  return { ok: true, comments: commentsAfterLatestReopen(comments, timelineEvents, latestReopenEpoch(timelineEvents)) };
}
