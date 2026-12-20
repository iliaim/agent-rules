import { createHash } from 'node:crypto';
import { posix, win32 } from 'node:path';

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_IDLE_LEASE_MS = 6 * 60 * 60 * 1000;

// Pure elapsed-time classification for read-only lease labels. It never moves a claim.
export function evaluateLeaseAge({ lastActivityAt, nowMs, staleDays, idleMs = DEFAULT_IDLE_LEASE_MS } = {}) {
  const lastMs = lastActivityAt instanceof Date ? lastActivityAt.getTime() : Number(lastActivityAt);
  const currentMs = nowMs instanceof Date ? nowMs.getTime() : Number(nowMs);
  if (!Number.isFinite(lastMs) || !Number.isFinite(currentMs)
      || typeof staleDays !== 'number' || !Number.isFinite(staleDays) || staleDays < 0
      || typeof idleMs !== 'number' || !Number.isFinite(idleMs) || idleMs < 0) {
    return { valid: false, elapsedMs: null, elapsedDays: null, stale: false, idle: false };
  }
  const elapsedMs = currentMs - lastMs;
  return {
    valid: true,
    elapsedMs,
    elapsedDays: elapsedMs / DAY_MS,
    stale: elapsedMs >= staleDays * DAY_MS,
    idle: elapsedMs >= idleMs,
  };
}

export const WAKE_CLAIM_LEASE_VARIABLE = 'TRACK_WORK_WAKE_CLAIM_LEASE_MINUTES';

/**
 * Short lease an automated wake run's claim gets, from TRACK_WORK_WAKE_CLAIM_LEASE_MINUTES (1 to 1440), or null.
 * Runners may set it so `issue.mjs claim` uses a shorter lease cap unless `--lease-ttl` is given explicitly.
 */
export function wakeClaimLease(env = process.env) {
  const value = String(env?.[WAKE_CLAIM_LEASE_VARIABLE] ?? '');
  if (!/^[1-9]\d{0,3}$/.test(value) || Number(value) > 1440) return null;
  const ttlMinutes = Number(value);
  return { ttlMinutes, escalateMinutes: ttlMinutes >= 2 ? Math.max(1, Math.floor(ttlMinutes * 2 / 3)) : null };
}

export function claimIdentityFromBody(body) {
  // Stop at the first CR or LF: a comment saved with CRLF (or a stray CR) must not yield an identity carrying a \r
  // that no `--as` value can reproduce.
  const match = (body || '').match(/^Log · claimed: ([^\r\n]+)/);
  if (!match) return null;
  // Claims written by helper versions before age-based takeovers were removed may carry this takeover suffix.
  return match[1].replace(/ \(took over a claim quiet since [^)]+\)$/, '');
}

// Written on every claim by helpers that read claims first-holds (iliaim/agent-rules#60). A claim carrying it never
// replaces an active claim. Older claims lack it and keep the earlier reading, in which a later claim replaced the
// active one: their records lean on it (a release older helpers wrote without a token was superseded by the next
// claim), so reading them first-holds would leave long-released issues held.
export const FIRST_HOLDS_CLAIM_LINE = 'Claim rule: first-holds';
export const RELEASE_ONLY_CLAIM_LINE = 'Claim custody: release-only';
const FIRST_HOLDS_PATTERN = /^Claim rule: first-holds\r?$/m;
const RELEASE_ONLY_PATTERN = /^Claim custody: release-only\r?$/m;

function claimTimingFromBody(body, field) {
  const pattern = new RegExp(`^\\s*Claim\\s+${field}\\s*:`, 'i');
  const lines = String(body).split(/\r?\n/).filter((line) => pattern.test(line));
  const prefix = `Claim ${field}: `;
  if (lines.length !== 1 || !lines[0].startsWith(prefix)) return null;
  const match = lines[0].slice(prefix.length).match(/^ttl=(\d+)m(?: escalate=(\d+)m)?$/);
  if (!match) return null;
  const ttlMinutes = Number(match[1]);
  const escalateMinutes = match[2] === undefined ? null : Number(match[2]);
  if (!Number.isSafeInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 1440
      || (escalateMinutes !== null && (!Number.isSafeInteger(escalateMinutes) || escalateMinutes < 1 || escalateMinutes >= ttlMinutes))) return null;
  return { ttlMinutes, escalateMinutes };
}

export function claimLeaseFromBody(body = '') {
  return RELEASE_ONLY_PATTERN.test(body) ? null : claimTimingFromBody(body, 'lease');
}

