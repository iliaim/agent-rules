#!/usr/bin/env node
// issue.mjs — zero-dependency GitHub issue CLI for the track-work skill.
//
// Usage:
//   node issue.mjs new <kind> "<title>" [--parent N] [--blocked-by N,M] [--priority P0|P1]
//                     [--body-file F] [--dry-run] [--repo O/R]
//   node issue.mjs claim <N> [--as "<identity>"] [--owner-file F] [--provider P] [--host H] [--session S] [--orchestrator O] [--dry-run] [--repo O/R]
//   node issue.mjs lease <N> --json [--repo O/R]
//   node issue.mjs claims [--json] [--within-hours N] [--repo O/R]
//   node issue.mjs ready [--limit N] [--json] [--repo O/R]
//   node issue.mjs sweep [--apply] [--json] [--repo O/R]
//   node issue.mjs eligible <N> --json [--as "<identity>"] [--owner-file F] [--repo O/R]
//   node issue.mjs owner <N> --owner NAME --next ACTION --acknowledged RECEIPT [--dry-run] [--repo O/R]
//   node issue.mjs log <N> <finding|handoff|verified|blocked> ["<text>"] [--text-file F|-] [--dry-run] [--repo O/R]
//   node issue.mjs close <N> --done "<text>" [--text-file F|-] [--success "<text>"] [--deferred-to M] [--dry-run] [--repo O/R]
//   node issue.mjs close <N> --not-planned --why "<text>" [--text-file F|-] [--dry-run] [--repo O/R]
//   node issue.mjs close <N> --duplicate-of M [--dry-run] [--repo O/R]
//   node issue.mjs answer <N> --read-as "<text>" (--said "<text>" [--from "<where>"] | --source URL) [--dry-run] [--repo O/R]
//   node issue.mjs link <N> [--parent M] [--blocked-by M,K] [--dry-run] [--repo O/R]
//   node issue.mjs report [--json] [--since YYYY-MM-DD] [--repo O/R]
//   node issue.mjs report --claims-only [--json] [--repo O/R]
//   node issue.mjs setup [--dry-run] [--repo O/R]
//   node issue.mjs help | --help
//
// All GitHub access goes through `gh`. Filing gaps (missing sections, vague verification, ...)
// are advisory, but a done-close is fail-closed when required evidence is missing. Exit codes:
// 0 success · 1 `gh` failure · 2 usage error · 3 draft written, nothing filed (`new` with no
// --body-file) · 4 `claim` lost the race · 5 internal error · 6 incomplete proof or coverage ·
// 7 claim ownership unconfirmed, do not retry · 8 mutation outcome ambiguous or partially applied,
// reconcile before retrying.
//
// Exports `run(argv, deps)` so tests inject a fake `gh`/`git`/`fs`/clock/cwd/tmpdir/scriptPath — no
// network access and no real `gh` or `git` calls happen in tests.

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as nodeFs from 'node:fs';
import * as os from 'node:os';
import { join, dirname, basename, parse as parsePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_IDLE_LEASE_MS, evaluateIssueEligibility, evaluateLeaseAge, parseWaitRecord } from './eligibility.mjs';
import { activeClaimStatus, CLAIM_FIELD_NAMES, FIRST_HOLDS_CLAIM_LINE, isOwnClaim, validClaimOwner } from './lease.mjs';
export { activeClaimStatus, claimFieldsFromBody, claimOwnerFromBody, isOwnClaim, sameClaimOwner, validClaimOwner } from './lease.mjs';

// --- Constants ---

export const EXIT_CODES = {
  OK: 0,
  GH_FAILURE: 1,
  USAGE_ERROR: 2,
  DRAFT_WRITTEN: 3,
  CLAIM_LOST: 4,
  INTERNAL_ERROR: 5,
  INCOMPLETE: 6,
  MUTATION_AUDIT_INCOMPLETE: 7,
  MUTATION_RECONCILE_REQUIRED: 8,
};

const LABELS = [
  { name: 'type:bug', color: 'd73a4a', description: 'Something is broken or wrong' },
  { name: 'type:change', color: 'a2eeef', description: 'A new capability, improvement, removal or refactor' },
  { name: 'type:task', color: '7057ff', description: 'One unit of work an agent can pick up cold' },
  { name: 'type:epic', color: '5319e7', description: 'A multi-issue initiative with a measurable outcome' },
  { name: 'priority:P0', color: 'b60205', description: 'Live impact right now — drop other work' },
  { name: 'priority:P1', color: 'd93f0b', description: 'Important, but not on fire' },
  { name: 'needs:owner', color: 'fbca04', description: 'Blocked on a decision only the owner can make' },
];

const KINDS = {
  bug: { template: 'bug.md', labels: ['type:bug'], titlePrefix: '' },
  change: { template: 'change.md', labels: ['type:change'], titlePrefix: '' },
  task: { template: 'task.md', labels: ['type:task'], titlePrefix: '' },
  verify: { template: 'verify.md', labels: ['type:task'], titlePrefix: 'Verify: ' },
  decide: { template: 'decide.md', labels: ['type:task', 'needs:owner'], titlePrefix: 'Decide: ' },
  investigate: { template: 'investigate.md', labels: ['type:task'], titlePrefix: 'Investigate: ' },
  epic: { template: 'epic.md', labels: ['type:epic'], titlePrefix: '' },
};

const LOG_EVENTS = new Set(['finding', 'handoff', 'verified', 'blocked']);
const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'is', 'are',
  'with', 'this', 'that', 'it', 'be', 'as', 'at', 'by', 'from',
]);
const EVIDENCE_SIGNAL_WORDS = new Set([
  'pass', 'passed', 'passes', 'fail', 'failed', 'fails', 'check', 'checked', 'checks',
  'observe', 'observed', 'confirm', 'confirmed', 'reproduce', 'reproduced', 'render',
  'renders', 'rendered', 'load', 'loads', 'loaded', 'show', 'shows', 'showed', 'return',
  'returns', 'returned', 'match', 'matches', 'matched', 'run', 'ran', 'measure', 'measured',
  'find', 'found', 'missing', 'blocked', 'inconclusive',
]);
const EVIDENCE_PLACEHOLDER_WORDS = new Set(['tbd', 'todo', 'unknown', 'placeholder', 'pending', 'n/a', 'na']);
const LEGACY_TRACKER_PATHS = [
  '.tasks', 'tasks', 'TASKS.md', '.pm', join('.claude', 'tasks-system'), join('.claude', 'TASKS.md'),
];
const DEFAULT_SETTINGS = { openIssueBudget: 100, automationTitlePrefixes: [], staleClaimDays: 3, openIssueBudgetCounts: null };
// Lanes `openIssueBudgetCounts` may name.
const BUDGET_LANES = ['now', 'waiting', 'decisions', 'alerts'];
const PINNED_BACKLOG_TITLE = 'Backlog health';
const CLOSED_STATE_REASONS = new Set([null, 'completed', 'not_planned', 'duplicate']);
const VALUE_FLAGS = new Set([
  '--parent', '--blocked-by', '--priority', '--body-file', '--repo',
  '--done', '--deferred-to', '--why', '--duplicate-of', '--as', '--success', '--reconcile-key', '--claim-token', '--owner-file',
  '--provider', '--host', '--session', '--orchestrator',
  '--owner', '--next', '--acknowledged', '--state',
  '--since', '--within-hours', '--limit', '--text-file', '--blocker-key',
  '--said', '--read-as', '--from', '--source',
]);
const BOOL_FLAGS = new Set(['--dry-run', '--json', '--not-planned', '--claims-only', '--apply']);
const DAY = 86400000;
// Read-only label in `claims`: a claim with no claim activity for this long shows as `idle`. It never moves a claim.
const IDLE_CLAIM_MS = DEFAULT_IDLE_LEASE_MS;

const SKILL_TEMPLATES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'templates');

// --- Small utilities ---

function print(stream, text) {
  stream.write(text + '\n');
}

function stripTrailingDots(s) {
  return String(s).replace(/\.+$/, '');
}

function msg(what, why, fix) {
  return `issue.mjs: ${stripTrailingDots(what)}. ${stripTrailingDots(why)}. Fix: ${stripTrailingDots(fix)}.`;
}

function printUsage(deps, what, why, fix) {
  print(deps.stderr, msg(what, why, fix));
}

