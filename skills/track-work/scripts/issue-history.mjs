import { activeClaimStatus } from './lease.mjs';

export function evidenceAfterEpoch(comments, epoch, until = Infinity) {
  return comments.filter((comment) => {
    const time = Date.parse(comment.created_at);
    return time > epoch && time < until;
  });
}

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

function commentId(comment) {
  if (Number.isSafeInteger(comment?.id)) return comment.id;
  return Number(comment?.html_url?.match(/#issuecomment-(\d+)$/)?.[1]) || null;
}

function commentsAfterLatestReopen(comments, events, epoch) {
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

// A raw active claim can predate the current open period. The caller reads timeline history only
// when this function says it is needed, then supplies the validated events on a second call.
export function currentClaimComments(issue, comments, timelineEvents = null) {
  if (issue?.state === 'closed') return { ok: true, comments: [] };
  if (issue?.state !== 'open') return { ok: false, reason: 'issue-state-unknown' };
  if (!activeClaimStatus(comments)?.token) return { ok: true, comments };
  if (!Array.isArray(timelineEvents)) {
    return { ok: false, reason: 'timeline-required' };
  }
  return { ok: true, comments: commentsAfterLatestReopen(comments, timelineEvents, latestReopenEpoch(timelineEvents)) };
}