function timingProjection(timing, lastProgressAt, nowMs) {
  if (!timing) return null;
  if (!Number.isFinite(lastProgressAt)) return { ...timing, lastProgressAt: null, escalateAt: null, expiresAt: null, state: 'fresh' };
  const expiresMs = lastProgressAt + timing.ttlMinutes * 60000;
  const escalateMs = timing.escalateMinutes === null ? null : lastProgressAt + timing.escalateMinutes * 60000;
  const currentMs = nowMs instanceof Date ? nowMs.getTime() : Number(nowMs);
  const state = Number.isFinite(currentMs) && currentMs >= expiresMs ? 'expired'
    : Number.isFinite(currentMs) && escalateMs !== null && currentMs >= escalateMs ? 'stale' : 'fresh';
  return {
    ...timing,
    lastProgressAt: new Date(lastProgressAt).toISOString(),
    escalateAt: escalateMs === null ? null : new Date(escalateMs).toISOString(),
    expiresAt: new Date(expiresMs).toISOString(),
    state,
  };
}

export function leaseProjection(active, nowMs = Date.now()) {
  return timingProjection(active?.lease, active?.lastActivityAt, nowMs);
}

export function claimCustodyMetadata(active, nowMs = Date.now()) {
  if (!active?.releaseOnly) return {};
  const timing = timingProjection(active.activity, active.lastActivityAt, nowMs);
  const activity = timing && timing.lastProgressAt !== null ? {
    lastActivityAt: timing.lastProgressAt,
    escalateAt: timing.escalateAt,
    deadlineAt: timing.expiresAt,
    state: timing.state === 'expired' ? 'overdue' : timing.state,
  } : {
    lastActivityAt: Number.isFinite(active.lastActivityAt) ? new Date(active.lastActivityAt).toISOString() : null,
    escalateAt: null, deadlineAt: null, state: 'unknown',
  };
  return { custody: 'release-only', activity };
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

// Model is claim-time metadata. Keep it out of the stable owner line for older readers.
export function validClaimModel(value) {
  return typeof value === 'string' && value.trim() === value && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value);
}

// Caller-supplied correlation metadata; no provider lookup or liveness inference.
export function validClaimOwner(value, versioned = false) {
  const required = ['provider', 'nativeId', 'host', 'cwd'];
  const allowed = [...required, 'projectId', 'version', 'model'];
  const validText = (text) => typeof text === 'string' && text.trim().length > 0
    && text === text.trim() && !/[\u0000-\u001f\u007f]/.test(text);
  return isRecord(value)
    && Object.keys(value).every((key) => allowed.includes(key))
    && required.every((key) => validText(value[key]))
    && (!hasOwn(value, 'projectId') || validText(value.projectId))
    && (!hasOwn(value, 'model') || validClaimModel(value.model))
    && ((!versioned && !hasOwn(value, 'version')) || value.version === 1)
    && (posix.isAbsolute(value.cwd) || win32.isAbsolute(value.cwd));
}

// ownerStatus: 'legacy' (no owner line), 'valid', or 'invalid' (malformed or duplicated line).
export function claimOwnerFromBody(body) {
  const bodyLines = String(body || '').split('\n');
  const lines = bodyLines.filter((line) => /^\s*Claim\s+owner\s*:/i.test(line));
  if (!lines.length) return { owner: null, ownerStatus: 'legacy' };
  if (lines.length !== 1 || !lines[0].startsWith('Claim owner: ')) return { owner: null, ownerStatus: 'invalid' };
  try {
    const owner = JSON.parse(lines[0].slice('Claim owner: '.length));
    if (validClaimOwner(owner, true) && !hasOwn(owner, 'model')) {
      const modelLines = bodyLines.filter((line) => /^\s*Claim\s+model\s*:/i.test(line));
      const model = modelLines.length === 1 && modelLines[0].startsWith('Claim model: ')
        ? modelLines[0].slice('Claim model: '.length).replace(/\r$/, '') : null;
      if (validClaimModel(model)) owner.model = model;
      return { owner, ownerStatus: 'valid' };
    }
  } catch { /* Invalid metadata must not acquire legacy same-display privileges. */ }
  return { owner: null, ownerStatus: 'invalid' };
}

// Optional informational labels on the claim comment. They are never read by isOwnClaim or any
// takeover rule; they only tell a reader which provider/host/session/orchestrator made the claim.
export const CLAIM_FIELD_NAMES = ['provider', 'host', 'session', 'orchestrator'];

