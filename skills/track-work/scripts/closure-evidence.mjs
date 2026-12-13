import { createHash } from 'node:crypto';
import {
  hasCanonicalIssueIdentity,
  hasOwn,
  isHttpUrl,
} from './github-response.mjs';
import {
  explicitlyFailedCheck,
  hasDurableEvidenceUrl,
  hasDurablePointer,
  withoutEvidenceUrls,
  hasEvidenceContext,
  hasExternalDurablePointer,
  hasPositiveEvidenceContext,
  hasPositiveSuccessResult,
  validateIssuePointers,
} from './issue-text.mjs';

// Closure comment identity and evidence evaluation shared by close and report.

export function deterministicClosureKey(repo, number, flags) {
  const mode = flags.done !== undefined ? `done:${flags.done}\0success:${flags.success || ''}\0deferred:${flags['deferred-to'] || ''}`
    : flags['not-planned'] ? `not-planned:${flags.why}`
      : `duplicate-of:${flags['duplicate-of']}`;
  return createHash('sha256').update(`${String(repo).trim().toLowerCase()}\0${number}\0${mode}`).digest('hex').slice(0, 16);
}

export function closureCommentMatches(comment, flags, closureKey, repo = null, issueNumber = null, verify = false) {
  const body = comment.body || '';
  if (flags.done !== undefined && (!repo || issueNumber === null || !parseDoneClosure(comment, issueNumber, repo, verify).ok)) return false;
  const hasExactKey = body.split(/\r?\n/).some((line) => line.trim() === `Closure key: ${closureKey}`);
  if (!hasExactKey) return false;
  if (flags['not-planned']) return body.startsWith(`Closed as not planned: ${flags.why}\n`);
  if (flags['duplicate-of'] !== undefined) return body.startsWith(`Closed as duplicate of #${flags['duplicate-of']}\n`);
  if (flags.done === undefined || !body.startsWith('Done: ' + flags.done + '\nEvidence:')) return false;
  const successLine = body.split('\n').find((line) => line.startsWith('Success check: '));
  const deferredLine = body.split('\n').find((line) => line.startsWith('Verification deferred to #'));
  return (flags.success ? successLine === 'Success check: ' + flags.success : !successLine)
    && (flags['deferred-to'] !== undefined
      ? deferredLine === 'Verification deferred to #' + flags['deferred-to']
      : !deferredLine);
}

const VERIFY_RESULT = /^(pass|fail|inconclusive)\s*[:\-–—]\s*(.+)$/i;

