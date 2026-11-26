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

function claimIdentityFromBody(body) {
  // Stop at the first CR or LF: a comment saved with CRLF (or a stray CR) must not yield an identity carrying a \r
  // that no `--as` value can reproduce.
  const match = (body || '').match(/^Log · claimed: ([^\r\n]+)/);
  if (!match) return null;
  // Claims written by helper versions before fightcardai#17685 may carry this takeover suffix.
  return match[1].replace(/ \(took over a claim quiet since [^)]+\)$/, '');
}

// Written on every claim by helpers that read claims first-holds (iliaim/agent-rules#60). A claim carrying it never
// replaces an active claim. Older claims lack it and keep the earlier reading, in which a later claim replaced the
// active one: their records lean on it (a release older helpers wrote without a token was superseded by the next
// claim), so reading them first-holds would leave long-released issues held.
export const FIRST_HOLDS_CLAIM_LINE = 'Claim rule: first-holds';
const FIRST_HOLDS_PATTERN = /^Claim rule: first-holds\r?$/m;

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
export function routineClaimMetadata(active) {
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

// Quiet age never releases an active claim: another session cannot infer whether its holder is alive.
// Only the holder or someone with evidence its session ended can release it through an exact handoff.
export function evaluateClaimAvailability({ identity, owner = null, comments }) {
  const lease = activeClaimStatus(comments);
  const active = lease?.token ? lease : null;
  if (!active) return { claimable: true, status: 'unclaimed', active: null };
  if (!Number.isFinite(active.lastActivityAt)) {
    return { claimable: null, status: 'invalid-activity', active };
  }
  if (isOwnClaim(active, identity, owner)) return { claimable: true, status: 'already-owned', active };
  return { claimable: false, status: 'active-claim', active };
}

export function isClaimComment(comment) {
  return (comment.body || '').startsWith('Log · claimed');
}

// Returns null when no unreleased lease exists.
// A handoff or activity only applies when both the active identity and token match the claim.
// A first-holds claim written while another claim is active never becomes active, whoever wrote it, so two sessions
// racing for the same issue cannot both end up holding it (claim confirms against this same reading).
export function activeClaimStatus(comments) {
  const ordered = comments
    .filter((comment) => isClaimComment(comment)
      || ((comment.body || '').startsWith('Log · ') && /^Claim token: [^\s]+/m.test(comment.body || '')))
    .map((comment, index) => ({ comment, index }))
    .sort((a, b) => {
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
      if (active && FIRST_HOLDS_PATTERN.test(body)) continue;
      const identity = claimIdentityFromBody(body);
      const token = body.match(/^Claim token: ([^\s]+)/m)?.[1]
        || `legacy:${createHash('sha256').update(`${identity}\0${comment.id || comment.html_url || comment.created_at}`).digest('hex').slice(0, 16)}`;
      active = { identity, token, earliest: comment, latest: comment,
        lastActivityAt: new Date(comment.created_at).getTime() };
    } else if (active) {
      const token = body.match(/^Claim token: ([^\s]+)/m)?.[1];
      const identity = body.match(/^Claim identity: (.+)$/m)?.[1];
      if (token === active.token && identity === active.identity && body.startsWith('Log · handoff')) {
        active = null;
      } else if (token === active.token && identity === active.identity) {
        const timestamp = new Date(comment.created_at).getTime();
        if (Number.isFinite(timestamp)) active.lastActivityAt = Math.max(active.lastActivityAt, timestamp);
      }
    }
  }
  if (active) {
    return { ...active, ...claimOwnerFromBody(active.latest.body), fields: claimFieldsFromBody(active.latest.body), lastCommentAt: active.lastActivityAt };
  }
  return null;
}