export function claimFieldsFromBody(body) {
  const fields = {};
  for (const name of CLAIM_FIELD_NAMES) {
    const match = String(body || '').match(new RegExp(`^Claim ${name}: (.+)$`, 'm'));
    const value = match?.[1].trim();
    if (value) fields[name] = value;
  }
  return fields;
}

// Routine exact-read projection. Keep this allowlist separate from the full handoff record.
export function routineClaimMetadata(active, nowMs = Date.now()) {
  if (!active?.token) return null;
  const claimedAtMs = new Date(active.earliest?.created_at).getTime();
  const fields = active.fields || {};
  return {
    identity: active.identity,
    fields: Object.fromEntries(['provider', 'host', 'session', 'orchestrator']
      .filter((key) => typeof fields[key] === 'string')
      .map((key) => [key, fields[key]])),
    claimedAt: Number.isFinite(claimedAtMs) ? new Date(claimedAtMs).toISOString() : null,
    claimedAtStatus: Number.isFinite(claimedAtMs) ? 'known' : 'unknown',
    lease: leaseProjection(active, nowMs),
    ...claimCustodyMetadata(active, nowMs),
  };
}

export function sameClaimOwner(left, right) {
  return !!left && !!right && ['provider', 'nativeId', 'host', 'cwd', 'projectId']
    .every((key) => left[key] === right[key]);
}

// One rule for "is this claim mine?", shared by claim, eligible and lease.
// With an owner record, only the same owner tuple matches. Without one, only a legacy
// (owner-less) claim with the same identity matches, so a display name alone never
// inherits a claim that carries an owner record.
export function isOwnClaim(active, identity, owner) {
  if (!active) return false;
  return owner
    ? sameClaimOwner(owner, active.owner)
    : active.ownerStatus === 'legacy' && active.identity === identity;
}

// Quiet age never releases an unleased claim. Explicit leased claims use only their progress TTL/escalation;
// ordinary quiet-claim reporting remains read-only.
export function evaluateClaimAvailability({ identity, owner = null, comments, nowMs = Date.now() }) {
  const lease = activeClaimStatus(comments);
  const active = lease?.token ? lease : null;
  if (!active) return { claimable: true, status: 'unclaimed', active: null };
  if (!Number.isFinite(active.lastActivityAt)) {
    return { claimable: null, status: 'invalid-activity', active };
  }
  const projection = leaseProjection(active, nowMs);
  // An owner-less (legacy) claim is "mine" only by display name, so once its lease has expired it proves nothing about
  // this session. An expired legacy claim is replaced like any expired lease; a claim with an owner record still matches by owner tuple.
  const expiredLegacy = !owner && active.ownerStatus === 'legacy' && projection?.state === 'expired';
  if (!expiredLegacy && isOwnClaim(active, identity, owner)) return { claimable: true, status: 'already-owned', active };
  if (projection?.state === 'expired') return { claimable: true, status: 'lease-expired', active, takeoverEligible: true };
  if (projection?.state === 'stale') return { claimable: false, status: 'lease-stale', active, takeoverEligible: true };
  return { claimable: false, status: 'active-claim', active };
}

export function isClaimComment(comment) {
  return (comment.body || '').startsWith('Log · claimed');
}