function shQuote(arg) {
  const s = String(arg);
  if (/^[A-Za-z0-9_\-.,:/@=]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function shJoin(args) {
  return args.map(shQuote).join(' ');
}

function printDryRun(deps, commandArrays) {
  print(deps.stdout, 'issue.mjs: --dry-run, no GitHub writes. These commands would run:');
  for (const args of commandArrays) print(deps.stdout, `  gh ${shJoin(args)}`);
}

function parseJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function processSucceeded(result) {
  return Boolean(result && result.status === 0 && !result.error && !result.signal);
}

function processFailureReason(result) {
  if (!result) return 'no result';
  if (result.error) return result.error.code || result.error.message || String(result.error);
  if (result.signal) return `signal ${result.signal}`;
  return `exit ${result.status}`;
}

function readJsonValue(result, label) {
  if (!processSucceeded(result)) return { ok: false, reason: `${label}: ${processFailureReason(result)}` };
  try {
    return { ok: true, value: JSON.parse(result.stdout || '') };
  } catch (error) {
    return { ok: false, reason: `${label}: malformed JSON (${error.message})` };
  }
}

function readJsonDocuments(result, label) {
  if (!processSucceeded(result)) return { ok: false, reason: `${label}: ${processFailureReason(result)}` };
  const text = typeof result.stdout === 'string' ? result.stdout : '';
  const documents = [];
  let position = 0;

  while (position < text.length) {
    while (position < text.length && /\s/.test(text[position])) position++;
    if (position >= text.length) break;

    const start = position;
    const first = text[position];
    if (first !== '{' && first !== '[') {
      return { ok: false, reason: `${label}: malformed JSON (expected an object or array document)` };
    }
    const stack = [first];
    let inString = false;
    let escaped = false;
    position++;

    while (position < text.length && stack.length > 0) {
      const char = text[position];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
      } else if (char === '"') {
        inString = true;
      } else if (char === '{' || char === '[') {
        stack.push(char);
      } else if (char === '}' || char === ']') {
        stack.pop();
      }
      position++;
    }

    if (stack.length > 0 || inString || escaped) {
      return { ok: false, reason: `${label}: malformed JSON (truncated JSON document)` };
    }
    try {
      documents.push(JSON.parse(text.slice(start, position)));
    } catch (error) {
      return { ok: false, reason: `${label}: malformed JSON (${error.message})` };
    }
  }

  if (documents.length === 0) {
    return { ok: false, reason: `${label}: malformed JSON (no JSON documents)` };
  }
  return { ok: true, value: documents };
}

function readPaginated(result, label, isItem = () => true) {
  const parsed = readJsonDocuments(result, label);
  if (!parsed.ok) return parsed;
  if (parsed.value.some((document) => !Array.isArray(document))) {
    return { ok: false, reason: `${label}: expected array page documents` };
  }
  const items = parsed.value.flat();
  const invalid = items.findIndex((item) => !isItem(item));
  if (invalid !== -1) return { ok: false, reason: `${label}: malformed item at index ${invalid}` };
  return { ok: true, value: items };
}

function issueSearchArgs(repo, state, since = null) {
  const filters = [`repo:${repo}`, 'is:issue', `state:${state}`];
  if (since) filters.push(`closed:>=${since.slice(0, 10)}`);
  const query = encodeURIComponent(filters.join(' '));
  return ['api', `search/issues?q=${query}&per_page=100`, '--paginate'];
}

function quietClaimSearchArgs(repo, updatedSince = null) {
  const since = updatedSince ? ` updated:>=${updatedSince}` : '';
  const query = encodeURIComponent(`repo:${repo} is:issue state:open in:comments "Log · claimed:"${since}`);
  return ['api', `search/issues?q=${query}&per_page=100`, '--paginate'];
}

function readIssueSearch(result, label, { closed = false, repo } = {}) {
  const parsed = readJsonDocuments(result, label);
  if (!parsed.ok) return parsed;
  const pages = parsed.value;
  if (pages.length === 0) return { ok: false, reason: `${label}: expected search envelopes` };
  if (pages.some((page) => !isRecord(page))) {
    return { ok: false, reason: `${label}: expected search envelopes` };
  }
  if (pages.some((page) => typeof page.incomplete_results !== 'boolean')) {
    return { ok: false, reason: `${label}: malformed incomplete-results flag` };
  }
  if (pages.some((page) => page.incomplete_results)) {
    return { ok: false, reason: `${label}: GitHub search marked the result incomplete` };
  }
  if (pages.some((page) => !Array.isArray(page.items)
    || !isNonNegativeInteger(page.total_count))) {
    return { ok: false, reason: `${label}: malformed search envelope` };
  }
  const expectedCount = pages[0]?.total_count ?? 0;
  if (pages.some((page) => page.total_count !== expectedCount)) {
    return { ok: false, reason: `${label}: search page totals disagree` };
  }
  if (expectedCount > 1000) {
    return { ok: false, reason: `${label}: search result exceeds GitHub's 1000-result ceiling` };
  }
  const items = pages.flatMap((page) => page.items);
  if (expectedCount !== items.length) {
    return { ok: false, reason: `${label}: search result is truncated (${items.length} of ${expectedCount} items)` };
  }
  const invalid = items.findIndex((item) => !isIssueListItem(item, { closed, repo })
    || (item.pull_request !== undefined && item.pull_request !== null));
  if (invalid !== -1) return { ok: false, reason: `${label}: malformed issue-only item at index ${invalid}` };
  const seenNumbers = new Set();
  const duplicate = items.findIndex((item) => {
    if (seenNumbers.has(item.number)) return true;
    seenNumbers.add(item.number);
    return false;
  });
  if (duplicate !== -1) return { ok: false, reason: `${label}: duplicate issue number at index ${duplicate}` };
  return { ok: true, value: items };
}

function closedWindowSearchArgs(repo, fromDay, toDay) {
  const query = encodeURIComponent(`repo:${repo} is:issue state:closed closed:${fromDay}..${toDay}`);
  return ['api', `search/issues?q=${query}&per_page=100`, '--paginate'];
}

// GitHub search stops at 1000 results. The first read is the unchanged closed search. Only an
// over-ceiling population is split into disjoint UTC-day windows, each read as a complete search;
// a single day still over the ceiling, or any incomplete window, refuses the whole population.
// shortcut: one bisection level per over-ceiling day range; revisit if GitHub's
// ceiling or the closed-search qualifiers change.
function readClosedPopulation(callGh, repo, sinceDate, todayDay) {
  const label = 'recently closed issue list';
  const ceiling = /1000-result ceiling/;
  const readQuery = (args) => {
    const result = callGh(args);
    if (!processSucceeded(result)) return { ok: false, reason: `${label}: gh search did not complete` };
    return readIssueSearch(result, label, { closed: true, repo });
  };
  const sinceDay = sinceDate.slice(0, 10);
  const first = readQuery(issueSearchArgs(repo, 'closed', sinceDate));
  if (first.ok || !ceiling.test(first.reason) || sinceDay === todayDay) return first;
  const readRange = (fromDay, toDay) => {
    const parsed = readQuery(closedWindowSearchArgs(repo, fromDay, toDay));
    if (parsed.ok || !ceiling.test(parsed.reason) || fromDay === toDay) return parsed;
    return splitRange(fromDay, toDay);
  };
  const splitRange = (fromDay, toDay) => {
    const fromMs = Date.parse(`${fromDay}T00:00:00Z`);
    const spanDays = (Date.parse(`${toDay}T00:00:00Z`) - fromMs) / DAY;
    const midDay = new Date(fromMs + Math.floor(spanDays / 2) * DAY).toISOString().slice(0, 10);
    const nextDay = new Date(Date.parse(`${midDay}T00:00:00Z`) + DAY).toISOString().slice(0, 10);
    const left = readRange(fromDay, midDay);
    if (!left.ok) return left;
    const right = readRange(nextDay, toDay);
    if (!right.ok) return right;
    const items = [...left.value, ...right.value];
    if (new Set(items.map((item) => item.number)).size !== items.length) {
      return { ok: false, reason: `${label}: duplicate issue number across day windows` };
    }
    return { ok: true, value: items };
  };
  return splitRange(sinceDay, todayDay);
}

function readObject(result, label, predicate = isRecord) {
  const parsed = readJsonValue(result, label);
  if (!parsed.ok) return parsed;
  if (!predicate(parsed.value)) return { ok: false, reason: `${label}: malformed object envelope` };
  return parsed;
}

function isTimestamp(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

function isLabel(value) {
  return typeof value === 'string' || (isRecord(value) && typeof value.name === 'string');
}

function isPullRequestMarker(value, repo = null, number = null) {
  if (!isRecord(value)) return false;
  const presentUrls = [value.html_url, value.url].filter((url) => url !== undefined);
  if (!presentUrls.length || !presentUrls.every(isHttpUrl)) return false;
  if (repo && Number.isInteger(number)) {
    const expectedHtmlPath = `/${repo}/pull/${number}`.toLowerCase();
    const expectedApiPath = `/repos/${repo}/pulls/${number}`.toLowerCase();
    if (!presentUrls.every((candidate) => {
      try {
        const url = new URL(candidate);
        const path = url.pathname.toLowerCase();
        return (url.protocol === 'https:' && url.hostname.toLowerCase() === 'github.com' && path === expectedHtmlPath)
          || (url.protocol === 'https:' && url.hostname.toLowerCase() === 'api.github.com' && path === expectedApiPath);
      } catch {
        return false;
      }
    })) return false;
    if (value.number !== undefined && value.number !== Number(number)) return false;
  }
  return true;
}

function isSubIssuesSummary(value) {
  return value === null || (isRecord(value)
    && isNonNegativeInteger(value.total)
    && isNonNegativeInteger(value.completed)
    && value.completed <= value.total);
}

function isIssueListItem(item, { closed = false, repo = null } = {}) {
  return isRecord(item)
    && Number.isInteger(item.number)
    && item.number > 0
    && typeof item.title === 'string'
    && hasOwn(item, 'state')
    && item.state === (closed ? 'closed' : 'open')
    && hasOwn(item, 'body')
    && (item.body === null || typeof item.body === 'string')
    && Array.isArray(item.labels)
    && item.labels.every(isLabel)
    && (!hasOwn(item, 'pull_request') || item.pull_request === null || isPullRequestMarker(item.pull_request, repo, item.number))
    && (!hasOwn(item, 'events_url') || isHttpUrl(item.events_url))
    && (!hasOwn(item, 'timeline_url') || isHttpUrl(item.timeline_url))
    && (!repo || hasCanonicalIssueIdentity(item, repo, item.number))
    && (!hasOwn(item, 'sub_issues_summary') || isSubIssuesSummary(item.sub_issues_summary))
    && isTimestamp(item.created_at)
    && isTimestamp(item.updated_at)
    && (!closed || (hasOwn(item, 'state_reason')
      && CLOSED_STATE_REASONS.has(item.state_reason)
      && isTimestamp(item.closed_at)));
}

function isIssueDetail(item) {
  return isRecord(item)
    && (item.state === 'open' || item.state === 'closed')
    && typeof item.title === 'string'
    && hasOwn(item, 'body')
    && (item.body === null || typeof item.body === 'string')
    && Array.isArray(item.labels)
    && item.labels.every(isLabel)
    && (!hasOwn(item, 'pull_request') || item.pull_request === null)
    && (!hasOwn(item, 'events_url') || isHttpUrl(item.events_url))
    && (!hasOwn(item, 'timeline_url') || isHttpUrl(item.timeline_url));
}

function isIssueComment(item) {
  return isRecord(item) && typeof item.body === 'string' && isTimestamp(item.created_at);
}

function hasCanonicalIssueCommentIdentity(item, repo, issueNumber) {
  if (!isIssueComment(item) || !Number.isSafeInteger(item.id) || item.id < 1
    || !isHttpUrl(item.issue_url) || !isHttpUrl(item.html_url) || !isHttpUrl(item.url)) return false;
  const expectedRepo = repo.toLowerCase();
  const expectedIssuePath = `/repos/${expectedRepo}/issues/${issueNumber}`;
  try {
    const issueUrl = new URL(item.issue_url);
    const htmlUrl = new URL(item.html_url);
    const commentUrl = new URL(item.url);
    return issueUrl.protocol === 'https:'
      && issueUrl.hostname.toLowerCase() === 'api.github.com'
      && issueUrl.pathname.toLowerCase() === expectedIssuePath
      && htmlUrl.protocol === 'https:'
      && htmlUrl.hostname.toLowerCase() === 'github.com'
      && htmlUrl.pathname.toLowerCase() === `/${expectedRepo}/issues/${issueNumber}`
      && htmlUrl.hash === `#issuecomment-${item.id}`
      && commentUrl.protocol === 'https:'
      && commentUrl.hostname.toLowerCase() === 'api.github.com'
      && commentUrl.pathname.toLowerCase() === `/repos/${expectedRepo}/issues/comments/${item.id}`;
  } catch {
    return false;
  }
}

function isTimelineEvent(item) {
  return isRecord(item) && typeof item.event === 'string' && isTimestamp(item.created_at);
}

function isCloseComment(item) {
  return isIssueComment(item)
    && (!item.body.startsWith('Log · verified') || isHttpUrl(item.html_url));
}

function isPullRequest(item) {
  return isRecord(item)
    && typeof item.title === 'string'
    && hasOwn(item, 'body')
    && (item.body === null || typeof item.body === 'string')
    && hasOwn(item, 'merged_at')
    && (item.merged_at === null || isTimestamp(item.merged_at));
}

function hasCanonicalIssueIdentity(item, repo, number) {
  const expectedNumber = Number(number);
  if (!Number.isInteger(item?.number) || item.number !== expectedNumber) return false;
  const expectedHtmlPath = `/${repo}/issues/${expectedNumber}`.toLowerCase();
  const expectedApiPath = `/repos/${repo}/issues/${expectedNumber}`.toLowerCase();
  const presentUrls = [item.html_url, item.url].filter((value) => value !== undefined);
  return presentUrls.length > 0 && presentUrls.every((value) => {
    if (!isHttpUrl(value)) return false;
    try {
      const url = new URL(value);
      const path = url.pathname.toLowerCase();
      return (url.hostname.toLowerCase() === 'github.com' && path === expectedHtmlPath)
        || (url.hostname.toLowerCase() === 'api.github.com' && path === expectedApiPath);
    } catch {
      return false;
    }
  });
}

function canonicalCreatedIssueUrl(output, repo) {
  const value = String(output ?? '').trim();
  if (!value || /\s/.test(value)) return null;
  const rawMatch = value.match(/^https:\/\/github\.com\/([^/?#\s]+)\/([^/?#\s]+)\/issues\/([1-9]\d*)$/i);
  if (!rawMatch) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com'
    || url.username || url.password || url.port || url.search || url.hash) return null;
  const number = Number(rawMatch[3]);
  if (!Number.isSafeInteger(number)) return null;
  const [owner, name] = repo.split('/');
  if (rawMatch[1].toLowerCase() !== owner.toLowerCase() || rawMatch[2].toLowerCase() !== name.toLowerCase()) return null;
  if (!hasCanonicalIssueIdentity({ number, html_url: value }, repo, number)) return null;
  return { number, url: value };
}

function readIssueFor(repo, number, result, label) {
  const parsed = readObject(result, label, isIssueDetail);
  if (!parsed.ok) return parsed;
  if (!hasCanonicalIssueIdentity(parsed.value, repo, number)) {
    return { ok: false, reason: `${label}: returned issue identity does not match ${repo}#${number}` };
  }
  return parsed;
}

function hasCanonicalPullRequestIdentity(item, repo, number) {
  if (!Number.isInteger(item?.number) || item.number !== Number(number)) return false;
  const expectedHtmlPath = `/${repo}/pull/${number}`.toLowerCase();
  const expectedApiPath = `/repos/${repo}/pulls/${number}`.toLowerCase();
  const presentUrls = [item.html_url, item.url].filter((value) => value !== undefined);
  return presentUrls.length > 0 && presentUrls.every((value) => {
    if (!isHttpUrl(value)) return false;
    try {
      const url = new URL(value);
      const path = url.pathname.toLowerCase();
      return (url.hostname.toLowerCase() === 'github.com' && path === expectedHtmlPath)
        || (url.hostname.toLowerCase() === 'api.github.com' && path === expectedApiPath);
    } catch {
      return false;
    }
  });
}

function readPullRequestFor(repo, number, result, label) {
  const parsed = readObject(result, label, isPullRequest);
  if (!parsed.ok) return parsed;
  if (!hasCanonicalPullRequestIdentity(parsed.value, repo, number)) {
    return { ok: false, reason: `${label}: returned pull request identity does not match ${repo}#${number}` };
  }
  return parsed;
}

function isHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function isDuplicateSearch(item) {
  return isRecord(item)
    && Number.isInteger(item.number)
    && item.number > 0
    && typeof item.title === 'string'
    && (item.state === 'open' || item.state === 'closed')
    && (!hasOwn(item, 'pull_request') || item.pull_request === null);
}

function hasExactSubmissionMarker(body, key) {
  const marker = `<!-- track-work submission-key: ${key} -->`;
  return String(body || '').split(/\r?\n/).some((line) => line.trim() === marker);
}

function parseIssueNumber(raw) {
  if (raw === undefined || !/^\d+$/.test(raw)) return null;
  return parseInt(raw, 10);
}

function isNumeric(raw) {
  return /^\d+$/.test(String(raw));
}

function isNumericList(raw) {
  const parts = String(raw).split(',').map((s) => s.trim());
  return parts.length > 0 && parts.every((p) => /^\d+$/.test(p));
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function localDateString(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// --- Argument parsing ---

function parseArgv(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith('--')) {
      if (VALUE_FLAGS.has(tok)) {
        const val = argv[i + 1];
        if (val === undefined || val.startsWith('--') || val === '') {
          return { error: `'${tok}' needs a value` };
        }
        flags[tok.slice(2)] = val;
        i++;
      } else if (BOOL_FLAGS.has(tok)) {
        flags[tok.slice(2)] = true;
      } else {
        return { error: `unknown flag '${tok}'` };
      }
    } else {
      positional.push(tok);
    }
  }
  return { positional, flags };
}

// --- gh command execution and failure reporting ---

function reportGhFailure(deps, args, result) {
  const stderrText = (result?.stderr || '').trim();
  let hint = 'run `gh auth status` to confirm you are signed in, then retry';
  if (/label.*(not found|does not exist)|could not find label/i.test(stderrText)) {
    hint = 'run `issue.mjs setup` to create the missing labels';
  } else if (/(404|could not resolve to an issue|not found)/i.test(stderrText)) {
    hint = 'check the issue number and --repo owner/name';
  } else if (/not a git repository/i.test(stderrText)) {
    hint = 'pass --repo owner/name';
  } else if (/(not logged in|authentication|credentials)/i.test(stderrText)) {
    hint = 'run `gh auth status`';
  } else if (/(403|429|rate limit|secondary rate)/i.test(stderrText)) {
    hint = 'wait a few minutes and retry';
  }
  print(deps.stderr, msg('a GitHub command failed', 'the action could not be completed', hint));
  print(deps.stderr, `  Command: gh ${shJoin(args)}`);
  if (stderrText) print(deps.stderr, `  gh said: ${stderrText}`);
  if (result?.error) print(deps.stderr, `  process error: ${result.error.code || result.error.message || result.error}`);
  if (result?.signal) print(deps.stderr, `  process signal: ${result.signal}`);
}

function execGh(deps, args, opts) {
  const r = deps.gh(args, opts);
  if (!processSucceeded(r)) {
    reportGhFailure(deps, args, r);
    return null;
  }
  return r;
}

function execMutation(deps, args) {
  const result = deps.gh(args);
  if (processSucceeded(result)) return { ok: true, result, code: EXIT_CODES.OK };
  reportGhFailure(deps, args, result);
  print(deps.stdout, 'The mutation outcome is ambiguous; do not retry until the issue is re-read and reconciled.');
  return { ok: false, result, code: EXIT_CODES.MUTATION_RECONCILE_REQUIRED };
}

function validatePullRequestPointers(repo, issueNumber, text, deps, parentNumber = null) {
  for (const ref of pullRequestReferences(text, repo)) {
    if (ref.host !== 'github.com' || ref.repo !== repo.toLowerCase()) {
      print(deps.stdout, msg(
        'closure evidence references a different PR repository or host',
        'the referenced change cannot prove this issue was delivered here',
        'link a merged PR from this repository, or defer the criterion to Verify; a change delivered in another repository is tracked by an issue there, and this repository tracks only its own part (such as refreshing a copy)'
      ));
      return false;
    }
    const args = ['api', `repos/${repo}/pulls/${ref.number}`];
    const result = deps.gh(args);
    if (!processSucceeded(result)) {
      reportGhFailure(deps, args, result);
      return false;
    }
    const parsed = readPullRequestFor(repo, ref.number, result, `PR #${ref.number}`);
    // A comment on a merged PR may also cite a Verify issue's parent, when the PR references that parent.
    const referencedNumbers = ref.comment && parentNumber !== null ? [issueNumber, parentNumber] : [issueNumber];
    if (!parsed.ok || !parsed.value.merged_at
      || !referencedNumbers.some((number) => positivelyReferencesIssue(parsed.value.title || '', parsed.value.body || '', number, repo))) {
      print(deps.stdout, msg(
        `PR #${ref.number} is not valid closure evidence`,
        'the PR must be merged and reference this issue, or its parent for a comment',
        'link the merged PR that delivered this issue, or defer the criterion to Verify'
      ));
      return false;
    }
  }
  return true;
}

// The parent a Verify issue was split from, read the same way deferred closures read it.
function verifyParentNumber(issue, repo) {
  const parent = issue?.parent || issue?.parent_issue;
  if (isRecord(parent) && hasCanonicalIssueIdentity(parent, repo, parent.number)) return parent.number;
  const match = typeof issue?.parent_issue_url === 'string' ? issue.parent_issue_url.match(/\/issues\/(\d+)$/) : null;
  if (!match) return null;
  const number = Number(match[1]);
  return hasCanonicalIssueIdentity({ number, html_url: issue.parent_issue_url }, repo, number) ? number : null;
}

function positivelyReferencesIssue(title, body, issueNumber, repo) {
  const text = `${title}\n${body}`;
  const escapedRepo = repo.split('/').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\/');
  // A bare #N must not be the tail of another repository's qualified reference or URL fragment.
  const target = `(?<![\\w./#-])(?:${escapedRepo}#${issueNumber}\\b|#${issueNumber}\\b|https?:\\/\\/(?:www\\.)?github\\.com\\/${escapedRepo}\\/issues\\/${issueNumber}\\b|https?:\\/\\/api\\.github\\.com\\/repos\\/${escapedRepo}\\/issues\\/${issueNumber}\\b)`;
  if (!new RegExp(target, 'i').test(text)) return false;
  const references = new RegExp(target, 'gi');
  let match;
  while ((match = references.exec(text))) {
    const lineStart = text.lastIndexOf('\n', match.index - 1) + 1;
    const beforeOnLine = text.slice(lineStart, match.index).split(/[.;]\s+/).at(-1);
    const lineEnd = text.indexOf('\n', match.index);
    const afterOnLine = text.slice(match.index + match[0].length, lineEnd === -1 ? text.length : lineEnd);
    // "unrelated" denies only as "unrelated to" or as the predicate "is unrelated" before the target;
    // a neutral scope qualifier such as "unrelated test fixture changes under #N" still references it.
    // A parenthesized metadata reference has its own scope, as in "not GitHub
    // Actions (Refs #7)". Directly negating that metadata still denies linkage.
    const explicitReferenceMarker = /\(\s*(?:refs?|references)\s*:?\s*$/i.test(beforeOnLine);
    const negatedReferenceMarker = /\b(?:not|never|unrelated(?:\s+to)?)\s*(?:(?:address|resolve|fix|relate|related|close|deliver|implement|reference|referencing|refer|referring|apply|cover|touch|see)\b[^();.\n]*)?\(\s*(?:refs?|references)\s*:?\s*$/i.test(beforeOnLine);
    const negatedBefore = /\bunrelated\s+to\b|\b(?:is|are|was|were)\s+unrelated\s*$|\b(?:does\s+not|doesn't|do\s+not|did(?:n't| not)|won(?:'t| not)|would(?:n't| not)|is(?:n't| not)|are(?:n't| not)|was(?:n't| not)|were(?:n't| not)|not)\b/i.test(beforeOnLine);
    if (negatedReferenceMarker || (negatedBefore && !explicitReferenceMarker)
      || /^\s*(?:(?:but|and)\s+)?(?:(?:is|was|does|do|did|will|would)\s+)?(?:not|isn't|wasn't|doesn't|don't|didn't|won't|wouldn't)\s+(?:address|resolve|fix|relate|close|deliver|implement|reference|apply|cover|touch)\b/i.test(afterOnLine)) return false;
  }
  return true;
}

function deterministicClosureKey(repo, number, flags) {
  const mode = flags.done !== undefined ? `done:${flags.done}\0success:${flags.success || ''}\0deferred:${flags['deferred-to'] || ''}`
    : flags['not-planned'] ? `not-planned:${flags.why}`
      : `duplicate-of:${flags['duplicate-of']}`;
  return createHash('sha256').update(`${String(repo).trim().toLowerCase()}\0${number}\0${mode}`).digest('hex').slice(0, 16);
}

function closureCommentMatches(comment, flags, closureKey, repo = null, issueNumber = null) {
  const body = comment.body || '';
  if (flags.done !== undefined && (!repo || issueNumber === null || !parseDoneClosure(comment, issueNumber, repo).ok)) return false;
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

function parseDoneClosure(comment, issueNumber, repo) {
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
  const success = successMarkers[0]?.slice('Success check: '.length);
  const deferredMatch = deferredMarkers[0]?.match(/^Verification deferred to #(\d+)$/);
  const evidence = lines.filter((line) => /^Evidence:/i.test(line));
  if (evidence.length !== 1 || !/^Evidence: .+$/.test(evidence[0])) return { ok: false };
  const evidenceText = evidence[0].slice('Evidence: '.length);
  const deferredWithoutDirectEvidence = deferredMatch && evidenceText === 'none recorded';
  if ((!hasDurablePointer(evidenceText) && !deferredWithoutDirectEvidence)
    || /\b(?:forged|placeholder|tbd|todo)\b/i.test(evidenceText)) return { ok: false };
  const flags = {
    done: doneMatch[1],
    ...(success !== undefined ? { success } : {}),
    ...(deferredMatch ? { 'deferred-to': Number(deferredMatch[1]) } : {}),
  };
  const expected = deterministicClosureKey(repo, issueNumber, flags);
  if (keyMarkers[0].trim() !== `Closure key: ${expected}`) return { ok: false };
  return { ok: true, done: flags.done, success, deferredTo: deferredMatch ? Number(deferredMatch[1]) : null, evidence: evidenceText };
}

function resolveRepo(flags, deps) {
  if (flags.repo) return { ok: true, repo: flags.repo };
  const args = ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'];
  const r = deps.gh(args);
  if (!processSucceeded(r)) return { ok: false, args, result: r };
  return { ok: true, repo: r.stdout.trim() };
}

// Resolves --repo (or `gh repo view`) and reports a GH_FAILURE on the caller's behalf.
// Returns the repo string, or null after already printing the failure.
function repoOrFail(flags, deps) {
  const r = resolveRepo(flags, deps);
  if (r.ok) return r.repo;
  reportGhFailure(deps, r.args, r.result);
  return null;
}

// --- Repo root / repo settings / templates ---

function findRepoRoot(deps) {
  let dir = deps.cwd();
  const { root } = parsePath(dir);
  for (;;) {
    if (deps.fs.existsSync(join(dir, '.git'))) return dir;
    if (dir === root) return deps.cwd();
    dir = dirname(dir);
  }
}

function githubRepoFromRemote(value) {
  const text = String(value || '').trim();
  const match = text.match(/github\.com[/:]([^/\s:]+\/[^/\s]+?)(?:\.git)?$/i);
  return match ? match[1].toLowerCase() : null;
}

function localGitHubRepo(deps) {
  const result = deps.git(['config', '--get', 'remote.origin.url']);
  if (!processSucceeded(result)) return null;
  return githubRepoFromRemote(result.stdout);
}

function loadSettingsForRepo(flags, repo, deps, diagnosticStream = deps.stdout) {
  const repoRoot = findRepoRoot(deps);
  if (flags.repo) {
    const localRepo = localGitHubRepo(deps);
    if (localRepo && localRepo !== repo.toLowerCase()) {
      print(diagnosticStream, msg(
        'explicit --repo does not match the current checkout',
        `local policy belongs to ${localRepo}, not ${repo}`,
        'run the helper from the target checkout or remove --repo'
      ));
      return { ...DEFAULT_SETTINGS, invalid: true };
    }
    // An explicit --repo is also the supported way to run outside a checkout. In that case the
    // current directory cannot authorise its local settings for the target repository, so use only
    // deterministic built-ins instead of silently applying another repository's budget or filters.
    if (!localRepo) return { ...DEFAULT_SETTINGS, invalid: false };
  }
  return loadRepoSettings(deps, repoRoot, diagnosticStream);
}

function loadRepoSettings(deps, repoRoot, diagnosticStream = deps.stdout) {
  const settingsPath = join(repoRoot, '.github', 'track-work.json');
  if (!deps.fs.existsSync(settingsPath)) return { ...DEFAULT_SETTINGS, invalid: false };
  try {
    const parsed = JSON.parse(deps.fs.readFileSync(settingsPath, 'utf8'));
    if (!isRecord(parsed)) {
      print(diagnosticStream, msg('track-work settings are incomplete', 'the settings root must be a JSON object', 'replace the array or scalar with an object containing the supported settings'));
      return { ...DEFAULT_SETTINGS, invalid: true };
    }
    const hasPrefixes = hasOwn(parsed, 'automationTitlePrefixes');
    const automationTitlePrefixes = hasPrefixes && Array.isArray(parsed.automationTitlePrefixes)
      ? parsed.automationTitlePrefixes
      : DEFAULT_SETTINGS.automationTitlePrefixes;
    const invalidPrefixes = (hasPrefixes && !Array.isArray(parsed.automationTitlePrefixes))
      || automationTitlePrefixes.some((prefix) => typeof prefix !== 'string' || !prefix.length);
    const openIssueBudget = hasOwn(parsed, 'openIssueBudget') ? parsed.openIssueBudget : DEFAULT_SETTINGS.openIssueBudget;
    const staleClaimDays = hasOwn(parsed, 'staleClaimDays') ? parsed.staleClaimDays : DEFAULT_SETTINGS.staleClaimDays;
    const openIssueBudgetCounts = hasOwn(parsed, 'openIssueBudgetCounts') ? parsed.openIssueBudgetCounts : DEFAULT_SETTINGS.openIssueBudgetCounts;
    const invalidCounts = openIssueBudgetCounts !== null && (!Array.isArray(openIssueBudgetCounts)
      || !openIssueBudgetCounts.length || openIssueBudgetCounts.some((lane) => !BUDGET_LANES.includes(lane)));
    const invalidBudget = !Number.isInteger(openIssueBudget) || openIssueBudget < 0;
    const invalidStaleDays = typeof staleClaimDays !== 'number'
      || !Number.isFinite(staleClaimDays) || staleClaimDays < 0;
    if (invalidPrefixes || invalidBudget || invalidStaleDays || invalidCounts) {
      print(diagnosticStream, msg(
        'track-work settings are incomplete',
        'automationTitlePrefixes must contain non-empty strings, openIssueBudget must be a non-negative integer, staleClaimDays must be a non-negative finite number, and openIssueBudgetCounts must be a non-empty list of lanes (now, waiting, decisions, alerts); refusing a potentially false-clean backlog',
        'repair the numeric settings and title prefixes'
      ));
      return { ...DEFAULT_SETTINGS, invalid: true };
    }
    return {
      openIssueBudget,
      automationTitlePrefixes,
      staleClaimDays,
      openIssueBudgetCounts,
      invalid: false,
    };
  } catch {
    print(diagnosticStream, msg(
      `.github/track-work.json is not valid JSON`,
      'repo settings could not be read, so the command refuses to proceed',
      'fix the JSON or remove the file, then retry'
    ));
    return { ...DEFAULT_SETTINGS, invalid: true };
  }
}

function stripFrontMatter(text) {
  if (!text.startsWith('---')) return text;
  const lines = text.split('\n');
  if (lines[0].trim() !== '---') return text;
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) return text;
  return lines.slice(end + 1).join('\n').replace(/^(?:\r?\n)+/, '');
}

// Parses the leading `---`-delimited YAML-ish front matter into a plain object. Only understands
// simple `key: value` lines and `key: [...]` JSON arrays — everything else is kept as a raw string
// (or skipped). Unknown keys are tolerated on purpose: a repo's own template may carry extra fields.
function parseFrontMatter(text) {
  if (!text.startsWith('---')) return {};
  const lines = text.split('\n');
  if (lines[0].trim() !== '---') return {};
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) return {};
  const result = {};
  for (const line of lines.slice(1, end)) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*):\s*(.*?)\r?$/);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    if (/^\[.*\]$/.test(val)) {
      const parsed = parseJson(val, null);
      if (parsed !== null) val = parsed;
    } else if (/^".*"$/.test(val)) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

function resolveTemplatePath(kind, repoRoot, deps) {
  const file = KINDS[kind].template;
  const repoTemplate = join(repoRoot, '.github', 'ISSUE_TEMPLATE', file);
  if (deps.fs.existsSync(repoTemplate)) return repoTemplate;
  return join(SKILL_TEMPLATES_DIR, file);
}

// Reads the `required:` front-matter array off whichever template file `new`/`link` would actually
// use (the repo's own copy once one exists, else the skill's). No hard-coded fallback list: once a
// template drops its `required:` field, that section stops being lint-required — the repo owns it.
function requiredHeadingsFor(kind, repoRoot, deps) {
  const templatePath = resolveTemplatePath(kind, repoRoot, deps);
  const raw = deps.fs.readFileSync(templatePath, 'utf8');
  const fm = parseFrontMatter(raw);
    return Array.isArray(fm.required) ? fm.required : [];
}

function findLegacyTrackers(deps, repoRoot) {
  return LEGACY_TRACKER_PATHS.filter((p) => deps.fs.existsSync(join(repoRoot, p)));
}

// --- Body parsing and linting ---

function parseSections(body) {
  const lines = (body || '').split('\n');
  const sections = {};
  let current = null;
  for (const line of lines) {
    const m = line.match(/^##\s+(.+?)\s*$/);
    if (m) {
      current = m[1].trim();
      sections[current] = [];
    } else if (current !== null) {
      sections[current].push(line);
    }
  }
  for (const k of Object.keys(sections)) sections[k] = sections[k].join('\n').trim();
  return sections;
}

// A section counts as unfilled if it is empty, OR if any of its lines still carries a template
// placeholder — a run of 3+ non-angle-bracket characters wrapped in `< >`. Real prose can sit
// alongside a leftover placeholder line and this still flags it: the placeholder was never replaced.
// Angle brackets inside code (`/fights/<slug>/`, a fenced block) are real content, never a template hint.
function isEmptyOrPlaceholder(content) {
  const t = (content || '').trim();
  if (!t) return true;
  const prose = t.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
  return prose.split('\n').some((line) => /<[^<>\n]{3,}>/.test(line));
}

function handoffHint(word) {
  if (word === 'stopped') return "say exactly what you stopped doing";
  if (word === 'next') return 'say what to do next';
  return 'say what uncommitted work, if any, is sitting in the tree';
}

function verifyHint(n, ac) {
  return `run "issue.mjs log ${n} verified 'AC${ac} ✔ scenario/result/context <url>'" first, or close with --deferred-to <issue>`;
}

function repairHintForClosedFinding(repo, finding) {
  const missing = finding.missing || [];
  const criteria = missing
    .filter((item) => /^\d+$/.test(String(item)))
    .map((item) => `AC${item}`);
  const hasSuccessGap = missing.some((item) => /success criteria/i.test(item));
  const steps = [`reopen #${finding.number}`];
  if (criteria.length) {
    for (const criterion of criteria) {
      steps.push(`run "issue.mjs log ${finding.number} verified '${criterion} ✔ scenario/result/context <url>' --repo ${repo}"`);
    }
  }
  if (hasSuccessGap) {
    steps.push(`close it with --success "positive observation and durable URL" or defer it with --deferred-to <Verify issue>`);
  } else if (criteria.length) {
    steps.push('close it again with the completed evidence');
  } else {
    steps.push(`repair ${missing.join(', ')} and close it again`);
  }
  return steps.join('; ') + '.';
}

// Quiet is a label: the claim is held until its holder hands off or someone records evidence its session ended.
function repairHintForQuietClaim(repo, finding) {
  return `held until its holder hands off; ${claimReleaseRoute(finding.number, finding.identity)} (add --repo ${repo}).`;
}

function parseReportSince(raw) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const parsed = new Date(`${raw}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === raw
    ? parsed.toISOString()
    : null;
}

function lintBody(kind, required, bodyText, flags) {
    const gaps = [];
  const sections = parseSections(bodyText);

  for (const heading of required) {
    const content = sections[heading];
    if (content === undefined) {
      gaps.push({
        what: `the '${heading}' section is missing`,
        fix: `add a '## ${heading}' heading with real content`,
        example: `## ${heading}\n<fill this in>`,
      });
      continue;
    }
    if (isEmptyOrPlaceholder(content)) {
      gaps.push({
        what: `'${heading}' still has the template placeholder (or is empty)`,
        fix: `replace the <...> placeholder under '## ${heading}' with real content`,
        example: `## ${heading}\nActual details go here, not the <angle-bracket> hint.`,
      });
    }
  }

  // Same parser and rule as `close --done`, so a body it will refuse is named here, while the issue is still
  // being filed. Advisory: the issue is filed anyway.
  const closeRefuses = 'close --done will refuse it';
  const kindDef = KINDS[kind];
  const { numbers: acNumbers, malformed: acMalformed } = parseAcceptanceCriteria(bodyText);
  // A missing or placeholder section already has its own gap above when the template requires it.
  const placeholderGapShown = required.includes('Acceptance criteria') && isEmptyOrPlaceholder(sections['Acceptance criteria']);
  for (const line of acMalformed) {
    const duplicate = /^duplicate AC\d+$/.test(line);
    gaps.push({
      what: duplicate
        ? `${line} in the acceptance criteria: ${closeRefuses}`
        : /AC\d+/.test(line)
          ? `an acceptance-criteria line is not in the form \`- [ ] AC<n>: <text>\`: "${line}" — ${closeRefuses}`
          : `an acceptance-criteria line is not numbered: "${line}" — ${closeRefuses}`,
      fix: duplicate ? 'give each criterion its own number' : 'use the form `- [ ] AC<n>: <text>`',
      example: '- [ ] AC1: the fix stops the crash on reload',
    });
  }
  if (!placeholderGapShown && !acNumbers.size && !acMalformed.length
    && expectsAcceptanceCriteria(kindDef.titlePrefix, kindDef.labels, sections)) {
    gaps.push({
      what: `no numbered acceptance criteria: ${closeRefuses} (it reads only \`- [ ] ACn:\` checkboxes that start the 'Acceptance criteria' section)`,
      fix: "under '## Acceptance criteria', start with one `- [ ] AC<n>: <text>` line per criterion, before any prose",
      example: '## Acceptance criteria\n- [ ] AC1: the fix stops the crash on reload\n- [ ] AC2: a regression test fails before the fix and passes after',
    });
  }

  if (required.includes('Acceptance criteria') && sections['Acceptance criteria'] !== undefined) {
    const acCount = acNumbers.size + acMalformed.filter((line) => !/^duplicate AC\d+$/.test(line)).length;
    if (acCount > 4) {
      gaps.push({
        what: `${acCount} acceptance criteria (> 4) — split into smaller child issues or file as type:epic (advisory; does not block filing)`,
        fix: 'keep 1-4 criteria per issue for single-turn focus',
        example: '- [ ] AC1 to AC4 only; move extra criteria to child tasks',
      });
    }
    const acText = sections['Acceptance criteria'];
    const unquantifiedMatch = acText.match(/\b(?:every|all)\s+([a-z-]+)\b(?!\s+(?:of\s+\d+|\d+|\(\d+\)|listed|named))/i);
    if (unquantifiedMatch && !/\b\d+\b/i.test(acText)) {
      gaps.push({
        what: `acceptance criteria mentions "${unquantifiedMatch[0]}" without a stated count/denominator`,
        fix: 'name the exact count, list of targets, or denominator to keep the criteria falsifiable',
        example: '- [ ] AC1: all 6 resolvers pass verification',
      });
    }
  }

  // A bug fix is only proven if something would catch it coming back; agents rewriting the template's
  // criteria tend to drop that one, so name it when no criterion covers it.
  if (kind === 'bug' && sections['Acceptance criteria'] !== undefined
      && !/regression|fails? before|not feasible/i.test(sections['Acceptance criteria'])) {
    gaps.push({
      what: 'no acceptance criterion says how a return of this bug would be caught',
      fix: 'add a regression criterion, or say why one is not feasible',
      example: '- [ ] AC2: A regression test fails before the fix and passes after',
    });
  }

  if (required.includes('Verification') && sections['Verification'] !== undefined) {
    const v = sections['Verification'].trim();
    if (v.length < 15 || /^(test it|check it)\.?$/i.test(v)) {
      gaps.push({
        what: "'Verification' is too vague to act on",
        fix: 'name the exact command, URL or check that proves it',
        example: 'run `npm test -- odds.spec.js` and confirm it passes',
      });
    }
  }

  if (flags && flags.priority === 'P0' && required.includes('Impact')) {
    if (isEmptyOrPlaceholder(sections['Impact'])) {
      gaps.push({
        what: "priority:P0 was requested but 'Impact' is empty",
        fix: 'describe who is affected right now, or drop --priority P0',
        example: 'Every checkout on the odds page shows "coming soon" since 14:00 UTC.',
      });
    }
  }

  if (kind === 'verify' && sections['Check when'] !== undefined) {
    if (!/\d{4}-\d{2}-\d{2}/.test(sections['Check when'])) {
      gaps.push({
        what: "'Check when' has no date",
        fix: 'write a date (YYYY-MM-DD) or a recognisable event such as "the first production deploy after #N merges" — only a date gets flagged overdue',
        example: '## Check when\n2026-10-02\n(or: the first production deploy after #42 merges)',
      });
    }
  }
  if (kind === 'verify' && (sections['Who checks'] === undefined || isEmptyOrPlaceholder(sections['Who checks']))) {
    gaps.push({
      what: "'Who checks' names nobody",
      fix: 'name who performs the check (a person, a session role or the owner) so `sweep` can show it once the date has passed',
      example: '## Who checks\nthe orchestrator session on duty',
    });
  }

  return gaps;
}

function formatGapsReport(file, gaps) {
  if (gaps.length === 0) return '';
  const lines = [msg(
    `${gaps.length} gap${gaps.length === 1 ? '' : 's'} found in ${file}`,
    'advisory — the issue will still be filed',
    'see each item below'
  )];
  gaps.forEach((g, i) => {
    lines.push(`  ${i + 1}. ${g.what}`);
    lines.push(`     Fix: ${g.fix}`);
    if (g.example) lines.push(`     Example: ${g.example}`);
  });
  return lines.join('\n');
}

function significantWords(title) {
  const cleaned = title.toLowerCase().replace(/^(verify|decide|investigate):\s*/i, '');
  const words = cleaned.split(/[^a-z0-9]+/i).filter(Boolean);
  const significant = words.filter((w) => w.length > 2 && !STOPWORDS.has(w));
  return (significant.length ? significant : words).slice(0, 6);
}

function duplicateQuery(repo, title) {
  const words = significantWords(title);
  return `repo:${repo} is:issue in:title ${words.length ? words.join(' ') : title}`;
}

// --- Acceptance-criteria / evidence helpers (shared by `new`, `close` and `report`) ---

// Whether `close --done` holds this issue to numbered acceptance criteria. `new` asks the same question
// so it can warn at filing time about a body that close will later refuse.
function expectsAcceptanceCriteria(title, labelNames, sections) {
  return !/^(?:Verify|Decide|Investigate):\s+/i.test(title || '')
    && (sections['Acceptance criteria'] !== undefined
      || ['type:bug', 'type:change', 'type:task'].some((label) => labelNames.includes(label)));
}

function parseAcceptanceCriteria(body) {
  const set = new Set();
  const malformed = [];
  const content = parseSections(body)['Acceptance criteria'];
  if (content === undefined) return { numbers: set, malformed };
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!/^(?:[-*+]|\d+[.)])\s*\[/.test(line)) break;
    const m = line.match(/^- \[[ xX]\] AC(\d+):\s*(.+)$/);
    if (!m || !m[2].trim()) {
      malformed.push(line);
      continue;
    }
    if (set.has(m[1])) malformed.push(`duplicate AC${m[1]}`);
    set.add(m[1]);
  }
  return { numbers: set, malformed };
}

// Unticked task-list items (`- [ ] ...`) anywhere in the body except the sections other gates own:
// Acceptance criteria (proven by `Log · verified` evidence) and Success criteria (proven by --success or
// transferred with --deferred-to). Fenced code (CommonMark: a fence closes only on the same character, at
// least the opener's length, and no info string), HTML comments (multi-line only from a line starting `<!--`)
// and untouched template placeholder lines (`- [ ] 1. <...>`) are not work. An epic listing its build order
// as checkboxes is not finished while one is open.
const GATED_CHECKLIST_SECTIONS = new Set(['Acceptance criteria', 'Success criteria']);
export function uncheckedTaskItems(body) {
  const items = [];
  let section = null;
  let fence = null;
  let inComment = false;
  for (const rawLine of String(body || '').split(/\r?\n/)) {
    if (fence) {
      const close = rawLine.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null;
      continue;
    }
    let line = rawLine;
    if (inComment) {
      const end = line.indexOf('-->');
      if (end < 0) continue;
      line = line.slice(end + 3);
      inComment = false;
    }
    line = line.replace(/<!--[\s\S]*?-->/g, '');
    // Only a line that starts with `<!--` opens a multi-line comment (CommonMark HTML block); an unclosed
    // `<!--` mid-line, such as one in inline code, renders as text and hides nothing.
    if (/^ {0,3}<!--/.test(line)) {
      inComment = true;
      continue;
    }
    const open = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = { char: open[1][0], length: open[1].length };
      continue;
    }
    const heading = line.match(/^##\s+(.+?)\s*$/);
    if (heading) { section = heading[1].trim(); continue; }
    if (GATED_CHECKLIST_SECTIONS.has(section)) continue;
    const item = line.match(/^\s*(?:[-*+]|\d+[.)])\s+\[ \]\s+(\S.*)$/);
    if (!item) continue;
    const text = item[1].replace(/\p{Cc}/gu, ' ').trim();
    if (/^(?:\d+[.)]\s*)?<[^<>]{3,}>\.?$/.test(text)) continue;
    items.push(text);
  }
  return items;
}

function uncheckedTaskItemsSummary(items) {
  const shown = items.slice(0, 3).map((item) => `"${item.length > 80 ? `${item.slice(0, 77)}...` : item}"`).join('; ');
  return `${items.length} unticked task-list item(s): ${shown}${items.length > 3 ? ` (+${items.length - 3} more)` : ''}`;
}

function parseAcceptanceDecisions(body, requiredACs) {
  const content = parseSections(body)['Acceptance decisions'];
  const decisions = new Map();
  const malformed = [];
  if (content === undefined) return { decisions, malformed };
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^- AC(\d+):\s*(changed|dropped)\s*[—–-]\s*(.+)$/i);
    if (!match) {
      malformed.push(line);
      continue;
    }
    const [, ac, disposition, decision] = match;
    if (!requiredACs.has(ac)) {
      malformed.push(`unknown AC${ac}`);
      continue;
    }
    if (decisions.has(ac)) {
      malformed.push(`duplicate AC${ac}`);
      continue;
    }
    if (isEmptyOrPlaceholder(decision)) {
      malformed.push(`AC${ac} has no owner decision`);
      continue;
    }
    decisions.set(ac, { disposition: disposition.toLowerCase(), decision: decision.trim() });
  }
  return { decisions, malformed };
}

function resolveAcceptanceDecisions(body, repo, issueNumber, requiredACs, comments, deps, request = deps.gh) {
  const parsed = parseAcceptanceDecisions(body, requiredACs);
  if (parsed.malformed.length) {
    return { ok: false, reason: parsed.malformed.join('; ') };
  }
  if (!parsed.decisions.size) return { ok: true, decisions: parsed.decisions, answer: null };

  const answer = String((String(body || '').match(/^Answer:\s*(.+)$/im) || [])[1] || '').trim();
  if (!answer || isEmptyOrPlaceholder(answer)) {
    return { ok: false, reason: 'an Acceptance decisions section requires an Answer pointer' };
  }
  const pointer = validateDecisionAnswerPointer(repo, issueNumber, answer, comments, deps, request);
  if (!pointer.ok) {
    return { ok: false, reason: `the Answer pointer is not resolvable (${pointer.reason})` };
  }
  return { ok: true, decisions: parsed.decisions, answer };
}