export const CLOSURE_FIELD_BOUNDARY_RE = /^(?:Done:|Evidence:|Closure key:|Disposition:|Success check:|Verification deferred to #\d+$)/i;

export function parseDoneClosure(comment, issueNumber, repo, verify = false) {
  const body = comment.body || '';
  const lines = body.split(/\r?\n/);
  const doneMatch = lines[0]?.match(/^Done:\s*(.+)$/);
  const doneMarkers = lines.filter((line) => /^Done:/i.test(line));
  if (!doneMatch || doneMarkers.length !== 1) return { ok: false };
  const successMarkers = lines.filter((line) => /^Success check:/i.test(line));
  const deferredMarkers = lines.filter((line) => /^Verification deferred to #/i.test(line));
  const keyMarkers = lines.filter((line) => /^Closure key:/i.test(line));
  if (successMarkers.length > 1 || deferredMarkers.length > 1 || keyMarkers.length !== 1) return { ok: false };
  if (successMarkers.some((line) => !/^Success check: .+$/.test(line))) return { ok: false };
  if (deferredMarkers.some((line) => !/^Verification deferred to #\d+$/.test(line))) return { ok: false };
  const successIdx = lines.findIndex((line) => /^Success check:/i.test(line));
  let success;
  if (successIdx !== -1) {
    const successLines = [lines[successIdx].slice('Success check: '.length)];
    for (let i = successIdx + 1; i < lines.length; i++) {
      if (CLOSURE_FIELD_BOUNDARY_RE.test(lines[i])) break;
      successLines.push(lines[i]);
    }
    success = successLines.join('\n');
  }
  const deferredMatch = deferredMarkers[0]?.match(/^Verification deferred to #(\d+)$/);
  const evidence = lines.filter((line) => /^Evidence:/i.test(line));
  if (evidence.length !== 1 || !/^Evidence: .+$/.test(evidence[0])) return { ok: false };
  const evidenceText = evidence[0].slice('Evidence: '.length);
  const deferredWithoutDirectEvidence = deferredMatch && evidenceText === 'none recorded';
  const verifyResultWithInlineEvidence = verify && evidenceText === 'none recorded'
    && hasDurablePointer(VERIFY_RESULT.exec(doneMatch[1])?.[2] || '');
  if ((!hasDurablePointer(evidenceText) && !deferredWithoutDirectEvidence && !verifyResultWithInlineEvidence)
    || /\b(?:forged|placeholder|tbd|todo)\b/i.test(verify ? withoutEvidenceUrls(evidenceText) : evidenceText)) return { ok: false };
  const flags = {
    done: doneMatch[1],
    ...(success !== undefined ? { success } : {}),
    ...(deferredMatch ? { 'deferred-to': Number(deferredMatch[1]) } : {}),
  };
  const expected = deterministicClosureKey(repo, issueNumber, flags);
  if (keyMarkers[0].trim() !== `Closure key: ${expected}`) return { ok: false };
  return { ok: true, done: flags.done, success, deferredTo: deferredMatch ? Number(deferredMatch[1]) : null, evidence: evidenceText };
}

export function hasSuccessEvidence(comments, issueNumber = null, repo = null, validatePointer = () => ({ ok: true })) {
  const closure = findLatestClosureComment(comments);
  if (!closure || !/^Done:\s*/i.test(closure.body || '') || issueNumber === null || !repo) return false;
  const parsed = parseDoneClosure(closure, issueNumber, repo);
  const line = parsed.success;
  return parsed.ok && line !== undefined && hasDurablePointer(line)
    && hasExternalDurablePointer(line, issueNumber, repo)
    && hasEvidenceContext(line) && hasPositiveSuccessResult(line)
    && validatePointer(line).ok;
}

export function deferredVerifyNumber(comments, issueNumber, repo) {
  const closure = findLatestClosureComment(comments);
  if (!closure || !/^Done:\s/i.test(closure.body || '')) return null;
  const parsed = parseDoneClosure(closure, issueNumber, repo);
  return parsed.ok ? parsed.deferredTo : null;
}

export function verifyClosureEvidence(comments, issueNumber, repo, callGh, { requirePass = false, requireClosureMarker = false } = {}) {
  const closure = findLatestClosureComment(comments);
  if (!closure) return { status: 'missing' };
  const parsedClosure = parseDoneClosure(closure, issueNumber, repo, true);
  if (!parsedClosure.ok) return { status: 'missing' };
  if (requireClosureMarker && !(isCanonicalIssueCommentUrl(closure.html_url, repo, issueNumber)
    && /(^|\n)Closure key:\s*[0-9a-f]{16}\s*(?:\n|$)/i.test(closure.body || ''))) {
    return { status: 'missing' };
  }
  const result = VERIFY_RESULT.exec(parsedClosure.done);
  if (!result || !hasDurablePointer(result[2])) return { status: 'missing' };
  if (requirePass && result[1].toLowerCase() !== 'pass') return { status: 'missing' };
  if (result[1].toLowerCase() === 'pass' && !hasPositiveSuccessResult(result[2])) return { status: 'missing' };
  const pointers = validateIssuePointers(repo, issueNumber, result[2], callGh);
  if (!pointers.ok) return { status: pointers.reason === 'self-reference' ? 'missing' : 'incomplete' };
  return { status: 'ok' };
}

export function canonicalTimelineUrl(issue, repo) {
  if (!repo || !hasCanonicalIssueIdentity(issue, repo, issue.number)) return null;
  const canonical = `https://api.github.com/repos/${repo}/issues/${issue.number}/timeline`;
  if (hasOwn(issue, 'timeline_url')) {
    try {
      const supplied = new URL(issue.timeline_url);
      if (supplied.protocol !== 'https:' || supplied.hostname !== 'api.github.com'
        || supplied.username || supplied.password || supplied.port || supplied.search || supplied.hash
        || supplied.pathname.toLowerCase() !== new URL(canonical).pathname.toLowerCase()) return null;
    } catch {
      return null;
    }
  }
  return canonical;
}

export function evidenceAfterEpoch(comments, { time: epoch, index: reopenIndex = -1, events = [] }, until = Infinity) {
  const closeIndex = events.findLastIndex((event) => event.event === 'closed' && Date.parse(event.created_at) === until);
  return comments.filter((comment) => {
    const time = Date.parse(comment.created_at);
    if (!(time >= epoch && time <= until)) return false;
    if (time > epoch && time < until) return true;
    // GitHub timestamps have second precision. A tie needs matching comment and boundary events.
    const id = commentNumericId(comment);
    if (id === null) return false;
    const index = events.findIndex((event) => event.event === 'commented' && event.id === id && Date.parse(event.created_at) === time);
    return index >= 0 && (time > epoch || index > reopenIndex) && (time < until || index < closeIndex);
  });
}

function commentNumericId(comment) {
  if (Number.isInteger(comment?.id)) return comment.id;
  const match = String(comment?.html_url || '').match(/#issuecomment-(\d+)$/);
  return match ? Number(match[1]) : null;
}

function newestComment(comments, predicate = () => true) {
  return comments
    .map((comment, index) => ({ comment, index, time: Date.parse(comment.created_at), id: commentNumericId(comment) }))
    .filter(({ comment }) => predicate(comment))
    .sort((a, b) => {
      if (b.time !== a.time) return b.time - a.time;
      if (a.id !== null && b.id !== null && b.id !== a.id) return b.id - a.id;
      return b.index - a.index;
    })[0]?.comment || null;
}

export function findLatestClosureComment(comments) {
  return newestComment(comments, (comment) => /^(?:Done:\s*|Closed as not planned:|Closed as duplicate of #)/i.test(comment.body || ''));
}

function isCanonicalIssueCommentUrl(value, repo, issueNumber) {
  if (!isHttpUrl(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:'
      && url.hostname.toLowerCase() === 'github.com'
      && url.pathname.toLowerCase() === `/${repo}/issues/${issueNumber}`.toLowerCase()
      && /^#issuecomment-\d+$/.test(url.hash);
  } catch {
    return false;
  }
}

export function extractVerifiedEvidence(comments) {
  const states = new Map();
  const ordered = comments.map((comment, index) => ({ comment, index })).sort((a, b) => {
    const aTime = Date.parse(a.comment.created_at || '');
    const bTime = Date.parse(b.comment.created_at || '');
    if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) return aTime - bTime;
    if (Number.isInteger(a.comment.id) && Number.isInteger(b.comment.id) && a.comment.id !== b.comment.id) {
      return a.comment.id - b.comment.id;
    }
    return a.index - b.index;
  });

  for (const { comment: c } of ordered) {
    const body = c.body || '';
    if (!body.startsWith('Log · verified')) continue;
    for (const line of body.split('\n')) {
      const pass = line.match(/AC(\d+)\s*✔/);
      const gap = line.match(/AC(\d+)\s*(?:partly|✘)/i);
      const m = pass || gap;
      // A verified line needs an explicit pass marker and a durable pointer. "partly" and "✘"
      // record a known gap, so they are never evidence that the criterion is met. Even a later
      // gap without a URL invalidates an older pass.
      if (!m) continue;
      // Reserve rejection for an explicit failed check. Broader wording diagnostics stay advisory.
      const failedCheck = Boolean(pass && explicitlyFailedCheck(line));
      const passed = Boolean(pass && !failedCheck && hasDurableEvidenceUrl(line));
      states.set(m[1], {
        passed,
        comment: c,
        line,
        warning: passed && !hasPositiveEvidenceContext(line) ? line.replace(/^Log · verified:\s*/, '').trim() : null,
      });
    }
  }

  const verifiedACs = new Set();
  const verifiedComments = new Set();
  // Only the passing AC lines are proof. Other lines in the same comment may cite a superseded PR as context.
  const verifiedLines = [];
  const wordingWarnings = [];
  for (const [ac, { passed, comment, line, warning }] of states) {
    if (!passed) continue;
    verifiedACs.add(ac);
    verifiedComments.add(comment);
    verifiedLines.push(line);
    if (warning) wordingWarnings.push(warning);
  }
  return { verifiedACs, verifiedComments: [...verifiedComments], verifiedLines, wordingWarnings };
}