// Returns null when no unreleased lease exists.
// A handoff or activity only applies when both the active identity and token match the claim.
// A first-holds claim written while another claim is active never becomes active, whoever wrote it, so two sessions
// racing for the same issue cannot both end up holding it (claim confirms against this same reading).
export function activeClaimStatus(comments, onRelease) {
  const ordered = comments
    .filter((comment) => isClaimComment(comment)
      || ((comment.body || '').startsWith('Log · ') && /^Claim token: [^\s]+/m.test(comment.body || '')))
    .map((comment, index) => ({ comment, index }))
    .sort((a, b) => {
      // Preserve legacy replay: invalid dates make the time difference NaN, which
      // falls through to the same id/input-order tie breakers as origin/main.
      const timeDiff = new Date(a.comment.created_at) - new Date(b.comment.created_at);
      if (timeDiff) return timeDiff;
      if (Number.isInteger(a.comment.id) && Number.isInteger(b.comment.id) && a.comment.id !== b.comment.id) {
        return a.comment.id - b.comment.id;
      }
      return a.index - b.index;
    });
  let active = null;
  for (const { comment } of ordered) {
    const body = comment.body || '';
    if (isClaimComment(comment)) {
      const releaseOnly = RELEASE_ONLY_PATTERN.test(body);
      if (active && (active.releaseOnly || releaseOnly)) continue;
      if (active && FIRST_HOLDS_PATTERN.test(body)) {
        if (!active.lease) continue;
        const newAt = Date.parse(comment.created_at);
        const lastAt = active.lastActivityAt;
        if (!Number.isFinite(newAt) || !Number.isFinite(lastAt)) continue;
        const expired = newAt >= lastAt + active.lease.ttlMinutes * 60000;
        const stale = active.lease.escalateMinutes !== null
          && newAt >= lastAt + active.lease.escalateMinutes * 60000;
        const takeover = body.match(/^Claim takeover: ([^\s]+)$/m)?.[1];
        if (!expired && !(stale && takeover === active.token)) continue;
      }
      const identity = claimIdentityFromBody(body);
      const token = body.match(/^Claim token: ([^\s]+)/m)?.[1]
        || `legacy:${createHash('sha256').update(`${identity}\0${comment.id || comment.html_url || comment.created_at}`).digest('hex').slice(0, 16)}`;
      active = { identity, token, earliest: comment, latest: comment, activityComment: comment,
        lastActivityAt: Date.parse(comment.created_at), lease: claimLeaseFromBody(body),
        ...(releaseOnly ? { releaseOnly, activity: claimTimingFromBody(body, 'activity') } : {}) };
    } else if (active) {
      const token = body.match(/^Claim token: ([^\s]+)/m)?.[1];
      const identity = body.match(/^Claim identity: (.+)$/m)?.[1];
      if (token === active.token && identity === active.identity && body.startsWith('Log · handoff')) {
        onRelease?.(comment, active);
        active = null;
      } else if (token === active.token && identity === active.identity) {
        const timestamp = new Date(comment.created_at).getTime();
        if (Number.isFinite(timestamp) && Number.isFinite(active.lastActivityAt) && timestamp >= active.lastActivityAt) {
          active.lastActivityAt = timestamp;
          active.activityComment = comment;
        }
      }
    }
  }
  if (active) {
    return { ...active, ...claimOwnerFromBody(active.latest.body), fields: claimFieldsFromBody(active.latest.body), lastCommentAt: active.lastActivityAt };
  }
  return null;
}

export function confirmsProtectedRelease(comments, handoff, token) {
  if (!handoff || !token) return false;
  let confirmed = false;
  activeClaimStatus(comments, (event, released) => {
    if (event === handoff && released.releaseOnly && released.token === token) confirmed = true;
  });
  return confirmed;
}

// Advisory signal for downstream lease watchers (library export, no CLI): returns the first event, in
// timeline order, for a PR that cross-references the issue and merged at or after the active claim
// was opened. It shows post-claim merged activity only; a cross-reference is not a closing
// relationship and the merge proves integration of that PR, not that the claimed issue is done.
// `timeline` is the GitHub issue timeline API response; `active` is an activeClaimStatus() result.
// With `repo` ("owner/name"), an event counts only with positive same-repo proof (case-insensitive).
function prInRepo(prIssue, repo) {
  const expected = repo.toLowerCase();
  const fullName = prIssue?.repository?.full_name;
  if (typeof fullName === 'string') return fullName.toLowerCase() === expected;
  const htmlUrl = prIssue?.pull_request?.html_url ?? prIssue?.html_url;
  if (typeof htmlUrl !== 'string') return false;
  let url;
  try { url = new URL(htmlUrl); } catch { return false; }
  return url.protocol === 'https:'
    && url.hostname.toLowerCase() === 'github.com'
    && url.pathname.toLowerCase().startsWith(`/${expected}/`);
}

export function mergedPrForClaim(timeline, active, { repo = null } = {}) {
  if (!Array.isArray(timeline) || typeof active?.earliest?.created_at !== 'string') return null;
  const claimCreatedAt = Date.parse(active.earliest.created_at);
  if (!Number.isFinite(claimCreatedAt)) return null;
  for (const event of timeline) {
    if (event?.event !== 'cross-referenced') continue;
    const prIssue = event.source?.issue;
    if (!Number.isSafeInteger(prIssue?.number) || prIssue.number <= 0) continue;
    const mergedAt = prIssue.pull_request?.merged_at;
    const mergedMs = typeof mergedAt === 'string' ? Date.parse(mergedAt) : NaN;
    if (!Number.isFinite(mergedMs) || mergedMs < claimCreatedAt) continue;
    if (repo && !prInRepo(prIssue, repo)) continue;
    return { number: prIssue.number, mergedAt };
  }
  return null;
}
