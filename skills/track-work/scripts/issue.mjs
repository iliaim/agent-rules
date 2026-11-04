#!/usr/bin/env node
// issue.mjs — zero-dependency GitHub issue CLI for the track-work skill.
//
// Usage:
//   node issue.mjs new <kind> "<title>" [--parent N] [--blocked-by N,M] [--priority P0|P1]
//                     [--body-file F] [--dry-run] [--repo O/R]
//   node issue.mjs claim <N> [--as "<identity>"] [--owner-file F] [--dry-run] [--repo O/R]
//   node issue.mjs log <N> <finding|handoff|verified|blocked> "<text>" [--dry-run] [--repo O/R]
//   node issue.mjs close <N> --done "<text>" [--success "<text>"] [--deferred-to M] [--dry-run] [--repo O/R]
//   node issue.mjs close <N> --not-planned --why "<text>" [--dry-run] [--repo O/R]
//   node issue.mjs close <N> --duplicate-of M [--dry-run] [--repo O/R]
//   node issue.mjs link <N> [--parent M] [--blocked-by M,K] [--dry-run] [--repo O/R]
//   node issue.mjs report [--json] [--since YYYY-MM-DD] [--repo O/R]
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

import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as nodeFs from 'node:fs';
import * as os from 'node:os';
import { join, dirname, basename, parse as parsePath, posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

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
// Lanes `openIssueBudgetCounts` may name. Same rules as the FightCard scripts/backlog-health.mjs.
const BUDGET_LANES = ['now', 'waiting', 'decisions', 'alerts'];
const PINNED_BACKLOG_TITLE = 'Backlog health';
const CLOSED_STATE_REASONS = new Set([null, 'completed', 'not_planned', 'duplicate']);
const VALUE_FLAGS = new Set([
  '--parent', '--blocked-by', '--priority', '--body-file', '--repo',
  '--done', '--deferred-to', '--why', '--duplicate-of', '--as', '--success', '--reconcile-key',
  '--since', '--owner-file',
]);
const BOOL_FLAGS = new Set(['--dry-run', '--json', '--not-planned']);
const DAY = 86400000;
// A claim with no comment and no claimant commit for this long yields, even inside staleClaimDays.
const IDLE_CLAIM_MS = 6 * 3600000;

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

function safeProcessFailureCode(result) {
  if (!result) return 'process-no-result';
  if (result.error) {
    const allowedCodes = new Set(['E2BIG', 'EACCES', 'EAGAIN', 'EBADF', 'ECHILD', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'EINTR', 'EINVAL', 'EIO', 'EISDIR', 'EMFILE', 'EMLINK', 'ENAMETOOLONG', 'ENETDOWN', 'ENETUNREACH', 'ENFILE', 'ENOENT', 'ENOEXEC', 'ENOMEM', 'ENOSPC', 'ENOTDIR', 'ENOTEMPTY', 'ENOTSOCK', 'ENOTSUP', 'EPERM', 'EPIPE', 'EROFS', 'ETIMEDOUT', 'EEXIST']);
    const code = result.error.code;
    return `process-error-${allowedCodes.has(code) ? code : 'unknown'}`;
  }
  if (result.signal) {
    const signals = new Set(['SIGABRT', 'SIGALRM', 'SIGBUS', 'SIGCHLD', 'SIGCONT', 'SIGFPE', 'SIGHUP', 'SIGILL', 'SIGINT', 'SIGKILL', 'SIGPIPE', 'SIGQUIT', 'SIGSEGV', 'SIGSTOP', 'SIGTERM', 'SIGTRAP', 'SIGTSTP', 'SIGTTIN', 'SIGTTOU', 'SIGUSR1', 'SIGUSR2', 'SIGXCPU', 'SIGXFSZ', 'SIGVTALRM', 'SIGPROF', 'SIGWINCH', 'SIGIO', 'SIGSYS']);
    return `process-signal-${signals.has(result.signal) ? result.signal : 'unknown'}`;
  }
  return `process-exit-${Number.isInteger(result.status) && result.status >= 0 && result.status <= 255 ? result.status : 'unknown'}`;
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
    return { ok: false, code: 'malformed-json', reason: `${label}: malformed JSON (${error.message})` };
  }
}

function readPaginated(result, label, isItem = () => true, { requireSlurp = false } = {}) {
  const parsed = readJsonValue(result, label);
  if (!parsed.ok) return parsed;
  if (!Array.isArray(parsed.value)) return { ok: false, reason: `${label}: expected an array of pages` };

  // `gh api --paginate --slurp` returns an array of arrays. The plain-array compatibility path is
  // retained only for non-production injected callers; production readers request requireSlurp.
  if (requireSlurp && parsed.value.some((item) => !Array.isArray(item))) {
    return { ok: false, reason: `${label}: expected slurped pages` };
  }
  const pages = parsed.value.length === 0
    ? []
    : parsed.value.every(Array.isArray)
      ? parsed.value.flat()
      : parsed.value.every(isRecord)
        ? parsed.value
        : null;
  if (pages === null) return { ok: false, reason: `${label}: mixed or malformed page shape` };
  const invalid = pages.findIndex((item) => !isItem(item));
  if (invalid !== -1) return { ok: false, reason: `${label}: malformed item at index ${invalid}` };
  return { ok: true, value: pages };
}

