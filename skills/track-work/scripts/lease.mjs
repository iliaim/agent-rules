import { createHash } from 'node:crypto';
import { posix, win32 } from 'node:path';

// Claims written by helper versions before fightcardai#17685 may carry this takeover suffix.
const LEGACY_TAKEOVER_SUFFIX = / \(took over a claim quiet since [^)]+\)$/;

function claimLine(body) {
  // Stop at the first CR or LF: a comment saved with CRLF (or a stray CR) must not yield an identity carrying a \r
  // that no `--as` value can reproduce.
  return (body || '').match(/^Log · claimed: ([^\r\n]+)/)?.[1] ?? null;
}

function claimIdentityFromBody(body) {
  const line = claimLine(body);
  return line === null ? null : line.replace(LEGACY_TAKEOVER_SUFFIX, '');
}

const isLegacyTakeover = (body) => LEGACY_TAKEOVER_SUFFIX.test(claimLine(body) ?? '');

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

// Caller-supplied correlation metadata; no provider lookup or liveness inference.
export function validClaimOwner(value, versioned = false) {
  const required = ['provider', 'nativeId', 'host', 'cwd'];
  const allowed = [...required, 'projectId', 'version'];
  const validText = (text) => typeof text === 'string' && text.trim().length > 0
    && text === text.trim() && !/[\u0000-\u001f\u007f]/.test(text);
  return isRecord(value)
    && Object.keys(value).every((key) => allowed.includes(key))
    && required.every((key) => validText(value[key]))
    && (!hasOwn(value, 'projectId') || validText(value.projectId))
    && ((!versioned && !hasOwn(value, 'version')) || value.version === 1)
    && (posix.isAbsolute(value.cwd) || win32.isAbsolute(value.cwd));
}

// ownerStatus: 'legacy' (no owner line), 'valid', or 'invalid' (malformed or duplicated line).
export function claimOwnerFromBody(body) {
  const lines = String(body || '').split('\n').filter((line) => /^\s*Claim\s+owner\s*:/i.test(line));
  if (!lines.length) return { owner: null, ownerStatus: 'legacy' };
  if (lines.length !== 1 || !lines[0].startsWith('Claim owner: ')) return { owner: null, ownerStatus: 'invalid' };
  try {
    const owner = JSON.parse(lines[0].slice('Claim owner: '.length));
    if (validClaimOwner(owner, true)) return { owner, ownerStatus: 'valid' };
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

// Returns null when no unreleased lease exists.
// A handoff or activity only applies when both the active identity and token match the claim.
// The first unreleased claim holds: a claim comment written while another claim is active never becomes active,
// whoever wrote it, so two sessions racing for the same issue cannot both end up holding it (claim confirms against
// this same reading). The one exception is a takeover written by a helper from before fightcardai#17685, which
// replaced the active claim on purpose under the rules of its time.
export function activeClaimStatus(comments) {
  const ordered = comments
    .filter((comment) => /^(Log · claimed|Log · )/.test(comment.body || '')
      && (/^Claim token: [^\s]+/m.test(comment.body || '') || (comment.body || '').startsWith('Log · claimed')))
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
    if (body.startsWith('Log · claimed')) {
      if (active && !isLegacyTakeover(body)) continue;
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