function evidenceContextWords(line) {
  return String(line)
    .replace(/^.*?AC\d+\s*✔/i, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[^A-Za-z0-9_-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 1 && !STOPWORDS.has(word.toLowerCase()));
}

function evidenceContextProblem(line) {
  const words = evidenceContextWords(line).filter((word) => !EVIDENCE_PLACEHOLDER_WORDS.has(word.toLowerCase()));
  if (words.length < 2) return 'fewer than two descriptive context words';
  if (!words.some((word) => EVIDENCE_SIGNAL_WORDS.has(word.toLowerCase()))) return 'no recognized observation or result word; use observed, checked or passed';
  return null;
}

function hasEvidenceContext(line) {
  return evidenceContextProblem(line) === null;
}

function positiveEvidenceProblem(line) {
  // Test subjects and separately stated scope limits are not failed observations.
  // Keep proof gaps fatal even alongside a pass or inside an evidence-limit sentence.
  const text = String(line).replace(/https?:\/\/\S+/gi, ' ');
  const proofGap = text.match(/\b(?:required|acceptance)\b[^.;]*\b(?:missing|unobserved|unverified|no|not|without)\b|\b(?:no|not|without)\b[^.;]*\b(?:required|acceptance)\s+(?:proof|evidence)\b/i);
  if (proofGap) return `required proof gap matched "${proofGap[0]}"`;
  const incomplete = /\b(?:fail(?:ed|ure|ing|s)?|inconclusive|missing|error|broken|blocked|unobserved|unverified|unconfirmed|unchecked|pending|unknown)\b/i;
  const negatedObservation = /\b(?:no|not|without)\s+(?:(?!(?:and|but|with)\b)[\w/-]+\s+)*(?:pass(?:ed|es)?|checked|observed|verified|confirmed|loaded|rendered|matched|proof|evidence|verification|success|data|samples|traffic|results?)\b/i;
  const scoped = text
    .split(/[.;]\s+/)
    .filter((clause) => !(/^\s*(?:No claim\b|Evidence limits?:)/i.test(clause)
      && !hasEvidenceContext(clause)
      && !/\b(?:required|acceptance|AC\d+)\b/i.test(clause)
      && !incomplete.test(clause) && !negatedObservation.test(clause)))
    .join('; ');
  const modality = unsupportedResultModalityMatch(scoped);
  if (modality) return `conditional or future wording matched "${modality[0]}"`;
  const result = scoped
    // Explicit successful recovery/refusal subjects and before/after pairs
    // describe a passing check, rather than a failed candidate observation.
    .replace(/\b(?:missing|blocked|broken|error)(?:-[\w]+)+\s+(?:recovery|refusals?)\s+(?:passed|(?:was|were)\s+(?:independently\s+)?checked)\b/gi, 'refusal check passed')
    .replace(/\b(?:the\s+)?baseline\s+failed\s+and\s+(?:the\s+)?candidate\s+passed\b/gi, 'before-after regression passed')
    // A negative scenario before a passing test result describes the test's subject.
    .replace(/\b(?:missing|blocked|broken|error|failure)[\w\s,/-]*?\b(?:tests?|fixtures?|cases|suite)\b\s+(?:passed|checked)\b/gi, 'refusal tests passed')
    .replace(/\bfailure(?=[-/]state\b|\/symlink\b)/gi, 'scenario')
    .replace(/\b(?:actual|historical|earlier)\s+failures\s+(?:retained|recorded)\b/gi, 'historical observations retained');
  const contextProblem = evidenceContextProblem(result);
  if (contextProblem) return contextProblem;
  const negative = result.match(/\b(?:didn't|doesn't|don't|isn't|aren't|wasn't|weren't|couldn't|shouldn't|hasn't|haven't|cannot|can't|unable)\b/i)
    || result.match(incomplete) || result.match(negatedObservation);
  return negative ? `unfinished or negative wording matched "${negative[0]}"` : null;
}

function hasPositiveEvidenceContext(line) {
  return positiveEvidenceProblem(line) === null;
}

function deferredTargetText(text) {
  const value = String(text || '');
  return value.replace(/[.;\n]\s*Close only after\b[^.;\n]*/gi, (instruction) => {
    const condition = instruction.replace(/^[.;\n]\s*Close only after\b/i, '');
    // A separate instruction cannot supply AC coverage or a success target.
    // Keep unknown ACs and additional target conditions visible to the validators.
    return !/\bAC\d+\b/i.test(instruction) && !hasUnsupportedResultModality(condition) ? '.' : instruction;
  });
}

function unsupportedResultModalityMatch(text) {
  return /\b(?:if|when|unless|should|shall|will|would|could|may|might|maybe|possibly|expect(?:ed)?|hopefully|later|eventually|conditional(?:ly)?|caveat(?:ed)?|assuming)\b/i.exec(String(text))
    || /\b(?:provided(?:\s+that)?|subject\s+to|except\s+for|with\s+(?:a\s+)?caveat|as\s+long\s+as|dependent\s+on|depending\s+on)\b/i.exec(String(text))
    || /\bonly\s+(?:if|when|after|once|with|under|unless)\b/i.exec(String(text));
}

function hasUnsupportedResultModality(text) {
  return !!unsupportedResultModalityMatch(text);
}

function positiveSuccessProblem(text) {
  const value = String(text);
  const modality = unsupportedResultModalityMatch(value);
  if (modality) return `conditional or future wording matched "${modality[0]}"`;
  // These zero counts describe an empty planner result, and a zero count of observed
  // records is an observation, not a missing one. "failure records" names a record
  // type, not a failed result. Keep every other zero-result or bare failure description negative.
  const withoutObservedCounts = value
    .replace(/\bzero\s+(?:unmatched\s+)?candidates?\b/gi, '')
    .replace(/\bzero\s+unmatched\s+pairs?\b/gi, '')
    .replace(/\bzero\s+(?:(?:new|further|additional|other)\s+)*(?:records?|rows?|items?|entries)\b/gi, '')
    .replace(/\bfailure\s+records?\b/gi, '')
    // Explicit absence of errors is a positive observation; other negative and zero states stay disqualifying.
    .replace(/\b(?:zero|no|without)\s+errors\b/gi, 'clean outcome');
  const negative = /\b(?:no|not|never|without|pending|tbd|todo|unknown|unverified|unconfirmed|unchecked|unvalidated|impossible|unattainable|fail(?:ure|ed|ing|s)?|inconclusive|error|missing|blocked|did(?:n't| not)|does(?:n't| not)|do(?:n't| not)|is(?:n't| not)|are(?:n't| not)|was(?:n't| not)|were(?:n't| not)|would(?:n't| not)|won(?:'t| not)|could(?:n't| not)|should(?:n't| not)|has(?:n't| not)|have(?:n't| not)|cannot|can't|unable|unavailable|broken|zero)\b/i.exec(withoutObservedCounts);
  if (negative) return `negative or unfinished wording matched "${negative[0]}"`;
  return /\b(?:pass(?:ed|es)?|success(?:ful(?:ly)?)?|succeed(?:ed|s)?|verified|observed|rendered|matched|confirmed|shows?|returns?)\b/i.test(value) ? null : 'no explicit positive result word; state passed, observed or confirmed';
}

function hasPositiveSuccessResult(text) {
  return positiveSuccessProblem(text) === null;
}

function hasDurableEvidenceUrl(line) {
  return (line.match(/https?:\/\/\S+/gi) || []).some(isHttpUrl);
}

function hasDurablePointer(text) {
  return /#\d+\b/.test(text) || hasDurableEvidenceUrl(text);
}

function issueUrlReferences(text) {
  const refs = [];
  const value = String(text);
  const browser = /https?:\/\/(?:www\.)?github\.com\/([^/\s]+\/[^/\s]+)\/issues\/(\d+)\b/gi;
  const api = /https?:\/\/api\.github\.com\/repos\/([^/\s]+\/[^/\s]+)\/issues\/(\d+)\b/gi;
  let match;
  while ((match = browser.exec(value))) refs.push({ host: 'github.com', repo: match[1].toLowerCase(), number: Number(match[2]) });
  while ((match = api.exec(value))) refs.push({ host: 'github.com', repo: match[1].toLowerCase(), number: Number(match[2]) });
  return refs;
}

function issueNumberReferences(text, typedPRRefs = []) {
  const matches = [...String(text).matchAll(/#(\d+)\b/g)];
  return [...new Set(matches
    .filter((match) => !typedPRRefs.some((ref) => match.index >= ref.start && match.index < ref.end))
    .map((match) => Number(match[1])))];
}

function hasExternalDurablePointer(text, issueNumber, repo = null) {
  if (!hasDurablePointer(text) || new RegExp(`#${issueNumber}\\b`).test(String(text))) return false;
  return !issueUrlReferences(text).some((ref) => ref.number === issueNumber
    && ref.host === 'github.com'
    && (!repo || ref.repo === repo.toLowerCase()));
}

function validateIssuePointers(repo, issueNumber, text, deps, request = deps.gh) {
  if (!hasExternalDurablePointer(text, issueNumber, repo)) return { ok: false, reason: 'self-reference' };
  if (issueUrlReferences(text).some((ref) => ref.host === 'github.com' && ref.repo !== repo.toLowerCase())) {
    return { ok: false, reason: 'external-repository' };
  }
  const typedPRRefs = pullRequestReferences(text, repo).filter((ref) => ref.typed);
  const numbers = new Set(issueNumberReferences(text, typedPRRefs));
  for (const ref of issueUrlReferences(text)) {
    if (ref.host === 'github.com' && ref.repo === repo.toLowerCase()) numbers.add(ref.number);
  }
  numbers.delete(issueNumber);
  for (const number of numbers) {
    const args = ['api', `repos/${repo}/issues/${number}`];
    const result = request(args);
    if (!processSucceeded(result)) return { ok: false, reason: 'unavailable' };
    const parsed = readIssueFor(repo, number, result, `evidence issue #${number}`);
    if (!parsed.ok) return { ok: false, reason: 'invalid' };
  }
  return { ok: true };
}

function decisionCommentLinks(text, repo, issueNumber) {
  const expectedPath = '/' + repo.toLowerCase() + '/issues/' + issueNumber;
  const tokens = String(text).match(/https?:\/\/[^\s<>"']+/gi) || [];
  return tokens.flatMap((token) => {
    const value = token.replace(/[),.;!?]+$/, '');
    try {
      const url = new URL(value);
      if (url.hostname.toLowerCase() !== 'github.com' || url.pathname.toLowerCase() !== expectedPath) return [];
      const idMatch = /^#issuecomment-(\d+)$/i.exec(url.hash);
      return [{
        url: value,
        id: idMatch ? Number(idMatch[1]) : null,
        canonical: url.protocol === 'https:'
          && url.host.toLowerCase() === 'github.com'
          && url.username === ''
          && url.password === ''
          && !url.search
          && Boolean(idMatch)
          && Number.isSafeInteger(Number(idMatch?.[1])),
      }];
    } catch {
      return [];
    }
  });
}

function validateDecisionAnswerPointer(repo, issueNumber, text, comments, deps, request = deps.gh) {
  const value = String(text || '');
  if (!hasDurablePointer(value)) return { ok: false, reason: 'missing' };
  if (issueNumberReferences(value).includes(Number(issueNumber))) return { ok: false, reason: 'self-reference' };

  const sameIssueReferences = issueUrlReferences(value).filter((ref) => ref.repo === repo.toLowerCase()
    && ref.number === Number(issueNumber));
  if (!sameIssueReferences.length) return validateIssuePointers(repo, issueNumber, value, deps, request);

  const commentLinks = decisionCommentLinks(value, repo, issueNumber);
  if (commentLinks.length !== sameIssueReferences.length
    || commentLinks.some((link) => !link.canonical || !Number.isSafeInteger(link.id))) {
    return { ok: false, reason: 'self-reference' };
  }

  for (const link of commentLinks) {
    const comment = comments.find((item) => item.id === link.id
      && hasCanonicalIssueCommentIdentity(item, repo, issueNumber));
    if (!comment) return { ok: false, reason: 'missing-comment' };
    if (comment.author_association !== 'OWNER') {
      return { ok: false, reason: 'not-owner-comment' };
    }
  }

  const remaining = commentLinks.reduce((current, link) => current.replace(link.url, ''), value);
  return hasDurablePointer(remaining)
    ? validateIssuePointers(repo, issueNumber, remaining, deps, request)
    : { ok: true };
}

function pullRequestReferences(text, defaultRepo = null) {
  const refs = [];
  const re = /https?:\/\/([^/\s]+)\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)\b(#issuecomment-\d+)?/gi;
  let match;
  while ((match = re.exec(String(text)))) {
    const host = match[1].toLowerCase();
    refs.push({ host: host === 'www.github.com' ? 'github.com' : host, repo: match[2].toLowerCase(), number: match[3], comment: Boolean(match[4]) });
  }
  if (defaultRepo) {
    const typed = /\b(?:PR|pull\s+request)\s+#(\d+)\b/gi;
    while ((match = typed.exec(String(text)))) {
      refs.push({
        host: 'github.com',
        repo: defaultRepo.toLowerCase(),
        number: match[1],
        typed: true,
        start: match.index,
        end: typed.lastIndex,
      });
    }
  }
  return refs;
}

function hasSuccessEvidence(comments, issueNumber = null, repo = null, validatePointer = () => ({ ok: true })) {
  const closure = latestClosureForFlags(comments, null);
  if (!closure || !/^Done:\s*/i.test(closure.body || '') || issueNumber === null || !repo) return false;
  const parsed = parseDoneClosure(closure, issueNumber, repo);
  const line = parsed.success;
  return parsed.ok && line !== undefined && hasDurablePointer(line)
    && hasExternalDurablePointer(line, issueNumber, repo)
    && hasEvidenceContext(line) && hasPositiveSuccessResult(line)
    && validatePointer(line).ok;
}

function deferredVerifyNumber(comments, issueNumber, repo) {
  const closure = latestClosureForFlags(comments, null);
  if (!closure || !/^Done:\s/i.test(closure.body || '')) return null;
  const parsed = parseDoneClosure(closure, issueNumber, repo);
  return parsed.ok ? parsed.deferredTo : null;
}

function verifyClosureEvidence(comments, issueNumber, repo, callGh, { requirePass = false, requireClosureMarker = false } = {}) {
  const closure = latestClosureForFlags(comments, null);
  if (!closure) return { status: 'missing' };
  const parsedClosure = parseDoneClosure(closure, issueNumber, repo);
  if (!parsedClosure.ok) return { status: 'missing' };
  if (requireClosureMarker && !(isCanonicalIssueCommentUrl(closure.html_url, repo, issueNumber)
    && /(^|\n)Closure key:\s*[0-9a-f]{16}\s*(?:\n|$)/i.test(closure.body || ''))) {
    return { status: 'missing' };
  }
  const result = (closure.body || '').match(/^Done:\s*(pass|fail|inconclusive)\s*[:\-–—]\s*([^\n]+)(?:\n|$)/i);
  if (!result || !hasDurablePointer(result[2])) return { status: 'missing' };
  if (requirePass && result[1].toLowerCase() !== 'pass') return { status: 'missing' };
  if (result[1].toLowerCase() === 'pass' && !hasPositiveSuccessResult(result[2])) return { status: 'missing' };
  const pointers = validateIssuePointers(repo, issueNumber, result[2], { gh: callGh }, callGh);
  if (!pointers.ok) return { status: pointers.reason === 'self-reference' ? 'missing' : 'incomplete' };
  return { status: 'ok' };
}

function canonicalTimelineUrl(issue, repo) {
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

function latestReopenTime(issue, deps, request = deps.gh, repo = null) {
  const timelineUrl = canonicalTimelineUrl(issue, repo);
  if (!timelineUrl) {
    print(deps.stderr, msg('issue timeline identity is invalid', 'reopen history cannot be checked safely', 'repair the GitHub issue identity and retry'));
    return { ok: false };
  }
  // No --slurp: gh 2.46 merges paginated arrays itself; readPaginated handles both shapes.
  const args = ['api', timelineUrl, '--paginate'];
  const result = request(args);
  if (!processSucceeded(result)) {
    reportGhFailure(deps, args, result);
    return { ok: false };
  }
  const parsed = readPaginated(result, 'issue timeline', isTimelineEvent);
  if (!parsed.ok) {
    print(deps.stderr, msg('issue timeline returned incomplete data', parsed.reason, 'repair the GitHub response and retry'));
    return { ok: false };
  }
  const reopenTimes = parsed.value
    .filter((event) => event.event.toLowerCase() === 'reopened')
    .map((event) => Date.parse(event.created_at))
    .filter(Number.isFinite);
  return { ok: true, time: reopenTimes.length ? Math.max(...reopenTimes) : -Infinity, count: reopenTimes.length };
}

function evidenceAfterEpoch(comments, epoch, until = Infinity) {
  return comments.filter((comment) => {
    const time = Date.parse(comment.created_at);
    return time > epoch && time < until;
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

function latestClosureForFlags(comments, flags) {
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

function isValidDeferredVerify(issue, repo, parentNumber, successText, missingACs = [], deps) {
  if (!issue || !['open', 'closed'].includes(issue.state) || !/^Verify:\s+/i.test(issue.title || '')) return false;
  if (!deferredParentMatches(issue, repo, parentNumber, deps)) return false;
  const body = issue.body || '';
  const sections = parseSections(body);
  for (const heading of ['What to confirm', 'Check when', 'How to check']) {
    if (isEmptyOrPlaceholder(sections[heading])) return false;
  }
  const whatToConfirm = deferredTargetText(sections['What to confirm']);
  const referencedACs = [...String(whatToConfirm || '').matchAll(/\bAC(\d+)\b/gi)].map((match) => match[1]);
  if (referencedACs.some((ac) => !missingACs.includes(ac))) return false;
  if (hasUnsupportedResultModality(whatToConfirm)) return false;
  if (missingACs.length) {
    if (!missingACs.every((ac) => new RegExp(`\\bAC${ac}\\b`, 'i').test(whatToConfirm || ''))) return false;
  } else if (!hasConcreteDeferredTarget(whatToConfirm, parentNumber, successText)) {
    return false;
  }
  if (!/\bpass(?:ed)?\b/i.test(sections['How to check'])
    || !/\bfail(?:ed|s)?\b/i.test(sections['How to check'])
    || !/\binconclusive\b/i.test(sections['How to check'])) return false;
  if (!hasConcreteCheckInstruction(sections['How to check'])) return false;
  return new RegExp(`(?:#${parentNumber}(?:\\D|$)|/issues/${parentNumber}(?:\\D|$))`).test(body);
}

function isValidDeferredClosureTarget(issue, repo, parentNumber, parentIssue, missingACs, deps) {
  if (!issue || !['open', 'closed'].includes(issue.state) || !/^Verify:\s+/i.test(issue.title || '')) return false;
  if (!deferredParentMatches(issue, repo, parentNumber, deps)) return false;
  const sections = parseSections(issue.body || '');
  if (['What to confirm', 'Check when', 'How to check'].some((heading) => isEmptyOrPlaceholder(sections[heading]))) return false;
  const whatToConfirm = deferredTargetText(sections['What to confirm']);
  const parentSections = parseSections(parentIssue?.body || '');
  const parentSuccess = parentSections['Success criteria'];
  const { numbers: parentACs } = parseAcceptanceCriteria(parentIssue?.body || '');
  const referencedACs = [...whatToConfirm.matchAll(/\bAC(\d+)\b/gi)].map((match) => match[1]);
  if (referencedACs.some((ac) => !parentACs.has(ac)) || hasUnsupportedResultModality(whatToConfirm)) return false;
  if (missingACs.length) {
    if (!missingACs.every((ac) => new RegExp(`\\bAC${ac}\\b`, 'i').test(whatToConfirm))) return false;
  } else if (!isEmptyOrPlaceholder(parentSuccess)) {
    if (!hasConcreteDeferredTarget(whatToConfirm, parentNumber, parentSuccess)) return false;
  } else return false;
  const howToCheck = sections['How to check'] || '';
  if (!/\bpass(?:ed)?\b/i.test(howToCheck)
    || !/\bfail(?:ed|s)?\b/i.test(howToCheck)
    || !/\binconclusive\b/i.test(howToCheck)
    || !hasConcreteCheckInstruction(howToCheck)) return false;
  return new RegExp(`(?:#${parentNumber}(?:\\D|$)|/issues/${parentNumber}(?:\\D|$))`).test(issue.body || '');
}

function extractVerifiedEvidence(comments) {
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
      // Wording is lint, not a gate: a line whose text reads as unfinished ("failed", "unknown",
      // "missing", ...) still counts, and is returned as a warning for the closer to see.
      const passed = Boolean(pass && hasDurableEvidenceUrl(line));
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

function labelName(l) {
  return typeof l === 'string' ? l : (l && l.name) || '';
}
function hasLabel(issue, name) {
  return (issue.labels || []).some((l) => labelName(l) === name);
}

// --- Backlog counting (shared by `new`, `close` and `report` so they never disagree) ---

function isTrackedIssue(it) {
  return !it.pull_request;
}
function isAutomationIssue(it, settings) {
  return settings.automationTitlePrefixes.some((p) => (it.title || '').startsWith(p));
}
function countedOpenIssues(items, settings) {
  return items.filter(isTrackedIssue).filter((it) => !isAutomationIssue(it, settings));
}

// Lane of an open issue: Alerts, then Waiting, then Decisions, then Now.
function budgetLane(it, settings) {
  const title = it.title || '';
  if (isAutomationIssue(it, settings) || title.startsWith('[bot-alert]')) return 'alerts';
  if (title.startsWith('Verify:') || hasLabel(it, 'waiting')) return 'waiting';
  if (hasLabel(it, 'needs:owner')) return 'decisions';
  return 'now';
}

// The issues that count toward the budget. Without `openIssueBudgetCounts` that is every open
// issue except automation ones; with it, only the listed lanes (the pinned report issue never counts).
function budgetCountedIssues(items, settings) {
  if (!settings.openIssueBudgetCounts) return countedOpenIssues(items, settings);
  return items.filter(isTrackedIssue)
    .filter((it) => (it.title || '') !== PINNED_BACKLOG_TITLE)
    .filter((it) => settings.openIssueBudgetCounts.includes(budgetLane(it, settings)));
}

function budgetBasis(settings) {
  return settings.openIssueBudgetCounts
    ? settings.openIssueBudgetCounts.join(' + ')
    : 'all open issues except automation (no openIssueBudgetCounts in .github/track-work.json)';
}

function backlogStatusLine(n, budget) {
  const diff = n - budget;
  const status = diff > 0 ? `over by ${diff}` : diff < 0 ? `under by ${-diff}` : 'at budget';
  return { diff, status };
}

function safeBacklogRefusalReason(reason) {
  const known = new Set([
    'open backlog: expected slurped search envelopes',
    'open backlog: malformed incomplete-results flag',
    'open backlog: GitHub search marked the result incomplete',
    'open backlog: malformed search envelope',
    'open backlog: search page totals disagree',
    "open backlog: search result exceeds GitHub's 1000-result ceiling",
  ]);
  if (known.has(reason)) return reason;
  if (/^open backlog: search result is truncated \(\d+ of \d+ items\)$/.test(reason)) {
    return 'open backlog: truncated search results';
  }
  if (/^open backlog: malformed issue-only item at index \d+$/.test(reason)) {
    return 'open backlog: malformed issue-only item';
  }
  if (/^open backlog: duplicate issue number at index \d+$/.test(reason)) {
    return 'open backlog: duplicate issue number';
  }
  if (typeof reason === 'string' && reason.startsWith('open backlog: malformed JSON')) {
    return 'open backlog: malformed JSON response';
  }
  return 'open backlog: search request failed or returned unsupported data';
}

// Fetches the exact same open-issue count `report` computes. Preserve a safe parser reason so a
// successful mutation can report why its informational recount was withheld without exposing data.
function fetchOpenBacklogCount(deps, repo, settings) {
  const args = issueSearchArgs(repo, 'open');
  const r = deps.gh(args);
  const parsed = readIssueSearch(r, 'open backlog', { repo });
  if (!parsed.ok) return { ok: false, reason: safeBacklogRefusalReason(parsed.reason) };
  return { ok: true, count: budgetCountedIssues(parsed.value, settings).length };
}

function printBacklogLine(deps, repo, settings) {
  const result = fetchOpenBacklogCount(deps, repo, settings);
  if (!result.ok) {
    print(deps.stdout, msg('the backlog line could not be computed', 'the open-issue count could not be fetched', 'run `issue.mjs report` to retry'));
    print(deps.stdout, `Backlog recount refusal: ${result.reason}`);
    return false;
  }
  const { status } = backlogStatusLine(result.count, settings.openIssueBudget);
  print(deps.stdout, `Backlog: ${result.count} open · budget ${settings.openIssueBudget} (${status})`);
  return true;
}

// The backlog count after a mutation is informational. A mutation that applied returns OK even
// when the count cannot be read; only `report` enforces the strict audit.
function mutationAuditResult(deps, repo, settings) {
  const result = fetchOpenBacklogCount(deps, repo, settings);
  if (!result.ok) {
    print(deps.stdout, 'Warning: backlog count unavailable; the mutation succeeded, do not retry it. Run `issue.mjs report` for the audited count.');
    print(deps.stdout, `Backlog recount refusal: ${result.reason}`);
    return EXIT_CODES.OK;
  }
  const { status } = backlogStatusLine(result.count, settings.openIssueBudget);
  print(deps.stdout, `Backlog: ${result.count} open · budget ${settings.openIssueBudget} (${status})`);
  return EXIT_CODES.OK;
}

// --- Claim identity (shared by `claim`, `log`, `eligible` and `report`) ---

function computeIdentity(flags, deps) {
  // A supplied label is used exactly as given, so later log/handoff/eligible calls with the same
  // --as match from any checkout.
  if (flags.as) return flags.as;
  const branchResult = deps.git(['rev-parse', '--abbrev-ref', 'HEAD']);
  const topResult = deps.git(['rev-parse', '--show-toplevel']);
  if (branchResult.status !== 0 || topResult.status !== 0) {
    return `no branch · ${basename(deps.cwd())}`;
  }
  const branch = branchResult.stdout.trim() || 'no branch';
  const top = topResult.stdout.trim();
  const checkoutKey = createHash('sha256').update(top).digest('hex').slice(0, 8);
  return `${branch} · ${basename(top)} · checkout-${checkoutKey}`;
}

function cmdLease(args, flags, deps) {
  const number = parseIssueNumber(args[0]);
  if (number === null || !flags.json) {
    printUsage(deps, number === null ? `'${args[0] ?? ''}' is not a valid issue number` : 'lease requires --json',
      'lease reads the active claim and does not mutate issue state', 'run `issue.mjs lease <number> --json`');
    return EXIT_CODES.USAGE_ERROR;
  }
  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;
  const commentsArgs = ['api', `repos/${repo}/issues/${number}/comments`, '--paginate'];
  let result;
  try { result = execGh(deps, commentsArgs); } catch { result = null; }
  if (!result) {
    print(deps.stderr, msg(`claim state for #${number} could not be read`, 'the paginated comment history is incomplete', 'repair issue access and re-run this read-only lookup'));
    return EXIT_CODES.INCOMPLETE;
  }
  const parsed = readPaginated(result, `claim comments for #${number}`, isIssueComment);
  if (!parsed.ok) {
    print(deps.stderr, msg(`claim state for #${number} could not be confirmed`, parsed.reason, 'repair the comments response and re-run this read-only lookup'));
    return EXIT_CODES.INCOMPLETE;
  }
  const lease = activeClaimStatus(parsed.value);
  const active = lease?.token ? lease : null;
  print(deps.stdout, JSON.stringify({ number, active: active ? {
    identity: active.identity,
    token: active.token,
    lastActivityAt: Number.isFinite(active.lastActivityAt) ? new Date(active.lastActivityAt).toISOString() : null,
    owner: active.owner,
    ownerStatus: active.ownerStatus,
    ...(Object.keys(active.fields || {}).length ? { fields: active.fields } : {}),
  } : null }));
  return EXIT_CODES.OK;
}

// --- Command line reconstruction (for the `new` draft's "Re-run" line) ---

function reconstructFlags(flags, skip) {
  const parts = [];
  for (const [k, v] of Object.entries(flags)) {
    if (skip.has(k)) continue;
    if (v === true) parts.push(`--${k}`);
    else parts.push(`--${k}`, String(v));
  }
  return parts;
}

function readTextFlag(value, deps, label = 'text') {
  if (value === '-') {
    return deps.readStdin ? deps.readStdin() : (deps.fs.readFileSync ? deps.fs.readFileSync(0, 'utf8') : '');
  }
  try {
    return deps.fs.readFileSync(value, 'utf8');
  } catch {
    printUsage(deps, `--text-file '${value}' could not be read`, `the ${label} text has to come from somewhere`,
      'check the path and try again');
    return null;
  }
}

function resolveTextInput(textVal, fileVal, deps, label = 'text') {
  if (fileVal !== undefined) {
    return readTextFlag(fileVal, deps, label);
  }
  if (textVal === '-') {
    return deps.readStdin ? deps.readStdin() : (deps.fs.readFileSync ? deps.fs.readFileSync(0, 'utf8') : '');
  }
  if (typeof textVal === 'string' && textVal.startsWith('@') && textVal.length > 1) {
    try {
      return deps.fs.readFileSync(textVal.slice(1), 'utf8');
    } catch {
      return textVal;
    }
  }
  return textVal;
}

// --- Commands ---

function cmdNew(args, flags, deps) {
  const [kind, title] = args;
  if (!kind || !KINDS[kind]) {
    printUsage(deps, `'${kind ?? ''}' is not a known issue kind`, 'each issue must use one of the defined templates',
      `use one of: ${Object.keys(KINDS).join(', ')}`);
    return EXIT_CODES.USAGE_ERROR;
  }
  if (!title || !title.trim()) {
    printUsage(deps, 'no title was given', 'GitHub issues need a title', `run \`issue.mjs new ${kind} "<title>"\``);
    return EXIT_CODES.USAGE_ERROR;
  }
  if (flags.priority && !['P0', 'P1'].includes(flags.priority)) {
    printUsage(deps, `--priority '${flags.priority}' is not valid`, 'only P0 and P1 are defined priorities',
      'pass --priority P0 or --priority P1');
    return EXIT_CODES.USAGE_ERROR;
  }
  if (flags['reconcile-key'] !== undefined && !/^[A-Za-z0-9-]{16,128}$/.test(flags['reconcile-key'])) {
    printUsage(deps, `--reconcile-key '${flags['reconcile-key']}' is not a valid submission key`,
      'an ambiguous create can only be reconciled with the exact key printed by the failed run',
      'copy the full Reconciliation key and pass it as --reconcile-key');
    return EXIT_CODES.USAGE_ERROR;
  }
  if (flags.parent !== undefined && !isNumeric(flags.parent)) {
    printUsage(deps, `--parent '${flags.parent}' is not a valid issue number`, 'a parent link needs a numeric issue number',
      'pass --parent <N>');
    return EXIT_CODES.USAGE_ERROR;
  }
  if (flags['blocked-by'] !== undefined && !isNumericList(flags['blocked-by'])) {
    printUsage(deps, `--blocked-by '${flags['blocked-by']}' is not a valid issue list`, 'each blocker needs a numeric issue number',
      'pass --blocked-by <N> or --blocked-by <N,M>');
    return EXIT_CODES.USAGE_ERROR;
  }

  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;
  const repoRoot = findRepoRoot(deps);
  const settings = loadSettingsForRepo(flags, repo, deps);
  if (settings.invalid) return EXIT_CODES.INCOMPLETE;
  const kindDef = KINDS[kind];

  let finalTitle = title.trim();
  if (kindDef.titlePrefix) {
    const already = finalTitle.slice(0, kindDef.titlePrefix.length).toLowerCase() === kindDef.titlePrefix.toLowerCase();
    if (!already) finalTitle = kindDef.titlePrefix + finalTitle;
  }

  let submissionKey = flags['reconcile-key'] || randomUUID();
  if (flags['reconcile-key']) {
    const reconcileArgs = ['api', '-X', 'GET', 'search/issues', '-f', `q=repo:${repo} is:issue in:body "track-work submission-key: ${submissionKey}"`, '-f', 'per_page=5'];
    const reconciled = deps.gh(reconcileArgs);
    if (!processSucceeded(reconciled)) {
      reportGhFailure(deps, reconcileArgs, reconciled);
      print(deps.stdout, 'Reconciliation search failed; no new issue was filed. Repair the GitHub read and retry the reconciliation key.');
      return EXIT_CODES.INCOMPLETE;
    }
    const parsedReconciliation = readObject(reconciled, 'submission-key reconciliation', (value) => isRecord(value)
      && value.incomplete_results === false
      && Number.isInteger(value.total_count) && value.total_count === value.items?.length
      && Array.isArray(value.items) && value.items.every((item) => isDuplicateSearch(item)
        && hasCanonicalIssueIdentity(item, repo, item.number)));
    if (!parsedReconciliation.ok) {
      print(deps.stderr, msg('submission-key reconciliation returned incomplete data', parsedReconciliation.reason, 'repair the GitHub response before retrying'));
      return EXIT_CODES.INCOMPLETE;
    }
    const matching = [];
    const candidateNumbers = [...new Set(parsedReconciliation.value.items.map((candidate) => candidate.number))];
    for (const candidateNumber of candidateNumbers) {
      const existingArgs = ['api', `repos/${repo}/issues/${candidateNumber}`];
      const existingResult = deps.gh(existingArgs);
      if (!processSucceeded(existingResult)) {
        reportGhFailure(deps, existingArgs, existingResult);
        print(deps.stdout, 'Reconciliation could not verify the candidate issue; no new issue was filed. Repair the GitHub read and retry the reconciliation key.');
        return EXIT_CODES.INCOMPLETE;
      }
      const existingParsed = readIssueFor(repo, candidateNumber, existingResult, `reconciled issue #${candidateNumber}`);
      if (!existingParsed.ok || !hasExactSubmissionMarker(existingParsed.value.body, submissionKey)) {
        print(deps.stderr, msg('submission-key reconciliation found an unverified candidate', 'the exact submission marker or issue identity was not present in the canonical issue response', 'repair the GitHub response before retrying the reconciliation key'));
        return EXIT_CODES.INCOMPLETE;
      }
      matching.push(existingParsed.value);
    }
    if (matching.length > 1) {
      print(deps.stderr, msg('submission-key reconciliation is ambiguous', 'more than one canonical issue carries this exact submission marker', 'inspect the matching issues and retry with an explicit decision; no issue was treated as authoritative'));
      return EXIT_CODES.INCOMPLETE;
    }
    if (matching.length) {
      const existing = matching[0];
      print(deps.stdout, `Reconciled existing issue #${existing.number}: ${existing.title}`);
      return mutationAuditResult(deps, repo, settings);
    }
    print(deps.stdout, 'No issue matches this reconciliation key; no new issue was filed. Confirm the original issue was not created, then start a fresh new command without --reconcile-key.');
    return EXIT_CODES.INCOMPLETE;
  }

  const dupArgs = ['api', '-X', 'GET', 'search/issues', '-f', `q=${duplicateQuery(repo, finalTitle)}`, '-f', 'per_page=5'];
  const dupRaw = deps.gh(dupArgs);
  let duplicates = [];
  if (processSucceeded(dupRaw)) {
    const parsed = readObject(dupRaw, 'duplicate search', (value) => isRecord(value)
      && Array.isArray(value.items) && value.items.every((item) => isDuplicateSearch(item)
        && hasCanonicalIssueIdentity(item, repo, item.number)));
    if (!parsed.ok) {
      print(deps.stderr, msg('duplicate search returned incomplete data', parsed.reason, 'continuing without duplicate candidates; retry the search before filing if this matters'));
    } else {
      const data = parsed.value;
      duplicates = (data.items || []).map((it) => ({ number: it.number, state: it.state, title: it.title }));
    }
    if (duplicates.length) {
      print(deps.stdout, 'Possible duplicates found (not blocking):');
      for (const d of duplicates) print(deps.stdout, `  #${d.number} [${d.state}] ${d.title}`);
    }
  } else {
    print(deps.stdout, msg('the duplicate search failed', 'it only checks for existing issues, so filing continues without it',
      'run `gh issue list --search "<title words>"` manually if duplicates matter here'));
  }

  if (!flags['body-file']) {
    const templatePath = resolveTemplatePath(kind, repoRoot, deps);
    const stripped = stripFrontMatter(deps.fs.readFileSync(templatePath, 'utf8'));
    const draftPath = join(deps.tmpdir(), `track-work-${kind}-${deps.now().getTime()}.md`);
    deps.fs.writeFileSync(draftPath, stripped);
    print(deps.stdout, msg('draft written, nothing filed yet', 'fill in the template before it becomes a real issue',
      `re-run with --body-file ${draftPath}`));
    print(deps.stdout, `Draft: ${draftPath}`);
    const reRunArgs = [deps.scriptPath(), 'new', kind, finalTitle, ...reconstructFlags(flags, new Set(['body-file'])), '--body-file', draftPath];
    print(deps.stdout, `Re-run: node ${shJoin(reRunArgs)}`);
    return EXIT_CODES.DRAFT_WRITTEN;
  }

  let bodyText;
  try {
    // A body started from a copied template keeps its front matter; it is config, not issue text.
    bodyText = stripFrontMatter(deps.fs.readFileSync(flags['body-file'], 'utf8'));
  } catch {
    printUsage(deps, `--body-file '${flags['body-file']}' could not be read`, 'the issue body has to come from somewhere',
      'check the path and try again');
    return EXIT_CODES.USAGE_ERROR;
  }

  const required = requiredHeadingsFor(kind, repoRoot, deps);
  const gaps = lintBody(kind, required, bodyText, flags);
  const gapsReport = formatGapsReport(flags['body-file'], gaps);
    if (gapsReport) print(deps.stdout, gapsReport);

  let finalBody = bodyText;
  if (duplicates.length) {
    finalBody = finalBody.replace(/\s*$/, '') + `\n\nPossible duplicates: ${duplicates.map((d) => '#' + d.number).join(' ')}\n`;
  }
  finalBody = finalBody.replace(/\s*$/, '') + `\n\n<!-- track-work submission-key: ${submissionKey} -->\n`;
  const createBodyPath = join(deps.tmpdir(), `track-work-${kind}-create-${deps.now().getTime()}.md`);
  deps.fs.writeFileSync(createBodyPath, finalBody);

  const labels = [...kindDef.labels];
  if (flags.priority) {
    labels.push(`priority:${flags.priority}`);
  } else if (flags.parent) {
    const parentNumber = parseIssueNumber(flags.parent);
    if (parentNumber !== null) {
      const parentResult = deps.gh(['api', `repos/${repo}/issues/${parentNumber}`]);
      if (processSucceeded(parentResult)) {
        const parsedParent = readIssueFor(repo, parentNumber, parentResult, 'parent issue');
        if (parsedParent.ok && Array.isArray(parsedParent.value.labels)) {
          const prioLabel = parsedParent.value.labels
            .map((l) => (typeof l === 'string' ? l : l.name))
            .find((name) => /^priority:P[0-3]$/i.test(name));
          if (prioLabel) {
            const inherited = prioLabel.slice('priority:'.length).toUpperCase();
            labels.push(`priority:${inherited}`);
            print(deps.stdout, `Inherited priority:${inherited} from parent #${parentNumber}`);
          }
        }
      }
    }
  }

  const createArgs = ['issue', 'create', '--repo', repo, '--title', finalTitle, '--body-file', createBodyPath, '--label', labels.join(',')];
  if (flags.parent) createArgs.push('--parent', flags.parent);
  if (flags['blocked-by']) createArgs.push('--blocked-by', flags['blocked-by']);

  if (flags['dry-run']) {
    printDryRun(deps, [createArgs]);
    print(deps.stdout, `Body file kept: ${createBodyPath}`);
    return printBacklogLine(deps, repo, settings) ? EXIT_CODES.OK : EXIT_CODES.INCOMPLETE;
  }

  const created = execMutation(deps, createArgs);
  if (!created.ok) {
    print(deps.stdout, `Reconciliation key: ${submissionKey} (retry only with --reconcile-key ${submissionKey}; it will search before creating)`);
    return created.code;
  }
  const createdIssue = canonicalCreatedIssueUrl(created.result.stdout, repo);
  if (!createdIssue) {
    print(deps.stdout, 'The mutation outcome is ambiguous; do not retry until the issue is re-read and reconciled.');
    print(deps.stdout, 'Reconciliation key: ' + submissionKey + ' (retry only with --reconcile-key ' + submissionKey + '; it will search before creating)');
    return EXIT_CODES.MUTATION_RECONCILE_REQUIRED;
  }
  try { deps.fs.unlinkSync(createBodyPath); } catch { /* best effort cleanup */ }
  print(deps.stdout, createdIssue.url);
  return mutationAuditResult(deps, repo, settings);
}

function loadClaimEligibility(deps, repo, issueNumber) {
  const issueArgs = ['api', `repos/${repo}/issues/${issueNumber}`];
  let issueResult;
  try { issueResult = deps.gh(issueArgs); } catch { return { ok: false, reason: 'issue metadata could not be read' }; }
  if (!processSucceeded(issueResult)) return { ok: false, reason: 'issue metadata could not be read' };
  let issue;
  try { issue = JSON.parse(issueResult.stdout); } catch { return { ok: false, reason: 'issue metadata was malformed' }; }
  if (!issue || issue.number !== issueNumber || !['open', 'closed'].includes(issue.state)
      || typeof issue.body !== 'string' || !Array.isArray(issue.labels)
      || issue.labels.some((label) => (typeof label === 'string' && !label)
        || (typeof label !== 'string' && (typeof label?.name !== 'string' || !label.name)))) {
    return { ok: false, reason: 'issue metadata was incomplete' };
  }
  return loadEligibilityFromIssue(deps, repo, issue);
}

// Reads the native blocked-by list and dependency states for an issue already in hand.
function loadEligibilityFromIssue(deps, repo, issue) {
  const issueNumber = issue.number;
  const dependencyArgs = ['api', `repos/${repo}/issues/${issueNumber}/dependencies/blocked_by`, '--paginate'];
  let dependencyResult;
  try { dependencyResult = execGh(deps, dependencyArgs); } catch { return { ok: false, reason: 'native dependency list is unknown' }; }
  if (!dependencyResult) return { ok: false, reason: 'native dependency list is unknown' };
  const parsedDependencies = readPaginated(dependencyResult, 'native dependency list', (item) => Number.isSafeInteger(item?.number) && item.number > 0);
  if (!parsedDependencies.ok) return { ok: false, reason: parsedDependencies.reason };
  const blockedBy = parsedDependencies.value;
  const dependencies = [];
  const dependencyNumbers = new Set(blockedBy.map((dependency) => dependency.number));
  const waitDependency = parseWaitRecord(issue.body)?.dependency;
  if (waitDependency) dependencyNumbers.add(waitDependency);
  for (const dependencyNumber of dependencyNumbers) {
    const dependencyArgs = ['api', `repos/${repo}/issues/${dependencyNumber}`];
    let result;
    try { result = deps.gh(dependencyArgs); } catch { return { ok: false, reason: `dependency #${dependencyNumber} status is unknown` }; }
    if (!processSucceeded(result)) return { ok: false, reason: `dependency #${dependencyNumber} status is unknown` };
    try {
      const record = JSON.parse(result.stdout);
      if (record.number !== dependencyNumber || !['open', 'closed'].includes(record.state)) {
        return { ok: false, reason: `dependency #${dependencyNumber} status is incomplete` };
      }
      dependencies.push({ number: record.number, state: record.state });
    } catch {
      return { ok: false, reason: `dependency #${dependencyNumber} status was malformed` };
    }
  }
  return { ok: true, issue, dependencies, decision: evaluateIssueEligibility({ issue, dependencies, now: deps.now() }) };
}

function readClaimOwnerFile(flags, deps) {
  if (flags['owner-file'] === undefined) return { ok: true, owner: null };
  try {
    const supplied = JSON.parse(deps.fs.readFileSync(flags['owner-file'], 'utf8'));
    if (!validClaimOwner(supplied)) throw new Error('invalid owner schema');
    return { ok: true, owner: { version: 1, ...supplied } };
  } catch {
    printUsage(deps, '--owner-file is not a valid owner record',
      'owner metadata requires provider, nativeId, host and absolute cwd, with optional projectId and version: 1',
      'supply a readable JSON file with those non-empty string fields and optional version: 1');
    return { ok: false };
  }
}

// Another session's active claim is never claimable, however long it has been quiet: the helper cannot tell
// whether a session is alive. It moves only by a handoff under its exact identity and token, from the holder
// or from someone holding evidence that the holding session has ended (see claimReleaseRoute).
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

function cmdEligible(args, flags, deps) {
  const number = parseIssueNumber(args[0]);
  if (number === null) {
    printUsage(deps, `'${args[0] ?? ''}' is not a valid issue number`, 'eligible needs a specific issue', 'run `issue.mjs eligible <number> --json`');
    return EXIT_CODES.USAGE_ERROR;
  }
  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;
  const settings = loadSettingsForRepo(flags, repo, deps);
  if (settings.invalid) {
    const result = { number, eligible: false, issueEligible: null, claimable: null, claimStatus: 'settings-unknown', reasons: ['unknown-settings'], reviewDue: false };
    print(deps.stdout, flags.json ? JSON.stringify(result) : `#${number} admission unknown: settings validation failed`);
    return EXIT_CODES.INCOMPLETE;
  }
  const loaded = loadClaimEligibility(deps, repo, number);
  if (!loaded.ok) {
    const result = { number, eligible: false, issueEligible: false, claimable: null, claimStatus: 'issue-state-unknown', reasons: ['unknown-metadata'], detail: loaded.reason, reviewDue: false };
    print(deps.stdout, flags.json ? JSON.stringify(result) : `#${number} admission unknown: ${loaded.reason}`);
    return EXIT_CODES.INCOMPLETE;
  }
  const base = loaded.decision;
  let availability;
  const identity = computeIdentity(flags, deps);
  const ownerRead = readClaimOwnerFile(flags, deps);
  if (!ownerRead.ok) return EXIT_CODES.USAGE_ERROR;
  const commentsArgs = ['api', `repos/${repo}/issues/${number}/comments`, '--paginate'];
  const commentsResult = execGh(deps, commentsArgs);
  if (!commentsResult) availability = { claimable: null, status: 'claim-comments-unknown' };
  else {
    const parsedComments = readPaginated(commentsResult, 'claim comments', isIssueComment);
    availability = parsedComments.ok
      ? evaluateClaimAvailability({ deps, repo, identity, owner: ownerRead.owner, settings, comments: parsedComments.value })
      : { claimable: null, status: 'claim-comments-unknown' };
  }
  const eligible = base.eligible && availability.claimable === true;
  const result = { number, ...base, issueEligible: base.eligible, claimable: availability.claimable, claimStatus: availability.status, eligible };
  const message = !base.eligible
    ? `#${number} not eligible: ${base.reasons.join(', ')}`
    : availability.claimable === true
      ? `#${number} eligible for an execution claim (${availability.status})`
      : availability.claimable === null
        ? `#${number} admission unknown: ${availability.status}`
        : `#${number} not claimable: ${availability.status}`;
  print(deps.stdout, flags.json ? JSON.stringify(result) : message);
  if (availability.claimable === null) return EXIT_CODES.INCOMPLETE;
  return eligible ? EXIT_CODES.OK : EXIT_CODES.CLAIM_LOST;
}

const DELIVERY_OWNER_BLOCK = /<!-- track-work:delivery-owner\s+([\s\S]*?)\s*-->/i;

export function parseDeliveryOwner(body = '') {
  const match = String(body).match(DELIVERY_OWNER_BLOCK);
  if (!match) return null;
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const field = line.match(/^\s*([a-z][a-z-]*):\s*(.*?)\s*$/i);
    if (field) fields[field[1].toLowerCase()] = field[2];
  }
  if (!fields.owner || !fields.next || !fields.acknowledged) return { invalid: true };
  return { owner: fields.owner, next: fields.next, acknowledged: fields.acknowledged };
}

function cmdOwner(args, flags, deps) {
  const number = parseIssueNumber(args[0]);
  if (number === null) {
    printUsage(deps, `'${args[0] ?? ''}' is not a valid issue number`, 'owner needs a specific issue', 'run `issue.mjs owner <N> --owner NAME --next ACTION --acknowledged RECEIPT`');
    return EXIT_CODES.USAGE_ERROR;
  }
  const fields = [flags.owner, flags.next, flags.acknowledged];
  if (fields.some((value) => typeof value !== 'string' || !value.trim() || /[\r\n]|<!--|-->/.test(value))) {
    printUsage(deps, 'delivery owner, next action and acknowledgement are required single-line values', 'delivery ownership is durable issue state, separate from an execution claim', 'provide --owner, --next and --acknowledged with the recipient acceptance reference');
    return EXIT_CODES.USAGE_ERROR;
  }
  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;
  const readArgs = ['api', `repos/${repo}/issues/${number}`];
  let readResult;
  try { readResult = deps.gh(readArgs); } catch { readResult = null; }
  if (!processSucceeded(readResult)) {
    print(deps.stderr, msg(`issue #${number} could not be read`, 'delivery ownership update needs the current canonical body', 'repair issue access and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  const parsed = readIssueFor(repo, number, readResult, `issue #${number}`);
  if (!parsed.ok || parsed.value.state !== 'open') {
    print(deps.stderr, msg(`issue #${number} is unavailable for an owner update`, parsed.ok ? 'closed issues retain their final record' : parsed.reason, 'read the current open issue and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  let body = parsed.value.body || '';
  if ([...body.matchAll(/<!-- track-work:delivery-owner\s+[\s\S]*?-->/gi)].length > 1) {
    print(deps.stderr, msg(`delivery ownership on #${number} has multiple owner blocks`, 'the current owner cannot be determined safely', 'retain one canonical owner block and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  let current = parseDeliveryOwner(body);
  if (current?.invalid) {
    print(deps.stderr, msg(`delivery ownership on #${number} is malformed`, 'the existing owner record cannot be safely replaced', 'repair its owner/next/acknowledged fields and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  const ownerBlock = `<!-- track-work:delivery-owner\nowner: ${flags.owner.trim()}\nnext: ${flags.next.trim()}\nacknowledged: ${flags.acknowledged.trim()}\n-->`;
  const composeBody = (source, owner) => owner ? source.replace(DELIVERY_OWNER_BLOCK, ownerBlock) : `${source.trimEnd()}${source.trim() ? '\n\n' : ''}${ownerBlock}\n`;
  let updatedBody = composeBody(body, current);
  const bodyPath = join(deps.tmpdir(), `track-work-owner-${number}-${randomUUID()}.md`);
  deps.fs.writeFileSync(bodyPath, updatedBody, { mode: 0o600 });
  const editArgs = ['issue', 'edit', String(number), '--repo', repo, '--body-file', bodyPath];
  if (flags['dry-run']) {
    printDryRun(deps, [editArgs]);
    print(deps.stdout, `Owner body prepared: ${bodyPath}`);
    return EXIT_CODES.OK;
  }
  // Re-read immediately before writing so a concurrent body edit is preserved.
  let latestResult;
  try { latestResult = deps.gh(readArgs); } catch { latestResult = null; }
  if (!processSucceeded(latestResult)) {
    try { deps.fs.unlinkSync(bodyPath); } catch { /* best effort cleanup */ }
    print(deps.stderr, msg(`issue #${number} changed or became unreadable before owner update`, 'the current canonical body is required to preserve concurrent work', 're-read the issue and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  const latestParsed = readIssueFor(repo, number, latestResult, `issue #${number}`);
  if (!latestParsed.ok || latestParsed.value.state !== 'open') {
    try { deps.fs.unlinkSync(bodyPath); } catch { /* best effort cleanup */ }
    print(deps.stderr, msg(`issue #${number} is unavailable immediately before owner update`, latestParsed.ok ? 'the issue is no longer open' : latestParsed.reason, 're-read the issue and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  const latestBody = latestParsed.value.body || '';
  if ([...latestBody.matchAll(/<!-- track-work:delivery-owner\s+[\s\S]*?-->/gi)].length > 1) {
    try { deps.fs.unlinkSync(bodyPath); } catch { /* best effort cleanup */ }
    print(deps.stderr, msg(`delivery ownership on #${number} changed to multiple owner blocks`, 'the owner cannot be determined safely', 'retain one canonical owner block and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  body = latestBody;
  current = parseDeliveryOwner(body);
  if (current?.invalid) {
    try { deps.fs.unlinkSync(bodyPath); } catch { /* best effort cleanup */ }
    print(deps.stderr, msg(`delivery ownership on #${number} became malformed before write`, 'the current owner cannot be safely replaced', 'repair the owner block and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  updatedBody = composeBody(body, current);
  deps.fs.writeFileSync(bodyPath, updatedBody, { mode: 0o600 });
  const edited = execMutation(deps, editArgs);
  try { deps.fs.unlinkSync(bodyPath); } catch { /* best effort cleanup */ }
  if (!edited.ok) return edited.code;
  let verifyResult;
  try { verifyResult = deps.gh(readArgs); } catch { verifyResult = null; }
  if (!processSucceeded(verifyResult)) {
    print(deps.stdout, `Delivery owner update on #${number} may have applied; do not retry before re-reading the issue.`);
    return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
  }
  const verifyParsed = readIssueFor(repo, number, verifyResult, `owner verification for #${number}`);
  const verifiedOwner = verifyParsed.ok ? parseDeliveryOwner(verifyParsed.value.body || '') : null;
  if (!verifyParsed.ok || verifyParsed.value.state !== 'open' || verifiedOwner?.owner !== flags.owner.trim()
    || verifiedOwner?.next !== flags.next.trim() || verifiedOwner?.acknowledged !== flags.acknowledged.trim()) {
    print(deps.stdout, `Delivery owner update on #${number} did not match its postcondition; re-read and reconcile before retrying.`);
    return EXIT_CODES.MUTATION_RECONCILE_REQUIRED;
  }
  print(deps.stdout, `Delivery owner recorded on #${number}; execution claims remain independent.`);
  return EXIT_CODES.OK;
}

// The only exit for another session's claim besides the holder's own handoff: evidence that the session recorded
// on the claim has ended, written into the same exact identity-and-token handoff a worker-exit wrapper issues.
// Age, silence, a missing branch and a failed or empty lookup are not evidence.
function claimReleaseRoute(n, identity) {
  return `if you hold evidence that the claimant's session has ended (session gone: a provider or host record that the session named on the claim stopped, not quiet activity or a failed lookup), read the token with \`lease ${n} --json\`, then run \`${shJoin(['log', n, 'handoff', 'stopped (session gone): <session, state, source, time>; next: ...; uncommitted: ...', '--as', identity, '--claim-token', '<token>'])}\``;
}

// Optional informational claim fields: flag first, then TRACK_WORK_<NAME>. Returns null after a usage error.
function readClaimFields(flags, deps) {
  const env = deps.env || process.env;
  const fields = {};
  for (const name of CLAIM_FIELD_NAMES) {
    const fromFlag = flags[name];
    const envName = `TRACK_WORK_${name.toUpperCase()}`;
    const raw = fromFlag !== undefined ? fromFlag : env[envName];
    if (raw === undefined || raw === '') continue;
    const label = fromFlag !== undefined ? `--${name}` : envName;
    if (typeof raw !== 'string' || CLAIM_IDENTITY_FORBIDDEN.test(raw) || raw.trim() === '' || raw.length > 200) {
      printUsage(deps, `${label} must be one line of at most 200 characters without control characters`,
        'claim fields are written into line-oriented comments, so a line break could forge a claim line',
        `pass a short single-line ${name} value`);
      return null;
    }
    fields[name] = raw.trim();
  }
  return fields;
}

function cmdClaim(args, flags, deps) {
  const n = parseIssueNumber(args[0]);
  if (n === null) {
    printUsage(deps, `'${args[0] ?? ''}' is not a valid issue number`, 'claim needs a specific issue',
      'run `issue.mjs claim <number>`');
    return EXIT_CODES.USAGE_ERROR;
  }

  const ownerRead = readClaimOwnerFile(flags, deps);
  if (!ownerRead.ok) return EXIT_CODES.USAGE_ERROR;
  const owner = ownerRead.owner;
  const claimFields = readClaimFields(flags, deps);
  if (!claimFields) return EXIT_CODES.USAGE_ERROR;

  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;
  const settings = loadSettingsForRepo(flags, repo, deps);
  if (settings.invalid) return EXIT_CODES.INCOMPLETE;
  const admission = loadClaimEligibility(deps, repo, n);
  if (!admission.ok) {
    print(deps.stderr, msg(`eligibility for #${n} could not be established`, admission.reason,
      'repair/read the issue metadata and native dependencies, then retry the claim'));
    return EXIT_CODES.INCOMPLETE;
  }
  if (!admission.decision.eligible) {
    const due = admission.decision.reviewDue ? ' Its recorded review date is due; inspect the prerequisite, then update the issue body after resolution.' : '';
    print(deps.stderr, msg(`#${n} is not eligible for an execution claim`, admission.decision.reasons.join(', ') + due,
      'resolve the owner/dependency/wait condition and update the canonical issue state; read-only inspection remains available'));
    return EXIT_CODES.CLAIM_LOST;
  }
  const identity = computeIdentity(flags, deps);

  const commentsArgs = ['api', `repos/${repo}/issues/${n}/comments`, '--paginate'];
  const commentsResult = execGh(deps, commentsArgs);
  if (!commentsResult) return EXIT_CODES.GH_FAILURE;
  const parsedComments = readPaginated(commentsResult, 'claim comments', isIssueComment);
  if (!parsedComments.ok) {
    print(deps.stderr, msg('claim comments returned incomplete data', parsedComments.reason, 'repair the GitHub response and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  const availability = evaluateClaimAvailability({ deps, repo, identity, owner, settings, comments: parsedComments.value });
  const active = availability.active;

  const claimToken = randomUUID();
  let body = `Log · claimed: ${identity}\nClaim token: ${claimToken}\n${FIRST_HOLDS_CLAIM_LINE}`;

  if (active) {
    if (availability.status === 'invalid-activity') {
      print(deps.stderr, msg(`the active claim on #${n} has an invalid activity timestamp`, 'ownership age cannot be established safely', 'repair the claim log using the documented legacy migration route, then retry'));
      return EXIT_CODES.INCOMPLETE;
    }
    if (availability.status === 'already-owned') {
      print(deps.stdout, `#${n} is already claimed by you — carrying on.`);
      return EXIT_CODES.OK;
    }
    // Held at any age: quiet comments, no commits, a missing branch or a failed lookup say nothing about the session.
    print(deps.stderr, msg(
      `#${n} was already claimed by ${active.identity} at ${active.earliest.created_at} (last claim activity ${new Date(active.lastActivityAt).toISOString()})`,
      'two agents working the same issue waste effort and can conflict, and a quiet claim may belong to a session that is still working',
      `pick another issue, ask the claimant to hand off, or ${claimReleaseRoute(n, active.identity)}`
    ));
    return EXIT_CODES.CLAIM_LOST;
  }

  if (owner) body += `\nClaim owner: ${JSON.stringify(owner)}`;
  for (const [name, value] of Object.entries(claimFields)) body += `\nClaim ${name}: ${value}`;

  const commentArgs = ['issue', 'comment', String(n), '--repo', repo, '--body', body];
  if (flags['dry-run']) {
    printDryRun(deps, [commentArgs]);
    return EXIT_CODES.OK;
  }

  const posted = execMutation(deps, commentArgs);
  if (!posted.ok) return posted.code;
  const confirmComments = execGh(deps, commentsArgs);
  if (!confirmComments) {
    print(deps.stdout, 'Claim succeeded, but ownership confirmation is incomplete; do not retry the claim. Re-run claim after the issue is readable.');
    return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
  }
  const confirmed = readPaginated(confirmComments, 'claim confirmation comments', isIssueComment);
  if (!confirmed.ok) {
    print(deps.stdout, 'Claim succeeded, but ownership confirmation is incomplete; do not retry the claim. Re-run claim after the issue is readable.');
    return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
  }
  const winner = activeClaimStatus(confirmed.value);
  const winnerActive = winner?.token ? winner : null;
  const ownClaim = winnerActive?.latest?.body.includes(`Claim token: ${claimToken}`) || false;
  if (!winnerActive) {
    print(deps.stdout, 'Claim succeeded, but the final read is not yet authoritative; do not retry the claim. Re-read the issue after GitHub consistency catches up.');
    return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
  }
  if (!isOwnClaim(winnerActive, identity, owner) || !ownClaim) {
    print(deps.stderr, msg(`claim for #${n} lost the final ownership check`, 'another claim holds the issue', 'continue only after re-reading the issue and confirming ownership'));
    return EXIT_CODES.CLAIM_LOST;
  }
  print(deps.stdout, `Claimed #${n}: ${posted.result.stdout.trim()}`);
  return EXIT_CODES.OK;
}

function lintLogText(event, text) {
  const warnings = [];
  const lower = text.toLowerCase();
  if (event === 'handoff') {
    for (const word of ['stopped', 'next', 'uncommitted']) {
      if (!lower.includes(word)) {
        warnings.push(msg(`the handoff doesn't mention "${word}"`,
          'the next agent needs to know exactly where things stand', handoffHint(word)));
      }
    }
  } else if (event === 'verified') {
    for (const line of text.split('\n')) {
      // extractVerifiedEvidence credits one criterion per line: the first pass marker, else the first gap marker.
      const counted = (line.match(/AC(\d+)\s*✔/) || line.match(/AC(\d+)\s*(?:partly|✘)/i))?.[1];
      // Links are left out: a commit SHA such as 9fac12d must not read as a second criterion.
      const named = new Set([...line.replace(/https?:\/\/\S+/g, ' ').matchAll(/\bAC(\d+)\b/gi)].map((match) => match[1]));
      if (counted && named.size > 1) {
        warnings.push(msg(`"${line.trim()}" names ${named.size} criteria on one line; only AC${counted} counts as proof`,
          'close reads one criterion per line, so the others stay unproven',
          'put one `ACn ✔ scenario/result/context <url>` per line, repeating the URL if one proof covers several'));
      }
      if (/AC\d+/.test(line) && !hasDurableEvidenceUrl(line)) {
        warnings.push(msg(`"${line.trim()}" names an AC but has no URL`,
          'verified evidence without a link cannot be checked later',
          'put the proof URL on the same line as the AC number'));
      } else if (/AC\d+/.test(line) && !/AC\d+\s*✔/.test(line)) {
        warnings.push(msg(`"${line.trim()}" names an AC without a pass marker`,
          'a URL alone does not establish that the criterion passed',
          'use `AC1 ✔ scenario/result/context <url>` or record the gap as partly/✘'));
      } else if (/AC\d+\s*✔/.test(line) && !hasEvidenceContext(line)) {
        warnings.push(msg(`"${line.trim()}" has no observation context (${evidenceContextProblem(line)})`,
          'a marker and URL alone do not say what was observed',
          'add at least two descriptive words and a recognized result such as observed or passed, before or after the URL'));
      }
    }
  } else if (event === 'blocked') {
    const mentionsExternal = /(waiting on|blocked by|depends on|pending|#\d+|https?:\/\/)/i.test(text);
    if (!mentionsExternal) {
      warnings.push(msg("the blocked note doesn't name what it's waiting on",
        'a blocked entry with no named blocker cannot be chased down',
        'say what outside thing it is waiting on (a PR, an owner decision, another issue)'));
    }
  }
  return warnings;
}

function hasConcreteDeferredTarget(text, parentNumber, parentSuccessText) {
  const withoutBoilerplate = String(text)
    .replace(/success\s+criteria/gi, ' ')
    .replace(new RegExp(`#${parentNumber}\\b`, 'gi'), ' ')
    .replace(/\b(?:for|the|eventual|outcome|criterion|criteria|target|check|confirm)\b/gi, ' ')
    .replace(/[^A-Za-z0-9_-]+/g, ' ')
    .trim();
  const words = withoutBoilerplate
    .split(/\s+/)
    .filter((word) => word.length > 1 && !STOPWORDS.has(word.toLowerCase()));
  if (words.length < 2) return false;
  const parentWords = String(parentSuccessText || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 1 && !STOPWORDS.has(word));
  const targetWords = new Set(words.map((word) => word.toLowerCase()));
  const parentWordSet = new Set(parentWords);
  const sharedWords = [...targetWords].filter((word) => parentWordSet.has(word));
  return parentWordSet.size > 0 && sharedWords.length >= Math.min(2, parentWordSet.size);
}

function deferredParentMatches(issue, repo, parentNumber, deps) {
  const parent = issue?.parent || issue?.parent_issue;
  if (isRecord(parent)) return hasCanonicalIssueIdentity(parent, repo, parentNumber);
  if (typeof issue?.parent_issue_url === 'string') {
    return hasCanonicalIssueIdentity({ number: parentNumber, html_url: issue.parent_issue_url }, repo, parentNumber);
  }
  const hasParentMetadata = [issue?.parent, issue?.parent_issue, issue?.parent_issue_url]
    .some((value) => value !== null && value !== undefined);
  if (hasParentMetadata || !Number.isSafeInteger(issue?.number) || issue.number < 1 || typeof deps?.gh !== 'function') return false;
  const args = ['api', `repos/${repo}/issues/${issue.number}/parent`];
  const result = deps.gh(args);
  if (!processSucceeded(result)) {
    reportGhFailure(deps, args, result);
    return false;
  }
  const parsed = readIssueFor(repo, parentNumber, result, 'native deferred parent');
  if (!parsed.ok) {
    print(deps.stderr, msg('native deferred parent lookup returned incomplete data', parsed.reason, 'repair the GitHub response and retry'));
    return false;
  }
  return true;
}

function isPlaceholderLocator(value) {
  return /^(?:tbd|todo|later|next|future|pending|<[^>]+>|(?:the\s+)?(?:command|check|page|url|target|revision))$/i.test(value.trim());
}

function hasConcreteCheckInstruction(text) {
  const hasAction = /\b(?:run|execute|check(?:ing)?|inspect|observe|review|query|open|compare|measure|monitor|use)\b/i.test(text);
  const inlineTargets = [...String(text).matchAll(/`([^`]+)`/g)]
    .map(([, target]) => target.trim())
    .filter((target) => !isPlaceholderLocator(target))
    .filter((target) => /^(?:https?:\/\/|\/|(?:node|npm|pnpm|yarn|curl|gh|git)\s+|[0-9a-f]{7,40}$|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i.test(target));
  const commandTargets = [...String(text).matchAll(/\b(?:node|npm|pnpm|yarn|curl|gh|git)\s+([^\s;]+)/gi)]
    .map(([, target]) => target)
    .filter((target) => !isPlaceholderLocator(target));
  const namedTargets = [...String(text).matchAll(/\b(?:revision|deployment|deploy)\s+([0-9a-z][\w.-]*)/gi)]
    .map(([, target]) => target)
    .filter((target) => !isPlaceholderLocator(target));
  const hasTarget = /(https?:\/\/\S+|(?:^|\s)\/[^\s]+)/i.test(text)
    || inlineTargets.length > 0
    || commandTargets.length > 0
    || namedTargets.length > 0;
  return hasAction && hasTarget;
}

// Match full ISO timestamps anywhere, or date-only strings only when preceded by an explicit temporal marker (at/since/until/re-check/review by), preserving standalone semantic dates.
const TIMESTAMP_PATTERN = /(?:\s*[\(\[]?\s*(?:at|since|until|re-?check(?:\s+at)?|review\s+by)\s*:?\s*\b\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?\s*[\)\]]?)|(?:\b\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?\b)/gi;

function extractLogEvent(body) {
  const match = String(body || '').match(/^\s*Log · ([a-z]+):/im);
  return match ? match[1].toLowerCase() : null;
}

export function extractWaitingSummary(text) {
  if (typeof text !== 'string') return null;
  const match = text.match(/\bWaiting:\s*([^\r\n]+)/i);
  if (!match) return null;
  return match[1]
    .replace(TIMESTAMP_PATTERN, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function extractBlockerKey(text) {
  if (typeof text !== 'string') return null;
  const match = text.match(/\bBlocker key:\s*([^\r\n]+)/i);
  return match ? match[1].trim() : null;
}

export function normalizeLogContent(raw) {
  if (typeof raw !== 'string') return '';
  let str = raw.replace(/^\s*Log · [a-z]+:\s*/im, '');
  return str
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => !/^(?:Log key|Blocker key|Claim token|Claim identity):/i.test(line))
    .join('\n')
    .replace(/https?:\/\/[^\s)\]]+/gi, (url) => {
      try {
        const u = new URL(url);
        for (const key of [...u.searchParams.keys()]) {
          if (/^utm_/i.test(key)) u.searchParams.delete(key);
        }
        u.searchParams.sort();
        const search = u.searchParams.toString();
        return `${u.origin.toLowerCase()}${u.pathname.replace(/\/+$/, '')}${search ? `?${search}` : ''}${u.hash}`;
      } catch {
        return url.toLowerCase();
      }
    })
    .replace(TIMESTAMP_PATTERN, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// A handoff that stops with work left states the issue's next state in one exact form, `--state <value>`,
// each value naming a record that already exists (a `Needs: #N` dependency, `Review by:` for a dated event, the
// `needs:owner` label, a `Verify:` child). The helper checks only that value; it reads no prose. The stated value
// lands in the comment as one `Next state:` line. A missing or invalid value never refuses the handoff.
const NEXT_STATE_FORMS = 'ready | waiting #N | waiting until YYYY-MM-DD | owner | verify #N';
const NO_NEXT_STATE_ADVICE = `Note: this handoff states no next state. Add \`--state\` with one of: ${NEXT_STATE_FORMS}. A wait on another issue names that issue; a date belongs only to a wait on a dated event.`;

// The one reader of a hand-off's state: the final line of the comment body, and only when it is exactly
// `Next state: <valid value>`. The writer appends that line last (after all prose and metadata) and only with a
// value parseNextState accepted, so nothing typed into the prose can occupy the position the reader reads.
export function readNextState(body) {
  const last = String(body).replace(/\n+$/, '').split('\n').at(-1);
  const match = last.match(/^Next state: (.+)$/);
  return match ? parseNextState(match[1]) : null;
}

// The one writer of the line, shared by `log handoff --state` and `state`; readNextState is its reader.
function nextStateLine(value) {
  return `Next state: ${value}`;
}

function parseNextState(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(/^(?:ready|owner|waiting #[1-9]\d{0,8}|verify #[1-9]\d{0,8}|waiting until (\d{4})-(\d{2})-(\d{2}))$/);
  if (!match) return null;
  if (match[1]) {
    const day = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
    if (day.getUTCFullYear() !== Number(match[1]) || day.getUTCMonth() !== Number(match[2]) - 1 || day.getUTCDate() !== Number(match[3])) return null;
  }
  return value;
}

function cmdLog(args, flags, deps) {
  const [nRaw, event] = args;
  const n = parseIssueNumber(nRaw);
  if (n === null) {
    printUsage(deps, `'${nRaw ?? ''}' is not a valid issue number`, 'log needs a specific issue',
      'run `issue.mjs log <number> <event> "<text>"`');
    return EXIT_CODES.USAGE_ERROR;
  }
  if (!LOG_EVENTS.has(event)) {
    printUsage(deps, `'${event ?? ''}' is not a loggable event`,
      "'claimed' goes through `issue.mjs claim`; only finding, handoff, verified and blocked are logged directly",
      `use one of: ${[...LOG_EVENTS].join(', ')}`);
    return EXIT_CODES.USAGE_ERROR;
  }
  let nextState = null;
  const text = resolveTextInput(args[2], flags['text-file'], deps, 'log');
  if (text === null) return EXIT_CODES.USAGE_ERROR;
  if (!text || !text.trim()) {
    printUsage(deps, 'no text was given for this log entry', 'a log entry with no content helps nobody',
      `run \`issue.mjs log ${n} ${event} "<text>"\``);
    return EXIT_CODES.USAGE_ERROR;
  }

  for (const warning of lintLogText(event, text)) print(deps.stdout, warning);
  if (event === 'handoff') {
    const notes = flags.json ? deps.stderr : deps.stdout;
    const state = flags.state === undefined ? null : parseNextState(flags.state);
    nextState = state;
    if (state) { /* written last, see readNextState */ }
    else if (flags.state === undefined) print(notes, NO_NEXT_STATE_ADVICE);
    else print(notes, `Note: ${JSON.stringify(String(flags.state).slice(0, 60))} is not a valid next state (${NEXT_STATE_FORMS}); the handoff is posted without one.`);
  }

  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;
  if (event === 'blocked' && flags['blocker-key'] && !/^[a-z0-9][a-z0-9._:-]{0,79}$/i.test(flags['blocker-key'])) {
    printUsage(deps, 'the blocker key must be a short stable identifier', 'blocker keys deduplicate the same state across reworded comments', 'use a durable key such as provider:video-id');
    return EXIT_CODES.USAGE_ERROR;
  }
  const keyedText = nextState ? `${text}\n${nextStateLine(nextState)}` : text;
  const logKey = createHash('sha256').update(flags['blocker-key'] && event === 'blocked'
    ? `${repo}\0${n}\0${event}\0${flags['blocker-key']}`
    : `${repo}\0${n}\0${event}\0${keyedText}`).digest('hex').slice(0, 16);
  let claimToken = flags['claim-token'];
  let claimIdentity = null;
  let parsedComments = null;
  const needsCommentRead = event === 'handoff' || Boolean(claimToken) || !flags['dry-run'];
  if (needsCommentRead) {
    const commentsArgs = ['api', `repos/${repo}/issues/${n}/comments`, '--paginate'];
    const commentsResult = execGh(deps, commentsArgs);
    if (!commentsResult) return EXIT_CODES.GH_FAILURE;
    parsedComments = readPaginated(commentsResult, 'log claim comments', isIssueComment);
    if (!parsedComments.ok) {
      print(deps.stderr, msg('log comments returned incomplete data', parsedComments.reason, 'repair the GitHub response and retry'));
      return EXIT_CODES.INCOMPLETE;
    }
    const active = activeClaimStatus(parsedComments.value);
    const leaseActive = active?.token ? active : null;

    const commentsList = parsedComments.value || [];
    const latestLogComment = [...commentsList].reverse().find((c) => /^\s*Log · [a-z]+:/im.test(c.body || ''));
    const targetComment = latestLogComment || commentsList[commentsList.length - 1];
    if (targetComment) {
      const targetEvent = extractLogEvent(targetComment.body);
      if (targetEvent === event) {
        const normIncoming = normalizeLogContent(keyedText);
        const normExisting = normalizeLogContent(targetComment.body);
        const incomingBlockerKey = flags['blocker-key'] || null;
        const existingBlockerKey = extractBlockerKey(targetComment.body);
        const incomingWait = extractWaitingSummary(text);
        const existingWait = extractWaitingSummary(targetComment.body);

        const isTextMatch = Boolean(normIncoming && normIncoming === normExisting);
        const isBlockerMatch = Boolean(incomingBlockerKey && existingBlockerKey && incomingBlockerKey === existingBlockerKey);
        const isWaitMatch = Boolean(incomingWait && existingWait && incomingWait === existingWait);

        if (isTextMatch || isBlockerMatch || isWaitMatch) {
          if (event !== 'handoff' || !leaseActive) {
            const dupResult = { issue: n, event, deduplicated: true, posted: false, message: 'Duplicate consecutive log suppressed.' };
            if (flags.json) {
              print(deps.stdout, JSON.stringify(dupResult));
            } else {
              print(deps.stdout, `Duplicate consecutive log suppressed on #${n} for ${event}.`);
            }
            return EXIT_CODES.OK;
          }
        }
      }
    }

    if (claimToken && !leaseActive && event !== 'handoff') {
      print(deps.stderr, msg(`no active claim exists on #${n}`, 'claim activity cannot be recorded against a released lease', 're-read current eligibility and claim the issue before logging activity'));
      return EXIT_CODES.CLAIM_LOST;
    }
    const identity = computeIdentity(flags, deps);
    if (event === 'handoff') {
      const prior = parsedComments.value.find((comment) => {
        const body = comment.body || '';
        return body.startsWith(`Log · handoff: ${text}\n`)
          && body.split(/\r?\n/).includes(`Log key: ${logKey}`)
          && body.split(/\r?\n/).includes(`Claim identity: ${identity}`)
          && Boolean(body.match(/^Claim token: ([^\s]+)/m))
          && (!claimToken || body.split(/\r?\n/).includes(`Claim token: ${claimToken}`));
      });
      if (prior) {
        const priorToken = prior.body.match(/^Claim token: ([^\s]+)/m)?.[1];
        if (!leaseActive || (leaseActive.token !== priorToken && leaseActive.identity !== identity)) {
          print(deps.stdout, `Handoff already recorded on #${n}; prior claim token is released. Current claim: ${leaseActive ? leaseActive.identity : 'none'}; next claimant confirmation remains separate.`);
          return EXIT_CODES.OK;
        }
      }
    }
    if (event === 'handoff' && (!leaseActive || leaseActive.identity !== identity || (claimToken && claimToken !== leaseActive.token))) {
      print(deps.stderr, msg(`the active claim on #${n} does not belong to this identity and token`, 'a foreign or late handoff cannot release the lease', 'use the current claimant identity and token from `lease N --json`'));
      return EXIT_CODES.CLAIM_LOST;
    }
    if (claimToken && leaseActive && (leaseActive.identity !== identity || claimToken !== leaseActive.token)) {
      print(deps.stderr, msg(`the active claim on #${n} belongs to ${leaseActive.identity}`, 'a different claimant cannot log its activity or release this lease', 'the claimant must use its own identity and active claim token'));
      return EXIT_CODES.CLAIM_LOST;
    }
    if (leaseActive && leaseActive.identity === identity) {
      if (event === 'handoff') claimToken = leaseActive.token;
      else if (!claimToken) claimToken = leaseActive.token;
      claimIdentity = identity;
    }
  }
  const commentBody = `Log · ${event}: ${text}\nLog key: ${logKey}${flags['blocker-key'] && event === 'blocked' ? `\nBlocker key: ${flags['blocker-key']}` : ''}${claimToken ? `\nClaim token: ${claimToken}\nClaim identity: ${claimIdentity}` : ''}${nextState ? `\n${nextStateLine(nextState)}` : ''}`;
  const commentArgs = ['issue', 'comment', String(n), '--repo', repo, '--body', commentBody];

  if (flags['dry-run']) {
    printDryRun(deps, [commentArgs]);
    return EXIT_CODES.OK;
  }

  if (!parsedComments) {
    const commentsArgs = ['api', `repos/${repo}/issues/${n}/comments`, '--paginate'];
    const existing = execGh(deps, commentsArgs);
    if (!existing) return EXIT_CODES.GH_FAILURE;
    parsedComments = readPaginated(existing, 'log comments', isIssueComment);
    if (!parsedComments.ok) {
      print(deps.stderr, msg('log comments returned incomplete data', parsedComments.reason, 'repair the GitHub response and retry'));
      return EXIT_CODES.INCOMPLETE;
    }
  }
  if (event !== 'handoff' && parsedComments.value.some((comment) => comment.body.includes(`Log key: ${logKey}`))) {
    print(deps.stdout, `Already logged on #${n} with key ${logKey}; do not retry the mutation.`);
    return EXIT_CODES.OK;
  }

  const posted = execMutation(deps, commentArgs);
  if (!posted.ok) return posted.code;
  if (event === 'handoff') {
    const verifyResult = execGh(deps, ['api', `repos/${repo}/issues/${n}/comments`, '--paginate']);
    if (!verifyResult) {
      print(deps.stdout, 'Handoff comment may have been recorded, but lease release confirmation is incomplete; re-read the issue before retrying.');
      return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
    }
    const verified = readPaginated(verifyResult, 'handoff confirmation comments', isIssueComment);
    if (!verified.ok) {
      print(deps.stdout, 'Handoff comment may have been recorded, but lease release confirmation is incomplete; re-read the issue before retrying.');
      return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
    }
    const recorded = verified.value.some((comment) => comment.body === commentBody);
    if (!recorded) {
      print(deps.stdout, 'Handoff comment is not present in the post-write read; reconcile before retrying.');
      return EXIT_CODES.MUTATION_RECONCILE_REQUIRED;
    }
    const after = activeClaimStatus(verified.value);
    if (after?.token === claimToken) {
      print(deps.stdout, 'Handoff comment is recorded, but its claim token remains active; reconcile before retrying.');
      return EXIT_CODES.MUTATION_RECONCILE_REQUIRED;
    }
    const currentClaim = after?.token ? after.identity : 'none';
    print(deps.stdout, `Handoff comment recorded on #${n}; old claim token released. Current claim: ${currentClaim}; next claimant confirmation remains separate.`);
    return EXIT_CODES.OK;
  }
  print(deps.stdout, `Logged on #${n}: ${posted.result.stdout.trim()}`);
  return EXIT_CODES.OK;
}

// `state <N> "<value>"`: whoever read an open issue nobody holds records its next state, in the same exact form a
// handoff uses, without taking a claim. The comment carries no claim token or identity, so it cannot start, move
// or release a claim. On a held issue it changes nothing: the holder records the state with its handoff.
function cmdState(args, flags, deps) {
  const n = parseIssueNumber(args[0]);
  if (n === null) {
    printUsage(deps, `'${args[0] ?? ''}' is not a valid issue number`, 'state needs a specific issue',
      'run `issue.mjs state <number> "<value>"`');
    return EXIT_CODES.USAGE_ERROR;
  }
  const state = args[1] === undefined ? null : parseNextState(args[1]);
  if (!state) {
    printUsage(deps, args[1] === undefined ? 'no next state was given' : `${JSON.stringify(String(args[1]).slice(0, 60))} is not a valid next state`,
      'the helper records only an exact value and reads no prose', `run \`issue.mjs state ${n} "<value>"\` with one of: ${NEXT_STATE_FORMS}`);
    return EXIT_CODES.USAGE_ERROR;
  }
  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;

  const issueArgs = ['api', `repos/${repo}/issues/${n}`];
  const issueResult = execGh(deps, issueArgs);
  if (!issueResult) return EXIT_CODES.GH_FAILURE;
  const issue = readIssueFor(repo, n, issueResult, 'state issue');
  if (!issue.ok) {
    print(deps.stderr, msg('state issue lookup returned incomplete data', issue.reason, 'repair the GitHub response and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  if (issue.value.state !== 'open') {
    printUsage(deps, `#${n} is closed`, 'a closed issue waits for nothing', 'record a next state only on an open issue');
    return EXIT_CODES.USAGE_ERROR;
  }
  // GitHub has no conditional comment, so the claim check is made twice: on first read, and again right
  // before the post, which leaves only the gap between that last read and the write itself.
  const readComments = () => {
    const result = execGh(deps, ['api', `repos/${repo}/issues/${n}/comments`, '--paginate']);
    if (!result) return { code: EXIT_CODES.GH_FAILURE };
    const parsed = readPaginated(result, 'state comments', isIssueComment);
    if (!parsed.ok) {
      print(deps.stderr, msg('state comments returned incomplete data', parsed.reason, 'repair the GitHub response and retry'));
      return { code: EXIT_CODES.INCOMPLETE };
    }
    return { comments: parsed.value };
  };
  const refuseIfHeld = (comments) => {
    const active = activeClaimStatus(comments);
    if (!active) return null;
    print(deps.stderr, msg(`#${n} is claimed by ${active.identity}, so nothing was recorded`,
      'the holder records the next state; a claim is never taken or moved by this command',
      `ask the holder to run \`${shJoin(['log', n, 'handoff', 'stopped; next: ...; uncommitted: ...', '--state', '<value>'])}\``));
    return EXIT_CODES.CLAIM_LOST;
  };
  const first = readComments();
  if (!first.comments) return first.code;
  const heldCode = refuseIfHeld(first.comments);
  if (heldCode !== null) return heldCode;
  const latest = first.comments.at(-1);
  if (latest && readNextState(latest.body || '') === state) {
    print(deps.stdout, `#${n} already records next state "${state}" as its latest comment; nothing posted.`);
    return EXIT_CODES.OK;
  }
  const commentArgs = ['issue', 'comment', String(n), '--repo', repo, '--body',
    `Log · state: recorded by a reader; no claim held\n${nextStateLine(state)}`];
  if (flags['dry-run']) {
    printDryRun(deps, [commentArgs]);
    return EXIT_CODES.OK;
  }
  const recheck = readComments();
  if (!recheck.comments) return recheck.code;
  const lateHeldCode = refuseIfHeld(recheck.comments);
  if (lateHeldCode !== null) return lateHeldCode;
  const posted = execMutation(deps, commentArgs);
  if (!posted.ok) return posted.code;
  const after = readComments();
  if (!after.comments) {
    print(deps.stdout, `Next state "${state}" was posted on #${n}, but the check for a claim that landed meanwhile could not be completed; re-read the issue before relying on it.`);
    return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
  }
  const claimedMeanwhile = activeClaimStatus(after.comments);
  if (claimedMeanwhile) {
    print(deps.stdout, `Recorded next state "${state}" on #${n}, but ${claimedMeanwhile.identity} claimed the issue at the same moment; the comment does not change that claim. The holder records its own state with its handoff.`);
    return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
  }
  print(deps.stdout, `Recorded next state "${state}" on #${n}: ${posted.result.stdout.trim()}`);
  return EXIT_CODES.OK;
}

function validateDeferredIssue(repo, parentNumber, deferredNumber, missingACs, hasSuccessSection, parentSuccessText, requiredACs, deps) {
  const issueArgs = ['api', `repos/${repo}/issues/${deferredNumber}`];
  const issueResult = deps.gh(issueArgs);
  if (!processSucceeded(issueResult)) {
    reportGhFailure(deps, issueArgs, issueResult);
    return { status: 'gh-failure' };
  }

  const parsedIssue = readIssueFor(repo, deferredNumber, issueResult, 'deferred Verify issue');
  if (!parsedIssue.ok) {
    print(deps.stderr, msg('deferred Verify lookup returned incomplete data', parsedIssue.reason, 'repair the GitHub response and retry'));
    return { status: 'incomplete' };
  }
  const issue = parsedIssue.value;
  const problems = [];
  if (!issue || issue.state !== 'open') problems.push('the Verify issue is not open');
  if (!issue || !/^Verify:\s+/i.test(issue.title || '')) problems.push('the issue title does not start with "Verify:"');
  if (!deferredParentMatches(issue, repo, parentNumber, deps)) problems.push(`the Verify issue is not an actual child of #${parentNumber} in ${repo}`);
  const body = issue?.body || '';
  const sections = parseSections(body);
  for (const heading of ['What to confirm', 'Check when', 'How to check']) {
    if (isEmptyOrPlaceholder(sections[heading])) problems.push(`'${heading}' is missing or still a placeholder`);
  }
  const whatToConfirm = deferredTargetText(sections['What to confirm']);
  const referencedACs = [...whatToConfirm.matchAll(/\bAC(\d+)\b/gi)].map((match) => match[1]);
  if (referencedACs.some((ac) => !requiredACs.includes(ac)) || hasUnsupportedResultModality(whatToConfirm)) {
    problems.push("'What to confirm' names an unknown or conditional acceptance target");
  }
  if (missingACs.length && !missingACs.every((ac) => new RegExp(`\\bAC${ac}\\b`, 'i').test(whatToConfirm))) {
    problems.push(`'What to confirm' does not identify every missing criterion (expected ${missingACs.map((ac) => `AC${ac}`).join(', ')})`);
  }
  if (!missingACs.length && hasSuccessSection) {
    const whatToConfirm = deferredTargetText(sections['What to confirm']);
    if (!hasConcreteDeferredTarget(whatToConfirm, parentNumber, parentSuccessText)) {
      problems.push("'What to confirm' does not identify the concrete deferred success target");
    }
  }
  if (!/\bpass(?:ed)?\b/i.test(sections['How to check'] || '')
    || !/\bfail(?:ed|s)?\b/i.test(sections['How to check'] || '')
    || !/\binconclusive\b/i.test(sections['How to check'] || '')) {
    problems.push("'How to check' must define pass, fail and inconclusive outcomes");
  }
  if (!hasConcreteCheckInstruction(sections['How to check'] || '')) {
    problems.push("'How to check' must name a concrete action and target");
  }
  const parentRef = new RegExp(`(?:#${parentNumber}(?:\\D|$)|/issues/${parentNumber}(?:\\D|$))`);
  if (!parentRef.test(body)) problems.push(`the body does not link back to #${parentNumber}`);

  if (problems.length) {
    print(deps.stdout, msg(
      `deferred Verify #${deferredNumber} is not ready`,
      problems.join('; '),
      `complete the Verify issue before closing #${parentNumber}`
    ));
    return { status: 'incomplete' };
  }
  return { status: 'ok', issue };
}

function cmdClose(args, flags, deps) {
  const n = parseIssueNumber(args[0]);
  if (n === null) {
    printUsage(deps, `'${args[0] ?? ''}' is not a valid issue number`, 'close needs a specific issue',
      'run `issue.mjs close <number> --done "<text>"` (or --not-planned --why, or --duplicate-of)');
    return EXIT_CODES.USAGE_ERROR;
  }
  if (flags['duplicate-of'] !== undefined && !isNumeric(flags['duplicate-of'])) {
    printUsage(deps, `--duplicate-of '${flags['duplicate-of']}' is not a valid issue number`,
      'a duplicate link needs a numeric issue number', 'pass --duplicate-of <N>');
    return EXIT_CODES.USAGE_ERROR;
  }
  if (flags['deferred-to'] !== undefined && !isNumeric(flags['deferred-to'])) {
    printUsage(deps, `--deferred-to '${flags['deferred-to']}' is not a valid issue number`,
      'a deferred check needs a numeric Verify issue number', 'pass --deferred-to <N>');
    return EXIT_CODES.USAGE_ERROR;
  }
  if (flags.why !== undefined && !flags['not-planned']) {
    printUsage(deps, '--why was given without --not-planned', '--why only makes sense when closing as not planned',
      'add --not-planned, or drop --why');
    return EXIT_CODES.USAGE_ERROR;
  }
  if (flags['deferred-to'] !== undefined && flags.done === undefined) {
    printUsage(deps, '--deferred-to was given without --done', 'a deferred verification only applies to a completed implementation',
      'add --done "..." or remove --deferred-to');
    return EXIT_CODES.USAGE_ERROR;
  }

  const modeFlags = ['done', 'not-planned', 'duplicate-of'].filter((k) => flags[k] !== undefined);
  if (modeFlags.length !== 1) {
    printUsage(deps,
      modeFlags.length === 0 ? 'no close reason was given' : `more than one close reason was given (${modeFlags.join(', ')})`,
      'an issue can only be closed one way at a time',
      'pass exactly one of: --done "<text>", --not-planned --why "<text>", or --duplicate-of <N>');
    return EXIT_CODES.USAGE_ERROR;
  }
  if (flags['text-file'] !== undefined) {
    if (flags.done !== undefined) {
      const read = readTextFlag(flags['text-file'], deps, 'done');
      if (read === null) return EXIT_CODES.USAGE_ERROR;
      flags.done = read;
    } else if (flags.why !== undefined) {
      const read = readTextFlag(flags['text-file'], deps, 'why');
      if (read === null) return EXIT_CODES.USAGE_ERROR;
      flags.why = read;
    }
  }
  if (flags.done !== undefined) {
    flags.done = resolveTextInput(flags.done, undefined, deps, 'done');
  }
  if (flags.why !== undefined) {
    flags.why = resolveTextInput(flags.why, undefined, deps, 'why');
  }
  if (flags.success !== undefined) {
    flags.success = resolveTextInput(flags.success, undefined, deps, 'success');
  }
  if (flags['not-planned'] && !flags.why) {
    printUsage(deps, '--not-planned was given without --why', 'closing as not planned needs a reason for the record',
      'add --why "<original purpose and why it no longer applies>"');
    return EXIT_CODES.USAGE_ERROR;
  }

  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;
  const settings = loadSettingsForRepo(flags, repo, deps);
  if (settings.invalid) return EXIT_CODES.INCOMPLETE;
  const issueArgs = ['api', `repos/${repo}/issues/${n}`];
  const issueResult = deps.gh(issueArgs);
  if (!processSucceeded(issueResult)) {
    reportGhFailure(deps, issueArgs, issueResult);
    return EXIT_CODES.GH_FAILURE;
  }
  const parsedIssue = readIssueFor(repo, n, issueResult, 'issue');
  if (!parsedIssue.ok) {
    print(deps.stderr, msg('issue lookup returned incomplete data', parsedIssue.reason, 'repair the GitHub response and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  const issue = { ...parsedIssue.value, number: n };
  const closureKey = deterministicClosureKey(repo, n, flags);
  if (!canonicalTimelineUrl(issue, repo)) {
    print(deps.stderr, msg('issue timeline identity is invalid', 'reopen history cannot be checked safely', 'repair the GitHub issue identity and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  if (issue.state !== 'open') {
    const commentsArgs = ['api', 'repos/' + repo + '/issues/' + n + '/comments', '--paginate'];
    const commentsResult = deps.gh(commentsArgs);
    if (!processSucceeded(commentsResult)) {
      reportGhFailure(deps, commentsArgs, commentsResult);
      return EXIT_CODES.GH_FAILURE;
    }
    const parsedComments = readPaginated(commentsResult, 'closure reconciliation comments', isIssueComment);
    if (!parsedComments.ok) {
      print(deps.stderr, msg('closure reconciliation returned incomplete data', parsedComments.reason, 'repair the GitHub response and retry'));
      return EXIT_CODES.INCOMPLETE;
    }
    const reopen = latestReopenTime(issue, deps, deps.gh, repo);
    if (!reopen.ok) return EXIT_CODES.INCOMPLETE;
    const currentEpochComments = evidenceAfterEpoch(parsedComments.value, reopen.time, Date.parse(issue.closed_at));
    const latestClosure = latestClosureForFlags(currentEpochComments, flags);
    if (latestClosure && closureCommentMatches(latestClosure, flags, closureKey, repo, n)) {
      let missingACs = [];
      if (flags.done !== undefined) {
        const { numbers: requiredACs, malformed: malformedACs } = parseAcceptanceCriteria(issue.body || '');
        const sections = parseSections(issue.body || '');
        if (expectsAcceptanceCriteria(issue.title, (issue.labels || []).map(labelName), sections) && !requiredACs.size && !malformedACs.length) {
          print(deps.stdout, msg('the issue has no parseable acceptance criteria',
            'an existing closure marker cannot replace its acceptance contract',
            'restore the acceptance criteria before reconciling closure'));
          return EXIT_CODES.INCOMPLETE;
        }
        if (malformedACs.length) {
          print(deps.stdout, msg('the issue has malformed acceptance criteria', malformedACs.join('; '), 'repair the acceptance criteria before reconciling closure'));
          return EXIT_CODES.INCOMPLETE;
        }
        const decisions = resolveAcceptanceDecisions(issue.body || '', repo, n, requiredACs, parsedComments.value, deps);
        if (!decisions.ok) {
          print(deps.stdout, msg('the acceptance decision record is incomplete', decisions.reason,
            'under `Acceptance decisions`, use `- ACn: changed — <decision>` or `- ACn: dropped — <decision>`, then point `Answer:` at the owner decision'));
          return EXIT_CODES.INCOMPLETE;
        }
        const { verifiedACs } = extractVerifiedEvidence(currentEpochComments);
        missingACs = [...requiredACs].filter((ac) => !verifiedACs.has(ac) && !decisions.decisions.has(ac));
        if (missingACs.length && flags['deferred-to'] === undefined) {
          print(deps.stdout, msg(`AC${missingACs[0]} has no verified evidence linked`,
            `the existing closure does not dispose of every open criterion (${missingACs.map((ac) => 'AC' + ac).join(', ')})`,
            'collect current-epoch evidence or transfer each remaining criterion to a valid Verify issue'));
          return EXIT_CODES.INCOMPLETE;
        }
      }
      if (flags['deferred-to'] !== undefined) {
        const deferredResult = deps.gh(['api', `repos/${repo}/issues/${flags['deferred-to']}`]);
        if (!processSucceeded(deferredResult)) {
          reportGhFailure(deps, ['api', `repos/${repo}/issues/${flags['deferred-to']}`], deferredResult);
          return EXIT_CODES.GH_FAILURE;
        }
        const deferredParsed = readIssueFor(repo, Number(flags['deferred-to']), deferredResult, 'deferred Verify issue');
        if (!deferredParsed.ok || !isValidDeferredClosureTarget(deferredParsed.value, repo, n, issue, missingACs, deps)) {
          print(deps.stdout, msg(
            `deferred Verify #${flags['deferred-to']} is not a valid transfer target`,
            'an exact closure marker cannot substitute for a canonical, linked Verify issue',
            'repair the Verify issue or reopen the parent before retrying'
          ));
          return EXIT_CODES.INCOMPLETE;
        }
      }
      print(deps.stdout, 'Reconciled closure for #' + n + '.');
      return mutationAuditResult(deps, repo, settings);
    }
    print(deps.stdout, msg('issue is not open', `refusing to append closure evidence to state '${issue.state}'`, 'inspect the existing closure or reopen the issue intentionally before retrying'));
    return EXIT_CODES.INCOMPLETE;
  }
  if (flags['duplicate-of'] !== undefined && !flags['dry-run']) {
    const duplicateNumber = Number(flags['duplicate-of']);
    if (duplicateNumber === n) {
      print(deps.stdout, msg(
        'an issue cannot be closed as a duplicate of itself',
        'the duplicate target must be a different issue in this repository',
        'pass the existing issue that supersedes this one'
      ));
      return EXIT_CODES.INCOMPLETE;
    }
    const duplicateArgs = ['api', `repos/${repo}/issues/${duplicateNumber}`];
    const duplicateResult = deps.gh(duplicateArgs);
    if (!processSucceeded(duplicateResult)) {
      reportGhFailure(deps, duplicateArgs, duplicateResult);
      return EXIT_CODES.GH_FAILURE;
    }
    const parsedDuplicate = readIssueFor(repo, duplicateNumber, duplicateResult, `duplicate target #${duplicateNumber}`);
    if (!parsedDuplicate.ok) {
      print(deps.stdout, msg(
        `duplicate target #${duplicateNumber} is not a valid issue in ${repo}`,
        parsedDuplicate.reason,
        'repair the target issue number and retry before any closure comment is written'
      ));
      return EXIT_CODES.INCOMPLETE;
    }
  }
  const writeCommands = [];

  if (flags.done !== undefined) {
    const sections = parseSections(issue.body || '');
    const isVerifyIssue = /^Verify:\s+/i.test(issue.title || '');
    const isEpicIssue = hasLabel(issue, 'type:epic');
    const hasSuccessSection = sections['Success criteria'] !== undefined;
    if (/^Decide:\s+/i.test(issue.title || '')) {
      const answer = (issue.body || '').match(/^Answer:\s*(.+)$/im)?.[1] || '';
      if (!answer || isEmptyOrPlaceholder(answer) || !hasDurablePointer(answer)) {
        print(deps.stdout, msg('Decide issue has no recorded answer', 'a decision without an owner answer is not complete', 'write `Answer: <durable owner comment or decision-record link>` before closing'));
        return EXIT_CODES.INCOMPLETE;
      }
    }
    if (/^Investigate:\s+/i.test(issue.title || '')) {
      const missingInvestigationSections = ['Findings', 'Recommendation', 'Follow-ups']
        .filter((heading) => isEmptyOrPlaceholder(sections[heading]));
      if (missingInvestigationSections.length) {
        print(deps.stdout, msg('Investigate issue has incomplete findings', `required sections are missing or placeholders: ${missingInvestigationSections.join(', ')}`, 'record findings, recommendation and follow-ups before closing'));
        return EXIT_CODES.INCOMPLETE;
      }
    }
    if (isEpicIssue && isEmptyOrPlaceholder(sections['Success criteria'])) {
      print(deps.stdout, msg(
        'the epic has no concrete Success criteria section',
        'an epic cannot close without a measurable outcome contract',
        'add a non-empty Success criteria section or close with --not-planned / --duplicate-of'
      ));
      return EXIT_CODES.INCOMPLETE;
    }
    const { numbers: requiredACs, malformed: malformedACs } = parseAcceptanceCriteria(issue.body || '');
    const expectsCriteria = expectsAcceptanceCriteria(issue.title, (issue.labels || []).map(labelName), sections);

    if (malformedACs.length) {
      print(deps.stdout, msg(
        'the issue has malformed acceptance criteria',
        'every acceptance criterion must be a non-empty numbered `- [ ] ACn:` checkbox with no duplicates',
        'repair the Acceptance criteria section before closing, or close with --not-planned / --duplicate-of'
      ));
      return EXIT_CODES.INCOMPLETE;
    }
    if (expectsCriteria && !requiredACs.size) {
      print(deps.stdout, msg(
        'the issue has no parseable acceptance criteria',
        'closing with zero criteria would make the evidence gate vacuously pass',
        'add numbered `- [ ] ACn:` criteria, or close with --not-planned / --duplicate-of'
      ));
      return EXIT_CODES.INCOMPLETE;
    }
    const openItems = uncheckedTaskItems(issue.body || '');
    if (openItems.length) {
      print(deps.stdout, msg(
        `the issue body has ${uncheckedTaskItemsSummary(openItems)}`,
        'closing as done would leave listed work open with no record of what happened to it',
        'tick each item that is done (`- [x]`), move remaining work to a sub-issue and tick the line with its link, or tick a dropped item as `- [x] ~~item~~ dropped — <why>`; or close with --not-planned --why'
      ));
      return EXIT_CODES.INCOMPLETE;
    }

    const commentsArgs = ['api', `repos/${repo}/issues/${n}/comments`, '--paginate'];
    const commentsResult = deps.gh(commentsArgs);
    if (!processSucceeded(commentsResult)) {
      reportGhFailure(deps, commentsArgs, commentsResult);
      return EXIT_CODES.GH_FAILURE;
    }
    const parsedComments = readPaginated(commentsResult, 'close comments', isCloseComment);
    if (!parsedComments.ok) {
      print(deps.stderr, msg('close comments returned incomplete data', parsedComments.reason, 'repair the GitHub response and retry'));
      return EXIT_CODES.INCOMPLETE;
    }
    if (/^Decide:\s+/i.test(issue.title || '')) {
      const answer = (issue.body || '').match(/^Answer:\s*(.+)$/im)?.[1] || '';
      const answerPointer = validateDecisionAnswerPointer(repo, n, answer, parsedComments.value, deps);
      if (!answerPointer.ok) {
        print(deps.stdout, msg('Decide issue answer pointer is not resolvable', answerPointer.reason, 'repair the Answer line before closing'));
        return EXIT_CODES.INCOMPLETE;
      }
    }
    const reopen = latestReopenTime(issue, deps, deps.gh, repo);
    if (!reopen.ok) return EXIT_CODES.INCOMPLETE;
    const evidenceComments = evidenceAfterEpoch(parsedComments.value, reopen.time);
    const { verifiedACs, verifiedComments, verifiedLines, wordingWarnings } = extractVerifiedEvidence(evidenceComments);
    for (const line of verifiedLines) {
      if (!validatePullRequestPointers(repo, n, line, deps)) return EXIT_CODES.INCOMPLETE;
    }
    for (const warning of wordingWarnings) {
      print(deps.stdout, `Warning: evidence wording reads as unfinished — accepted on its pass marker and link (${positiveEvidenceProblem(warning)}), reword it if it is wrong: ${warning}`);
    }

    const acceptanceDecisions = resolveAcceptanceDecisions(issue.body || '', repo, n, requiredACs, parsedComments.value, deps);
    if (!acceptanceDecisions.ok) {
      print(deps.stdout, msg('the acceptance decision record is incomplete', acceptanceDecisions.reason,
        'under `Acceptance decisions`, use `- ACn: changed — <decision>` or `- ACn: dropped — <decision>`, then point `Answer:` at the owner decision'));
      return EXIT_CODES.INCOMPLETE;
    }
    const missingACs = [...requiredACs].filter((ac) => !verifiedACs.has(ac) && !acceptanceDecisions.decisions.has(ac));
    if (flags['deferred-to'] !== undefined) {
      if (!missingACs.length && !hasSuccessSection) {
        print(deps.stdout, msg(
          'the issue has no unresolved acceptance criteria or success criteria to defer',
          'a Verify issue cannot supply a closing contract after the parent is otherwise complete',
          'add a concrete Success criteria section or remove --deferred-to'
        ));
        return EXIT_CODES.INCOMPLETE;
      }
      const deferred = validateDeferredIssue(repo, n, flags['deferred-to'], missingACs, hasSuccessSection, sections['Success criteria'] || '', [...requiredACs], deps);
      if (deferred.status === 'gh-failure') return EXIT_CODES.GH_FAILURE;
      if (deferred.status === 'incomplete') return EXIT_CODES.INCOMPLETE;
    } else {
      for (const ac of missingACs) {
        print(deps.stdout, msg(`AC${ac} has no verified evidence linked`,
          'closing without proof makes the record unreliable', verifyHint(n, ac)));
      }
      if (missingACs.length) return EXIT_CODES.INCOMPLETE;
    }

    if (!flags.success && flags['deferred-to'] === undefined && hasSuccessSection) {
      print(deps.stdout, msg('Success criteria not addressed',
        'the issue defines success criteria but nothing here confirms them',
        'add --success "..." or --deferred-to <Verify issue>'));
      return EXIT_CODES.INCOMPLETE;
    }
    if (flags.success && !hasExternalDurablePointer(flags.success, n, repo)) {
      print(deps.stdout, msg('Success check has no durable evidence pointer',
        'a free-text assertion cannot be checked later',
        'include the check URL or linked issue in --success, or defer it to a Verify issue'));
      return EXIT_CODES.INCOMPLETE;
    }
    if (flags.success && !hasEvidenceContext(flags.success)) {
      print(deps.stdout, msg('Success check has no observation context',
        evidenceContextProblem(flags.success),
        'describe the check and result, then include its URL or linked issue in --success'));
      return EXIT_CODES.INCOMPLETE;
    }
    if (flags.success && !hasPositiveSuccessResult(flags.success)) {
      print(deps.stdout, msg(
        'Success check is not a positive result',
        positiveSuccessProblem(flags.success),
        'record a passing or positively observed result, or defer the criterion to a Verify issue'
      ));
      return EXIT_CODES.INCOMPLETE;
    }
    if (flags.success && !validateIssuePointers(repo, n, flags.success, deps).ok) {
      print(deps.stdout, msg('Success check issue pointer is not resolvable', 'a referenced issue must exist and cannot be the issue being closed', 'repair the success evidence pointer or defer the criterion to Verify'));
      return EXIT_CODES.INCOMPLETE;
    }
    if (!validatePullRequestPointers(repo, n, `${flags.done}\n${flags.success || ''}`, deps, isVerifyIssue ? verifyParentNumber(issue, repo) : null)) return EXIT_CODES.INCOMPLETE;
    const terminalResult = /^\s*(pass|fail|inconclusive)\s*[:\-–—]/i.test(flags.done);
    if (isVerifyIssue && !terminalResult) {
      print(deps.stdout, msg(
        'Verify closure has no terminal result',
        'a deferred check must record pass, fail or inconclusive',
        'start --done with `pass:`, `fail:` or `inconclusive:` and link its evidence'
      ));
      return EXIT_CODES.INCOMPLETE;
    }
    if (isVerifyIssue && !hasDurablePointer(flags.done)) {
      print(deps.stdout, msg(
        'Verify closure has no durable evidence pointer',
        'a free-text check result cannot be audited later',
        'include the check URL or linked issue in --done'
      ));
      return EXIT_CODES.INCOMPLETE;
    }
    if (isVerifyIssue && /^\s*pass\s*[:\-–—]/i.test(flags.done)
      && !hasPositiveSuccessResult(flags.done.replace(/^\s*pass\s*[:\-–—]\s*/i, ''))) {
      print(deps.stdout, msg(
        'Verify closure pass result is not positive',
        'a pass label cannot turn a pending, missing or negative observation into evidence',
        'record what was positively checked, or use fail/inconclusive with the actual result'
      ));
      return EXIT_CODES.INCOMPLETE;
    }
    if (isVerifyIssue) {
      const donePointer = validateIssuePointers(repo, n, flags.done, deps);
      if (!donePointer.ok) {
        print(deps.stdout, msg(
          'Verify closure evidence issue pointer is not resolvable',
          'a referenced issue must exist, belong to this repository and cannot be the issue being closed',
          'repair the evidence pointer or use a durable check URL'
        ));
        return EXIT_CODES.INCOMPLETE;
      }
    }

    if (flags['deferred-to'] !== undefined && missingACs.length) {
      print(deps.stdout, msg(
        `AC evidence is deferred to Verify #${flags['deferred-to']}`,
        'the parent has not yet collected direct proof for every acceptance criterion',
        `make the Verify issue prove the missing criteria and close it according to its result`
      ));
    }

    const evidenceUrls = verifiedComments.map((c) => c.html_url);
    const evidenceLine = evidenceUrls.length ? evidenceUrls.join(', ') : 'none recorded';
    let closingBody = `Done: ${flags.done}\nEvidence: ${evidenceLine}\nClosure key: ${closureKey}`;
    for (const [ac, decision] of acceptanceDecisions.decisions) {
      closingBody += `\nDisposition: AC${ac} ${decision.disposition} — ${decision.decision}; Answer: ${acceptanceDecisions.answer}`;
    }
    if (flags.success) closingBody += `\nSuccess check: ${flags.success}`;
    if (flags['deferred-to'] !== undefined) closingBody += `\nVerification deferred to #${flags['deferred-to']}`;
    const latestClosure = latestClosureForFlags(evidenceComments, flags);
    const existingClosure = latestClosure && closureCommentMatches(latestClosure, flags, closureKey, repo, n);
    if (!existingClosure) writeCommands.push(['issue', 'comment', String(n), '--repo', repo, '--body', closingBody]);
    writeCommands.push(['issue', 'close', String(n), '--repo', repo, '--reason', 'completed']);
  } else if (flags['not-planned']) {
    const commentsArgs = ['api', `repos/${repo}/issues/${n}/comments`, '--paginate'];
    const commentsResult = deps.gh(commentsArgs);
    if (!processSucceeded(commentsResult)) {
      reportGhFailure(deps, commentsArgs, commentsResult);
      return EXIT_CODES.GH_FAILURE;
    }
    const parsedComments = readPaginated(commentsResult, 'close comments', isIssueComment);
    if (!parsedComments.ok) {
      print(deps.stderr, msg('close comments returned incomplete data', parsedComments.reason, 'repair the GitHub response and retry'));
      return EXIT_CODES.INCOMPLETE;
    }
    const closingBody = `Closed as not planned: ${flags.why}\nClosure key: ${closureKey}`;
    const reopen = latestReopenTime(issue, deps, deps.gh, repo);
    if (!reopen.ok) return EXIT_CODES.INCOMPLETE;
    const currentEpochComments = evidenceAfterEpoch(parsedComments.value, reopen.time);
    const latestClosure = latestClosureForFlags(currentEpochComments, flags);
    const existingClosure = latestClosure && closureCommentMatches(latestClosure, flags, closureKey, repo, n);
    if (!existingClosure) writeCommands.push(['issue', 'comment', String(n), '--repo', repo, '--body', closingBody]);
    writeCommands.push(['issue', 'close', String(n), '--repo', repo, '--reason', 'not planned']);
  } else {
    const commentsArgs = ['api', 'repos/' + repo + '/issues/' + n + '/comments', '--paginate'];
    const commentsResult = deps.gh(commentsArgs);
    if (!processSucceeded(commentsResult)) {
      reportGhFailure(deps, commentsArgs, commentsResult);
      return EXIT_CODES.GH_FAILURE;
    }
    const parsedComments = readPaginated(commentsResult, 'duplicate closure comments', isIssueComment);
    if (!parsedComments.ok) {
      print(deps.stderr, msg('duplicate closure comments returned incomplete data', parsedComments.reason, 'repair the GitHub response and retry'));
      return EXIT_CODES.INCOMPLETE;
    }
    const closingBody = 'Closed as duplicate of #' + flags['duplicate-of'] + '\nClosure key: ' + closureKey;
    const reopen = latestReopenTime(issue, deps, deps.gh, repo);
    if (!reopen.ok) return EXIT_CODES.INCOMPLETE;
    const currentEpochComments = evidenceAfterEpoch(parsedComments.value, reopen.time);
    const latestClosure = latestClosureForFlags(currentEpochComments, flags);
    const existingClosure = latestClosure && closureCommentMatches(latestClosure, flags, closureKey, repo, n);
    if (!existingClosure) writeCommands.push(['issue', 'comment', String(n), '--repo', repo, '--body', closingBody]);
    writeCommands.push(['issue', 'close', String(n), '--repo', repo, '--duplicate-of', flags['duplicate-of']]);
  }

  if (flags['dry-run']) {
    printDryRun(deps, writeCommands);
    return printBacklogLine(deps, repo, settings) ? EXIT_CODES.OK : EXIT_CODES.INCOMPLETE;
  }

  for (let index = 0; index < writeCommands.length; index++) {
    const cmdArgs = writeCommands[index];
    const outcome = execMutation(deps, cmdArgs);
    if (!outcome.ok) {
      if (index > 0) {
        print(deps.stdout, `Closure for #${n} is partially applied; do not retry. Re-read the issue and reconcile the existing closure comment before continuing.`);
        return EXIT_CODES.MUTATION_RECONCILE_REQUIRED;
      }
      return outcome.code;
    }
  }
  print(deps.stdout, `Closed #${n}.`);
  return mutationAuditResult(deps, repo, settings);
}

// Records an owner answer on its Decide issue in one step, wherever the owner gave it: posts the
// owner's exact words (unless --source already points at the owner's own comment), points the
// Answer line at that comment, removes needs:owner, then closes through the normal close checks.
function cmdAnswer(args, flags, deps) {
  const n = parseIssueNumber(args[0]);
  const usageFix = 'run `issue.mjs answer <number> --said "<owner\'s exact words>" --read-as "<what it decides>" [--from "<where it was said>"] [--source <owner comment URL>]`';
  if (n === null) {
    printUsage(deps, `'${args[0] ?? ''}' is not a valid issue number`, 'answer needs a specific Decide issue', usageFix);
    return EXIT_CODES.USAGE_ERROR;
  }
  const readAs = (flags['read-as'] || '').trim();
  const said = (resolveTextInput(flags.said, flags['text-file'], deps, 'said') || '').trim();
  if (!readAs || (!said && !flags.source)) {
    printUsage(deps, 'the answer needs --read-as and either --said or --source',
      "the record must keep the owner's own words and how they were read", usageFix);
    return EXIT_CODES.USAGE_ERROR;
  }
  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;
  const issueArgs = ['api', `repos/${repo}/issues/${n}`];
  const issueResult = execGh(deps, issueArgs);
  if (!issueResult) return EXIT_CODES.GH_FAILURE;
  const parsedIssue = readIssueFor(repo, n, issueResult, 'issue');
  if (!parsedIssue.ok) {
    print(deps.stderr, msg('issue lookup returned incomplete data', parsedIssue.reason, 'repair the GitHub response and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  const issue = parsedIssue.value;
  if (!/^Decide:\s+/i.test(issue.title || '') || issue.state !== 'open') {
    print(deps.stdout, msg(`#${n} is not an open Decide issue`, 'answer only records owner decisions on open Decide issues',
      'file the question with `issue.mjs new decide`, or reopen the issue if the owner changed an earlier answer'));
    return EXIT_CODES.INCOMPLETE;
  }
  if (flags.source !== undefined) {
    const link = decisionCommentLinks(flags.source, repo, n);
    if (link.length !== 1 || !link[0].canonical) {
      printUsage(deps, '--source is not a comment link on this issue', 'the Answer line must point at the owner\'s own comment here',
        `pass the https://github.com/${repo}/issues/${n}#issuecomment-<id> link, or use --said`);
      return EXIT_CODES.USAGE_ERROR;
    }
  }
  const from = (flags.from || 'chat').trim();
  const quoted = said.split('\n').map((line) => `> ${line}`).join('\n');
  const commentBody = `Owner answer, said in ${from} and recorded here verbatim:\n\n${quoted}\n\nRead as: ${readAs}`;
  const commentArgs = ['issue', 'comment', String(n), '--repo', repo, '--body', commentBody];
  const today = deps.now().toISOString().slice(0, 10);
  const composeBody = (url) => {
    const line = `Answer: ${url} — ${readAs} (recorded ${today})`;
    const body = issue.body || '';
    return /^Answer:.*$/im.test(body) ? body.replace(/^Answer:.*$/im, () => line) : `${body.trimEnd()}\n\n${line}\n`;
  };
  const bodyPath = join(deps.tmpdir(), `track-work-answer-${n}-${randomUUID()}.md`);
  const editArgs = ['issue', 'edit', String(n), '--repo', repo, '--body-file', bodyPath, '--remove-label', 'needs:owner'];
  if (flags['dry-run']) {
    printDryRun(deps, [...(flags.source ? [] : [commentArgs]), editArgs]);
    print(deps.stdout, `Then: issue.mjs close ${n} --done "Owner answered: ${readAs}"`);
    return EXIT_CODES.OK;
  }
  let answerUrl = flags.source;
  if (!answerUrl) {
    const posted = execMutation(deps, commentArgs);
    if (!posted.ok) return posted.code;
    answerUrl = (posted.result.stdout || '').trim().split('\n').pop();
    if (decisionCommentLinks(answerUrl, repo, n).length !== 1) {
      print(deps.stdout, `The answer comment on #${n} was posted but its link was not returned; do not retry. Copy its link into the Answer line, then run close.`);
      return EXIT_CODES.MUTATION_RECONCILE_REQUIRED;
    }
  }
  deps.fs.writeFileSync(bodyPath, composeBody(answerUrl), { mode: 0o600 });
  const edited = execMutation(deps, editArgs);
  try { deps.fs.unlinkSync(bodyPath); } catch { /* best effort cleanup */ }
  if (!edited.ok) {
    if (!flags.source) print(deps.stdout, `The answer is posted at ${answerUrl} but the Answer line was not saved; do not retry. Edit the Answer line by hand, then run close.`);
    return flags.source ? edited.code : EXIT_CODES.MUTATION_RECONCILE_REQUIRED;
  }
  return cmdClose([String(n)], { repo, done: `Owner answered: ${readAs} ${answerUrl}` }, deps);
}

function cmdLink(args, flags, deps) {
  const n = parseIssueNumber(args[0]);
  if (n === null) {
    printUsage(deps, `'${args[0] ?? ''}' is not a valid issue number`, 'link needs a specific issue',
      'run `issue.mjs link <number> --parent M` or `--blocked-by M,K`');
    return EXIT_CODES.USAGE_ERROR;
  }
  if (flags.parent === undefined && flags['blocked-by'] === undefined) {
    printUsage(deps, 'no relation was given', 'link needs at least one of --parent or --blocked-by',
      'pass --parent <N> and/or --blocked-by <N,M>');
    return EXIT_CODES.USAGE_ERROR;
  }
  if (flags.parent !== undefined && !isNumeric(flags.parent)) {
    printUsage(deps, `--parent '${flags.parent}' is not a valid issue number`, 'a parent link needs a numeric issue number',
      'pass --parent <N>');
    return EXIT_CODES.USAGE_ERROR;
  }
  if (flags['blocked-by'] !== undefined && !isNumericList(flags['blocked-by'])) {
    printUsage(deps, `--blocked-by '${flags['blocked-by']}' is not a valid issue list`, 'each blocker needs a numeric issue number',
      'pass --blocked-by <N> or --blocked-by <N,M>');
    return EXIT_CODES.USAGE_ERROR;
  }

  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;

  const editArgs = ['issue', 'edit', String(n), '--repo', repo];
  if (flags.parent) editArgs.push('--parent', flags.parent);
  if (flags['blocked-by']) editArgs.push('--add-blocked-by', flags['blocked-by']);

  if (flags['dry-run']) {
    printDryRun(deps, [editArgs]);
    return EXIT_CODES.OK;
  }

  const edited = execMutation(deps, editArgs);
  if (!edited.ok) return edited.code;
  print(deps.stdout, `Linked #${n}.`);
  return EXIT_CODES.OK;
}

function isVerifyOverdue(body, today) {
  const checkWhen = parseSections(body)['Check when'];
  if (!checkWhen) return false;
  const m = checkWhen.match(/\d{4}-\d{2}-\d{2}/);
  return Boolean(m) && m[0] < today;
}

const QUIET_FAILURE_CODES = new Set([
  'capture-failed', 'cleanup-failed', 'identity-mismatch', 'incomplete-results',
  'invalid-comment-response', 'invalid-envelope', 'invalid-settings', 'over-ceiling',
  'process-failed', 'request-failed', 'spawn-failed', 'temp-failed', 'count-mismatch',
]);

function quietProcessFailureCode(result, fallback = 'process-failed') {
  const code = result?.error?.code;
  return QUIET_FAILURE_CODES.has(code) ? code : fallback;
}

function quietSearchFailureCode(result, parsed) {
  if (!processSucceeded(result)) return quietProcessFailureCode(result);
  const reason = String(parsed?.reason || '');
  if (/incomplete/i.test(reason)) return 'incomplete-results';
  if (/totals disagree|search result is truncated/i.test(reason)) return 'count-mismatch';
  if (/1000-result ceiling/i.test(reason)) return 'over-ceiling';
  if (/malformed issue-only item|identity does not match/i.test(reason)) return 'identity-mismatch';
  return 'invalid-envelope';
}

function quietClaimsData({
  eligible = null,
  examined = 0,
  callsUsed = 0,
  complete = false,
  failedSearch = null,
  failedCandidates = [],
  claimedButQuiet = [],
  repairableFindings = [],
} = {}) {
  return {
    auditScope: 'quiet-claims',
    claimedButQuiet,
    coverage: { quietClaims: { eligible, examined, callsUsed, complete } },
    failedSearch,
    failedCandidates,
    repairableFindings,
  };
}

function printQuietClaimsReport(deps, flags, data) {
  if (flags.json) {
    print(deps.stdout, JSON.stringify(data, null, 2));
    return;
  }
  print(deps.stdout, 'Audit scope: quiet-claims only; this is not a full backlog or closure audit.');
  print(deps.stdout, `Claimed but quiet: ${data.claimedButQuiet.length}${data.claimedButQuiet.length
    ? ' — ' + data.claimedButQuiet.map((item) => `#${item.number}(${item.ageDays}d)`).join(' ')
    : ''}`);
  const coverage = data.coverage.quietClaims;
  const eligible = coverage.eligible === null ? 'unknown' : coverage.eligible;
  print(deps.stdout, `Quiet-claims review coverage: ${coverage.examined}/${eligible} examined (${coverage.callsUsed} gh invocations${coverage.complete ? ', complete' : ', incomplete'})`);
  if (data.failedSearch) print(deps.stdout, `Quiet-claim search failure: ${data.failedSearch.code}`);
  for (const failure of data.failedCandidates) print(deps.stdout, `Quiet-claim read failure #${failure.number}: ${failure.code}`);
  for (const finding of data.repairableFindings) print(deps.stdout, `Repair #${finding.number}: ${finding.repair}`);
}

async function resolveQuietClaimsRepo(flags, deps) {
  if (flags.repo) return { ok: true, repo: flags.repo };
  let result;
  try {
    result = await deps.ghAsync(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']);
  } catch {
    return { ok: false };
  }
  if (!processSucceeded(result)) return { ok: false };
  const repo = typeof result.stdout === 'string' ? result.stdout.trim() : '';
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return { ok: false };
  return { ok: true, repo };
}

function quietCommentFailureCode(result, parsed) {
  if (!processSucceeded(result)) return quietProcessFailureCode(result);
  const reason = String(parsed?.reason || '');
  return /identity/i.test(reason) ? 'identity-mismatch' : 'invalid-comment-response';
}

async function readQuietCandidate(issue, repo, deps, incrementCalls) {
  const args = ['api', `repos/${repo}/issues/${issue.number}/comments`, '--paginate'];
  incrementCalls();
  let result;
  try {
    result = await deps.ghAsync(args);
  } catch {
    return { ok: false, code: 'request-failed' };
  }
  if (!processSucceeded(result)) return { ok: false, code: quietProcessFailureCode(result) };

  let parsed;
  try {
    parsed = readPaginated(result, `comments for #${issue.number}`, isIssueComment);
  } catch {
    return { ok: false, code: 'invalid-comment-response' };
  }
  if (!parsed.ok) return { ok: false, code: quietCommentFailureCode(result, parsed) };
  if (parsed.value.some((comment) => !hasCanonicalIssueCommentIdentity(comment, repo, issue.number))) {
    return { ok: false, code: 'identity-mismatch' };
  }
  const ids = new Set();
  for (const comment of parsed.value) {
    if (ids.has(comment.id)) return { ok: false, code: 'invalid-comment-response' };
    ids.add(comment.id);
  }
  try {
    const lease = activeClaimStatus(parsed.value);
    return { ok: true, comments: parsed.value, active: lease?.token ? lease : null };
  } catch {
    return { ok: false, code: 'invalid-comment-response', examined: true };
  }
}

// Shared by `report --claims-only` and `claims`: resolve the repo, read the open-issue candidates
// (one search, paginated) and read each candidate's comments (one call per issue, four workers).
// Returns { stop } when nothing can be reported, else the candidates with their per-issue outcomes.
async function scanQuietClaimCandidates(flags, deps, state, { withinHours = null } = {}) {
  let repoResolution;
  try {
    repoResolution = await resolveQuietClaimsRepo(flags, deps);
  } catch {
    return { stop: { kind: 'repo' } };
  }
  if (!repoResolution.ok) return { stop: { kind: 'repo' } };

  let settings;
  try {
    settings = loadSettingsForRepo(flags, repoResolution.repo, deps, { write() {} });
  } catch {
    settings = { ...DEFAULT_SETTINGS, invalid: true };
  }
  if (settings.invalid) return { stop: { kind: 'search', code: 'invalid-settings', callsUsed: 0 } };

  let nowMs;
  try {
    nowMs = deps.now().getTime();
    if (!Number.isFinite(nowMs)) throw new Error('invalid clock');
  } catch {
    return { stop: { kind: 'search', code: 'request-failed', callsUsed: 0 } };
  }

  const repo = repoResolution.repo;
  const updatedSince = withinHours === null ? null
    : new Date(Math.floor((nowMs - withinHours * 3600000) / 1000) * 1000).toISOString().replace('.000Z', 'Z');
  let callsUsed = 1;
  state.callsUsed = callsUsed;
  let searchResult;
  try {
    searchResult = await deps.ghAsync(quietClaimSearchArgs(repo, updatedSince));
  } catch {
    return { stop: { kind: 'search', code: 'request-failed', callsUsed } };
  }
  if (!processSucceeded(searchResult)) {
    return { stop: { kind: 'search', code: quietProcessFailureCode(searchResult), callsUsed } };
  }

  let searchParsed;
  try {
    searchParsed = readIssueSearch(searchResult, 'quiet-claim candidate list', { repo });
  } catch {
    searchParsed = { ok: false, reason: 'malformed search envelope' };
  }
  if (!searchParsed.ok) {
    return { stop: { kind: 'search', code: quietSearchFailureCode(searchResult, searchParsed), callsUsed } };
  }

  let candidates;
  try {
    candidates = countedOpenIssues(searchParsed.value, settings);
  } catch {
    return { stop: { kind: 'search', code: 'invalid-envelope', callsUsed } };
  }

  const outcomes = new Array(candidates.length);
  state.eligible = candidates.length;
  state.candidateNumbers = candidates.map((issue) => issue.number);
  state.outcomes = outcomes;
  let examined = 0;
  let nextIndex = 0;
  const incrementCalls = () => { callsUsed++; state.callsUsed = callsUsed; };
  const worker = async () => {
    for (;;) {
      const index = nextIndex++;
      if (index >= candidates.length) return;
      try {
        outcomes[index] = await readQuietCandidate(candidates[index], repo, deps, incrementCalls);
        if (outcomes[index].ok || outcomes[index].examined) {
          examined++;
          state.examined = examined;
        }
      } catch {
        outcomes[index] = { ok: false, code: 'request-failed' };
      }
    }
  };
  try {
    await Promise.allSettled(Array.from({ length: Math.min(4, candidates.length) }, () => worker()));
  } catch {
    // Each worker contains its per-candidate errors; this remains a final fail-closed boundary.
  }
  return { repo, settings, nowMs, candidates, outcomes, examined, callsUsed, updatedSince };
}

// Shared by `report --claims-only` and `sweep`: list each active claim with no claim activity for
// staleClaimDays. Quiet is a read-only label: nothing releases or takes over a claim on it.
async function classifyQuietClaims(scan) {
  const { settings, nowMs, candidates, outcomes } = scan;
  const failedCandidates = [];
  const claimedButQuiet = [];
  for (let index = 0; index < candidates.length; index++) {
    const issue = candidates[index];
    const outcome = outcomes[index] || { ok: false, code: 'request-failed' };
    if (!outcome.ok) {
      failedCandidates.push({ number: issue.number, code: QUIET_FAILURE_CODES.has(outcome.code) ? outcome.code : 'request-failed' });
      continue;
    }
    if (!outcome.active) continue;
    const leaseAge = evaluateLeaseAge({ lastActivityAt: outcome.active.lastActivityAt, nowMs, staleDays: settings.staleClaimDays });
    if (!leaseAge.valid) {
      failedCandidates.push({ number: issue.number, code: 'invalid-comment-response' });
      continue;
    }
    if (leaseAge.stale) {
      claimedButQuiet.push({ number: issue.number, ageDays: Math.round(leaseAge.elapsedDays * 10) / 10,
        identity: outcome.active.identity, lastActivityAt: outcome.active.lastActivityAt });
    }
  }
  return { failedCandidates, claimedButQuiet };
}

async function cmdReportClaimsOnlyCore(args, flags, deps, state) {
  if (args.length) {
    printUsage(deps, 'report does not accept positional arguments', 'report audits the repository backlog',
      'use report [--claims-only] [--json] [--repo O/R]');
    return EXIT_CODES.USAGE_ERROR;
  }
  if (flags.since !== undefined) {
    printUsage(deps, '--claims-only cannot be combined with --since', '--since only narrows the closed-issue audit',
      'omit --since for a complete quiet-claim audit');
    return EXIT_CODES.USAGE_ERROR;
  }

  const fixedRepoFailure = 'Quiet-claim repository lookup failed; pass --repo owner/name or repair repository access.';
  const scan = await scanQuietClaimCandidates(flags, deps, state);
  if (scan.stop) {
    if (scan.stop.kind === 'repo') {
      print(deps.stderr, fixedRepoFailure);
    } else {
      const data = quietClaimsData({ callsUsed: scan.stop.callsUsed, failedSearch: { code: scan.stop.code } });
      printQuietClaimsReport(deps, flags, data);
    }
    return EXIT_CODES.INCOMPLETE;
  }
  const { repo, settings, nowMs, candidates, outcomes, examined } = scan;
  const callsUsed = scan.callsUsed;
  const { failedCandidates, claimedButQuiet } = await classifyQuietClaims(scan);
  state.failedCandidates = failedCandidates;
  const complete = failedCandidates.length === 0 && callsUsed === 1 + candidates.length && examined === candidates.length;
  const repairableFindings = complete
    ? claimedButQuiet.map((finding) => ({
      kind: 'quiet-claim',
      number: finding.number,
      ageDays: finding.ageDays,
      repair: repairHintForQuietClaim(repo, finding),
    }))
    : [];
  const data = quietClaimsData({
    eligible: candidates.length,
    examined,
    callsUsed,
    complete,
    failedCandidates,
    claimedButQuiet: complete ? claimedButQuiet.map(({ number, ageDays }) => ({ number, ageDays })) : [],
    repairableFindings,
  });
  printQuietClaimsReport(deps, flags, data);
  return complete ? EXIT_CODES.OK : EXIT_CODES.INCOMPLETE;
}

async function cmdReportClaimsOnly(args, flags, deps) {
  const state = { callsUsed: 0, eligible: null, examined: 0, candidateNumbers: [], outcomes: [], failedCandidates: [] };
  try {
    return await cmdReportClaimsOnlyCore(args, flags, deps, state);
  } catch {
    const failedCandidates = state.candidateNumbers.length
      ? state.candidateNumbers.map((number, index) => {
        const outcome = state.outcomes[index];
        return outcome?.ok ? null : {
          number,
          code: QUIET_FAILURE_CODES.has(outcome?.code) ? outcome.code : 'request-failed',
        };
      }).filter(Boolean)
      : [];
    const data = quietClaimsData({
      eligible: state.eligible,
      examined: state.examined,
      callsUsed: state.callsUsed,
      failedSearch: state.eligible === null ? { code: 'request-failed' } : null,
      failedCandidates: state.eligible === null
        ? []
        : failedCandidates.length
          ? failedCandidates
          : state.candidateNumbers.map((number) => ({ number, code: 'request-failed' })),
    });
    try { printQuietClaimsReport(deps, flags, data); } catch { /* remain a contained, fail-closed command */ }
    return EXIT_CODES.INCOMPLETE;
  }
}

// Read-only list of every active claim. Cost: one search plus one comments call per open issue, and
// no per-issue state or branch call. Candidates are the same as the quiet-claim audit's: open issues
// minus the pinned report issue and automation-prefixed ones. State is a read-only label by age: live < 6h <= idle < staleClaimDays <= stale;
// no label moves a claim.
async function cmdClaims(args, flags, deps) {
  if (args.length) {
    printUsage(deps, 'claims does not accept positional arguments', 'claims lists every active claim in the repository',
      'use claims [--json] [--within-hours N] [--repo O/R]');
    return EXIT_CODES.USAGE_ERROR;
  }
  let withinHours = null;
  if (flags['within-hours'] !== undefined) {
    withinHours = /^\d+(\.\d+)?$/.test(flags['within-hours']) ? Number(flags['within-hours']) : NaN;
    if (!(withinHours > 0 && withinHours <= 8760)) {
      printUsage(deps, `--within-hours '${flags['within-hours']}' is not a number of hours between 0 and 8760`,
        'it narrows the search to issues updated within that many hours',
        'pass e.g. --within-hours 6, or omit it to scan every open issue with a claim comment');
      return EXIT_CODES.USAGE_ERROR;
    }
  }
  const scope = withinHours === null ? 'all-open' : `updated-within-${withinHours}h`;
  const state = { callsUsed: 0, eligible: null, examined: 0, candidateNumbers: [], outcomes: [] };
  let scan;
  try {
    scan = await scanQuietClaimCandidates(flags, deps, state, { withinHours });
  } catch {
    scan = { stop: { kind: 'search', code: 'request-failed', callsUsed: state.callsUsed } };
  }
  if (scan.stop) {
    if (scan.stop.kind === 'repo') {
      print(deps.stderr, 'Claim repository lookup failed; pass --repo owner/name or repair repository access.');
    } else {
      const data = { claims: [], coverage: { scope, eligible: null, examined: 0, callsUsed: scan.stop.callsUsed, complete: false }, failedSearch: { code: scan.stop.code }, failedCandidates: [] };
      print(deps.stdout, flags.json ? JSON.stringify(data, null, 2) : `Claim search failure: ${scan.stop.code}`);
    }
    return EXIT_CODES.INCOMPLETE;
  }
  const { settings, nowMs, candidates, outcomes, examined, callsUsed } = scan;
  const claims = [];
  const failedCandidates = [];
  candidates.forEach((issue, index) => {
    const outcome = outcomes[index] || { ok: false, code: 'request-failed' };
    if (!outcome.ok) {
      failedCandidates.push({ number: issue.number, code: QUIET_FAILURE_CODES.has(outcome.code) ? outcome.code : 'request-failed' });
      return;
    }
    if (!outcome.active) return;
    const age = evaluateLeaseAge({ lastActivityAt: outcome.active.lastActivityAt, nowMs, staleDays: settings.staleClaimDays, idleMs: IDLE_CLAIM_MS });
    if (!age.valid) {
      failedCandidates.push({ number: issue.number, code: 'invalid-comment-response' });
      return;
    }
    const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
    const claimedAt = new Date(outcome.active.earliest.created_at).getTime();
    claims.push({
      number: issue.number,
      title: issue.title,
      identity: outcome.active.identity,
      claimedAt: iso(claimedAt),
      lastActivityAt: iso(outcome.active.lastActivityAt),
      ageHours: Math.round((age.elapsedMs / 3600000) * 10) / 10,
      state: age.stale ? 'stale' : age.idle ? 'idle' : 'live',
      ...(Object.keys(outcome.active.fields || {}).length ? { fields: outcome.active.fields } : {}),
    });
  });
  const complete = failedCandidates.length === 0 && examined === candidates.length;
  const data = { claims, coverage: { scope, eligible: candidates.length, examined, callsUsed, complete }, failedSearch: null, failedCandidates };
  if (flags.json) {
    print(deps.stdout, JSON.stringify(data, null, 2));
  } else {
    print(deps.stdout, `Active claims: ${claims.length}`);
    for (const claim of claims) {
      const extra = CLAIM_FIELD_NAMES.map((name) => `${name}=${claim.fields?.[name] ?? 'unknown'}`).join(' ');
      const line = `#${claim.number} ${claim.state} ${claim.ageHours}h — ${claim.identity} — ${claim.title} [${extra}] (claimed ${claim.claimedAt}, last activity ${claim.lastActivityAt})`;
      print(deps.stdout, line.replace(/\p{Cc}|\p{Zl}|\p{Zp}/gu, ' '));
    }
    print(deps.stdout, `Coverage: ${examined}/${candidates.length} examined (${callsUsed} gh invocations${complete ? ', complete' : ', incomplete'}) scope=${scope}${withinHours === null ? '' : ' — claims on issues with no update in that window are NOT listed'}`);
    for (const failure of failedCandidates) print(deps.stdout, `Claim read failure #${failure.number}: ${failure.code}`);
  }
  return complete ? EXIT_CODES.OK : EXIT_CODES.INCOMPLETE;
}

// One ordered answer to "what can I start": eligible, unclaimed issues, P0 then P1 then oldest.
// Read-only. It examines issues in that order and stops once --limit are found, so GitHub calls are
// one search plus (blocked-by + dependency states + comments) per issue examined. `claim` stays the gate.
const READY_DEFAULT_LIMIT = 10;
const READY_UNCONDITIONAL = new Set(['issue-not-open', 'umbrella-issue', 'owner-needed', 'invalid-wait-record']);

function readyPriority(issue) {
  if (hasLabel(issue, 'priority:P0')) return 'P0';
  if (hasLabel(issue, 'priority:P1')) return 'P1';
  return null;
}

// Started before: an earlier claim on the issue (it has no active claim here) or a merged pull request
// that references it. One timeline read per listed issue; null when that read fails and no claim shows it.
function readStartedBefore(deps, repo, number, comments) {
  const startedBy = [];
  if (comments.some((comment) => (comment.body || '').startsWith('Log · claimed'))) startedBy.push('claim');
  let known = true;
  const args = ['api', `repos/${repo}/issues/${number}/timeline`, '--paginate'];
  let result;
  try { result = deps.gh(args); } catch { result = null; }
  const timeline = processSucceeded(result) ? readPaginated(result, `timeline for #${number}`, isTimelineEvent) : { ok: false };
  if (!timeline.ok) known = false;
  else {
    const merged = timeline.value
      .filter((event) => event.event === 'cross-referenced' && event.source?.issue?.pull_request?.merged_at)
      .map((event) => event.source.issue.number);
    const prs = [...new Set(merged)];
    for (const pr of prs.slice(0, 3)) startedBy.push(`merged PR #${pr}`);
    if (prs.length > 3) startedBy.push(`${prs.length - 3} more merged PRs`);
  }
  return { startedBefore: startedBy.length ? true : known ? false : null, startedBy };
}

function cmdReady(args, flags, deps) {
  const limitText = flags.limit === undefined ? String(READY_DEFAULT_LIMIT) : flags.limit;
  if (args.length || !/^[1-9]\d{0,2}$/.test(limitText)) {
    printUsage(deps, args.length ? 'ready does not accept positional arguments' : `--limit '${limitText}' is not a number from 1 to 999`,
      'ready lists the issues you can start now, best first', 'use ready [--limit N] [--json] [--repo O/R]');
    return EXIT_CODES.USAGE_ERROR;
  }
  const limit = Number(limitText);
  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;
  const settings = loadSettingsForRepo(flags, repo, deps);
  if (settings.invalid) return EXIT_CODES.INCOMPLETE;
  const searchArgs = issueSearchArgs(repo, 'open');
  const searchResult = deps.gh(searchArgs);
  if (!processSucceeded(searchResult)) {
    reportGhFailure(deps, searchArgs, searchResult);
    return EXIT_CODES.INCOMPLETE;
  }
  const parsed = readIssueSearch(searchResult, 'open issue list', { repo });
  if (!parsed.ok) {
    print(deps.stderr, msg('the open-issue list could not be read', parsed.reason, 'repair GitHub access and re-run this read-only command'));
    return EXIT_CODES.INCOMPLETE;
  }
  const nowMs = deps.now().getTime();
  const candidates = countedOpenIssues(parsed.value, settings)
    .filter((issue) => !evaluateIssueEligibility({ issue, dependencies: [], now: deps.now() }).reasons.some((r) => READY_UNCONDITIONAL.has(r)))
    .sort((a, b) => {
      const rank = (issue) => ({ P0: 0, P1: 1 }[readyPriority(issue)] ?? 2);
      return rank(a) - rank(b) || new Date(a.created_at) - new Date(b.created_at) || a.number - b.number;
    });
  const ready = [];
  const unknown = [];
  let examined = 0;
  let notEligible = 0;
  let claimed = 0;
  const quietClaims = [];
  for (const issue of candidates) {
    if (ready.length >= limit) break;
    examined++;
    const loaded = loadEligibilityFromIssue(deps, repo, issue);
    if (!loaded.ok) { unknown.push(issue.number); continue; }
    if (!loaded.decision.eligible) { notEligible++; continue; }
    const commentsResult = execGh(deps, ['api', `repos/${repo}/issues/${issue.number}/comments`, '--paginate']);
    const comments = commentsResult ? readPaginated(commentsResult, `claim comments for #${issue.number}`, isIssueComment) : null;
    if (!comments?.ok) { unknown.push(issue.number); continue; }
    const lease = activeClaimStatus(comments.value);
    if (lease?.token) {
      // Any active claim holds the issue; a quiet one is listed so held work stays visible, not offered.
      const age = evaluateLeaseAge({ lastActivityAt: lease.lastActivityAt, nowMs, staleDays: settings.staleClaimDays });
      if (!age.valid) { unknown.push(issue.number); continue; }
      claimed++;
      if (age.stale) quietClaims.push({ number: issue.number, title: issue.title, identity: lease.identity, ageDays: Math.round(age.elapsedDays * 10) / 10 });
      continue;
    }
    ready.push({ number: issue.number, title: issue.title, priority: readyPriority(issue), createdAt: issue.created_at, ...readStartedBefore(deps, repo, issue.number, comments.value) });
  }
  const complete = unknown.length === 0;
  if (flags.json) {
    print(deps.stdout, JSON.stringify({ ready, examined, candidates: candidates.length, notEligible, claimed, quietClaims, unknown, complete }));
  } else {
    for (const item of ready) print(deps.stdout, `#${item.number} ${item.priority || '--'} ${item.title}${item.startedBy.length ? ` [started before: ${item.startedBy.join(', ')}]` : ''}`.replace(/\p{Cc}|\p{Zl}|\p{Zp}/gu, ' '));
    print(deps.stdout, `Ready: ${ready.length} (examined ${examined} of ${candidates.length}; ${claimed} held by a claim, ${notEligible} not eligible${unknown.length ? `, unreadable: ${unknown.map((n) => `#${n}`).join(' ')}` : ''})`);
    if (quietClaims.length) {
      print(deps.stdout, `Held quiet claims (${settings.staleClaimDays}+ days; they move only by a handoff from the holder or with evidence its session ended): ${quietClaims.map((q) => `#${q.number}(${q.ageDays}d)`).join(' ')}`);
    }
  }
  return complete ? EXIT_CODES.OK : EXIT_CODES.INCOMPLETE;
}

// Read-only queue review. Lists claims quiet for staleClaimDays as held (quiet is a label: sweep never
// releases a claim, since age and silence say nothing about whether its session is alive), and lists open
// parents whose children are all closed with the one command that closes each, but only those the close
// evidence gate would pass. `--apply` is accepted for compatibility and acts on exactly the dry-run set,
// which has no claim releases. Parent closing is left to `close`, which keeps its evidence checks.
async function cmdSweep(args, flags, deps) {
  if (args.length) {
    printUsage(deps, 'sweep does not accept positional arguments', 'sweep works on the whole repository queue',
      'use sweep [--apply] [--json] [--repo O/R]');
    return EXIT_CODES.USAGE_ERROR;
  }
  const state = { callsUsed: 0, eligible: null, examined: 0, candidateNumbers: [], outcomes: [] };
  const scan = await scanQuietClaimCandidates(flags, deps, state);
  if (scan.stop) {
    print(deps.stderr, scan.stop.kind === 'repo'
      ? 'Sweep repository lookup failed; pass --repo owner/name or repair repository access.'
      : `Sweep search failure: ${scan.stop.code}`);
    return EXIT_CODES.INCOMPLETE;
  }
  const { repo, settings, candidates, examined } = scan;
  let callsUsed = scan.callsUsed;
  const { failedCandidates, claimedButQuiet } = await classifyQuietClaims(scan);
  const dryRun = !flags.apply;
  claimedButQuiet.sort((a, b) => a.ageDays - b.ageDays || a.number - b.number); // youngest first: the ones most likely still live
  const heldClaims = claimedButQuiet.map((claim) => ({
    number: claim.number, identity: claim.identity, ageDays: claim.ageDays,
    reason: 'held: no evidence that its session has ended (quiet is only a label)',
    route: claimReleaseRoute(claim.number, claim.identity),
  }));
  const releasedClaims = [];

  const finishedParents = [];
  const parentsWithOpenItems = [];
  const overdueVerifies = [];
  const today = localDateString(deps.now());
  let parentsKnown = true;
  try {
    const openResult = await deps.ghAsync(issueSearchArgs(repo, 'open'));
    const openParsed = processSucceeded(openResult) ? readIssueSearch(openResult, 'open issue list', { repo }) : { ok: false };
    if (!openParsed.ok) throw new Error('open list unreadable');
    for (const issue of countedOpenIssues(openParsed.value, settings)) {
      if ((issue.title || '').startsWith('Verify:') && isVerifyOverdue(issue.body, today)) {
        const sections = parseSections(issue.body || '');
        const who = (sections['Who checks'] || '').trim();
        overdueVerifies.push({
          number: issue.number, title: issue.title,
          due: sections['Check when'].match(/\d{4}-\d{2}-\d{2}/)[0],
          who: who && !isEmptyOrPlaceholder(who) ? who.split('\n')[0].trim() : null,
          command: shJoin(['issue.mjs', 'claim', issue.number, '--repo', repo]),
        });
      }
      const summary = issue.sub_issues_summary;
      if (!summary || !(summary.total > 0) || summary.completed !== summary.total) continue;
      callsUsed++;
      const subResult = await deps.ghAsync(['api', `repos/${repo}/issues/${issue.number}/sub_issues`, '--paginate']);
      const subs = processSucceeded(subResult)
        ? readPaginated(subResult, `sub-issues of #${issue.number}`, (item) => Number.isSafeInteger(item?.number) && ['open', 'closed'].includes(item?.state))
        : { ok: false };
      if (!subs.ok) { parentsKnown = false; continue; }
      if (!subs.value.length || subs.value.some((child) => child.state !== 'closed')) continue;
      const children = subs.value.map((child) => child.number);
      // Children closed is not the parent finished: its own unticked checklist work keeps it off the list.
      // The close gate below refuses it too; reading the listed body here also gives the count to report.
      const openItems = uncheckedTaskItems(issue.body);
      if (openItems.length) {
        parentsWithOpenItems.push({ number: issue.number, title: issue.title, children, openItems: openItems.length });
        continue;
      }
      const doneText = `All ${children.length} child issues closed: ${children.map((n) => `#${n}`).join(' ')}`;
      // The close gate's own verdict, run read-only: a parent whose criteria lack verified evidence is not finished.
      let gateText = '';
      const gate = await run(['close', String(issue.number), '--done', doneText, '--dry-run', '--repo', repo],
        { ...deps, stdout: { write: (chunk) => { gateText += chunk; } }, stderr: { write() {} } });
      // The gate's last step is an informational backlog count; failing only that is not a refusal.
      const passed = gate === EXIT_CODES.OK || (gate === EXIT_CODES.INCOMPLETE && gateText.includes('the backlog line could not be computed'));
      if (gate === EXIT_CODES.GH_FAILURE) parentsKnown = false;
      if (!passed) continue;
      finishedParents.push({
        number: issue.number, title: issue.title, children,
        command: shJoin(['issue.mjs', 'close', issue.number, '--done', doneText, '--repo', repo]),
      });
    }
  } catch { parentsKnown = false; }

  const complete = failedCandidates.length === 0 && examined === candidates.length && parentsKnown;
  const data = { dryRun, releasedClaims, heldClaims, overdueVerifies, finishedParents, parentsWithOpenItems, failedCandidates, coverage: { eligible: candidates.length, examined, callsUsed, complete }, complete };
  if (flags.json) {
    print(deps.stdout, JSON.stringify(data, null, 2));
  } else {
    print(deps.stdout, `Sweep never releases claims${dryRun ? '' : ' (--apply has no claim to act on)'}: ${heldClaims.length} quiet claim(s) held (${settings.staleClaimDays}+ days without claim activity); ${finishedParents.length} parent(s) with every child closed.`);
    for (const c of heldClaims) print(deps.stdout, `#${c.number} ${c.identity} (${c.ageDays}d) ${c.reason}; ${c.route}`.replace(/\p{Cc}|\p{Zl}|\p{Zp}/gu, ' '));
    for (const v of overdueVerifies) print(deps.stdout, `#${v.number} ${v.title} — check due ${v.due}, checker: ${v.who ?? 'not named'}; to act: ${v.command}`.replace(/\p{Cc}|\p{Zl}|\p{Zp}/gu, ' '));
    for (const p of finishedParents) print(deps.stdout, `#${p.number} all ${p.children.length} children closed — ${p.command}`.replace(/\p{Cc}|\p{Zl}|\p{Zp}/gu, ' '));
    for (const p of parentsWithOpenItems) print(deps.stdout, `#${p.number} all ${p.children.length} children closed but ${p.openItems} unticked task-list item(s) in its body — not finished; tick, move to sub-issues or mark dropped`);
    if (!complete) print(deps.stdout, `Incomplete: ${failedCandidates.length} claim read(s) failed${parentsKnown ? '' : ', parent list unreadable'}.`);
  }
  return complete ? EXIT_CODES.OK : EXIT_CODES.INCOMPLETE;
}

// Report-only flow numbers from history. Nothing here gates anything: it is a reading of how work moves.
// Claim-to-close uses the first claim comment (the merge usually precedes the close by minutes).
export function flowMeasures({ rows, unread = 0, partial = false, openAgesDays, ownerWaitDays, windowDays }) {
  const round = (value) => Math.round(value * 10) / 10;
  const median = (values) => {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return round(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2);
  };
  const p90 = (values) => {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    return round(sorted[Math.ceil(0.9 * sorted.length) - 1]);
  };
  const claimHours = rows
    .filter((row) => Number.isFinite(row.claimedAtMs) && row.closedAtMs >= row.claimedAtMs)
    .map((row) => (row.closedAtMs - row.claimedAtMs) / 3600000);
  return {
    windowDays: round(windowDays),
    finished: rows.length + unread,
    unread,
    partial,
    finishedPerDay: round((rows.length + unread) / windowDays),
    claimToCloseHoursMedian: median(claimHours),
    claimToCloseSamples: claimHours.length,
    reworkReopened: rows.filter((row) => row.reopens > 0).length,
    openAgeDaysMedian: median(openAgesDays),
    openAgeDaysP90: p90(openAgesDays),
    ownerWaitDaysMedian: median(ownerWaitDays),
    ownerWaitCount: ownerWaitDays.length,
  };
}

function cmdReport(args, flags, deps) {
  if (flags['claims-only']) return cmdReportClaimsOnly(args, flags, deps);
  if (args.length) {
    printUsage(deps, 'report does not accept positional arguments', 'report audits the repository backlog',
      'use report [--json] [--since YYYY-MM-DD] [--repo O/R]');
    return EXIT_CODES.USAGE_ERROR;
  }
  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;
  const requestedSince = flags.since === undefined ? null : parseReportSince(flags.since);
  if (flags.since !== undefined && requestedSince === null) {
    printUsage(deps, `--since '${flags.since}' is not a valid date`, 'report --since narrows the closed-issue audit',
      'pass a calendar date such as --since 2026-09-01');
    return EXIT_CODES.USAGE_ERROR;
  }
  const repoRoot = findRepoRoot(deps);
  const settings = loadSettingsForRepo(flags, repo, deps, flags.json ? deps.stderr : deps.stdout);

  let calls = 0;
  const truncated = new Set();
  // Count actual gh invocations, not HTTP requests: --paginate may fetch several pages.
  // Audit the complete validated candidate sets instead of sharing an arbitrary call budget.
  const callGh = (cmdArgs) => {
    calls++;
    return deps.gh(cmdArgs);
  };

  const incomplete = (reason) => {
    if (flags.json) print(deps.stdout, JSON.stringify({ incomplete: true, reason, truncatedSections: [reason] }, null, 2));
    else print(deps.stderr, msg('report is incomplete', reason, 'repair the GitHub response and retry'));
    return EXIT_CODES.INCOMPLETE;
  };
  if (settings.invalid) return incomplete('invalid track-work settings');

  const openArgs = issueSearchArgs(repo, 'open');
  const openResult = callGh(openArgs);
  if (!processSucceeded(openResult)) {
    reportGhFailure(deps, openArgs, openResult);
    return incomplete(`open issue list failed: ${processFailureReason(openResult)}`);
  }
  const openParsed = readIssueSearch(openResult, 'open issue list', { repo });
  if (!openParsed.ok) return incomplete(openParsed.reason);
  const openIssues = countedOpenIssues(openParsed.value, settings);

  const now = deps.now();
  const nowMs = now.getTime();
  const today = localDateString(now);

  const n = budgetCountedIssues(openParsed.value, settings).length;
  const { status: backlogStatus } = backlogStatusLine(n, settings.openIssueBudget);

  const waiting = openIssues.filter((it) => hasLabel(it, 'needs:owner'));
  const p0Old = openIssues.filter((it) => hasLabel(it, 'priority:P0') && nowMs - new Date(it.created_at).getTime() > DAY);
  const oldest = [...openIssues]
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
    .slice(0, 3)
    .map((it) => ({ number: it.number, title: it.title, ageDays: Math.floor((nowMs - new Date(it.created_at).getTime()) / DAY) }));
  const quietest = [...openIssues]
    .sort((a, b) => new Date(a.updated_at) - new Date(b.updated_at))
    .slice(0, 3)
    .map((it) => ({ number: it.number, title: it.title, quietDays: Math.floor((nowMs - new Date(it.updated_at).getTime()) / DAY) }));
  const stale = openIssues.filter((it) => nowMs - new Date(it.updated_at).getTime() > 30 * DAY);
  const untyped = openIssues.filter((it) => !(it.labels || []).some((l) => labelName(l).startsWith('type:')));
  const verifyOverdue = openIssues.filter((it) => (it.title || '').startsWith('Verify:') && isVerifyOverdue(it.body, today));
  const flaggedDuplicates = openIssues.filter((it) => (it.body || '').includes('Possible duplicates:'));
  const doneParents = openIssues.filter((it) => it.sub_issues_summary && it.sub_issues_summary.total > 0 && it.sub_issues_summary.completed === it.sub_issues_summary.total);

  const sinceDate = requestedSince || new Date(nowMs - 7 * DAY).toISOString();
  let recentlyClosedEligible = 0;
  let closedExamined = 0;
  const closedCallsStart = calls;
  const closedParsed = readClosedPopulation(callGh, repo, sinceDate, new Date(nowMs).toISOString().slice(0, 10));
  let recentlyClosed = [];
  if (!closedParsed.ok) {
    truncated.add('closed-as-done review');
  } else {
    recentlyClosed = closedParsed.value
    .filter((it) => !it.pull_request)
    .filter((it) => !isAutomationIssue(it, settings))
    .filter((it) => it.state_reason === 'completed')
    .filter((it) => (it.labels || []).some((l) => labelName(l).startsWith('type:')))
    // `since` filters on updated_at, not closed_at — a comment on an old closure would otherwise
    // slip into "this week's" review, so re-check the actual close time here.
    .filter((it) => it.closed_at && it.closed_at >= sinceDate);
    recentlyClosedEligible = recentlyClosed.length;
  }

  const acGaps = [];
  const badEvidence = [];
  const flowRows = [];

  for (const issue of recentlyClosed) {
    const { numbers: requiredACs, malformed: malformedACs } = parseAcceptanceCriteria(issue.body || '');
    const sections = parseSections(issue.body || '');
    const isVerifyIssue = /^Verify:\s+/i.test(issue.title || '');
    const isDecisionIssue = /^(?:Decide|Investigate):\s+/i.test(issue.title || '');
    const isEpicIssue = hasLabel(issue, 'type:epic');
    const requiresSuccessCriteria = isEpicIssue || sections['Success criteria'] !== undefined;
    const expectsCriteria = expectsAcceptanceCriteria(issue.title, (issue.labels || []).map(labelName), sections);
    let contractGaps = [];
    let acceptanceDecisions = new Map();
    if (/^Investigate:\s+/i.test(issue.title || '')) {
      contractGaps = ['Findings', 'Recommendation', 'Follow-ups'].filter((heading) => isEmptyOrPlaceholder(sections[heading]));
    }
    const commentsArgs = ['api', `repos/${repo}/issues/${issue.number}/comments`, '--paginate'];
    const commentsResult = callGh(commentsArgs);
    if (!processSucceeded(commentsResult)) {
      truncated.add('closed-as-done review');
      continue;
    }
    const commentsParsed = readPaginated(commentsResult, `comments for #${issue.number}`, isCloseComment);
    if (!commentsParsed.ok) {
      truncated.add('closed-as-done review');
      continue;
    }
    if (/^Decide:\s+/i.test(issue.title || '')) {
      const answer = (issue.body || '').match(/^Answer:\s*(.+)$/im)?.[1] || '';
      const answerPointer = answer && hasDurablePointer(answer)
        ? validateDecisionAnswerPointer(repo, issue.number, answer, commentsParsed.value, { gh: callGh }, callGh)
        : { ok: false, reason: 'missing' };
      if (['unavailable', 'invalid'].includes(answerPointer.reason)) truncated.add('closed-as-done review');
      contractGaps = answerPointer.ok ? [] : ['decision answer'];
    } else if (!isDecisionIssue) {
      const decisions = resolveAcceptanceDecisions(issue.body || '', repo, issue.number, requiredACs,
        commentsParsed.value, { gh: callGh }, callGh);
      if (decisions.ok) {
        acceptanceDecisions = decisions.decisions;
      } else {
        contractGaps = ['acceptance decision'];
        if (/\((?:unavailable|invalid)\)/.test(decisions.reason)) truncated.add('closed-as-done review');
      }
    }
    const criteriaGap = malformedACs.length
      ? ['acceptance criteria format', ...contractGaps]
      : (expectsCriteria && !requiredACs.size ? ['acceptance criteria', ...contractGaps] : contractGaps);
    const reopen = latestReopenTime(issue, deps, callGh, repo);
    if (!reopen.ok) {
      truncated.add('closed-as-done review');
      continue;
    }
    const firstClaim = commentsParsed.value.filter((c) => (c.body || '').startsWith('Log · claimed')).map((c) => Date.parse(c.created_at)).filter(Number.isFinite).sort((a, b) => a - b)[0];
    flowRows.push({ claimedAtMs: firstClaim ?? null, closedAtMs: Date.parse(issue.closed_at), reopens: reopen.count || 0 });
    const evidenceComments = evidenceAfterEpoch(commentsParsed.value, reopen.time, Date.parse(issue.closed_at));
    const { verifiedACs, verifiedComments } = extractVerifiedEvidence(evidenceComments);
    if (isVerifyIssue) {
      const verifyEvidence = verifyClosureEvidence(evidenceComments, issue.number, repo, callGh);
      if (verifyEvidence.status === 'incomplete') {
        truncated.add('closed-as-done review');
      } else if (verifyEvidence.status === 'missing') {
        acGaps.push({ number: issue.number, missing: ['Verify closure evidence'] });
      }
    }
    const missing = criteriaGap.length
      ? criteriaGap
      : [...requiredACs].filter((ac) => !verifiedACs.has(ac) && !acceptanceDecisions.has(ac));
    const issueGap = missing.length ? { number: issue.number, missing: [...missing] } : null;
    let deferredTransferValid = false;

    const validateSuccessPointer = (text) => {
      const result = validateIssuePointers(repo, issue.number, text, deps, callGh);
      if (['unavailable', 'invalid'].includes(result.reason)) truncated.add('closed-as-done review');
      return result;
    };
    const directSuccess = requiresSuccessCriteria && hasSuccessEvidence(evidenceComments, issue.number, repo, validateSuccessPointer);
    const deferredNumber = deferredVerifyNumber(evidenceComments, issue.number, repo);
    if ((requiresSuccessCriteria && !directSuccess) || missing.length) {
      let deferredValid = false;
      if (deferredNumber !== null) {
        const deferredArgs = ['api', `repos/${repo}/issues/${deferredNumber}`];
        const deferredResult = callGh(deferredArgs);
        if (processSucceeded(deferredResult)) {
          const deferredParsed = readIssueFor(repo, deferredNumber, deferredResult, `deferred Verify #${deferredNumber}`);
          if (deferredParsed.ok) {
            deferredValid = isValidDeferredVerify(deferredParsed.value, repo, issue.number, sections['Success criteria'] || '', missing, deps);
            if (deferredValid && deferredParsed.value.state === 'closed') {
              const deferredCommentsArgs = ['api', `repos/${repo}/issues/${deferredNumber}/comments`, '--paginate'];
              const deferredCommentsResult = callGh(deferredCommentsArgs);
              if (!processSucceeded(deferredCommentsResult)) {
                truncated.add('closed-as-done review');
                deferredValid = false;
              } else {
                const deferredCommentsParsed = readPaginated(deferredCommentsResult, `comments for deferred Verify #${deferredNumber}`, isIssueComment);
                if (!deferredCommentsParsed.ok) {
                  truncated.add('closed-as-done review');
                  deferredValid = false;
                } else {
                  const childReopen = latestReopenTime(deferredParsed.value, deps, callGh, repo);
                  if (!childReopen.ok) {
                    truncated.add('closed-as-done review');
                    deferredValid = false;
                  } else {
                    const childClosedAt = Date.parse(deferredParsed.value.closed_at || '');
                    if (!Number.isFinite(childClosedAt)) {
                      truncated.add('closed-as-done review');
                      deferredValid = false;
                    } else {
                      const childEvidenceComments = evidenceAfterEpoch(
                        deferredCommentsParsed.value,
                        childReopen.time,
                        childClosedAt,
                      );
                      const terminal = verifyClosureEvidence(childEvidenceComments, deferredNumber, repo, callGh, { requirePass: true, requireClosureMarker: true });
                      if (terminal.status === 'incomplete') truncated.add('closed-as-done review');
                      deferredValid = terminal.status === 'ok';
                    }
                  }
                }
              }
            }
          } else {
            truncated.add('closed-as-done review');
          }
        } else {
          truncated.add('closed-as-done review');
        }
      }
      deferredTransferValid = deferredValid;
      if (!deferredValid && !truncated.has('closed-as-done review') && requiresSuccessCriteria && !directSuccess) {
        const missingSuccess = isEpicIssue && isEmptyOrPlaceholder(sections['Success criteria'])
          ? 'success criteria'
          : 'success criteria evidence';
        if (issueGap) issueGap.missing.push(missingSuccess);
        else acGaps.push({ number: issue.number, missing: [missingSuccess] });
      }
    }
    if (issueGap && !deferredTransferValid) acGaps.push(issueGap);
    closedExamined++;

    const prEvidenceComments = evidenceComments.filter((comment) => /(?:Log · verified|Success check:|^Done:)/im.test(comment.body));
    for (const c of prEvidenceComments) {
      for (const ref of pullRequestReferences(c.body, repo)) {
        if (ref.host !== 'github.com') {
          badEvidence.push({ issue: issue.number, pr: `${ref.host}/${ref.repo}#${ref.number}`, reason: 'references an unsupported PR host' });
          continue;
        }
        if (ref.repo !== repo.toLowerCase()) {
          badEvidence.push({ issue: issue.number, pr: `${ref.repo}#${ref.number}`, reason: 'references a different repository' });
          continue;
        }
        const prNum = ref.number;
        const prResult = callGh(['api', `repos/${repo}/pulls/${prNum}`]);
        if (!processSucceeded(prResult)) {
          truncated.add('evidence check');
          truncated.add('closed-as-done review');
          continue;
        }
        const prParsed = readPullRequestFor(repo, prNum, prResult, `PR #${prNum}`);
        if (!prParsed.ok) {
          truncated.add('evidence check');
          truncated.add('closed-as-done review');
          continue;
        }
        const pr = prParsed.value;
        const mentionsIssue = positivelyReferencesIssue(pr.title || '', pr.body || '', issue.number, repo);
        if (!pr.merged_at || !mentionsIssue) {
          badEvidence.push({ issue: issue.number, pr: prNum, reason: !pr.merged_at ? 'not merged' : `does not reference #${issue.number}` });
        }
      }
    }
  }

  const closedCallsUsed = calls - closedCallsStart;
  let quietCandidates = [];
  let quietExamined = 0;
  const quietClaims = [];
  const activeClaims = [];
  const quietCallsStart = calls;
  const quietSearchArgs = quietClaimSearchArgs(repo);
  const quietSearchResult = callGh(quietSearchArgs);
  if (!processSucceeded(quietSearchResult)) {
    truncated.add('quiet-claims review');
  } else {
    const quietParsed = readIssueSearch(quietSearchResult, 'quiet-claim candidate list', { repo });
    if (!quietParsed.ok) {
      truncated.add('quiet-claims review');
    } else {
      quietCandidates = countedOpenIssues(quietParsed.value, settings);
    }
  }
  for (const issue of quietCandidates) {
    const commentsArgs = ['api', `repos/${repo}/issues/${issue.number}/comments`, '--paginate'];
    const commentsResult = callGh(commentsArgs);
    if (!processSucceeded(commentsResult)) {
      truncated.add('quiet-claims review');
      continue;
    }
    const commentsParsed = readPaginated(commentsResult, `comments for #${issue.number}`, isIssueComment);
    if (!commentsParsed.ok) {
      truncated.add('quiet-claims review');
      continue;
    }
    quietExamined++;
    const lease = activeClaimStatus(commentsParsed.value);
    const active = lease?.token ? lease : null;
    if (!active) continue;
    activeClaims.push({ number: issue.number, identity: active.identity, owner: active.owner, ownerStatus: active.ownerStatus });
    const age = evaluateLeaseAge({ lastActivityAt: active.lastActivityAt, nowMs, staleDays: settings.staleClaimDays });
    if (!age.valid) {
      truncated.add('quiet-claims review');
      continue;
    }
    // Quiet is a read-only label; the claim stays held whatever the age.
    if (age.stale) quietClaims.push({ number: issue.number, ageDays: Math.round(age.elapsedDays * 10) / 10, identity: active.identity });
  }
  const quietCallsUsed = calls - quietCallsStart;

  const coverage = {
    closedAsDone: {
      eligible: recentlyClosedEligible,
      examined: closedExamined,
      callsUsed: closedCallsUsed,
      complete: !truncated.has('closed-as-done review'),
    },
    quietClaims: {
      eligible: quietCandidates.length,
      examined: quietExamined,
      callsUsed: quietCallsUsed,
      complete: !truncated.has('quiet-claims review'),
    },
  };
  const repairableFindings = [];
  if (coverage.closedAsDone.complete) {
    for (const finding of acGaps) {
      repairableFindings.push({
        kind: 'closed-as-done',
        number: finding.number,
        missing: finding.missing,
        repair: repairHintForClosedFinding(repo, finding),
      });
    }
  }
  if (coverage.quietClaims.complete) {
    for (const finding of quietClaims) {
      repairableFindings.push({
        kind: 'quiet-claim',
        number: finding.number,
        ageDays: finding.ageDays,
        repair: repairHintForQuietClaim(repo, finding),
      });
    }
  }

  const legacyFound = findLegacyTrackers(deps, repoRoot);
  const ageDays = (it) => (nowMs - new Date(it.created_at).getTime()) / DAY;
  const flow = flowMeasures({
    rows: flowRows,
    unread: recentlyClosed.length - flowRows.length,
    partial: !closedParsed.ok,
    openAgesDays: openIssues.map(ageDays).filter(Number.isFinite),
    ownerWaitDays: waiting.map(ageDays).filter(Number.isFinite),
    windowDays: Math.max((nowMs - Date.parse(sinceDate)) / DAY, 1 / 24),
  });

  const data = {
    backlog: { open: n, budget: settings.openIssueBudget, status: backlogStatus, counts: settings.openIssueBudgetCounts || 'all' },
    waitingOnYou: waiting.map((i) => i.number),
    p0OpenOver24h: p0Old.map((i) => i.number),
    oldestOpen: oldest,
    quietestOpen: quietest,
    noActivity30dCount: stale.length,
    untypedCount: untyped.length,
    verifyOverdue: verifyOverdue.map((i) => i.number),
    possibleDuplicatesFlagged: flaggedDuplicates.map((i) => i.number),
    doneParents: doneParents.map((i) => i.number),
    closedWithMissingEvidence: acGaps,
    evidenceThatDoesNotBelong: badEvidence,
    claimedButQuiet: quietClaims.map(({ number, ageDays }) => ({ number, ageDays })),
    activeClaims,
    flow,
    coverage,
    repairableFindings,
    legacyTrackers: legacyFound,
    truncatedSections: [...truncated],
  };

  if (flags.json) {
    print(deps.stdout, JSON.stringify(data, null, 2));
    return truncated.size || acGaps.length || badEvidence.length ? EXIT_CODES.INCOMPLETE : EXIT_CODES.OK;
  }

  const list = (nums) => (nums.length ? ' — ' + nums.map((x) => '#' + x).join(' ') : '');
  print(deps.stdout, `Backlog: ${n} open · budget ${settings.openIssueBudget} (${backlogStatus})`);
  print(deps.stdout, `Budget counts: ${budgetBasis(settings)}`);
  print(deps.stdout, `Waiting on you (needs:owner): ${waiting.length}${list(data.waitingOnYou)}`);
  print(deps.stdout, `P0 open more than 24h: ${p0Old.length}${list(data.p0OpenOver24h)}`);
  print(deps.stdout, `Oldest open work: ${oldest.length ? oldest.map((o) => `#${o.number} ${o.title} (${o.ageDays}d)`).join('; ') : 'none'}`);
  print(deps.stdout, `Quietest open work: ${quietest.length ? quietest.map((o) => `#${o.number} ${o.title} (${o.quietDays}d)`).join('; ') : 'none'}`);
  print(deps.stdout, `No activity for 30+ days: ${stale.length}`);
  print(deps.stdout, `Untyped (no type: label): ${untyped.length}`);
  print(deps.stdout, `Verify checks overdue: ${verifyOverdue.length}${list(data.verifyOverdue)}`);
  print(deps.stdout, `Possible duplicates flagged at filing: ${flaggedDuplicates.length}${list(data.possibleDuplicatesFlagged)}`);
  print(deps.stdout, `Open parents whose children are all closed: ${doneParents.length}${list(data.doneParents)}`
    + (doneParents.length ? "\n  (check each parent's own criteria before closing — closed children don't mean it is done)" : ''));
  const closedWindowLabel = flags.since === undefined ? 'last 7d' : `since ${sinceDate.slice(0, 10)}`;
  const fmt = (value, unit) => (value === null ? 'n/a' : `${value}${unit}`);
  print(deps.stdout, `Flow (${closedWindowLabel}${flow.partial ? ', PARTIAL: the closed-issue list could not be read' : ''}): ${flow.finished} finished (${flow.finishedPerDay}/day${flow.unread ? `, ${flow.unread} unread so left out of the other figures` : ''}); claim to close median ${fmt(flow.claimToCloseHoursMedian, 'h')} (${flow.claimToCloseSamples} claimed); reopened ${flow.reworkReopened}; open age median ${fmt(flow.openAgeDaysMedian, 'd')}, p90 ${fmt(flow.openAgeDaysP90, 'd')}; waiting on owner median ${fmt(flow.ownerWaitDaysMedian, 'd')} (${flow.ownerWaitCount})`);
  print(deps.stdout, `Closed as done (${closedWindowLabel}) with missing or incomplete acceptance evidence: ${acGaps.length}${list(acGaps.map((g) => g.number))}`);
  print(deps.stdout, `Closed-as-done review coverage: ${coverage.closedAsDone.examined}/${coverage.closedAsDone.eligible} examined (${coverage.closedAsDone.callsUsed} gh invocations${coverage.closedAsDone.complete ? ', complete' : ', incomplete'})`);
  print(deps.stdout, `Evidence that doesn't belong: ${badEvidence.length}${badEvidence.length ? ' — ' + badEvidence.map((b) => `#${b.issue}(PR #${b.pr}: ${b.reason})`).join(' ') : ''}`);
  print(deps.stdout, `Claimed but quiet ${settings.staleClaimDays}+ days: ${quietClaims.length}${quietClaims.length ? ' — ' + quietClaims.map((q) => `#${q.number}(${q.ageDays}d)`).join(' ') : ''}`);
  print(deps.stdout, `Quiet-claims review coverage: ${coverage.quietClaims.examined}/${coverage.quietClaims.eligible} examined (${coverage.quietClaims.callsUsed} gh invocations${coverage.quietClaims.complete ? ', complete' : ', incomplete'})`);
  for (const finding of repairableFindings) print(deps.stdout, `Repair #${finding.number}: ${finding.repair}`);
  print(deps.stdout, `Legacy trackers present: ${legacyFound.length ? legacyFound.join(', ') + ' — migrate or retire' : 'none'}`);
  if (truncated.size) {
    print(deps.stdout, `Note: some sections were incomplete or truncated: ${[...truncated].join('; ')}`);
    if (truncated.has('closed-as-done review')) {
      print(deps.stdout, 'Next: rerun with a narrower --since date until the closed-as-done coverage is complete.');
    }
    if (truncated.has('quiet-claims review')) {
      print(deps.stdout, 'Next: repair the quiet-claim candidate search or rerun after GitHub search is complete; no partial quiet-claim result is actionable.');
    }
  }

  return truncated.size || acGaps.length || badEvidence.length ? EXIT_CODES.INCOMPLETE : EXIT_CODES.OK;
}

function cmdSetup(args, flags, deps) {
  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;
  const repoRoot = findRepoRoot(deps);

  const labelsArgs = ['api', `repos/${repo}/labels?per_page=100`, '--paginate'];
  const existingResult = deps.gh(labelsArgs);
  if (!processSucceeded(existingResult)) {
    reportGhFailure(deps, labelsArgs, existingResult);
    return EXIT_CODES.GH_FAILURE;
  }
  const labelsParsed = readPaginated(existingResult, 'label list', (item) => isRecord(item) && typeof item.name === 'string');
  if (!labelsParsed.ok) {
    print(deps.stderr, msg('label list returned incomplete data', labelsParsed.reason, 'repair the GitHub response and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  const existingNames = new Set(labelsParsed.value.map((l) => l.name));
  const missingLabels = LABELS.filter((l) => !existingNames.has(l.name));
  const labelCommands = missingLabels.map((l) => ['label', 'create', l.name, '--repo', repo, '--color', l.color, '--description', l.description]);

  const templateDir = join(repoRoot, '.github', 'ISSUE_TEMPLATE');
  const toCopy = [];
  const skipped = [];
  for (const kind of Object.keys(KINDS)) {
    const file = KINDS[kind].template;
    const target = join(templateDir, file);
    if (deps.fs.existsSync(target)) skipped.push(file);
    else toCopy.push({ file, source: join(SKILL_TEMPLATES_DIR, file), target });
  }

  if (flags['dry-run']) {
    printDryRun(deps, labelCommands);
    for (const t of toCopy) print(deps.stdout, `  create ${t.target}`);
    if (skipped.length) print(deps.stdout, `Templates already present, left untouched: ${skipped.join(', ')}`);
    printLegacyLine(deps, repoRoot);
    return EXIT_CODES.OK;
  }

  for (const cmdArgs of labelCommands) {
    const outcome = execMutation(deps, cmdArgs);
    if (!outcome.ok) return outcome.code;
  }
  if (toCopy.length && deps.fs.mkdirSync) deps.fs.mkdirSync(templateDir, { recursive: true });
  for (const t of toCopy) deps.fs.writeFileSync(t.target, deps.fs.readFileSync(t.source, 'utf8'));

  print(deps.stdout, `Labels created: ${missingLabels.length} (already had ${LABELS.length - missingLabels.length}).`);
  print(deps.stdout, `Templates created: ${toCopy.map((t) => t.file).join(', ') || 'none'}.`);
  if (skipped.length) print(deps.stdout, `Templates already present, left untouched: ${skipped.join(', ')}.`);
  printLegacyLine(deps, repoRoot);
  return EXIT_CODES.OK;
}

function printLegacyLine(deps, repoRoot) {
  const found = findLegacyTrackers(deps, repoRoot);
  print(deps.stdout, found.length ? `Legacy trackers present: ${found.join(', ')} — migrate or retire.` : 'Legacy trackers present: none.');
}

function printHelp(deps) {
  const lines = [
    'issue.mjs — zero-dependency GitHub issue CLI for the track-work skill.',
    '',
    'Commands:',
    '  new <kind> "<title>" [--parent N] [--blocked-by N,M] [--priority P0|P1] [--body-file F] [--reconcile-key K] [--dry-run] [--repo O/R]',
    '  claim <N> [--as "<identity>"] [--owner-file F] [--provider P] [--host H] [--session S] [--orchestrator O] [--dry-run] [--repo O/R]',
    '      (the four fields are optional and informational; they default from TRACK_WORK_PROVIDER/HOST/SESSION/ORCHESTRATOR and never affect ownership)',
    '  lease <N> --json [--repo O/R] (read-only active claimant identity, token and owner record)',
    '  claims [--json] [--within-hours N] [--repo O/R] (read-only list of every active claim: issue, identity, claimed-at, last activity, age, live/idle/stale label (labels never move a claim); 1 search + 1 comments call per issue with a claim comment; --within-hours N lists only issues updated in the last N hours)',
    '  ready [--limit N] [--json] [--repo O/R] (read-only: issues you can start now, P0 then P1 then oldest; `claim` stays the gate)',
    '  sweep [--apply] [--json] [--repo O/R] (read-only, with or without --apply: never releases a claim; lists quiet claims as held with the handoff route, and parents the close gate would pass, with the command)',
    '  eligible <N> --json [--as "<identity>"] [--owner-file F] [--repo O/R] (read-only issue and lease admission snapshot)',
    '  owner <N> --owner NAME --next ACTION --acknowledged RECEIPT [--dry-run] [--repo O/R] (durable delivery owner)',
    '  log <N> <finding|handoff|verified|blocked> ["<text>"] [--text-file F|-] [--blocker-key K] [--claim-token T] [--state ready|waiting #N|waiting until YYYY-MM-DD|owner|verify #N (handoff)] [--dry-run] [--repo O/R]',
    '  state <N> "<value>" [--dry-run] [--repo O/R] (records the next state of an open issue nobody holds, in the form `log --state` takes; changes nothing if the issue is claimed)',
    '  close <N> --done "<text>" [--text-file F|-] [--success "<text>"] [--deferred-to M] [--dry-run] [--repo O/R]',
    '  close <N> --not-planned --why "<text>" [--text-file F|-] [--dry-run] [--repo O/R]',
    '  close <N> --duplicate-of M [--dry-run] [--repo O/R]',
    '  answer <N> --read-as "<what it decides>" (--said "<the owner exact words>" [--from "<where>"] | --source <owner comment URL>) [--dry-run] [--repo O/R]',
    '  link <N> [--parent M] [--blocked-by M,K] [--dry-run] [--repo O/R]',
    '  report [--json] [--since YYYY-MM-DD] [--repo O/R]',
    '  report --claims-only [--json] [--repo O/R] (quiet-claim audit only)',
    '  setup [--dry-run] [--repo O/R]',
    '  help | --help',
    '',
    `Kinds: ${Object.keys(KINDS).join(', ')}`,
    '',
    'Exit codes:',
    '  0 ok',
    '  1 GitHub failed',
    '  2 usage error',
    '  3 draft written — fill it in and re-run',
    '  4 claimed by someone else',
    '  5 internal error',
    '  6 incomplete proof or coverage',
    '  7 mutation succeeded but ownership confirmation was incomplete — do not retry; re-read the issue',
    '  8 mutation outcome ambiguous or partially applied — do not retry; reconcile the issue first',
  ];
  for (const l of lines) print(deps.stdout, l);
}

// --- Dispatch ---

// C0/C1 controls (includes CR, LF, NEL, DEL) plus the Unicode line and paragraph separators.
const CLAIM_IDENTITY_FORBIDDEN = /\p{Cc}|\p{Zl}|\p{Zp}/u;

const COMMANDS = { new: cmdNew, claim: cmdClaim, lease: cmdLease, claims: cmdClaims, ready: cmdReady, sweep: cmdSweep, eligible: cmdEligible, owner: cmdOwner, log: cmdLog, state: cmdState, close: cmdClose, answer: cmdAnswer, link: cmdLink, report: cmdReport, setup: cmdSetup };

export async function run(argv, deps) {
  if (argv.includes('--claims-only') && argv[0] !== 'report') {
    printUsage(deps, '--claims-only is only valid with report', 'quiet-claim review is a report-only audit mode',
      'use report --claims-only');
    return EXIT_CODES.USAGE_ERROR;
  }
  if (argv[0] === 'help' || argv.includes('--help')) {
    printHelp(deps);
    return EXIT_CODES.OK;
  }
  const parsed = parseArgv(argv);
  if (parsed.error) {
    printUsage(deps, parsed.error, 'the command line could not be understood',
      'check the flag spelling and its value');
    return EXIT_CODES.USAGE_ERROR;
  }
  const { positional, flags } = parsed;
  if (typeof flags.as === 'string' && CLAIM_IDENTITY_FORBIDDEN.test(flags.as)) {
    printUsage(deps, '--as contains a control character or line separator',
      'the claim identity is written into line-oriented comments and compared exactly, so a line break could forge a claim line',
      'pass a single-line label without control characters');
    return EXIT_CODES.USAGE_ERROR;
  }
  const command = positional[0];
  const handler = COMMANDS[command];
  if (!handler) {
    printUsage(deps, `'${command ?? ''}' is not a known command`, 'issue.mjs only understands a fixed set of commands',
      `use one of: ${Object.keys(COMMANDS).join(', ')}`);
    return EXIT_CODES.USAGE_ERROR;
  }
  try {
    return handler(positional.slice(1), flags, deps);
  } catch (e) {
    print(deps.stderr, msg('an internal error occurred', String((e && e.message) || e),
      'report this with the command you ran'));
    return EXIT_CODES.INTERNAL_ERROR;
  }
}

// --- CLI entry ---

export function runProcess(cmd, args, opts = {}) {
  const dir = nodeFs.mkdtempSync(join(os.tmpdir(), 'track-work-gh-'));
  const stdoutPath = join(dir, 'stdout');
  const stderrPath = join(dir, 'stderr');
  const stdoutFd = nodeFs.openSync(stdoutPath, 'w');
  const stderrFd = nodeFs.openSync(stderrPath, 'w');
  let r;
  try {
    r = spawnSync(cmd, args, { input: opts.input, stdio: ['pipe', stdoutFd, stderrFd] });
  } finally {
    nodeFs.closeSync(stdoutFd);
    nodeFs.closeSync(stderrFd);
  }
  const stdout = nodeFs.readFileSync(stdoutPath, 'utf8');
  const stderr = nodeFs.readFileSync(stderrPath, 'utf8');
  try { nodeFs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort cleanup */ }
  return {
    status: r.status,
    signal: r.signal || null,
    error: r.error || null,
    stdout,
    stderr,
  };
}

// Claims-only reads are the sole async GitHub path. Keep each response in a private temporary
// directory, capture both streams before cleanup, and let callers parse only after this resolves.
export async function runProcessAsync(cmd, args, _opts = {}, io = {}) {
  const fs = io.fs || nodeFs;
  const tmpdir = os.tmpdir;
  const spawnChild = io.spawn || spawn;
  let dir = null;
  let stdoutFd = null;
  let stderrFd = null;
  let stdout = '';
  let stderr = '';
  let status = null;
  let signal = null;
  let errorCode = null;
  let stage = 'scratch';

  const close = (key) => {
    const fd = key === 'stdout' ? stdoutFd : stderrFd;
    if (fd === null) return;
    try {
      fs.closeSync(fd);
      if (key === 'stdout') stdoutFd = null;
      else stderrFd = null;
    } catch {
      errorCode ||= 'capture-failed';
    }
  };

  try {
    dir = fs.mkdtempSync(join(tmpdir(), 'track-work-gh-'));
    fs.chmodSync(dir, 0o700);
    stdoutFd = fs.openSync(join(dir, 'stdout'), 'w', 0o600);
    stderrFd = fs.openSync(join(dir, 'stderr'), 'w', 0o600);
    stage = 'spawn';

    let child;
    try {
      child = spawnChild(cmd, args, { stdio: ['ignore', stdoutFd, stderrFd], windowsHide: true });
    } catch {
      errorCode = 'spawn-failed';
    }
    if (child) {
      const outcome = await new Promise((resolve) => {
        let spawnError = false;
        child.once('error', () => { spawnError = true; });
        child.once('close', (code, childSignal) => resolve({ code, signal: childSignal || null, spawnError }));
      });
      status = outcome.code;
      signal = outcome.signal;
      if (outcome.spawnError) errorCode = 'spawn-failed';
    }

    if (!errorCode) {
      stage = 'capture';
      close('stdout');
      close('stderr');
      if (!errorCode) {
        stdout = fs.readFileSync(join(dir, 'stdout'), 'utf8');
        stderr = fs.readFileSync(join(dir, 'stderr'), 'utf8');
      }
    }
  } catch {
    errorCode ||= stage === 'spawn' ? 'spawn-failed' : stage === 'capture' ? 'capture-failed' : 'temp-failed';
  } finally {
    close('stdout');
    close('stderr');
    if (dir !== null) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        errorCode = 'cleanup-failed';
      }
    }
  }

  return {
    status,
    signal,
    error: errorCode ? { code: errorCode } : null,
    stdout,
    stderr,
  };
}

function isMainModule(moduleUrl, invokedPath) {
  if (!invokedPath) return false;
  const evalMode = process.execArgv.some((arg) => (
    arg === '-e' || arg === '--eval' || arg.startsWith('--eval=')
    || arg === '-p' || arg === '--print' || arg.startsWith('--print=')
  ));
  if (evalMode) return false;
  try {
    return nodeFs.realpathSync(fileURLToPath(moduleUrl)) === nodeFs.realpathSync(invokedPath);
  } catch {
    return false;
  }
}

// Hosts that need an authenticated gh wrapper set TRACK_WORK_GH (or the older FIGHTCARD_GH alias).
// LEGACY_GH_CANDIDATES keeps one FightCard host path working until those hosts set the variable;
// delete it then. Other machines skip it because the file does not exist.
const LEGACY_GH_CANDIDATES = ['/Library/Application Support/FightCard/bin/gh'];

export function resolveGhBin(env = process.env, exists = nodeFs.existsSync) {
  // Commissioned hosts may use an authenticated wrapper; never fall back after its failure.
  const configured = env.TRACK_WORK_GH || env.FIGHTCARD_GH;
  if (configured) return configured;
  for (const candidate of [...LEGACY_GH_CANDIDATES, '/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh']) {
    if (exists(candidate)) return candidate;
  }
  return 'gh';
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const ghBin = resolveGhBin();
  const realDeps = {
    gh: (args, opts) => runProcess(ghBin, args, opts),
    ghAsync: (args, opts) => runProcessAsync(ghBin, args, opts),
    git: (args, opts) => runProcess('git', args, opts),
    fs: nodeFs,
    now: () => new Date(),
    cwd: () => process.cwd(),
    stdout: process.stdout,
    stderr: process.stderr,
    tmpdir: () => os.tmpdir(),
    scriptPath: () => {
      try { return nodeFs.realpathSync(process.argv[1]); } catch { return process.argv[1] || 'issue.mjs'; }
    },
  };
  run(process.argv.slice(2), realDeps).then((code) => {
    process.exitCode = code;
  });
}