function issueSearchArgs(repo, state, since = null) {
  const filters = [`repo:${repo}`, 'is:issue', `state:${state}`];
  if (since) filters.push(`closed:>=${since.slice(0, 10)}`);
  const query = encodeURIComponent(filters.join(' '));
  return ['api', `search/issues?q=${query}&per_page=100`, '--paginate', '--slurp'];
}

function quietClaimSearchArgs(repo) {
  const query = encodeURIComponent(`repo:${repo} is:issue state:open in:comments "Log · claimed:"`);
  return ['api', `search/issues?q=${query}&per_page=100`, '--paginate', '--slurp'];
}

function readIssueSearch(result, label, { closed = false, repo } = {}) {
  const parsed = readJsonValue(result, label);
  if (!parsed.ok) return parsed;
  if (!Array.isArray(parsed.value) || parsed.value.length === 0) {
    return { ok: false, code: 'malformed-envelope', reason: `${label}: expected slurped search envelopes` };
  }
  const pages = parsed.value;
  if (pages.some((page) => !isRecord(page))) {
    return { ok: false, code: 'malformed-envelope', reason: `${label}: expected slurped search envelopes` };
  }
  if (pages.some((page) => typeof page.incomplete_results !== 'boolean')) {
    return { ok: false, code: 'malformed-envelope', reason: `${label}: malformed incomplete-results flag` };
  }
  if (pages.some((page) => page.incomplete_results)) {
    return { ok: false, code: 'incomplete', reason: `${label}: GitHub search marked the result incomplete` };
  }
  if (pages.some((page) => !Array.isArray(page.items)
    || !isNonNegativeInteger(page.total_count))) {
    return { ok: false, code: 'malformed-envelope', reason: `${label}: malformed search envelope` };
  }
  const expectedCount = pages[0]?.total_count ?? 0;
  if (pages.some((page) => page.total_count !== expectedCount)) {
    return { ok: false, code: 'malformed-envelope', reason: `${label}: search page totals disagree` };
  }
  if (expectedCount > 1000) {
    return { ok: false, code: 'over1000', reason: `${label}: search result exceeds GitHub's 1000-result ceiling` };
  }
  const items = pages.flatMap((page) => page.items);
  if (expectedCount !== items.length) {
    return { ok: false, code: 'truncated', reason: `${label}: search result is truncated (${items.length} of ${expectedCount} items)` };
  }
  const invalid = items.findIndex((item) => !isIssueListItem(item, { closed, repo })
    || (item.pull_request !== undefined && item.pull_request !== null));
  if (invalid !== -1) return { ok: false, code: 'invalid-item', reason: `${label}: malformed issue-only item at index ${invalid}` };
  const seenNumbers = new Set();
  const duplicate = items.findIndex((item) => {
    if (seenNumbers.has(item.number)) return true;
    seenNumbers.add(item.number);
    return false;
  });
  if (duplicate !== -1) return { ok: false, code: 'duplicate', reason: `${label}: duplicate issue number at index ${duplicate}` };
  return { ok: true, value: items };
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

function validatePullRequestPointers(repo, issueNumber, text, deps) {
  for (const ref of pullRequestReferences(text, repo)) {
    if (ref.host !== 'github.com' || ref.repo !== repo.toLowerCase()) {
      print(deps.stdout, msg(
        'closure evidence references a different PR repository or host',
        'the referenced change cannot prove this issue was delivered here',
        'link a merged PR from this repository, or defer the criterion to Verify'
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
    if (!parsed.ok || !parsed.value.merged_at || !positivelyReferencesIssue(parsed.value.title || '', parsed.value.body || '', issueNumber, repo)) {
      print(deps.stdout, msg(
        `PR #${ref.number} is not valid closure evidence`,
        'the PR must be merged and reference this issue',
        'link the merged PR that delivered this issue, or defer the criterion to Verify'
      ));
      return false;
    }
  }
  return true;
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
    // A parenthesized metadata reference has its own scope, as in "not GitHub
    // Actions (Refs #7)". Directly negating that metadata still denies linkage.
    const explicitReferenceMarker = /\(\s*(?:refs?|references)\s*:?\s*$/i.test(beforeOnLine);
    const negatedReferenceMarker = /\b(?:not|never|unrelated(?:\s+to)?)\s*(?:(?:address|resolve|fix|relate|related|close|deliver|implement|reference|referencing|refer|referring|apply|cover|touch|see)\b[^();.\n]*)?\(\s*(?:refs?|references)\s*:?\s*$/i.test(beforeOnLine);
    const negatedBefore = /\b(?:unrelated(?:\s+to)?|does\s+not|doesn't|do\s+not|did(?:n't| not)|won(?:'t| not)|would(?:n't| not)|is(?:n't| not)|are(?:n't| not)|was(?:n't| not)|were(?:n't| not)|not)\b/i.test(beforeOnLine);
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
  return lines.slice(end + 1).join('\n').replace(/^\n+/, '');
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
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/);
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

function repairHintForQuietClaim(repo, finding) {
  return `run "issue.mjs claim ${finding.number} --repo ${repo}"; it will refuse a fresh claim and allow takeover only when the configured quiet threshold is met.`;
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

  if (required.includes('Acceptance criteria') && sections['Acceptance criteria'] !== undefined) {
    for (const rawLine of sections['Acceptance criteria'].split('\n')) {
      const line = rawLine.trim();
      if (!line.startsWith('- [')) continue;
      if (!/^- \[[ xX]\] AC\d+:/.test(line)) {
        gaps.push({
          what: `an acceptance-criteria line is not numbered: "${line}"`,
          fix: 'use the form `- [ ] AC<n>: <text>`',
          example: '- [ ] AC1: the fix stops the crash on reload',
        });
      }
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

// --- Acceptance-criteria / evidence helpers (shared by `close` and `report`) ---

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

function resolveAcceptanceDecisions(body, repo, issueNumber, requiredACs, deps, request = deps.gh) {
  const parsed = parseAcceptanceDecisions(body, requiredACs);
  if (parsed.malformed.length) {
    return { ok: false, reason: parsed.malformed.join('; ') };
  }
  if (!parsed.decisions.size) return { ok: true, decisions: parsed.decisions, answer: null };

  const answer = String((String(body || '').match(/^Answer:\s*(.+)$/im) || [])[1] || '').trim();
  if (!answer || isEmptyOrPlaceholder(answer)) {
    return { ok: false, reason: 'an Acceptance decisions section requires an Answer pointer' };
  }
  const pointer = validateIssuePointers(repo, issueNumber, answer, deps, request);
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
  // Explicit absence of errors can be a positive observation; other negative and zero states
  // (such as zero tests or missing proof) remain disqualifying.
  const outcomeText = value.replace(/\b(?:zero|no|without)\s+errors\b/gi, 'clean outcome');
  const negative = /\b(?:no|not|never|without|pending|tbd|todo|unknown|unverified|unconfirmed|unchecked|unvalidated|impossible|unattainable|fail(?:ure|ed|ing|s)?|inconclusive|error|missing|blocked|did(?:n't| not)|does(?:n't| not)|do(?:n't| not)|is(?:n't| not)|are(?:n't| not)|was(?:n't| not)|were(?:n't| not)|would(?:n't| not)|won(?:'t| not)|could(?:n't| not)|should(?:n't| not)|has(?:n't| not)|have(?:n't| not)|cannot|can't|unable|unavailable|broken|zero)\b/i.exec(outcomeText);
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

function pullRequestReferences(text, defaultRepo = null) {
  const refs = [];
  const re = /https?:\/\/([^/\s]+)\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)\b/gi;
  let match;
  while ((match = re.exec(String(text)))) {
    const host = match[1].toLowerCase();
    refs.push({ host: host === 'www.github.com' ? 'github.com' : host, repo: match[2].toLowerCase(), number: match[3] });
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
  const args = ['api', timelineUrl, '--paginate', '--slurp'];
  const result = request(args);
  if (!processSucceeded(result)) {
    reportGhFailure(deps, args, result);
    return { ok: false };
  }
  const parsed = readPaginated(result, 'issue timeline', isTimelineEvent, { requireSlurp: true });
  if (!parsed.ok) {
    print(deps.stderr, msg('issue timeline returned incomplete data', parsed.reason, 'repair the GitHub response and retry'));
    return { ok: false };
  }
  const reopenTimes = parsed.value
    .filter((event) => event.event.toLowerCase() === 'reopened')
    .map((event) => Date.parse(event.created_at))
    .filter(Number.isFinite);
  return { ok: true, time: reopenTimes.length ? Math.max(...reopenTimes) : -Infinity };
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

function isValidDeferredVerify(issue, repo, parentNumber, successText, missingACs = []) {
  if (!issue || !['open', 'closed'].includes(issue.state) || !/^Verify:\s+/i.test(issue.title || '')) return false;
  if (!deferredParentMatches(issue, repo, parentNumber)) return false;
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

function isValidDeferredClosureTarget(issue, repo, parentNumber, parentIssue, missingACs) {
  if (!issue || !['open', 'closed'].includes(issue.state) || !/^Verify:\s+/i.test(issue.title || '')) return false;
  if (!deferredParentMatches(issue, repo, parentNumber)) return false;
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
        warning: passed && !hasPositiveEvidenceContext(line) ? line.replace(/^Log · verified:\s*/, '').trim() : null,
      });
    }
  }

  const verifiedACs = new Set();
  const verifiedComments = new Set();
  const wordingWarnings = [];
  for (const [ac, { passed, comment, warning }] of states) {
    if (!passed) continue;
    verifiedACs.add(ac);
    verifiedComments.add(comment);
    if (warning) wordingWarnings.push(warning);
  }
  return { verifiedACs, verifiedComments: [...verifiedComments], wordingWarnings };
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

// Lane of an open issue: Alerts, then Waiting, then Decisions, then Now (same order as backlog-health).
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

// Fetches the exact same open-issue count `report` computes. Failures have finite safe codes;
// never expose process stderr or parser messages because they can contain response data.
function fetchOpenBacklogCount(deps, repo, settings) {
  const args = issueSearchArgs(repo, 'open');
  const r = deps.gh(args);
  const parsed = readIssueSearch(r, 'open backlog', { repo });
  if (!parsed.ok) return { ok: false, reason: processSucceeded(r) ? (parsed.code || 'malformed-envelope') : safeProcessFailureCode(r) };
  return { ok: true, count: budgetCountedIssues(parsed.value, settings).length };
}

function printBacklogLine(deps, repo, settings) {
  const result = fetchOpenBacklogCount(deps, repo, settings);
  if (!result.ok) {
    print(deps.stdout, msg('the backlog line could not be computed', 'the open-issue count could not be fetched', 'run `issue.mjs report` to retry'));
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
    print(deps.stdout, `Warning: backlog count unavailable (${result.reason}); the mutation succeeded, do not retry it. Run issue.mjs report for the audited count.`);
    return EXIT_CODES.OK;
  }
  const { status } = backlogStatusLine(result.count, settings.openIssueBudget);
  print(deps.stdout, `Backlog: ${result.count} open · budget ${settings.openIssueBudget} (${status})`);
  return EXIT_CODES.OK;
}

// --- Claim identity / staleness (shared by `claim` and `report`) ---

function computeIdentity(flags, deps) {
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

// Caller-supplied correlation metadata; no provider lookup or liveness inference.
function validClaimOwner(value, versioned = false) {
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

function claimOwnerFromBody(body) {
  const lines = String(body || '').split('\n').filter((line) => /^\s*Claim\s+owner\s*:/i.test(line));
  if (!lines.length) return { owner: null, ownerStatus: 'legacy' };
  if (lines.length !== 1 || !lines[0].startsWith('Claim owner: ')) return { owner: null, ownerStatus: 'invalid' };
  try {
    const owner = JSON.parse(lines[0].slice('Claim owner: '.length));
    if (validClaimOwner(owner, true)) return { owner, ownerStatus: 'valid' };
  } catch { /* Invalid metadata must not acquire legacy same-display privileges. */ }
  return { owner: null, ownerStatus: 'invalid' };
}

function sameClaimOwner(left, right) {
  return !!left && !!right && ['provider', 'nativeId', 'host', 'cwd', 'projectId']
    .every((key) => left[key] === right[key]);
}

function claimIdentityFromBody(body) {
  const m = (body || '').match(/^Log · claimed: ([^\n]+)(?:\n|$)/);
  if (!m) return null;
  return m[1].replace(/ \(took over a claim quiet since [^)]+\)$/, '');
}

// Returns null when the issue has no active (unreleased) claim, else
// { identity, earliest (the claim comment), lastCommentAt (ms epoch) }.
function activeClaimStatus(comments) {
  const handoffs = comments
    .filter((c) => (c.body || '').startsWith('Log · handoff'))
    .map((comment, index) => ({ comment, index }))
    .sort((a, b) => {
      const timeDiff = new Date(a.comment.created_at) - new Date(b.comment.created_at);
      if (timeDiff) return timeDiff;
      if (Number.isInteger(a.comment.id) && Number.isInteger(b.comment.id) && a.comment.id !== b.comment.id) {
        return a.comment.id - b.comment.id;
      }
      return a.index - b.index;
    })
    .map(({ comment }) => comment);
  const lastHandoffTime = handoffs.length ? new Date(handoffs[handoffs.length - 1].created_at).getTime() : -Infinity;
  const claims = comments
    .filter((c) => (c.body || '').startsWith('Log · claimed'))
    .filter((c) => new Date(c.created_at).getTime() > lastHandoffTime)
    .map((comment, index) => ({ comment, index }))
    .sort((a, b) => {
      const timeDiff = new Date(a.comment.created_at) - new Date(b.comment.created_at);
      if (timeDiff) return timeDiff;
      if (Number.isInteger(a.comment.id) && Number.isInteger(b.comment.id) && a.comment.id !== b.comment.id) {
        return a.comment.id - b.comment.id;
      }
      return a.index - b.index;
    })
    .map(({ comment }) => comment);
  if (!claims.length) return null;
  const earliest = claims[0];
  const lastCommentAt = comments.reduce((max, c) => Math.max(max, new Date(c.created_at).getTime()), 0);
  const latest = claims[claims.length - 1];
  return { identity: claimIdentityFromBody(latest.body), earliest, latest, lastCommentAt, ...claimOwnerFromBody(latest.body) };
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
  if (flags.priority) labels.push(`priority:${flags.priority}`);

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

// Did the claimant's branch get a commit after `sinceMs`? The claim identity starts with the branch.
// Returns true/false, or null when GitHub could not answer (the claim then holds).
// A branch that was never pushed (404/422) shows no commits: push or comment to keep a claim.
function claimantCommittedSince(deps, repo, identity, sinceMs) {
  const branch = String(identity || '').split(' · ')[0].trim();
  if (!branch || ['no branch', 'HEAD', 'main', 'master'].includes(branch)) return null;
  const since = new Date(sinceMs).toISOString();
  const r = deps.gh(['api', `repos/${repo}/commits?sha=${encodeURIComponent(branch)}&since=${encodeURIComponent(since)}&per_page=1`]);
  if (!processSucceeded(r)) return /\b(?:404|422)\b|Not Found|No commit found/i.test(`${r?.stderr || ''}${r?.stdout || ''}`) ? false : null;
  try {
    const list = JSON.parse(r.stdout);
    return Array.isArray(list) ? list.length > 0 : null;
  } catch {
    return null;
  }
}

function cmdClaim(args, flags, deps) {
  const n = parseIssueNumber(args[0]);
  if (n === null) {
    printUsage(deps, `'${args[0] ?? ''}' is not a valid issue number`, 'claim needs a specific issue',
      'run `issue.mjs claim <number>`');
    return EXIT_CODES.USAGE_ERROR;
  }

  let owner = null;
  if (flags['owner-file'] !== undefined) {
    try {
      const supplied = JSON.parse(deps.fs.readFileSync(flags['owner-file'], 'utf8'));
      if (!validClaimOwner(supplied)) throw new Error('invalid owner schema');
      owner = { version: 1, ...supplied };
    } catch {
      printUsage(deps, '--owner-file is not a valid owner record',
        'owner metadata requires provider, nativeId, host and absolute cwd, with optional projectId and version: 1',
        'supply a readable JSON file with those non-empty string fields and optional version: 1');
      return EXIT_CODES.USAGE_ERROR;
    }
  }

  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;
  const settings = loadSettingsForRepo(flags, repo, deps);
  if (settings.invalid) return EXIT_CODES.INCOMPLETE;
  const identity = computeIdentity(flags, deps);

  const commentsArgs = ['api', `repos/${repo}/issues/${n}/comments`, '--paginate', '--slurp'];
  const commentsResult = execGh(deps, commentsArgs);
  if (!commentsResult) return EXIT_CODES.GH_FAILURE;
  const parsedComments = readPaginated(commentsResult, 'claim comments', isIssueComment, { requireSlurp: true });
  if (!parsedComments.ok) {
    print(deps.stderr, msg('claim comments returned incomplete data', parsedComments.reason, 'repair the GitHub response and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  const active = activeClaimStatus(parsedComments.value);

  const claimToken = randomUUID();
  let body = `Log · claimed: ${identity}\nClaim token: ${claimToken}`;

  if (active) {
    if (active.ownerStatus === 'invalid') {
      print(deps.stderr, msg(`#${n} has an invalid or conflicting Claim owner record`,
        'ownership cannot be established from malformed metadata',
        're-read the claim, reconcile ownership explicitly and record a handoff before claiming'));
      return EXIT_CODES.CLAIM_LOST;
    }
    const sameOwner = owner ? sameClaimOwner(owner, active.owner)
      : active.ownerStatus === 'legacy' && active.identity === identity;
    if (sameOwner) {
      print(deps.stdout, `#${n} is already claimed by you — carrying on.`);
      return EXIT_CODES.OK;
    }
    const quietMs = deps.now().getTime() - active.lastCommentAt;
    const staleMs = settings.staleClaimDays * DAY;
    if (quietMs < staleMs) {
      const idle = quietMs >= IDLE_CLAIM_MS
        && claimantCommittedSince(deps, repo, active.identity, active.lastCommentAt) === false;
      if (!idle) {
        print(deps.stderr, msg(
          `#${n} was already claimed by ${active.identity} at ${active.earliest.created_at}`,
          'two agents working the same issue waste effort and can conflict',
          `pick another issue, reconcile ownership and record a handoff, or wait until the claim is idle 6 hours (no comment or commit) or ${settings.staleClaimDays} days quiet and re-run claim`
        ));
        return EXIT_CODES.CLAIM_LOST;
      }
      const idleSince = new Date(active.lastCommentAt).toISOString().slice(0, 16).replace('T', ' ') + 'Z';
      const previous = String(active.identity).replace(/\)/g, ']');
      print(deps.stdout, msg(
        `the claim on #${n} by ${active.identity} (since ${active.earliest.created_at}) is idle`,
        `no claimant comment or commit since ${idleSince}, which is >= 6 hours`,
        'it is being taken over'
      ));
      body = `Log · claimed: ${identity} (took over a claim quiet since ${idleSince}; idle 6h+, previously claimed by ${previous})\nClaim token: ${claimToken}`;
    } else {
      const quietSince = localDateString(new Date(active.lastCommentAt));
      print(deps.stdout, msg(
        `the claim on #${n} by ${active.identity} (since ${active.earliest.created_at}) is quiet`,
        `no comment since ${quietSince}, which is >= ${settings.staleClaimDays} days`,
        'it is being taken over'
      ));
      body = `Log · claimed: ${identity} (took over a claim quiet since ${quietSince})\nClaim token: ${claimToken}`;
    }
  }

  if (owner) body += `\nClaim owner: ${JSON.stringify(owner)}`;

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
  const confirmed = readPaginated(confirmComments, 'claim confirmation comments', isIssueComment, { requireSlurp: true });
  if (!confirmed.ok) {
    print(deps.stdout, 'Claim succeeded, but ownership confirmation is incomplete; do not retry the claim. Re-run claim after the issue is readable.');
    return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
  }
  const winner = activeClaimStatus(confirmed.value);
  const ownClaim = winner?.latest?.body.includes(`Claim token: ${claimToken}`) || false;
  if (!winner) {
    print(deps.stdout, 'Claim succeeded, but the final read is not yet authoritative; do not retry the claim. Re-read the issue after GitHub consistency catches up.');
    return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
  }
  const winnerMatches = owner ? sameClaimOwner(owner, winner.owner)
    : winner.ownerStatus === 'legacy' && winner.identity === identity;
  if (!winnerMatches || !ownClaim) {
    print(deps.stderr, msg(`claim for #${n} lost the final ownership check`, 'another claim was recorded after the write', 'continue only after re-reading the issue and confirming ownership'));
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

function deferredParentMatches(issue, repo, parentNumber) {
  const parent = issue?.parent || issue?.parent_issue;
  if (isRecord(parent)) return hasCanonicalIssueIdentity(parent, repo, parentNumber);
  if (typeof issue?.parent_issue_url === 'string') {
    return hasCanonicalIssueIdentity({ number: parentNumber, html_url: issue.parent_issue_url }, repo, parentNumber);
  }
  return false;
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

function cmdLog(args, flags, deps) {
  const [nRaw, event, text] = args;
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
  if (!text || !text.trim()) {
    printUsage(deps, 'no text was given for this log entry', 'a log entry with no content helps nobody',
      `run \`issue.mjs log ${n} ${event} "<text>"\``);
    return EXIT_CODES.USAGE_ERROR;
  }

  for (const warning of lintLogText(event, text)) print(deps.stdout, warning);

  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;
  const logKey = createHash('sha256').update(`${repo}\0${n}\0${event}\0${text}`).digest('hex').slice(0, 16);
  const commentBody = `Log · ${event}: ${text}\nLog key: ${logKey}`;
  const commentArgs = ['issue', 'comment', String(n), '--repo', repo, '--body', commentBody];

  if (flags['dry-run']) {
    printDryRun(deps, [commentArgs]);
    return EXIT_CODES.OK;
  }

  const commentsArgs = ['api', `repos/${repo}/issues/${n}/comments`, '--paginate', '--slurp'];
  const existing = execGh(deps, commentsArgs);
  if (!existing) return EXIT_CODES.GH_FAILURE;
  const parsedComments = readPaginated(existing, 'log comments', isIssueComment, { requireSlurp: true });
  if (!parsedComments.ok) {
    print(deps.stderr, msg('log comments returned incomplete data', parsedComments.reason, 'repair the GitHub response and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  if (parsedComments.value.some((comment) => comment.body.includes(`Log key: ${logKey}`))) {
    print(deps.stdout, `Already logged on #${n} with key ${logKey}; do not retry the mutation.`);
    return EXIT_CODES.OK;
  }

  const posted = execMutation(deps, commentArgs);
  if (!posted.ok) return posted.code;
  print(deps.stdout, `Logged on #${n}: ${posted.result.stdout.trim()}`);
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
  if (!deferredParentMatches(issue, repo, parentNumber)) problems.push(`the Verify issue is not an actual child of #${parentNumber} in ${repo}`);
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
    const commentsArgs = ['api', 'repos/' + repo + '/issues/' + n + '/comments', '--paginate', '--slurp'];
    const commentsResult = deps.gh(commentsArgs);
    if (!processSucceeded(commentsResult)) {
      reportGhFailure(deps, commentsArgs, commentsResult);
      return EXIT_CODES.GH_FAILURE;
    }
    const parsedComments = readPaginated(commentsResult, 'closure reconciliation comments', isIssueComment, { requireSlurp: true });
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
        const expectsAcceptanceCriteria = !/^(?:Verify|Decide|Investigate):\s+/i.test(issue.title || '')
          && (sections['Acceptance criteria'] !== undefined
            || ['type:bug', 'type:change', 'type:task'].some((label) => hasLabel(issue, label)));
        if (expectsAcceptanceCriteria && !requiredACs.size && !malformedACs.length) {
          print(deps.stdout, msg('the issue has no parseable acceptance criteria',
            'an existing closure marker cannot replace its acceptance contract',
            'restore the acceptance criteria before reconciling closure'));
          return EXIT_CODES.INCOMPLETE;
        }
        if (malformedACs.length) {
          print(deps.stdout, msg('the issue has malformed acceptance criteria', malformedACs.join('; '), 'repair the acceptance criteria before reconciling closure'));
          return EXIT_CODES.INCOMPLETE;
        }
        const decisions = resolveAcceptanceDecisions(issue.body || '', repo, n, requiredACs, deps);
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
        if (flags.done === undefined) {
          const { numbers: requiredACs } = parseAcceptanceCriteria(issue.body || '');
          const { verifiedACs } = extractVerifiedEvidence(currentEpochComments);
          missingACs = [...requiredACs].filter((ac) => !verifiedACs.has(ac));
        }
        const deferredResult = deps.gh(['api', `repos/${repo}/issues/${flags['deferred-to']}`]);
        if (!processSucceeded(deferredResult)) {
          reportGhFailure(deps, ['api', `repos/${repo}/issues/${flags['deferred-to']}`], deferredResult);
          return EXIT_CODES.GH_FAILURE;
        }
        const deferredParsed = readIssueFor(repo, Number(flags['deferred-to']), deferredResult, 'deferred Verify issue');
        if (!deferredParsed.ok || !isValidDeferredClosureTarget(deferredParsed.value, repo, n, issue, missingACs)) {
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
    const isDecisionIssue = /^(?:Decide|Investigate):\s+/i.test(issue.title || '');
    const isEpicIssue = hasLabel(issue, 'type:epic');
    const hasSuccessSection = sections['Success criteria'] !== undefined;
    if (/^Decide:\s+/i.test(issue.title || '')) {
      const answer = (issue.body || '').match(/^Answer:\s*(.+)$/im)?.[1] || '';
      if (!answer || isEmptyOrPlaceholder(answer) || !hasExternalDurablePointer(answer, n, repo)) {
        print(deps.stdout, msg('Decide issue has no recorded answer', 'a decision without an owner answer is not complete', 'write `Answer: <durable owner comment or decision-record link>` before closing'));
        return EXIT_CODES.INCOMPLETE;
      }
      if (!validateIssuePointers(repo, n, answer, deps).ok) {
        print(deps.stdout, msg('Decide issue answer pointer is not resolvable', 'the recorded answer must point to an existing external issue or durable URL', 'repair the Answer line before closing'));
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
    const expectsAcceptanceCriteria = !isVerifyIssue && !isDecisionIssue
      && (sections['Acceptance criteria'] !== undefined
        || ['type:bug', 'type:change', 'type:task'].some((label) => hasLabel(issue, label)));

    if (malformedACs.length) {
      print(deps.stdout, msg(
        'the issue has malformed acceptance criteria',
        'every acceptance criterion must be a non-empty numbered `- [ ] ACn:` checkbox with no duplicates',
        'repair the Acceptance criteria section before closing, or close with --not-planned / --duplicate-of'
      ));
      return EXIT_CODES.INCOMPLETE;
    }
    if (expectsAcceptanceCriteria && !requiredACs.size) {
      print(deps.stdout, msg(
        'the issue has no parseable acceptance criteria',
        'closing with zero criteria would make the evidence gate vacuously pass',
        'add numbered `- [ ] ACn:` criteria, or close with --not-planned / --duplicate-of'
      ));
      return EXIT_CODES.INCOMPLETE;
    }

    const commentsArgs = ['api', `repos/${repo}/issues/${n}/comments`, '--paginate', '--slurp'];
    const commentsResult = deps.gh(commentsArgs);
    if (!processSucceeded(commentsResult)) {
      reportGhFailure(deps, commentsArgs, commentsResult);
      return EXIT_CODES.GH_FAILURE;
    }
  const parsedComments = readPaginated(commentsResult, 'close comments', isCloseComment, { requireSlurp: true });
    if (!parsedComments.ok) {
      print(deps.stderr, msg('close comments returned incomplete data', parsedComments.reason, 'repair the GitHub response and retry'));
      return EXIT_CODES.INCOMPLETE;
    }
    const reopen = latestReopenTime(issue, deps, deps.gh, repo);
    if (!reopen.ok) return EXIT_CODES.INCOMPLETE;
    const evidenceComments = evidenceAfterEpoch(parsedComments.value, reopen.time);
    const { verifiedACs, verifiedComments, wordingWarnings } = extractVerifiedEvidence(evidenceComments);
    for (const comment of verifiedComments) {
      if (!validatePullRequestPointers(repo, n, comment.body, deps)) return EXIT_CODES.INCOMPLETE;
    }
    for (const warning of wordingWarnings) {
      print(deps.stdout, `Warning: evidence wording reads as unfinished — accepted on its pass marker and link (${positiveEvidenceProblem(warning)}): ${warning}`);
    }

    const acceptanceDecisions = resolveAcceptanceDecisions(issue.body || '', repo, n, requiredACs, deps);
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
    if (!validatePullRequestPointers(repo, n, `${flags.done}\n${flags.success || ''}`, deps)) return EXIT_CODES.INCOMPLETE;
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
    const commentsArgs = ['api', `repos/${repo}/issues/${n}/comments`, '--paginate', '--slurp'];
    const commentsResult = deps.gh(commentsArgs);
    if (!processSucceeded(commentsResult)) {
      reportGhFailure(deps, commentsArgs, commentsResult);
      return EXIT_CODES.GH_FAILURE;
    }
    const parsedComments = readPaginated(commentsResult, 'close comments', isIssueComment, { requireSlurp: true });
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
    const commentsArgs = ['api', 'repos/' + repo + '/issues/' + n + '/comments', '--paginate', '--slurp'];
    const commentsResult = deps.gh(commentsArgs);
    if (!processSucceeded(commentsResult)) {
      reportGhFailure(deps, commentsArgs, commentsResult);
      return EXIT_CODES.GH_FAILURE;
    }
    const parsedComments = readPaginated(commentsResult, 'duplicate closure comments', isIssueComment, { requireSlurp: true });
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

function cmdReport(args, flags, deps) {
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
  const closedArgs = issueSearchArgs(repo, 'closed', sinceDate);
  const closedResult = callGh(closedArgs);
  let recentlyClosed = [];
  if (processSucceeded(closedResult)) {
    const closedParsed = readIssueSearch(closedResult, 'recently closed issue list', { closed: true, repo });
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
  } else {
    truncated.add('closed-as-done review');
  }

  const acGaps = [];
  const badEvidence = [];

  for (const issue of recentlyClosed) {
    const { numbers: requiredACs, malformed: malformedACs } = parseAcceptanceCriteria(issue.body || '');
    const sections = parseSections(issue.body || '');
    const isVerifyIssue = /^Verify:\s+/i.test(issue.title || '');
    const isDecisionIssue = /^(?:Decide|Investigate):\s+/i.test(issue.title || '');
    const isEpicIssue = hasLabel(issue, 'type:epic');
    const requiresSuccessCriteria = isEpicIssue || sections['Success criteria'] !== undefined;
    const expectsAcceptanceCriteria = !isVerifyIssue && !isDecisionIssue
      && (sections['Acceptance criteria'] !== undefined
        || ['type:bug', 'type:change', 'type:task'].some((label) => hasLabel(issue, label)));
    let contractGaps;
    let acceptanceDecisions = new Map();
    if (/^Decide:\s+/i.test(issue.title || '')) {
      const answer = (issue.body || '').match(/^Answer:\s*(.+)$/im)?.[1] || '';
      const answerPointer = answer && hasExternalDurablePointer(answer, issue.number, repo)
        ? validateIssuePointers(repo, issue.number, answer, { gh: callGh }, callGh)
        : { ok: false, reason: 'missing' };
      if (['unavailable', 'invalid'].includes(answerPointer.reason)) truncated.add('closed-as-done review');
      contractGaps = answerPointer.ok ? [] : ['decision answer'];
    } else if (/^Investigate:\s+/i.test(issue.title || '')) {
      contractGaps = ['Findings', 'Recommendation', 'Follow-ups'].filter((heading) => isEmptyOrPlaceholder(sections[heading]));
    } else {
      contractGaps = [];
      const decisions = resolveAcceptanceDecisions(issue.body || '', repo, issue.number, requiredACs,
        { gh: callGh }, callGh);
      if (decisions.ok) {
        acceptanceDecisions = decisions.decisions;
      } else {
        contractGaps = ['acceptance decision'];
        if (/\((?:unavailable|invalid)\)/.test(decisions.reason)) truncated.add('closed-as-done review');
      }
    }
    const criteriaGap = malformedACs.length
      ? ['acceptance criteria format', ...contractGaps]
      : (expectsAcceptanceCriteria && !requiredACs.size ? ['acceptance criteria', ...contractGaps] : contractGaps);
    const commentsArgs = ['api', `repos/${repo}/issues/${issue.number}/comments`, '--paginate', '--slurp'];
    const commentsResult = callGh(commentsArgs);
    if (!processSucceeded(commentsResult)) {
      truncated.add('closed-as-done review');
      continue;
    }
    const commentsParsed = readPaginated(commentsResult, `comments for #${issue.number}`, isCloseComment, { requireSlurp: true });
    if (!commentsParsed.ok) {
      truncated.add('closed-as-done review');
      continue;
    }
    const reopen = latestReopenTime(issue, deps, callGh, repo);
    if (!reopen.ok) {
      truncated.add('closed-as-done review');
      continue;
    }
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
            deferredValid = isValidDeferredVerify(deferredParsed.value, repo, issue.number, sections['Success criteria'] || '', missing);
            if (deferredValid && deferredParsed.value.state === 'closed') {
              const deferredCommentsArgs = ['api', `repos/${repo}/issues/${deferredNumber}/comments`, '--paginate', '--slurp'];
              const deferredCommentsResult = callGh(deferredCommentsArgs);
              if (!processSucceeded(deferredCommentsResult)) {
                truncated.add('closed-as-done review');
                deferredValid = false;
              } else {
                const deferredCommentsParsed = readPaginated(deferredCommentsResult, `comments for deferred Verify #${deferredNumber}`, isIssueComment, { requireSlurp: true });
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
    const commentsArgs = ['api', `repos/${repo}/issues/${issue.number}/comments`, '--paginate', '--slurp'];
    const commentsResult = callGh(commentsArgs);
    if (!processSucceeded(commentsResult)) {
      truncated.add('quiet-claims review');
      continue;
    }
    const commentsParsed = readPaginated(commentsResult, `comments for #${issue.number}`, isIssueComment, { requireSlurp: true });
    if (!commentsParsed.ok) {
      truncated.add('quiet-claims review');
      continue;
    }
    quietExamined++;
    const active = activeClaimStatus(commentsParsed.value);
    if (!active) continue;
    activeClaims.push({ number: issue.number, identity: active.identity, owner: active.owner, ownerStatus: active.ownerStatus });
    const ageDays = Math.floor((nowMs - active.lastCommentAt) / DAY);
    if (ageDays >= settings.staleClaimDays) quietClaims.push({ number: issue.number, ageDays });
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
    claimedButQuiet: quietClaims,
    activeClaims,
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

  const labelsArgs = ['api', `repos/${repo}/labels?per_page=100`, '--paginate', '--slurp'];
  const existingResult = deps.gh(labelsArgs);
  if (!processSucceeded(existingResult)) {
    reportGhFailure(deps, labelsArgs, existingResult);
    return EXIT_CODES.GH_FAILURE;
  }
  const labelsParsed = readPaginated(existingResult, 'label list', (item) => isRecord(item) && typeof item.name === 'string', { requireSlurp: true });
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
    '  claim <N> [--as "<identity>"] [--owner-file F] [--dry-run] [--repo O/R]',
    '  log <N> <finding|handoff|verified|blocked> "<text>" [--dry-run] [--repo O/R]',
    '  close <N> --done "<text>" [--success "<text>"] [--deferred-to M] [--dry-run] [--repo O/R]',
    '  close <N> --not-planned --why "<text>" [--dry-run] [--repo O/R]',
    '  close <N> --duplicate-of M [--dry-run] [--repo O/R]',
    '  link <N> [--parent M] [--blocked-by M,K] [--dry-run] [--repo O/R]',
    '  report [--json] [--since YYYY-MM-DD] [--repo O/R]',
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

const COMMANDS = { new: cmdNew, claim: cmdClaim, log: cmdLog, close: cmdClose, link: cmdLink, report: cmdReport, setup: cmdSetup };

export async function run(argv, deps) {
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

if (isMainModule(import.meta.url, process.argv[1])) {
  const realDeps = {
    gh: (args, opts) => runProcess('gh', args, opts),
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
