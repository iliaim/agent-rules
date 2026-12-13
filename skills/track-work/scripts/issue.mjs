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

import { createHash, randomUUID } from 'node:crypto';
import * as nodeFs from 'node:fs';
import * as os from 'node:os';
import { join, dirname, basename, parse as parsePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  canonicalCreatedIssueUrl,
  hasCanonicalIssueIdentity,
  hasOwn,
  isCloseComment,
  isDuplicateSearch,
  isIssueComment,
  isRecord,
  isTimelineEvent,
  processFailureReason,
  processSucceeded,
  readIssueFor,
  readIssueSearch,
  readObject,
  readPaginated,
  readPullRequestFor,
} from './github-response.mjs';
import {
  decisionCommentLinks,
  deferredTargetText,
  evidenceContextProblem,
  explicitlyFailedCheck,
  hasConcreteDeferredTarget,
  hasDurableEvidenceUrl,
  hasDurablePointer,
  hasEvidenceContext,
  hasUnsupportedResultModality,
  pullRequestReferences,
  validateDecisionAnswerPointer,
  validateIssuePointers,
} from './issue-text.mjs';
import {
  duplicateQuery,
  parseSearchWords,
  searchWordsQuery,
  issueSearchArgs,
  quietClaimSearchArgs,
  readClosedPopulation,
} from './issue-search.mjs';
import {
  BUDGET_LANES,
  backlogStatusLine,
  findTouchSurfaceCollisions,
  findUnlinkedProseDependencies,
  budgetBasis,
  budgetCountedIssues,
  countedOpenIssues,
  hasLabel,
  isAutomationIssue,
  labelName,
} from './issue-backlog.mjs';
import {
  canonicalTimelineUrl,
  closureCommentMatches,
  deferredVerifyNumber,
  deterministicClosureKey,
  evidenceAfterEpoch,
  extractVerifiedEvidence,
  hasSuccessEvidence,
  findLatestClosureComment,
  parseDoneClosure,
  verifyClosureEvidence,
} from './closure-evidence.mjs';
import {
  corroboratesClaimTimeline,
  currentClaimComments as filterCurrentClaimComments,
  latestReopenEpoch,
  needsReopenWitness,
  reopenWitnessArgs,
} from './issue-history.mjs';
import {
  extractBlockerKey,
  extractLogEvent,
  extractWaitingSummary,
  NEXT_STATE_FORMS,
  NO_NEXT_STATE_ADVICE,
  normalizeLogContent,
  nextStateLine,
  parseNextState,
  readNextState,
} from './issue-log.mjs';
// Compatibility exports retained for callers; tests import from the owning modules.
export { extractWaitingSummary, normalizeLogContent, readNextState };
import { evaluateIssueEligibility, parseReviewInstant, parseWaitRecord } from './eligibility-core.mjs';
import {
  expectsAcceptanceCriteria,
  isEmptyOrPlaceholder,
  isUnspecifiedVerifyField,
  isUnspecifiedVerifyTrigger,
  isVerifyTitle,
  verifyDueDate,
  parseAcceptanceCriteria,
  findProseDependencies,
  parseAcceptanceDecisions,
  parseSections,
  parseTouchSurface,
  tickAcceptanceCriteria,
  TOUCH_SURFACE_OPS,
  uncheckedTaskItems,
} from './issue-content.mjs';
export { uncheckedTaskItems };
import {
  activeClaimStatus,
  routineClaimMetadata,
  CLAIM_FIELD_NAMES,
  DEFAULT_IDLE_LEASE_MS,
  evaluateClaimAvailability,
  evaluateLeaseAge,
  leaseProjection,
  FIRST_HOLDS_CLAIM_LINE,
  RELEASE_ONLY_CLAIM_LINE,
  claimCustodyMetadata,
  confirmsProtectedRelease,
  isClaimComment,
  isOwnClaim,
  validClaimModel,
  validClaimOwner,
} from './lease.mjs';
export { activeClaimStatus, claimFieldsFromBody, claimOwnerFromBody, evaluateClaimAvailability, isOwnClaim, sameClaimOwner, validClaimOwner } from './lease.mjs';
import { classifyQuietClaims, normalizeQuietFailureCode, scanQuietClaimCandidates } from './quiet-claims.mjs';
import { evaluateDoneClosePlan } from './issue-close-plan.mjs';
import { resolveGhBin, runProcess, runProcessAsync } from './issue-runtime.mjs';
import { formatReportText } from './issue-report-text.mjs';
export { resolveGhBin, runProcess, runProcessAsync };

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
const LEGACY_TRACKER_PATHS = [
  '.tasks', 'tasks', 'TASKS.md', '.pm', join('.claude', 'tasks-system'), join('.claude', 'TASKS.md'),
];
const DEFAULT_SETTINGS = { openIssueBudget: 100, automationTitlePrefixes: [], staleClaimDays: 3, openIssueBudgetCounts: null, claimLeasePolicy: null, domainLabels: [] };
const VALUE_FLAGS = new Set([
  '--parent', '--blocked-by', '--priority', '--domain', '--body-file', '--repo',
  '--done', '--deferred-to', '--why', '--duplicate-of', '--as', '--success', '--reconcile-key', '--claim-token', '--owner-file',
  '--provider', '--host', '--session', '--orchestrator',
  '--lease-ttl', '--lease-escalate', '--note',
  '--owner', '--next', '--acknowledged', '--state',
  '--since', '--within-hours', '--limit', '--text-file', '--blocker-key',
  '--said', '--read-as', '--from', '--source',
]);
const BOOL_FLAGS = new Set(['--dry-run', '--json', '--not-planned', '--claims-only', '--apply', '--replace', '--metadata', '--take-over', '--release-only']);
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

function explicitRepoBinding(flags, repo, deps, diagnosticStream = deps.stdout) {
  if (!flags.repo) return { ok: true, localRepo: null };
  const localRepo = localGitHubRepo(deps);
  if (localRepo && localRepo !== repo.toLowerCase()) {
    print(diagnosticStream, msg(
      'explicit --repo does not match the current checkout',
      `local policy belongs to ${localRepo}, not ${repo}`,
      'run the helper from the target checkout or remove --repo'
    ));
    return { ok: false, localRepo };
  }
  return { ok: true, localRepo };
}

function loadSettingsForRepo(flags, repo, deps, diagnosticStream = deps.stdout) {
  const binding = explicitRepoBinding(flags, repo, deps, diagnosticStream);
  if (!binding.ok) return { ...DEFAULT_SETTINGS, invalid: true };
  // An explicit --repo can also run outside a checkout. Its settings cannot come from there.
  if (flags.repo && !binding.localRepo) return { ...DEFAULT_SETTINGS, invalid: false };
  return loadRepoSettings(deps, findRepoRoot(deps), diagnosticStream);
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
    const hasDomainLabels = hasOwn(parsed, 'domainLabels');
    const domainLabels = hasDomainLabels && Array.isArray(parsed.domainLabels)
      ? parsed.domainLabels
      : DEFAULT_SETTINGS.domainLabels;
    const invalidDomainLabels = (hasDomainLabels && !Array.isArray(parsed.domainLabels))
      || domainLabels.some((label) => typeof label !== 'string' || !/^domain:\S+$/.test(label));
    const isValidLeaseRule = (policy) => isRecord(policy)
      && Number.isInteger(policy.ttlMinutes) && policy.ttlMinutes >= 1 && policy.ttlMinutes <= 1440
      && (policy.escalateMinutes === undefined || (Number.isInteger(policy.escalateMinutes)
        && policy.escalateMinutes >= 1 && policy.escalateMinutes < policy.ttlMinutes));
    const claimLeasePolicy = hasOwn(parsed, 'claimLeasePolicy') ? parsed.claimLeasePolicy : null;
    const validLeasePolicy = claimLeasePolicy === null || (isRecord(claimLeasePolicy)
      && (claimLeasePolicy.labels !== undefined || claimLeasePolicy.default !== undefined)
      && (claimLeasePolicy.labels === undefined || (isRecord(claimLeasePolicy.labels)
        && Object.values(claimLeasePolicy.labels).every(isValidLeaseRule)))
      && (claimLeasePolicy.default === undefined || isValidLeaseRule(claimLeasePolicy.default)));
    const invalidCounts = openIssueBudgetCounts !== null && (!Array.isArray(openIssueBudgetCounts)
      || !openIssueBudgetCounts.length || openIssueBudgetCounts.some((lane) => !BUDGET_LANES.includes(lane)));
    const invalidBudget = !Number.isInteger(openIssueBudget) || openIssueBudget < 0;
    const invalidStaleDays = typeof staleClaimDays !== 'number'
      || !Number.isFinite(staleClaimDays) || staleClaimDays < 0;
    if (invalidPrefixes || invalidBudget || invalidStaleDays || invalidCounts || invalidDomainLabels || !validLeasePolicy) {
      print(diagnosticStream, msg(
        'track-work settings are incomplete',
        'automationTitlePrefixes must contain non-empty strings, openIssueBudget must be a non-negative integer, staleClaimDays must be a non-negative finite number, domainLabels must be domain:<name> strings, and openIssueBudgetCounts must be a non-empty list of lanes (now, waiting, decisions, alerts); refusing a potentially false-clean backlog',
        'repair the numeric settings, domainLabels, and title prefixes'
      ));
      return { ...DEFAULT_SETTINGS, invalid: true };
    }
    return {
      openIssueBudget,
      automationTitlePrefixes,
      staleClaimDays,
      openIssueBudgetCounts,
      claimLeasePolicy,
      domainLabels,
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

// --- Template loading and issue-body linting ---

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

  // Missing and template-filled triggers already get the required-heading advisory.
  if (kind === 'verify' && !isEmptyOrPlaceholder(sections['Check when'])
    && isUnspecifiedVerifyTrigger(sections['Check when'])) {
    gaps.push({
      what: "'Check when' has no concrete trigger",
      fix: 'name a date or an event the checker can recognise',
      example: '## Check when\nThe first production deploy after #42 merges.',
    });
  }
  if (kind === 'verify' && isUnspecifiedVerifyField(sections['Who checks'])) {
    gaps.push({
      what: "'Who checks' names nobody",
      fix: 'name who performs the check (a person, a session role or the owner) so `sweep` can show it once the date has passed',
      example: '## Who checks\nthe orchestrator session on duty',
    });
  }

  if (['task', 'bug', 'change'].includes(kind)) {
    if (!required.includes('Touch surface') && sections['Touch surface'] === undefined) {
      gaps.push({
        what: "the 'Touch surface' section is missing (advisory)",
        fix: "add a '## Touch surface' section with file paths and ops, or '- None — <reason>'",
        example: "## Touch surface\n- `scripts/example.mjs` (`modify`) — what changes",
      });
    } else if (sections['Touch surface'] !== undefined && !isEmptyOrPlaceholder(sections['Touch surface'])) {
      const ts = parseTouchSurface(bodyText);
      if (ts.malformed.length) {
        gaps.push({
          what: `'Touch surface' has malformed line(s): ${ts.malformed.join('; ')} (allowed ops: ${[...TOUCH_SURFACE_OPS].filter((op) => op !== 'none').join(', ')}, or '- None — <reason>')`,
          fix: 'use `- \`path/to/file\` (\`op\`) — description` or `- None — <reason>`',
          example: '- `scripts/example.mjs` (`modify`) — brief description',
        });
      } else if (!ts.entries.length) {
        gaps.push({
          what: "'Touch surface' has no file entries or 'None — <reason>'",
          fix: 'list at least one `- \`path\` (\`op\`) — description` entry or `- None — <reason>`',
          example: '- `scripts/example.mjs` (`modify`) — brief description',
        });
      }
    }
  }

  const waitDep = parseWaitRecord(bodyText)?.dependency ?? null;
  const blockedByNums = new Set(
    String(flags?.['blocked-by'] || '')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isSafeInteger(n) && n > 0)
  );
  if (waitDep) blockedByNums.add(waitDep);
  const parentNum = parseIssueNumber(flags?.parent);
  for (const dep of findProseDependencies(bodyText)) {
    const linked = dep.kind === 'blocked-by' ? blockedByNums.has(dep.number) : parentNum === dep.number;
    if (linked) continue;
    gaps.push({
      what: `prose dependency (${dep.phrase} #${dep.number}) is not linked via --${dep.kind}`,
      fix: `pass --${dep.kind} ${dep.number} on \`new\` (or run \`issue.mjs link <N> --${dep.kind} ${dep.number}\`)`,
      example: `--${dep.kind} ${dep.number}`,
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
  const pointer = validateDecisionAnswerPointer(repo, issueNumber, answer, comments, request);
  if (!pointer.ok) {
    return { ok: false, reason: `the Answer pointer is not resolvable (${pointer.reason})` };
  }
  return { ok: true, decisions: parsed.decisions, answer };
}

function latestReopenTime(issue, deps, request = deps.gh, repo = null) {
  const timelineUrl = canonicalTimelineUrl(issue, repo);
  if (!timelineUrl) {
    print(deps.stderr, msg('issue timeline identity is invalid', 'reopen history cannot be checked safely', 'repair the GitHub issue identity and retry'));
    return { ok: false };
  }
  // No --slurp: gh 2.46 merges paginated arrays itself; readPaginated handles both shapes.
  const args = ['api', timelineUrl, '--paginate'];
  let result;
  try { result = request(args); } catch { result = null; }
  if (!processSucceeded(result)) {
    reportGhFailure(deps, args, result);
    return { ok: false };
  }
  const parsed = readPaginated(result, 'issue timeline', isTimelineEvent);
  if (!parsed.ok) {
    print(deps.stderr, msg('issue timeline returned incomplete data', parsed.reason, 'repair the GitHub response and retry'));
    return { ok: false };
  }
  return { ok: true, ...latestReopenEpoch(parsed.value), events: parsed.value };
}

function resolveCurrentClaimComments(issue, comments, deps, repo, request = deps.gh) {
  const current = filterCurrentClaimComments(issue, comments);
  if (current.ok || current.reason !== 'timeline-required') return current;
  const reopen = latestReopenTime(issue, deps, request, repo);
  if (!reopen.ok) return { ok: false };
  if (needsReopenWitness(reopen.events) || needsReopenWitness(comments)) {
    let witness;
    try { witness = request(reopenWitnessArgs(repo, issue.number)); } catch { witness = null; }
    if (!corroboratesClaimTimeline(issue, repo, comments, reopen.events, witness)) {
      reportUnconfirmedReopen(deps);
      return { ok: false };
    }
  }
  return filterCurrentClaimComments(issue, comments, reopen.events);
}

function reportUnconfirmedReopen(deps) {
  print(deps.stderr, msg('current open period could not be corroborated',
    'GitHub reopen or same-second claim evidence was unavailable or disagreed',
    'compare the REST issue timeline with the GraphQL reopen history before retrying'));
}

async function currentClaimCommentsAsync(issue, comments, deps, repo, countCall = () => {}) {
  const current = filterCurrentClaimComments(issue, comments);
  if (current.ok || current.reason !== 'timeline-required') {
    return current.ok ? current : { ...current, code: 'identity-mismatch' };
  }

  const timelineUrl = canonicalTimelineUrl(issue, repo);
  if (!timelineUrl) {
    print(deps.stderr, msg('issue timeline identity is invalid', 'reopen history cannot be checked safely', 'repair the GitHub issue identity and retry'));
    return { ok: false, code: 'identity-mismatch' };
  }
  const args = ['api', timelineUrl, '--paginate'];
  countCall();
  let result;
  try { result = await deps.ghAsync(args); } catch { result = null; }
  if (!processSucceeded(result)) {
    reportGhFailure(deps, args, result);
    return { ok: false, code: 'request-failed' };
  }
  const parsed = readPaginated(result, 'issue timeline', isTimelineEvent);
  if (!parsed.ok) {
    print(deps.stderr, msg('issue timeline returned incomplete data', parsed.reason, 'repair the GitHub response and retry'));
    return { ok: false, code: 'invalid-comment-response' };
  }
  if (needsReopenWitness(parsed.value) || needsReopenWitness(comments)) {
    countCall();
    let witness;
    try { witness = await deps.ghAsync(reopenWitnessArgs(repo, issue.number)); } catch { witness = null; }
    if (!corroboratesClaimTimeline(issue, repo, comments, parsed.value, witness)) {
      reportUnconfirmedReopen(deps);
      return { ok: false, code: 'invalid-comment-response' };
    }
  }
  const resolved = filterCurrentClaimComments(issue, comments, parsed.value);
  return resolved.ok ? resolved : { ...resolved, code: 'invalid-comment-response' };
}

async function activeClaimForIssueAsync(issue, comments, deps, repo, countCall) {
  const current = await currentClaimCommentsAsync(issue, comments, deps, repo, countCall);
  return current.ok ? { ok: true, active: activeClaimStatus(current.comments) } : current;
}

function deferredVerifyProblems(issue, repo, parentNumber, { missingACs, requiredACs, successText, newTransfer = false }, deps) {
  const problems = [];
  if (issue.state !== 'open' && (newTransfer || issue.state !== 'closed')) problems.push('the Verify issue is not open');
  if (!isVerifyTitle(issue.title)) problems.push('the issue title does not start with "Verify:"');
  if (!deferredParentMatches(issue, repo, parentNumber, deps)) problems.push(`the Verify issue is not an actual child of #${parentNumber} in ${repo}`);

  const body = issue.body || '';
  const sections = parseSections(body);
  for (const heading of ['What to confirm', 'How to check', ...(newTransfer ? ['Who checks'] : [])]) {
    if (isUnspecifiedVerifyField(sections[heading])) problems.push(`'${heading}' is missing or still a placeholder`);
  }
  if (isUnspecifiedVerifyTrigger(sections['Check when'])) problems.push("'Check when' needs a valid date or recognizable event");
  const target = deferredTargetText(sections['What to confirm']);
  const referencedACs = [...target.matchAll(/\bAC(\d+)\b/gi)].map((match) => match[1]);
  const targetLines = target.split(/\r?\n/);
  const acceptanceTarget = successText === null ? target : targetLines.filter((line) => /\bAC\d+\b/i.test(line)).join('\n');
  if (referencedACs.some((ac) => !requiredACs.includes(ac)) || hasUnsupportedResultModality(acceptanceTarget)) {
    problems.push("'What to confirm' names an unknown or conditional acceptance target");
  }
  if (missingACs.some((ac) => !referencedACs.includes(ac))) {
    problems.push(`'What to confirm' does not identify every missing criterion (expected ${missingACs.map((ac) => `AC${ac}`).join(', ')})`);
  }
  if (successText !== null) {
    // An AC-only line cannot also stand for a separate production outcome.
    const successTarget = targetLines.filter((line) => !/\bAC\d+\b/i.test(line)).join('\n');
    if (!hasConcreteDeferredTarget(successTarget, parentNumber, successText)) {
      problems.push("'What to confirm' does not identify the concrete deferred success target on its own line");
    }
  }
  const howToCheck = sections['How to check'] || '';
  if (!/\bpass(?:ed)?\b/i.test(howToCheck) || !/\bfail(?:ed|s)?\b/i.test(howToCheck) || !/\binconclusive\b/i.test(howToCheck)) {
    problems.push("'How to check' must define pass, fail and inconclusive outcomes");
  }
  if (!hasConcreteCheckInstruction(howToCheck)) problems.push("'How to check' must name a concrete action and target");
  if (!new RegExp(`(?:#${parentNumber}(?:\\D|$)|/issues/${parentNumber}(?:\\D|$))`).test(body)) {
    problems.push(`the body does not link back to #${parentNumber}`);
  }
  return problems;
}

function deferredChildProof(issue, repo, deps, request = deps.gh) {
  if (issue.state === 'open') return { status: 'ok' };
  if (issue.state_reason === 'not_planned') return { status: 'missing' };
  const commentsResult = request(['api', `repos/${repo}/issues/${issue.number}/comments`, '--paginate']);
  if (!processSucceeded(commentsResult)) return { status: 'incomplete' };
  const comments = readPaginated(commentsResult, `comments for deferred Verify #${issue.number}`, isIssueComment);
  const closedAt = Date.parse(issue.closed_at || '');
  if (!comments.ok || !Number.isFinite(closedAt)) return { status: 'incomplete' };
  const reopen = latestReopenTime(issue, deps, request, repo);
  if (!reopen.ok) return { status: 'incomplete' };
  return verifyClosureEvidence(evidenceAfterEpoch(comments.value, reopen, closedAt), issue.number, repo, request, {
    requirePass: true, requireClosureMarker: true,
  });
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
      'lease reads the active claim and does not mutate issue state', 'run `issue.mjs lease <number> --json [--metadata]`');
    return EXIT_CODES.USAGE_ERROR;
  }
  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;
  const issueRead = loadClaimIssue(deps, repo, number);
  if (!issueRead.ok) {
    print(deps.stderr, msg(`issue state for #${number} could not be confirmed`, issueRead.reason, 'repair issue access and re-run this read-only lookup'));
    return EXIT_CODES.INCOMPLETE;
  }
  if (issueRead.issue.state === 'closed') {
    print(deps.stdout, JSON.stringify(flags.metadata
      ? { number, state: 'closed', claimStatus: 'closed', active: null }
      : { number, active: null }));
    return EXIT_CODES.OK;
  }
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
  const current = resolveCurrentClaimComments(issueRead.issue, parsed.value, deps, repo);
  if (!current.ok) return EXIT_CODES.INCOMPLETE;
  const lease = activeClaimStatus(current.comments);
  const active = lease?.token ? lease : null;
  if (flags.metadata) {
    print(deps.stdout, JSON.stringify({
      number,
      state: 'open',
      claimStatus: active ? 'active' : 'inactive',
      active: routineClaimMetadata(active, deps.now()),
    }));
    return EXIT_CODES.OK;
  }
  print(deps.stdout, JSON.stringify({ number, active: active ? {
    identity: active.identity,
    token: active.token,
    lastActivityAt: Number.isFinite(active.lastActivityAt) ? new Date(active.lastActivityAt).toISOString() : null,
    owner: active.owner,
    ownerStatus: active.ownerStatus,
    ...(Object.keys(active.fields || {}).length ? { fields: active.fields } : {}),
    lease: leaseProjection(active, deps.now()),
    ...claimCustodyMetadata(active, deps.now()),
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

// Advice only: whatever this search does, filing continues with the same exit code, and nothing it finds is
// written into the issue (the `Possible duplicates:` line that `report` reads stays the title search's).
// The one search that waits on GitHub for advice only: it gets a time limit so it can never hold a filing back.
const SEARCH_WORDS_TIMEOUT_MS = 15000;

function printSearchWordMatches(deps, repo, terms, alreadyListed) {
  const args = ['api', '-X', 'GET', 'search/issues', '-f', `q=${searchWordsQuery(repo, terms)}`, '-f', 'per_page=10'];
  let raw;
  try { raw = deps.gh(args, { timeoutMs: SEARCH_WORDS_TIMEOUT_MS }); } catch { raw = null; }
  if (!processSucceeded(raw)) {
    const timedOut = raw?.error?.code === 'ETIMEDOUT';
    print(deps.stdout, msg(timedOut ? `the Search words search did not return within ${SEARCH_WORDS_TIMEOUT_MS / 1000} seconds` : 'the Search words search failed',
      'it only advises, so filing continues without it',
      'run `gh issue list --state all --search "<search words>"` manually if related issues matter here'));
    return;
  }
  const parsed = readObject(raw, 'search words search', (value) => isRecord(value)
    && Array.isArray(value.items) && value.items.every((item) => isDuplicateSearch(item)
      && hasCanonicalIssueIdentity(item, repo, item.number)));
  if (!parsed.ok) {
    print(deps.stdout, msg('the Search words search returned incomplete data', parsed.reason, 'filing continues; search by hand if related issues matter here'));
    return;
  }
  const listed = new Set(alreadyListed.map((d) => d.number));
  const matches = parsed.value.items.filter((item) => !listed.has(item.number));
  if (matches.length) {
    print(deps.stdout, 'Related issues for your Search words (open and closed, advice only; open one whose title does not settle it, the answer may sit in its comments):');
    for (const item of matches) print(deps.stdout, `  #${item.number} [${item.state}] ${item.title}`);
  }
  // GitHub marks a partial answer with incomplete_results: true; a missing flag is not trusted as complete either.
  if (parsed.value.incomplete_results !== false) {
    print(deps.stdout, msg('the Search words search was incomplete', 'GitHub did not finish it, so more related issues may exist',
      'filing continues; search by hand if related issues matter here'));
  }
}

// Inspects native parent ancestry for an epic ancestor and checks substantive ## Outcome on type:change children.
function safeGh(deps, args) {
  try {
    return deps.gh(args);
  } catch {
    return { status: 1, stdout: '', stderr: 'gh call failed' };
  }
}

function hasSubstantiveOutcome(body) {
  const sections = parseSections(body);
  const outcome = sections['Outcome'];
  if (outcome === undefined) return { ok: false, reason: "the 'Outcome' section is missing" };
  if (isEmptyOrPlaceholder(outcome)) return { ok: false, reason: "'Outcome' is empty or still has a template placeholder" };
  if (/^(?:[-*+]\s+)?[*_`]*(?:TBD|TODO|N\/A|none|later|unassigned|unknown|pending)[.!]?[*_`]*[.!]?$/i.test(outcome.trim())) {
    return { ok: false, reason: "'Outcome' is not substantive" };
  }
  return { ok: true };
}

function readNativeParentFromIssue(issue, repo, deps) {
  for (const field of ['parent', 'parent_issue']) {
    const val = issue?.[field];
    if (val !== undefined && val !== null) {
      if (!isRecord(val) || !Number.isSafeInteger(val.number) || val.number < 1 || !hasCanonicalIssueIdentity(val, repo, val.number)) {
        return { status: 'wrong', reason: `issue #${issue.number} has malformed ${field} metadata` };
      }
      return { status: 'parent', number: val.number };
    }
  }
  if (issue?.parent_issue_url !== undefined && issue?.parent_issue_url !== null) {
    if (typeof issue.parent_issue_url !== 'string') {
      return { status: 'wrong', reason: `issue #${issue.number} has malformed parent_issue_url` };
    }
    const match = issue.parent_issue_url.match(/\/issues\/(\d+)$/);
    const number = match ? Number(match[1]) : null;
    if (!number || !hasCanonicalIssueIdentity({ number, html_url: issue.parent_issue_url }, repo, number)) {
      return { status: 'wrong', reason: `issue #${issue.number} has malformed parent_issue_url` };
    }
    return { status: 'parent', number };
  }
  const parentRes = safeGh(deps, ['api', `repos/${repo}/issues/${issue.number}/parent`]);
  if (!processSucceeded(parentRes)) {
    if (/(404|could not resolve to an issue|not found)/i.test(parentRes?.stderr || '')) {
      return { status: 'none' };
    }
    return { status: 'unknown', reason: `parent lookup for #${issue.number} could not be read` };
  }
  const raw = (parentRes.stdout || '').trim();
  if (!raw || raw === 'null') return { status: 'none' };
  const parsed = readObject(parentRes, `parent of #${issue.number}`, isIssueDetail);
  if (!parsed.ok || !Number.isSafeInteger(parsed.value.number) || parsed.value.number < 1
      || !hasCanonicalIssueIdentity(parsed.value, repo, parsed.value.number)) {
    return { status: 'wrong', reason: `parent lookup for #${issue.number} returned malformed parent metadata` };
  }
  return { status: 'parent', number: parsed.value.number, preloadedResult: parentRes };
}

function inspectParentEpicAncestry(repo, parentNumber, deps, { childNumber = null, preloadedParentResult = null } = {}) {
  const chain = [];
  if (childNumber !== null && parentNumber === childNumber) {
    return { status: 'wrong', reason: `issue #${childNumber} cannot be its own parent`, epicNumber: null, chain };
  }
  const visited = new Set();
  let current = parentNumber;
  let nextPreloaded = preloadedParentResult;
  const MAX_ANCESTRY_DEPTH = 20;

  while (current !== null) {
    if (visited.has(current)) {
      return { status: 'wrong', reason: `parent ancestry contains a cycle at #${current}`, epicNumber: null, chain };
    }
    if (chain.length >= MAX_ANCESTRY_DEPTH) {
      return { status: 'wrong', reason: `parent ancestry exceeds ${MAX_ANCESTRY_DEPTH} levels (possible cycle)`, epicNumber: null, chain };
    }
    visited.add(current);

    const res = nextPreloaded !== null ? nextPreloaded : safeGh(deps, ['api', `repos/${repo}/issues/${current}`]);
    nextPreloaded = null;
    if (!processSucceeded(res)) {
      return { status: 'unknown', reason: `could not read parent #${current}`, epicNumber: null, chain };
    }
    const parsed = readIssueFor(repo, current, res, `parent #${current}`);
    if (!parsed.ok) {
      return { status: 'wrong', reason: `parent #${current} metadata is malformed (${parsed.reason})`, epicNumber: null, chain };
    }
    const issue = parsed.value;
    chain.push(current);

    const labelNames = Array.isArray(issue.labels)
      ? issue.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean)
      : [];
    if (labelNames.includes('type:epic')) {
      return { status: 'epic', epicNumber: current, epicIssue: issue, chain };
    }

    const next = readNativeParentFromIssue(issue, repo, deps);
    if (next.status === 'none') {
      return { status: 'standalone', epicNumber: null, chain };
    }
    if (next.status === 'wrong' || next.status === 'unknown') {
      return { status: next.status, reason: next.reason, epicNumber: null, chain };
    }
    if (childNumber !== null && next.number === childNumber) {
      return { status: 'wrong', reason: `parent ancestry for #${parentNumber} loops back to #${childNumber}`, epicNumber: null, chain };
    }
    current = next.number;
    nextPreloaded = next.preloadedResult || null;
  }
  return { status: 'standalone', epicNumber: null, chain };
}

function reportParentOutcomeAdvisory(deps, { repo, parentNumber, kind = null, bodyText = null, childNumber = null, ancestry }) {
  if (ancestry.status === 'wrong') {
    print(deps.stdout, `Advisory (wrong parent ancestry): ${ancestry.reason}; continuing without blocking, but repair the parent hierarchy.`);
    return;
  }
  if (ancestry.status === 'unknown') {
    print(deps.stdout, `Advisory (unknown parent ancestry): ${ancestry.reason}; cannot confirm whether #${parentNumber} is under a native epic.`);
    return;
  }
  if (ancestry.status !== 'epic') return;

  let isOutcomeChange = kind === 'change';
  let targetBody = bodyText;
  if (childNumber !== null && (kind === null || targetBody === null)) {
    const childRes = safeGh(deps, ['api', `repos/${repo}/issues/${childNumber}`]);
    if (!processSucceeded(childRes)) {
      print(deps.stdout, `Advisory (unknown child shape): could not read #${childNumber} to verify ## Outcome under native epic #${ancestry.epicNumber}.`);
      return;
    }
    const parsedChild = readIssueFor(repo, childNumber, childRes, `issue #${childNumber}`);
    if (!parsedChild.ok) {
      print(deps.stdout, `Advisory (wrong child shape): issue #${childNumber} metadata is malformed (${parsedChild.reason}).`);
      return;
    }
    const childLabels = Array.isArray(parsedChild.value.labels)
      ? parsedChild.value.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean)
      : [];
    isOutcomeChange = childLabels.includes('type:change');
    targetBody = parsedChild.value.body || '';
  }

  if (!isOutcomeChange) return;
  const outcomeCheck = hasSubstantiveOutcome(targetBody || '');
  if (!outcomeCheck.ok) {
    print(deps.stdout, `Advisory (missing substantive ## Outcome): ${outcomeCheck.reason}; type:change outcomes under native epic #${ancestry.epicNumber} should declare an explicit ## Outcome section.`);
  }
}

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
  let requestedDomain = null;
  if (flags.domain !== undefined) {
    const rawDomain = String(flags.domain || '').trim();
    const candidate = rawDomain.startsWith('domain:') ? rawDomain : `domain:${rawDomain}`;
    if (!settings.domainLabels.length) {
      printUsage(deps, '--domain cannot be used here because .github/track-work.json defines no domainLabels',
        'domain labels are repository-configured', 'configure domainLabels in .github/track-work.json or omit --domain');
      return EXIT_CODES.USAGE_ERROR;
    }
    if (!settings.domainLabels.includes(candidate)) {
      printUsage(deps, `--domain '${flags.domain}' is not a configured domainLabel`,
        `allowed domains: ${settings.domainLabels.join(', ')}`,
        `pass one of ${settings.domainLabels.map((l) => l.slice('domain:'.length)).join(', ')}`);
      return EXIT_CODES.USAGE_ERROR;
    }
    requestedDomain = candidate;
  }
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
      return EXIT_CODES.OK;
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
    const draftPath = join(deps.tmpdir(), `track-work-${kind}-${randomUUID()}.md`);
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

  const searchTerms = parseSearchWords(bodyText);
  if (searchTerms.length) printSearchWordMatches(deps, repo, searchTerms, duplicates);

  let finalBody = bodyText;
  if (duplicates.length) {
    finalBody = finalBody.replace(/\s*$/, '') + `\n\nPossible duplicates: ${duplicates.map((d) => '#' + d.number).join(' ')}\n`;
  }
  finalBody = finalBody.replace(/\s*$/, '') + `\n\n<!-- track-work submission-key: ${submissionKey} -->\n`;
  const createBodyPath = join(deps.tmpdir(), `track-work-${kind}-create-${randomUUID()}.md`);
  deps.fs.writeFileSync(createBodyPath, finalBody);

  const labels = [...kindDef.labels];
  let parentNumber = null;
  let parentLabels = null;
  let preloadedParentResult = null;
  const needsParentLabels = Boolean(flags.parent && (!flags.priority || (settings.domainLabels.length && !requestedDomain)));
  if (flags.parent) {
    parentNumber = parseIssueNumber(flags.parent);
    if (parentNumber !== null) {
      preloadedParentResult = safeGh(deps, ['api', `repos/${repo}/issues/${parentNumber}`]);
      if (needsParentLabels && processSucceeded(preloadedParentResult)) {
        const parsedParent = readIssueFor(repo, parentNumber, preloadedParentResult, 'parent issue');
        if (parsedParent.ok && Array.isArray(parsedParent.value.labels)) {
          parentLabels = parsedParent.value.labels.map((l) => (typeof l === 'string' ? l : l.name));
        }
      }
    }
  }
  if (parentNumber !== null) {
    const ancestry = inspectParentEpicAncestry(repo, parentNumber, deps, { preloadedParentResult });
    reportParentOutcomeAdvisory(deps, { repo, parentNumber, kind, bodyText, ancestry });
  }
  if (flags.priority) {
    labels.push(`priority:${flags.priority}`);
  } else if (parentLabels) {
    const prioLabel = parentLabels.find((name) => /^priority:P[0-3]$/i.test(name));
    if (prioLabel) {
      const inherited = prioLabel.slice('priority:'.length).toUpperCase();
      labels.push(`priority:${inherited}`);
      print(deps.stdout, `Inherited priority:${inherited} from parent #${parentNumber}`);
    }
  }
  let selectedDomain = requestedDomain;
  if (!selectedDomain && parentLabels && settings.domainLabels.length) {
    const parentDomains = parentLabels.filter((name) => settings.domainLabels.includes(name)).sort();
    if (parentDomains.length) {
      selectedDomain = parentDomains[0];
      print(deps.stdout, `Inherited ${selectedDomain} from parent #${parentNumber}`);
    }
  }
  if (selectedDomain) {
    labels.push(selectedDomain);
  } else if (settings.domainLabels.length && ['task', 'bug', 'change', 'epic'].includes(kind)) {
    print(deps.stdout, msg('no domain label set',
      `this repository configures domainLabels (${settings.domainLabels.join(', ')})`,
      'pass --domain <name> or inherit from --parent <N>'));
  }

  const createArgs = ['issue', 'create', '--repo', repo, '--title', finalTitle, '--body-file', createBodyPath, '--label', labels.join(',')];
  if (flags.parent) createArgs.push('--parent', flags.parent);
  if (flags['blocked-by']) createArgs.push('--blocked-by', flags['blocked-by']);

  if (flags['dry-run']) {
    printDryRun(deps, [createArgs]);
    print(deps.stdout, `Body file kept: ${createBodyPath}`);
    return EXIT_CODES.OK;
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
  return EXIT_CODES.OK;
}

function loadClaimIssue(deps, repo, issueNumber) {
  const issueArgs = ['api', `repos/${repo}/issues/${issueNumber}`];
  let issueResult;
  try { issueResult = deps.gh(issueArgs); } catch { return { ok: false, reason: 'issue metadata could not be read' }; }
  if (!processSucceeded(issueResult)) return { ok: false, reason: 'issue metadata could not be read' };
  let issue;
  try { issue = JSON.parse(issueResult.stdout); } catch { return { ok: false, reason: 'issue metadata was malformed' }; }
  if (!issue || issue.number !== issueNumber || !hasCanonicalIssueIdentity(issue, repo, issueNumber)
      || !['open', 'closed'].includes(issue.state)) {
    return { ok: false, reason: 'issue metadata was incomplete' };
  }
  return { ok: true, issue };
}

function loadClaimEligibility(deps, repo, issueNumber) {
  const loaded = loadClaimIssue(deps, repo, issueNumber);
  if (!loaded.ok) return loaded;
  const { issue } = loaded;
  if (typeof issue.body !== 'string' || !Array.isArray(issue.labels)
      || issue.labels.some((label) => (typeof label === 'string' && !label)
        || (typeof label !== 'string' && (typeof label?.name !== 'string' || !label.name)))) {
    return { ok: false, reason: 'issue metadata was incomplete' };
  }
  return { ...loadEligibilityFromIssue(deps, repo, issue), issue };
}

function readNativeBlockers(deps, repo, issueNumber) {
  const dependencyArgs = ['api', `repos/${repo}/issues/${issueNumber}/dependencies/blocked_by`, '--paginate'];
  let dependencyResult;
  try { dependencyResult = execGh(deps, dependencyArgs); } catch { return { ok: false, reason: 'native dependency list is unknown' }; }
  if (!dependencyResult) return { ok: false, reason: 'native dependency list is unknown' };
  return readPaginated(dependencyResult, 'native dependency list', (item) => Number.isSafeInteger(item?.number) && item.number > 0);
}

function nextStateDependencyAdvice(state, n, repo, deps, issue) {
  const match = state?.match(/^waiting #([1-9]\d*)$/);
  if (!match) return null;
  const dependency = Number(match[1]);
  const loaded = issue ? { ok: true, issue } : loadClaimIssue(deps, repo, n);
  if (loaded.ok && parseWaitRecord(loaded.issue.body)?.dependency === dependency) return null;
  const native = readNativeBlockers(deps, repo, n);
  if (native.ok && native.value.some(item => hasCanonicalIssueIdentity(item, repo, dependency))) return null;
  return `Note: no verified dependency on #${dependency} backs this next state. Check the native dependency and use \`link ${n} --blocked-by ${dependency}\` if it is missing.`;
}

// Reads the native blocked-by list and dependency states for an issue already in hand.
function loadEligibilityFromIssue(deps, repo, issue) {
  const parsedDependencies = readNativeBlockers(deps, repo, issue.number);
  if (!parsedDependencies.ok) return parsedDependencies;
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
      'owner metadata requires provider, nativeId, host and absolute cwd, with optional projectId, model and version: 1',
      'supply a readable JSON file with those non-empty string fields and optional version: 1');
    return { ok: false };
  }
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
  if (loaded.issue.state === 'closed') {
    availability = { claimable: false, status: 'issue-not-open' };
  } else {
    const commentsArgs = ['api', `repos/${repo}/issues/${number}/comments`, '--paginate'];
    const commentsResult = execGh(deps, commentsArgs);
    if (!commentsResult) availability = { claimable: null, status: 'claim-comments-unknown' };
    else {
      const parsedComments = readPaginated(commentsResult, 'claim comments', isIssueComment);
      if (!parsedComments.ok) availability = { claimable: null, status: 'claim-comments-unknown' };
      else {
        const current = resolveCurrentClaimComments(loaded.issue, parsedComments.value, deps, repo);
        availability = current.ok
          ? evaluateClaimAvailability({ identity, owner: ownerRead.owner, comments: current.comments })
          : { claimable: null, status: 'issue-timeline-unknown' };
      }
    }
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
  if (flags['release-only'] && (!owner || flags['take-over'])) {
    printUsage(deps, 'release-only claims require a structured owner and cannot request takeover',
      'writer custody requires a recorded executor and exact predecessor release',
      'pass --owner-file and acquire after the incumbent releases');
    return EXIT_CODES.USAGE_ERROR;
  }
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
  const current = resolveCurrentClaimComments(admission.issue, parsedComments.value, deps, repo);
  if (!current.ok) return EXIT_CODES.INCOMPLETE;
  const leaseTtl = flags['lease-ttl'] === undefined ? null : Number(flags['lease-ttl']);
  const leaseEscalate = flags['lease-escalate'] === undefined ? null : Number(flags['lease-escalate']);
  if ((flags['lease-ttl'] !== undefined && (!/^\d+$/.test(flags['lease-ttl']) || !Number.isInteger(leaseTtl) || leaseTtl < 1 || leaseTtl > 1440))
      || (flags['lease-escalate'] !== undefined && (!/^\d+$/.test(flags['lease-escalate']) || !Number.isInteger(leaseEscalate) || leaseEscalate < 1))
      || (leaseEscalate !== null && (leaseTtl === null || leaseEscalate >= leaseTtl))) {
    printUsage(deps, 'lease minutes must be positive integers, ttl at most 1440, and escalate less than ttl',
      'a lease must have a safe finite duration', 'use --lease-ttl 30 [--lease-escalate 20]');
    return EXIT_CODES.USAGE_ERROR;
  }
  const issueLabels = (admission.issue.labels || []).map((label) => typeof label === 'string' ? label : label.name);
  let selectedLease = leaseTtl === null ? null : { ttlMinutes: leaseTtl, escalateMinutes: leaseEscalate };
  if (!selectedLease && settings.claimLeasePolicy) {
    const matching = issueLabels
      .map((label) => settings.claimLeasePolicy.labels?.[label])
      .filter(Boolean);
    if (matching.length) {
      matching.sort((a, b) => (a.ttlMinutes - b.ttlMinutes)
        || ((a.escalateMinutes ?? Infinity) - (b.escalateMinutes ?? Infinity)));
      selectedLease = { ttlMinutes: matching[0].ttlMinutes, escalateMinutes: matching[0].escalateMinutes ?? null };
    } else if (settings.claimLeasePolicy.default) {
      const def = settings.claimLeasePolicy.default;
      selectedLease = { ttlMinutes: def.ttlMinutes, escalateMinutes: def.escalateMinutes ?? null };
    }
  }
  const availability = evaluateClaimAvailability({ identity, owner, comments: current.comments, nowMs: deps.now() });
  const active = availability.active;
  if (flags['take-over'] && !active) {
    print(deps.stderr, msg(`there is no active claim to take over on #${n}`, 'takeover requires a stale or expired leased claim', 're-read lease state and retry only when takeover is eligible'));
    return EXIT_CODES.CLAIM_LOST;
  }

  const claimToken = randomUUID();
  let body = `Log · claimed: ${identity}\nClaim token: ${claimToken}\n${FIRST_HOLDS_CLAIM_LINE}`;
  const releaseOnly = flags['release-only'];
  if (releaseOnly) body += `\n${RELEASE_ONLY_CLAIM_LINE}`;
  if (selectedLease) {
    const field = releaseOnly ? 'activity' : 'lease';
    body += `\nClaim ${field}: ttl=${selectedLease.ttlMinutes}m${selectedLease.escalateMinutes === null ? '' : ` escalate=${selectedLease.escalateMinutes}m`}`;
  }

  if (active) {
    if (releaseOnly && (availability.status !== 'already-owned' || !active.releaseOnly)) {
      print(deps.stderr, msg(`#${n} already has an active claim`,
        'release-only custody cannot replace an active holder based on its activity deadline',
        'confirm exact incumbent release and retry with a fresh claim'));
      return EXIT_CODES.CLAIM_LOST;
    }
    if (availability.status === 'invalid-activity') {
      print(deps.stderr, msg(`the active claim on #${n} has an invalid activity timestamp`, 'ownership age cannot be established safely', 'repair the claim log using the documented legacy migration route, then retry'));
      return EXIT_CODES.INCOMPLETE;
    }
    if (availability.status === 'already-owned') {
      if (flags['take-over']) return EXIT_CODES.CLAIM_LOST;
      print(deps.stdout, `#${n} is already claimed by you — carrying on.`);
      return EXIT_CODES.OK;
    }
    if (flags['take-over'] && !['lease-stale', 'lease-expired'].includes(availability.status)) {
      print(deps.stderr, msg(`the active claim on #${n} is not eligible for takeover`, 'only a stale or expired leased claim can be taken over', 'wait until the escalation or expiry boundary and re-read lease state'));
      return EXIT_CODES.CLAIM_LOST;
    }
    if (!flags['take-over'] && availability.status === 'lease-stale') {
      print(deps.stderr, msg(`the active claim on #${n} is stale but has not expired`, 'takeover requires naming the active token', `run claim ${n} --take-over after verifying lease ${n} --json`));
      return EXIT_CODES.CLAIM_LOST;
    }
    const mayReplace = availability.status === 'lease-expired'
      || (flags['take-over'] && availability.status === 'lease-stale');
    if (mayReplace) {
      if (flags['take-over']) body += `\nClaim takeover: ${active.token}`;
    } else {
      // A label match helps find the holder. Authority still comes from evaluateClaimAvailability.
      if (claimFields.session && claimFields.session === active.fields.session) {
        const target = `--repo ${shQuote(repo)}`;
        print(deps.stderr, `The claim records the same session label. Inspect lease ${n} --json ${target}. If independent checkout evidence confirms you are the holder, hand off from the original checkout with the inspected --claim-token, then run claim ${n} ${target} here.`);
      }
      // Quiet age alone does not release an unleased claim or satisfy a leased escalation.
      print(deps.stderr, msg(
        `#${n} was already claimed by ${active.identity} at ${active.earliest.created_at} (last claim activity ${new Date(active.lastActivityAt).toISOString()})`,
        'two agents working the same issue waste effort and can conflict, and a quiet claim may belong to a session that is still working',
        `pick another issue, ask the claimant to hand off, or ${claimReleaseRoute(n, active.identity)}`
      ));
      return EXIT_CODES.CLAIM_LOST;
    }
  }

  if (owner) {
    const { model: fileModel, ...ownerTuple } = owner;
    const selectedModel = deps.env?.TRACK_WORK_CLAIM_MODEL;
    let model = fileModel;
    if (selectedModel !== undefined) model = validClaimModel(selectedModel) ? selectedModel : 'unknown';
    body += `\nClaim owner: ${JSON.stringify(ownerTuple)}`;
    if (model !== undefined) body += `\nClaim model: ${model}`;
  }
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
  const issueNow = loadClaimIssue(deps, repo, n);
  if (!issueNow.ok) {
    print(deps.stdout, 'Claim succeeded, but the issue state could not be confirmed; do not retry the claim. Re-read the issue before continuing.');
    return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
  }
  const winnerComments = resolveCurrentClaimComments(issueNow.issue, confirmed.value, deps, repo);
  if (!winnerComments.ok) {
    print(deps.stdout, 'Claim succeeded, but the current reopen epoch could not be confirmed; do not retry the claim. Re-read the issue before continuing.');
    return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
  }
  const winner = activeClaimStatus(winnerComments.comments);
  const winnerActive = winner?.token ? winner : null;
  const ownClaim = winnerActive?.token === claimToken;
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

function cmdRenew(args, flags, deps) {
  const n = parseIssueNumber(args[0]);
  const identity = flags.as;
  const token = flags['claim-token'];
  const note = flags.note ?? 'progress';
  if (n === null || typeof identity !== 'string' || !identity.trim() || typeof token !== 'string' || !token.trim()
      || typeof note !== 'string' || !note.trim() || /[\r\n\u0000-\u001f\u007f]/.test(identity + note)
      || /[\r\n\s]/.test(token)) {
    printUsage(deps, 'renew needs an issue, --as identity, --claim-token token and optional single-line --note',
      'renewal must name the current holder exactly', 'run `issue.mjs renew N --as "identity" --claim-token "token" [--note "progress"]`');
    return EXIT_CODES.USAGE_ERROR;
  }
  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;
  const commentsArgs = ['api', `repos/${repo}/issues/${n}/comments`, '--paginate'];
  const readCurrent = () => {
    const issueRead = loadClaimIssue(deps, repo, n);
    if (!issueRead.ok || issueRead.issue.state !== 'open') return { ok: false };
    const result = execGh(deps, commentsArgs);
    if (!result) return { ok: false };
    const parsed = readPaginated(result, 'renew comments', isIssueComment);
    if (!parsed.ok) return { ok: false };
    const current = resolveCurrentClaimComments(issueRead.issue, parsed.value, deps, repo);
    return current.ok ? { ok: true, active: activeClaimStatus(current.comments) } : { ok: false };
  };
  const before = readCurrent();
  if (!before.ok) {
    print(deps.stderr, msg(`claim state for #${n} could not be confirmed`, 'renewal requires a complete current issue read', 'repair issue access and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  if (before.active?.token !== token || before.active?.identity !== identity) {
    print(deps.stderr, msg(`the active claim on #${n} does not match this identity and token`, 'only its current holder can renew', 're-read lease state and retry with the active holder values'));
    return EXIT_CODES.CLAIM_LOST;
  }
  const body = `Log · renewed: ${note}\nClaim token: ${token}\nClaim identity: ${identity}`;
  const commentArgs = ['issue', 'comment', String(n), '--repo', repo, '--body', body];
  if (flags['dry-run']) {
    printDryRun(deps, [commentArgs]);
    return EXIT_CODES.OK;
  }
  const posted = execMutation(deps, commentArgs);
  if (!posted.ok) return posted.code;
  const after = readCurrent();
  if (!after.ok) {
    print(deps.stdout, `Renewal on #${n} may have applied, but active ownership could not be confirmed; re-read before continuing.`);
    return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
  }
  if (after.active?.token !== token || after.active?.identity !== identity) {
    print(deps.stderr, msg(`renewal on #${n} did not land on the active claim`, 'a takeover or replacement won the replay order', 'stop work and re-read the active lease'));
    return EXIT_CODES.CLAIM_LOST;
  }
  print(deps.stdout, `Renewed claim on #${n}.`);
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
      } else if (/AC\d+\s*✔/.test(line) && explicitlyFailedCheck(line)) {
        warnings.push(msg(`"${line.trim()}" marks a failed check as passed`,
          'close cannot count this check as proof', 'use ACn ✘ for the failure or report the observed passing result'));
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
// Best-effort non-blocking AC echo after `log verified`: never fails the command if the issue read fails.
function printVerifiedAcSummary(deps, repo, n, loadedIssue, commentsList, commentBody) {
  try {
    let issueObj = loadedIssue;
    if (!issueObj) {
      const issueRes = deps.gh(['api', `repos/${repo}/issues/${n}`]);
      if (!processSucceeded(issueRes)) return;
      const parsed = readIssueFor(repo, n, issueRes, `issue #${n}`);
      if (!parsed.ok) return;
      issueObj = parsed.value;
    }
    const body = issueObj.body || '';
    const { numbers, criteria } = parseAcceptanceCriteria(body);
    if (!numbers.size) return;
    const decisions = parseAcceptanceDecisions(body, numbers).decisions;
    let epochComments = commentsList || [];
    if (loadedIssue === null && canonicalTimelineUrl(issueObj, repo)) {
      const quietDeps = { ...deps, stdout: { write() {} }, stderr: { write() {} } };
      const reopen = latestReopenTime(issueObj, quietDeps, deps.gh, repo);
      if (reopen.ok) epochComments = evidenceAfterEpoch(epochComments, reopen);
    }
    const justVerified = extractVerifiedEvidence([{ body: commentBody }]).verifiedACs;
    const allVerified = extractVerifiedEvidence([
      ...epochComments,
      { body: commentBody, created_at: deps.now().toISOString() },
    ]).verifiedACs;
    for (const ac of justVerified) {
      if (criteria.has(ac)) {
        print(deps.stdout, `Verified AC${ac}: ${criteria.get(ac)}`);
      } else {
        print(deps.stdout, `Note: AC${ac} is not in ## Acceptance criteria (${[...numbers].map((k) => 'AC' + k).join(', ')}).`);
      }
    }
    const remaining = [...numbers].filter((ac) => !allVerified.has(ac) && !decisions.has(ac));
    if (remaining.length) {
      print(deps.stdout, `Remaining unverified ACs (${remaining.length}):`);
      for (const ac of remaining) print(deps.stdout, `  - AC${ac}: ${criteria.get(ac)}`);
    } else {
      const verifiedCount = [...numbers].filter((ac) => allVerified.has(ac) && !decisions.has(ac)).length;
      const activeCount = numbers.size - decisions.size;
      print(deps.stdout, decisions.size
        ? `All active acceptance criteria verified (${verifiedCount}/${activeCount}; ${decisions.size} disposed).`
        : `All acceptance criteria verified (${verifiedCount}/${activeCount}).`);
    }
  } catch { /* non-blocking enabler: never fail log verified */ }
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
    if (event === 'progress' || event === 'status') {
      printUsage(deps, `'${event}' is not a loggable event`,
        'progress belongs in the issue body; use `finding` for changed understanding; `handoff` releases your claim',
        'record progress in the issue body, log a finding for changed understanding, or use handoff only when stopping');
    } else {
      printUsage(deps, `'${event ?? ''}' is not a loggable event`,
        "'claimed' goes through `issue.mjs claim`; only finding, handoff, verified and blocked are logged directly",
        `use one of: ${[...LOG_EVENTS].join(', ')}`);
    }
    return EXIT_CODES.USAGE_ERROR;
  }
  let nextState = null;
  let handoffNote = null;
  let handoffNotesStream = deps.stdout;
  const text = resolveTextInput(args[2], flags['text-file'], deps, 'log');
  if (text === null) return EXIT_CODES.USAGE_ERROR;
  if (!text || !text.trim()) {
    printUsage(deps, 'no text was given for this log entry', 'a log entry with no content helps nobody',
      `run \`issue.mjs log ${n} ${event} "<text>"\``);
    return EXIT_CODES.USAGE_ERROR;
  }

  const lintWarningsStream = event === 'handoff' ? deps.stderr : deps.stdout;
  for (const warning of lintLogText(event, text)) print(lintWarningsStream, warning);
  if (event === 'handoff') {
    handoffNotesStream = flags.json ? deps.stderr : deps.stdout;
    const state = flags.state === undefined ? null : parseNextState(flags.state);
    nextState = state;
    if (state) { /* written last, see readNextState */ }
    else if (flags.state === undefined) handoffNote = NO_NEXT_STATE_ADVICE;
    else handoffNote = `Note: ${JSON.stringify(String(flags.state).slice(0, 60))} is not a valid next state (${NEXT_STATE_FORMS}); the handoff is posted without one.`;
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
  const dependencyAdvice = nextStateDependencyAdvice(nextState, n, repo, deps);
  const unverifiedWait = dependencyAdvice ? `\nUnverified dependency wait: ${nextState.slice('waiting '.length)}` : '';
  if (dependencyAdvice) {
    nextState = null;
    handoffNote = dependencyAdvice;
  }
  let claimToken = flags['claim-token'];
  let claimIdentity = null;
  let releaseOnlyHandoff = false;
  let parsedComments = null;
  let loadedIssue = null;
  let currentEpochComments = null;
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
    const commentsList = parsedComments.value || [];
    const identity = computeIdentity(flags, deps);
    let claimComments = commentsList;
    if (event === 'handoff' || commentsList.some(isClaimComment)) {
      const issueRead = loadClaimIssue(deps, repo, n);
      if (!issueRead.ok) {
        print(deps.stderr, msg(`claim state for #${n} could not be confirmed`, issueRead.reason, 'repair issue access and retry the log'));
        return EXIT_CODES.INCOMPLETE;
      }
      loadedIssue = issueRead.issue;
      const current = resolveCurrentClaimComments(issueRead.issue, commentsList, deps, repo);
      if (!current.ok) return EXIT_CODES.INCOMPLETE;
      claimComments = current.comments;
      currentEpochComments = current.comments;
    }
    const active = activeClaimStatus(claimComments);
    const leaseActive = active?.token ? active : null;
    const handoffComments = event === 'handoff' ? claimComments : commentsList;
    const priorHandoff = event === 'handoff' ? handoffComments.find((comment) => {
      const body = comment.body || '';
      return body.startsWith(`Log · handoff: ${text}\n`)
        && body.split(/\r?\n/).includes(`Log key: ${logKey}`)
        && body.split(/\r?\n/).includes(`Claim identity: ${identity}`)
        && Boolean(body.match(/^Claim token: ([^\s]+)/m))
        && (!claimToken || body.split(/\r?\n/).includes(`Claim token: ${claimToken}`));
    }) : null;
    if (priorHandoff?.body.split(/\r?\n/).includes(RELEASE_ONLY_CLAIM_LINE)) {
      if (!confirmsProtectedRelease(claimComments, priorHandoff, claimToken)) {
        print(deps.stdout, 'Protected handoff is recorded, but replay did not confirm that it released active custody in this issue epoch; reconcile before relying on release.');
        return EXIT_CODES.MUTATION_RECONCILE_REQUIRED;
      }
    }
    const latestLogComment = [...handoffComments].reverse().find((c) => /^\s*Log · [a-z]+:/im.test(c.body || ''));
    const targetComment = latestLogComment || handoffComments[handoffComments.length - 1];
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
            if (event === 'handoff' && !leaseActive && priorHandoff) {
              print(deps.stdout, `Your claim on #${n} is released. Handoff already recorded; Current claim: none; next claimant confirmation remains separate.`);
            } else {
              const dupResult = { issue: n, event, deduplicated: true, posted: false, message: 'Duplicate consecutive log suppressed.' };
              if (flags.json) {
                print(deps.stdout, JSON.stringify(dupResult));
              } else {
                print(deps.stdout, `Duplicate consecutive log suppressed on #${n} for ${event}.`);
              }
            }
            if (handoffNote) print(handoffNotesStream, handoffNote);
            return EXIT_CODES.OK;
          }
        }
      }
    }

    if (claimToken && !leaseActive && event !== 'handoff') {
      print(deps.stderr, msg(`no active claim exists on #${n}`, 'claim activity cannot be recorded against a released lease', 're-read current eligibility and claim the issue before logging activity'));
      return EXIT_CODES.CLAIM_LOST;
    }
    if (event === 'handoff') {
      if (leaseActive?.releaseOnly && !claimToken) {
        print(deps.stderr, msg(`handoff for #${n} requires the releasing generation's exact claim token`,
          'release-only custody cannot be released by a display identity alone',
          'use the token already bound to the releasing executor'));
        return EXIT_CODES.CLAIM_LOST;
      }
      if (priorHandoff) {
        const priorToken = priorHandoff.body.match(/^Claim token: ([^\s]+)/m)?.[1];
        if (!leaseActive || (leaseActive.token !== priorToken && leaseActive.identity !== identity)) {
          print(deps.stdout, `Your claim on #${n} is released. Handoff already recorded; Current claim: ${leaseActive ? leaseActive.identity : 'none'}; next claimant confirmation remains separate.`);
          if (handoffNote) print(handoffNotesStream, handoffNote);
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
      if (event === 'handoff') {
        claimToken = leaseActive.token;
        releaseOnlyHandoff = Boolean(leaseActive.releaseOnly);
      } else if (!claimToken) {
        claimToken = leaseActive.token;
      }
      claimIdentity = identity;
    }
  }
  const custodyLine = releaseOnlyHandoff ? `\n${RELEASE_ONLY_CLAIM_LINE}` : '';
  const commentBody = `Log · ${event}: ${text}\nLog key: ${logKey}${flags['blocker-key'] && event === 'blocked' ? `\nBlocker key: ${flags['blocker-key']}` : ''}${claimToken ? `\nClaim token: ${claimToken}\nClaim identity: ${claimIdentity}` : ''}${custodyLine}${unverifiedWait}${nextState ? `\n${nextStateLine(nextState)}` : ''}`;
  const commentArgs = ['issue', 'comment', String(n), '--repo', repo, '--body', commentBody];

  if (flags['dry-run']) {
    if (handoffNote) print(handoffNotesStream, handoffNote);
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
    const issueNow = loadClaimIssue(deps, repo, n);
    if (!issueNow.ok) {
      print(deps.stdout, 'Handoff comment is recorded, but current issue state is unknown; re-read before relying on claim release.');
      return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
    }
    const currentAfter = resolveCurrentClaimComments(issueNow.issue, verified.value, deps, repo);
    if (!currentAfter.ok) {
      print(deps.stdout, 'Handoff comment is recorded, but the current reopen epoch is unknown; re-read before relying on claim release.');
      return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
    }
    const currentHandoff = currentAfter.comments.find((comment) => comment.body === commentBody);
    if (releaseOnlyHandoff && !confirmsProtectedRelease(currentAfter.comments, currentHandoff, claimToken)) {
      print(deps.stdout, 'Protected handoff is recorded, but replay did not confirm that it released active custody in this issue epoch; reconcile before relying on release.');
      return EXIT_CODES.MUTATION_RECONCILE_REQUIRED;
    }
    const after = activeClaimStatus(currentAfter.comments);
    if (after?.token === claimToken) {
      print(deps.stdout, 'Handoff comment is recorded, but its claim token remains active; reconcile before retrying.');
      return EXIT_CODES.MUTATION_RECONCILE_REQUIRED;
    }
    const currentClaim = after?.token ? after.identity : 'none';
    print(deps.stdout, `Your claim on #${n} is released. Handoff comment recorded; Current claim: ${currentClaim}; next claimant confirmation remains separate.`);
    if (handoffNote) print(handoffNotesStream, handoffNote);
    return EXIT_CODES.OK;
  }
  print(deps.stdout, `Logged on #${n}: ${posted.result.stdout.trim()}`);
  if (event === 'verified' && !flags.json) {
    printVerifiedAcSummary(deps, repo, n, loadedIssue, currentEpochComments ?? parsedComments.value, commentBody);
  }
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
    const current = resolveCurrentClaimComments(issue.value, comments, deps, repo);
    if (!current.ok) return EXIT_CODES.INCOMPLETE;
    const active = activeClaimStatus(current.comments);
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
  const dependencyAdvice = nextStateDependencyAdvice(state, n, repo, deps, issue.value);
  if (dependencyAdvice) {
    print(deps.stderr, dependencyAdvice);
    return EXIT_CODES.INCOMPLETE;
  }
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
  const currentAfter = resolveCurrentClaimComments(issue.value, after.comments, deps, repo);
  if (!currentAfter.ok) {
    print(deps.stdout, `Next state "${state}" was posted on #${n}, but the current claim epoch could not be checked; re-read the issue before relying on it.`);
    return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
  }
  const claimedMeanwhile = activeClaimStatus(currentAfter.comments);
  if (claimedMeanwhile) {
    print(deps.stdout, `Recorded next state "${state}" on #${n}, but ${claimedMeanwhile.identity} claimed the issue at the same moment; the comment does not change that claim. The holder records its own state with its handoff.`);
    return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
  }
  print(deps.stdout, `Recorded next state "${state}" on #${n}: ${posted.result.stdout.trim()}`);
  return EXIT_CODES.OK;
}

function validateDeferredIssue(repo, parentNumber, deferredNumber, missingACs, successText, requiredACs, deps) {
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
  const problems = deferredVerifyProblems(issue, repo, parentNumber, {
    missingACs, successText, requiredACs, newTransfer: true,
  }, deps);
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

function doneClosePlanHelpers(deps, repo) {
  return {
    msg,
    print: (stream, text) => print(stream === 'stderr' ? deps.stderr : deps.stdout, text),
    reportGhFailure: (args, result) => reportGhFailure(deps, args, result),
    resolveAcceptanceDecisions: (body, issueRepo, number, requiredACs, comments) =>
      resolveAcceptanceDecisions(body, issueRepo, number, requiredACs, comments, deps),
    latestReopenTime: (issue) => latestReopenTime(issue, deps, deps.gh, repo),
    validateDeferredIssue: (...args) => validateDeferredIssue(...args, deps),
    validatePullRequestPointers: (issueRepo, number, text, parentNumber = null) =>
      validatePullRequestPointers(issueRepo, number, text, deps, parentNumber),
    validateIssuePointers: (issueRepo, number, text) => validateIssuePointers(issueRepo, number, text, deps.gh),
    validateDecisionAnswerPointer: (issueRepo, number, answer, comments) =>
      validateDecisionAnswerPointer(issueRepo, number, answer, comments, deps.gh),
    verifyParentNumber,
    verifyHint,
  };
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
  if (!explicitRepoBinding(flags, repo, deps).ok) return EXIT_CODES.INCOMPLETE;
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
  if ((issue.state !== 'open' || flags.done === undefined) && !canonicalTimelineUrl(issue, repo)) {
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
    const currentEpochComments = evidenceAfterEpoch(parsedComments.value, reopen, Date.parse(issue.closed_at));
    const latestClosure = findLatestClosureComment(currentEpochComments);
    if (latestClosure && closureCommentMatches(latestClosure, flags, closureKey, repo, n, isVerifyTitle(issue.title))) {
      let missingACs = [];
      let requiredACs = new Set();
      let successText = null;
      if (flags.done !== undefined) {
        const { numbers, malformed: malformedACs } = parseAcceptanceCriteria(issue.body || '');
        requiredACs = numbers;
        const sections = parseSections(issue.body || '');
        if (sections['Success criteria'] !== undefined
          && !hasSuccessEvidence(currentEpochComments, n, repo, (value) => validateIssuePointers(repo, n, value, deps.gh))) {
          successText = sections['Success criteria'];
        }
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
      if (successText !== null && flags['deferred-to'] === undefined) {
        print(deps.stdout, msg('Success criteria not addressed', 'the current closure lacks a positive success observation', 'record its evidence or transfer the outstanding observation'));
        return EXIT_CODES.INCOMPLETE;
      }
      if (flags['deferred-to'] !== undefined) {
        const deferredResult = deps.gh(['api', `repos/${repo}/issues/${flags['deferred-to']}`]);
        if (!processSucceeded(deferredResult)) {
          reportGhFailure(deps, ['api', `repos/${repo}/issues/${flags['deferred-to']}`], deferredResult);
          return EXIT_CODES.GH_FAILURE;
        }
        const deferredParsed = readIssueFor(repo, Number(flags['deferred-to']), deferredResult, 'deferred Verify issue');
        if (!deferredParsed.ok || (!missingACs.length && successText === null)
          || deferredVerifyProblems(deferredParsed.value, repo, n, { missingACs, requiredACs: [...requiredACs], successText }, deps).length) {
          print(deps.stdout, msg(
            `deferred Verify #${flags['deferred-to']} is not a valid transfer target`,
            'an exact closure marker cannot substitute for a canonical, linked Verify issue',
            'repair the Verify issue or reopen the parent before retrying'
          ));
          return EXIT_CODES.INCOMPLETE;
        }
        if (deferredChildProof(deferredParsed.value, repo, deps).status !== 'ok') {
          print(deps.stdout, msg(`deferred Verify #${flags['deferred-to']} lacks confirmed passing evidence`,
            'a closed Verify child must prove the transferred obligation', 'check the child result and reopen the parent if the original contract was not met'));
          return EXIT_CODES.INCOMPLETE;
        }
      }
      print(deps.stdout, 'Reconciled closure for #' + n + '.');
      return EXIT_CODES.OK;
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
  let bodyEdit = null;
  let acSummary = null;
  let latestCriteria = null;

  if (flags.done !== undefined) {
    const plan = evaluateDoneClosePlan({
      issue, number: n, repo, flags, closureKey, deps,
      helpers: doneClosePlanHelpers(deps, repo),
    });
    if (plan.status !== 'ready') return plan.status === 'gh-failure' ? EXIT_CODES.GH_FAILURE : EXIT_CODES.INCOMPLETE;
    writeCommands.push(...plan.writeCommands);
    bodyEdit = plan.bodyEdit || null;
    acSummary = plan.acSummary || null;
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
    const currentEpochComments = evidenceAfterEpoch(parsedComments.value, reopen);
    const latestClosure = findLatestClosureComment(currentEpochComments);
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
    const currentEpochComments = evidenceAfterEpoch(parsedComments.value, reopen);
    const latestClosure = findLatestClosureComment(currentEpochComments);
    const existingClosure = latestClosure && closureCommentMatches(latestClosure, flags, closureKey, repo, n);
    if (!existingClosure) writeCommands.push(['issue', 'comment', String(n), '--repo', repo, '--body', closingBody]);
    writeCommands.push(['issue', 'close', String(n), '--repo', repo, '--duplicate-of', flags['duplicate-of']]);
  }

  if (flags['dry-run']) {
    const dryRunCommands = bodyEdit
      ? [['issue', 'edit', String(n), '--repo', repo, '--body-file', '<updated-ac-body>'], ...writeCommands]
      : writeCommands;
    printDryRun(deps, dryRunCommands);
    return EXIT_CODES.OK;
  }

  let priorWrites = 0;
  if (bodyEdit) {
    // Re-read immediately before editing so concurrent body updates are preserved and verified.
    let latestResult;
    try { latestResult = deps.gh(issueArgs); } catch { latestResult = null; }
    if (!processSucceeded(latestResult)) {
      print(deps.stderr, msg(`issue #${n} changed or became unreadable before AC update`, 'the current canonical body is required to preserve concurrent work', 're-read the issue and retry'));
      return EXIT_CODES.INCOMPLETE;
    }
    const latestParsed = readIssueFor(repo, n, latestResult, `issue #${n}`);
    if (!latestParsed.ok || latestParsed.value.state !== 'open') {
      print(deps.stderr, msg(`issue #${n} is unavailable immediately before AC update`, latestParsed.ok ? 'the issue is no longer open' : latestParsed.reason, 're-read the issue and retry'));
      return EXIT_CODES.INCOMPLETE;
    }
    const latestBody = latestParsed.value.body || '';
    const latestSections = parseSections(latestBody);
    const latestLabels = (latestParsed.value.labels || []).map(labelName);
    const latestACs = parseAcceptanceCriteria(latestBody);
    latestCriteria = latestACs.criteria;
    if (latestACs.malformed.length) {
      print(deps.stdout, msg('the issue has malformed acceptance criteria', latestACs.malformed.join('; '), 'repair the acceptance criteria before closing'));
      return EXIT_CODES.INCOMPLETE;
    }
    if (expectsAcceptanceCriteria(latestParsed.value.title, latestLabels, latestSections) && !latestACs.numbers.size) {
      print(deps.stdout, msg('the issue has no parseable acceptance criteria', 'acceptance criteria were removed before closing', 'restore the acceptance criteria before closing'));
      return EXIT_CODES.INCOMPLETE;
    }
    const initialRequired = new Set(bodyEdit.requiredACs);
    const addedACs = [...latestACs.numbers].filter((ac) => !initialRequired.has(ac));
    const removedACs = bodyEdit.requiredACs.filter((ac) => !latestACs.numbers.has(ac));
    if (addedACs.length || removedACs.length) {
      const detail = [...addedACs.map((ac) => 'AC' + ac + ' added'), ...removedACs.map((ac) => 'AC' + ac + ' removed')].join(', ');
      print(deps.stdout, msg(`acceptance criteria changed before close (${detail})`, 'changed acceptance criteria require re-verification before closing', 're-read the issue, verify the updated criteria, and retry'));
      return EXIT_CODES.INCOMPLETE;
    }
    if ((latestSections['Success criteria'] ?? null) !== bodyEdit.successSection) {
      print(deps.stdout, msg('Success criteria changed before close', 'success criteria were added or altered before closing', 're-read the issue and supply --success or --deferred-to'));
      return EXIT_CODES.INCOMPLETE;
    }
    const latestAnswerLine = bodyEdit.answerLine !== null ? (latestBody.match(/^Answer:\s*(.+)$/im)?.[0]?.trim() || null) : null;
    if ((latestSections['Acceptance decisions'] ?? null) !== bodyEdit.acceptanceDecisionsSection
      || latestAnswerLine !== bodyEdit.answerLine
      || parseAcceptanceDecisions(latestBody, latestACs.numbers).malformed.length) {
      print(deps.stdout, msg('the acceptance decision record changed before close', 'an acceptance decision was added or altered before closing', 're-read the issue and retry'));
      return EXIT_CODES.INCOMPLETE;
    }
    const latestUnchecked = uncheckedTaskItems(latestBody);
    if (latestUnchecked.length) {
      print(deps.stdout, msg('the issue still has unchecked checklist items', latestUnchecked[0], 'complete or remove each remaining task item before closing'));
      return EXIT_CODES.INCOMPLETE;
    }
    const latestTick = tickAcceptanceCriteria(latestBody, new Set(bodyEdit.tickableACs));
    if (latestTick.changed) {
      const bodyPath = join(deps.tmpdir(), `track-work-close-${n}-${randomUUID()}.md`);
      deps.fs.writeFileSync(bodyPath, latestTick.body, { mode: 0o600 });
      let edited;
      try {
        edited = execMutation(deps, ['issue', 'edit', String(n), '--repo', repo, '--body-file', bodyPath]);
      } finally {
        try { deps.fs.unlinkSync(bodyPath); } catch { /* best effort cleanup */ }
      }
      if (!edited.ok) return edited.code;
      priorWrites = 1;
    }
  }

  for (let index = 0; index < writeCommands.length; index++) {
    const cmdArgs = writeCommands[index];
    const outcome = execMutation(deps, cmdArgs);
    if (!outcome.ok) {
      if (priorWrites + index > 0) {
        print(deps.stdout, `Closure for #${n} is partially applied; do not retry. Re-read the issue and reconcile the existing closure comment before continuing.`);
        return EXIT_CODES.MUTATION_RECONCILE_REQUIRED;
      }
      return outcome.code;
    }
  }
  print(deps.stdout, `Closed #${n}.`);
  if (acSummary?.length) {
    for (const item of acSummary) {
      const text = latestCriteria?.get(item.ac) || item.text;
      if (item.status === 'deferred') {
        print(deps.stdout, `  [ ] AC${item.ac} (deferred to #${item.deferredTo}): ${text}`);
      } else if (item.status === 'disposed') {
        print(deps.stdout, `  [ ] AC${item.ac} (${item.disposition}): ${text}`);
      } else {
        print(deps.stdout, `  [x] AC${item.ac}: ${text}`);
      }
    }
  }
  return EXIT_CODES.OK;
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
  const existingAnswer = String((String(issue.body || '').match(/^Answer:\s*(.+)$/im) || [])[1] || '').trim();
  const isTemplatePlaceholder = !existingAnswer
    || (/<[^<>\n]+>/.test(existingAnswer) && !/https?:\/\//i.test(existingAnswer));
  const existingParsed = existingAnswer.match(/^(\S+)\s+—\s+(.+?)(?:\s+\(recorded \d{4}-\d{2}-\d{2}\))?$/);
  const existingSourceLinks = existingParsed ? decisionCommentLinks(existingParsed[1], repo, n) : [];
  const requestedSourceLinks = flags.source ? decisionCommentLinks(flags.source, repo, n) : [];
  const isSameSavedSource = Boolean(
    flags.source
    && existingParsed
    && existingSourceLinks.length === 1
    && requestedSourceLinks.length === 1
    && existingSourceLinks[0].canonical
    && requestedSourceLinks[0].canonical
    && existingSourceLinks[0].id === requestedSourceLinks[0].id
    && existingSourceLinks[0].url.toLowerCase() === requestedSourceLinks[0].url.toLowerCase()
    && existingParsed[2].trim() === readAs,
  );
  if (!isTemplatePlaceholder && !isSameSavedSource && !flags.replace) {
    print(deps.stdout, msg(`#${n} already has a recorded Answer`, 'an agent or scope note must not overwrite an existing owner Answer',
      'keep scope notes in a plain comment or on the affected task; pass --replace only when recording a later owner answer'));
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
    if (isSameSavedSource && !flags.replace) return issue.body || '';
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
    const userResult = execGh(deps, ['api', 'user']);
    if (!userResult) return EXIT_CODES.GH_FAILURE;
    const actor = parseJson(userResult.stdout, null);
    if (!actor || typeof actor.login !== 'string' || !actor.login) {
      print(deps.stderr, msg('GitHub user lookup returned incomplete data',
        'cannot verify actor before posting an owner-answer comment', 'repair the GitHub response and retry'));
      return EXIT_CODES.INCOMPLETE;
    }
    if (actor.type === 'Bot' || actor.login.endsWith('[bot]')) {
      print(deps.stdout, msg('answer --said cannot record an owner decision from a bot account',
        'bot comments fail the owner-comment check', 'pass --source <owner comment URL>, or post scope notes as a plain comment'));
      return EXIT_CODES.INCOMPLETE;
    }
    const posted = execMutation(deps, commentArgs);
    if (!posted.ok) return posted.code;
    answerUrl = (posted.result.stdout || '').trim().split('\n').pop();
    if (decisionCommentLinks(answerUrl, repo, n).length !== 1) {
      print(deps.stdout, `The answer comment on #${n} was posted but its link was not returned; do not retry. Copy its link into the Answer line, then run close.`);
      return EXIT_CODES.MUTATION_RECONCILE_REQUIRED;
    }
  }
  const commentsArgs = ['api', `repos/${repo}/issues/${n}/comments`, '--paginate'];
  const commentsResult = execGh(deps, commentsArgs);
  if (!commentsResult) {
    if (!flags.source) print(deps.stdout, `The answer comment was posted at ${answerUrl} but comments could not be verified; do not retry. Reconcile the comment before continuing.`);
    return flags.source ? EXIT_CODES.GH_FAILURE : EXIT_CODES.MUTATION_RECONCILE_REQUIRED;
  }
  const parsedComments = readPaginated(commentsResult, 'answer comments', isIssueComment);
  if (!parsedComments.ok) {
    print(deps.stderr, msg('answer comments returned incomplete data', parsedComments.reason, 'repair the GitHub response and retry'));
    if (!flags.source) print(deps.stdout, `The answer comment was posted at ${answerUrl} but comments were incomplete; do not retry. Reconcile the comment before continuing.`);
    return flags.source ? EXIT_CODES.INCOMPLETE : EXIT_CODES.MUTATION_RECONCILE_REQUIRED;
  }
  const answerPointer = validateDecisionAnswerPointer(repo, n, answerUrl, parsedComments.value, deps.gh);
  if (!answerPointer.ok) {
    print(deps.stdout, msg('Decide issue answer pointer is not resolvable', answerPointer.reason,
      'Answer must point to an owner comment; leave existing Answer unchanged and post scope notes as a plain comment or on the affected task'));
    if (!flags.source) print(deps.stdout, `The answer comment was posted at ${answerUrl} and needs reconciliation; Answer was not updated.`);
    return flags.source ? EXIT_CODES.INCOMPLETE : EXIT_CODES.MUTATION_RECONCILE_REQUIRED;
  }
  if (!isTemplatePlaceholder && flags.replace) {
    if (flags.source) {
      const candidateComments = decisionCommentLinks(answerUrl, repo, n)
        .map((link) => parsedComments.value.find((item) => item.id === link.id))
        .filter(Boolean);
      const isDecisionText = candidateComments.length > 0
        && candidateComments.every((item) => /^\s*(?:ANSWER:|Owner answer,\s*said in\b)/.test(String(item.body || '')));
      if (!isDecisionText) {
        print(deps.stdout, msg('replacement Answer must point to an owner decision comment',
          '--source does not start with ANSWER: or Owner answer, said in',
          'point --source at an explicit owner decision comment, or leave the existing Answer untouched'));
        return EXIT_CODES.INCOMPLETE;
      }
    }
    const commentTime = (urlText) => decisionCommentLinks(urlText, repo, n)
      .map((link) => Date.parse(parsedComments.value.find((item) => item.id === link.id)?.created_at || ''))
      .filter(Number.isFinite);
    const savedPointerToken = existingAnswer.split(/\s+/, 1)[0] || '';
    const existingTimes = commentTime(savedPointerToken);
    const newTimes = commentTime(answerUrl);
    if (!existingTimes.length) {
      print(deps.stdout, msg('existing Answer comment timestamp could not be verified',
        'cannot prove the replacement comment is newer than the existing Answer',
        'verify or reconcile the existing Answer pointer before replacing it'));
      if (!flags.source) print(deps.stdout, `The answer comment was posted at ${answerUrl} and needs reconciliation; Answer was not updated.`);
      return flags.source ? EXIT_CODES.INCOMPLETE : EXIT_CODES.MUTATION_RECONCILE_REQUIRED;
    }
    const existingMaxMs = Math.max(...existingTimes);
    if (!newTimes.length || Math.min(...newTimes) <= existingMaxMs) {
      print(deps.stdout, msg('replacement Answer must point to a newer owner comment',
        'the candidate comment is not newer than the existing Answer comment',
        'point --source at a newer owner comment, or leave the existing Answer untouched'));
      if (!flags.source) print(deps.stdout, `The answer comment was posted at ${answerUrl} and needs reconciliation; Answer was not updated.`);
      return flags.source ? EXIT_CODES.INCOMPLETE : EXIT_CODES.MUTATION_RECONCILE_REQUIRED;
    }
  }
  deps.fs.writeFileSync(bodyPath, composeBody(answerUrl), { mode: 0o600 });
  const edited = execMutation(deps, editArgs);
  try { deps.fs.unlinkSync(bodyPath); } catch { /* best effort cleanup */ }
  if (!edited.ok) {
    if (!flags.source) print(deps.stdout, `The answer is posted at ${answerUrl} but the Answer line was not saved; do not retry. Edit the Answer line by hand, then run close.`);
    return flags.source ? edited.code : EXIT_CODES.MUTATION_RECONCILE_REQUIRED;
  }
  // Keep the full interpretation in the canonical Answer line. Closure uses only the verified
  // same-issue answer pointer, so scoped references inside that interpretation are not parsed as
  // ordinary delivery evidence by close --done.
  return cmdClose([String(n)], { repo, done: `Owner answered: ${answerUrl}` }, deps);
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

  if (flags.parent) {
    const parentNumber = parseIssueNumber(flags.parent);
    if (parentNumber !== null) {
      const ancestry = inspectParentEpicAncestry(repo, parentNumber, deps, { childNumber: n });
      reportParentOutcomeAdvisory(deps, { repo, parentNumber, childNumber: n, ancestry });
    }
  }

  const edited = execMutation(deps, editArgs);
  if (!edited.ok) return edited.code;
  if (flags['blocked-by']) {
    const blockers = readNativeBlockers(deps, repo, n);
    const requested = flags['blocked-by'].split(',').map(Number);
    if (!blockers.ok || requested.some(number =>
      !blockers.value.some(item => hasCanonicalIssueIdentity(item, repo, number)))) {
      print(deps.stderr, 'The edit was accepted, but the requested native dependency could not be confirmed. Re-read the blocked-by list before retrying.');
      return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
    }
  }
  print(deps.stdout, `Linked #${n}.`);
  return EXIT_CODES.OK;
}

function overdueVerifyDate(issue, today) {
  if (!isVerifyTitle(issue.title)) return null;
  const due = verifyDueDate(parseSections(issue.body)['Check when']);
  return due && due < today ? due : null;
}

function latestNextState(comments) {
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    const state = readNextState(comments[i]?.body || '');
    if (state) return state;
  }
  return null;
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

function quietClaimsFailureData(scan) {
  const failedCandidates = scan.candidates.map((issue, index) => {
    const outcome = scan.outcomes[index];
    return outcome?.ok ? null : {
      number: issue.number,
      code: normalizeQuietFailureCode(outcome?.code),
    };
  }).filter(Boolean);
  const failed = failedCandidates.length
    ? failedCandidates
    : scan.candidates.map((issue) => ({ number: issue.number, code: 'request-failed' }));
  return quietClaimsData({
    eligible: scan.eligible,
    examined: scan.examined,
    callsUsed: scan.callsUsed,
    failedSearch: scan.eligible === null ? { code: 'request-failed' } : null,
    failedCandidates: scan.eligible === null ? [] : failed,
  });
}

async function cmdReportClaimsOnly(args, flags, deps) {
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

  let scan;
  try {
    scan = await scanQuietClaimCandidates(flags, deps, {
      loadSettingsForRepo,
      defaultSettings: DEFAULT_SETTINGS,
      resolveActiveClaim: (issue, comments, countCall, repo) => activeClaimForIssueAsync(issue, comments, deps, repo, countCall),
    });
  } catch {
    scan = {
      stop: { kind: 'search', code: 'request-failed', callsUsed: 0 },
      repo: null, settings: null, nowMs: null, candidates: [], outcomes: [],
      eligible: null, examined: 0, callsUsed: 0, updatedSince: null,
    };
  }
  if (scan.stop) {
    if (scan.stop.kind === 'repo') {
      print(deps.stderr, 'Quiet-claim repository lookup failed; pass --repo owner/name or repair repository access.');
    } else if (scan.stop.kind === 'exception') {
      printQuietClaimsReport(deps, flags, quietClaimsFailureData(scan));
    } else {
      const data = quietClaimsData({ callsUsed: scan.stop.callsUsed, failedSearch: { code: scan.stop.code } });
      printQuietClaimsReport(deps, flags, data);
    }
    return EXIT_CODES.INCOMPLETE;
  }
  const { repo, settings, nowMs, candidates, outcomes, examined } = scan;
  const callsUsed = scan.callsUsed;
  try {
    const { failedCandidates, claimedButQuiet } = await classifyQuietClaims(scan);
    const complete = failedCandidates.length === 0 && examined === candidates.length;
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
  } catch {
    try { printQuietClaimsReport(deps, flags, quietClaimsFailureData(scan)); } catch { /* remain a contained, fail-closed command */ }
    return EXIT_CODES.INCOMPLETE;
  }
}

// Read-only list of every active claim. Cost: one search plus one comments call per open issue, and
// a timeline read only when comments contain a raw active claim. Candidates are the same as the
// quiet-claim audit's: open issues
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
  const scan = await scanQuietClaimCandidates(flags, deps, {
    loadSettingsForRepo,
    defaultSettings: DEFAULT_SETTINGS,
    withinHours,
    resolveActiveClaim: (issue, comments, countCall, repo) => activeClaimForIssueAsync(issue, comments, deps, repo, countCall),
  });
  const scanFailure = scan.stop?.kind === 'exception'
    ? { kind: 'search', code: 'request-failed', callsUsed: scan.callsUsed }
    : scan.stop;
  if (scanFailure) {
    if (scanFailure.kind === 'repo') {
      print(deps.stderr, 'Claim repository lookup failed; pass --repo owner/name or repair repository access.');
    } else {
      const data = { claims: [], coverage: { scope, eligible: null, examined: 0, callsUsed: scanFailure.callsUsed, complete: false }, failedSearch: { code: scanFailure.code }, failedCandidates: [] };
      print(deps.stdout, flags.json ? JSON.stringify(data, null, 2) : `Claim search failure: ${scanFailure.code}`);
    }
    return EXIT_CODES.INCOMPLETE;
  }
  const { settings, nowMs, candidates, outcomes, examined, callsUsed } = scan;
  const claims = [];
  const failedCandidates = [];
  candidates.forEach((issue, index) => {
    const outcome = outcomes[index] || { ok: false, code: 'request-failed' };
    if (!outcome.ok) {
      failedCandidates.push({ number: issue.number, code: normalizeQuietFailureCode(outcome.code) });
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
    const current = resolveCurrentClaimComments(issue, comments.value, deps, repo);
    if (!current.ok) { unknown.push(issue.number); continue; }
    const lease = activeClaimStatus(current.comments);
    if (lease?.token) {
      // Any active claim holds the issue; a quiet one is listed so held work stays visible, not offered.
      const age = evaluateLeaseAge({ lastActivityAt: lease.lastActivityAt, nowMs, staleDays: settings.staleClaimDays });
      if (!age.valid) { unknown.push(issue.number); continue; }
      claimed++;
      if (age.stale) quietClaims.push({ number: issue.number, title: issue.title, identity: lease.identity, ageDays: Math.round(age.elapsedDays * 10) / 10 });
      continue;
    }
    const commentState = latestNextState(current.comments);
    let commentReviewDue = false;
    if (commentState?.startsWith('waiting until ')) {
      const untilMs = parseReviewInstant(commentState.slice('waiting until '.length));
      if (untilMs !== null && nowMs < untilMs) { notEligible++; continue; }
      if (untilMs !== null && nowMs >= untilMs) commentReviewDue = true;
    }
    const item = { number: issue.number, title: issue.title, priority: readyPriority(issue), createdAt: issue.created_at, ...readStartedBefore(deps, repo, issue.number, comments.value) };
    if (loaded.decision.reviewDue || commentReviewDue) item.reviewDue = true;
    ready.push(item);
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
  const scan = await scanQuietClaimCandidates(flags, deps, {
    loadSettingsForRepo,
    defaultSettings: DEFAULT_SETTINGS,
    resolveActiveClaim: (issue, comments, countCall, repo) => activeClaimForIssueAsync(issue, comments, deps, repo, countCall),
  });
  if (scan.stop?.kind === 'exception') throw scan.error || new Error('quiet-claim scan failed unexpectedly');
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
  const dueReviews = [];
  const today = localDateString(deps.now());
  const nowMs = deps.now().getTime();
  let parentsKnown = true;
  try {
    const openResult = await deps.ghAsync(issueSearchArgs(repo, 'open'));
    const openParsed = processSucceeded(openResult) ? readIssueSearch(openResult, 'open issue list', { repo }) : { ok: false };
    if (!openParsed.ok) throw new Error('open list unreadable');
    for (const issue of countedOpenIssues(openParsed.value, settings)) {
      const verifyDue = isVerifyTitle(issue.title) ? verifyDueDate(parseSections(issue.body)['Check when']) : null;
      const verifyDueMs = verifyDue ? parseReviewInstant(verifyDue) : null;
      if (verifyDueMs !== null && verifyDueMs <= nowMs) {
        const sections = parseSections(issue.body || '');
        const who = (sections['Who checks'] || '').trim();
        overdueVerifies.push({
          number: issue.number, title: issue.title,
          due: verifyDue,
          who: isUnspecifiedVerifyField(who) ? null : who.split('\n')[0].trim(),
          command: shJoin(['issue.mjs', 'claim', issue.number, '--repo', repo]),
        });
      } else if (!isVerifyTitle(issue.title) && !hasLabel(issue, 'type:epic') && !hasLabel(issue, 'needs:owner')) {
        const wait = parseWaitRecord(issue.body);
        const dueMs = wait?.reviewBy ? parseReviewInstant(wait.reviewBy) : null;
        if (dueMs !== null && dueMs <= nowMs) {
          dueReviews.push({
            number: issue.number, title: issue.title,
            due: wait.reviewBy,
            command: shJoin(['issue.mjs', 'claim', issue.number, '--repo', repo]),
          });
        }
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
      const closeIssueArgs = ['api', `repos/${repo}/issues/${issue.number}`];
      const closeIssueResult = deps.gh(closeIssueArgs);
      if (!processSucceeded(closeIssueResult)) { parentsKnown = false; continue; }
      const parsedCloseIssue = readIssueFor(repo, issue.number, closeIssueResult, 'issue');
      if (!parsedCloseIssue.ok || parsedCloseIssue.value.state !== 'open') continue;
      const closeIssue = { ...parsedCloseIssue.value, number: issue.number };
      const closeFlags = { done: doneText };
      const quietDeps = { ...deps, stdout: { write() {} }, stderr: { write() {} } };
      // Sweep needs only the close gate's structured verdict.
      const plan = evaluateDoneClosePlan({
        issue: closeIssue,
        number: issue.number,
        repo,
        flags: closeFlags,
        closureKey: deterministicClosureKey(repo, issue.number, closeFlags),
        deps: quietDeps,
        helpers: doneClosePlanHelpers(quietDeps, repo),
      });
      if (plan.status === 'gh-failure') parentsKnown = false;
      if (plan.status !== 'ready') continue;
      finishedParents.push({
        number: issue.number, title: issue.title, children,
        command: shJoin(['issue.mjs', 'close', issue.number, '--done', doneText, '--repo', repo]),
      });
    }
  } catch { parentsKnown = false; }

  const complete = failedCandidates.length === 0 && examined === candidates.length && parentsKnown;
  const data = { dryRun, releasedClaims, heldClaims, overdueVerifies, dueReviews, finishedParents, parentsWithOpenItems, failedCandidates, coverage: { eligible: candidates.length, examined, callsUsed, complete }, complete };
  if (flags.json) {
    print(deps.stdout, JSON.stringify(data, null, 2));
  } else {
    print(deps.stdout, `Sweep never releases claims${dryRun ? '' : ' (--apply has no claim to act on)'}: ${heldClaims.length} quiet claim(s) held (${settings.staleClaimDays}+ days without claim activity); ${finishedParents.length} parent(s) with every child closed.`);
    for (const c of heldClaims) print(deps.stdout, `#${c.number} ${c.identity} (${c.ageDays}d) ${c.reason}; ${c.route}`.replace(/\p{Cc}|\p{Zl}|\p{Zp}/gu, ' '));
    for (const v of overdueVerifies) print(deps.stdout, `#${v.number} ${v.title} — check due ${v.due}, checker: ${v.who ?? 'not named'}; to act: ${v.command}`.replace(/\p{Cc}|\p{Zl}|\p{Zp}/gu, ' '));
    for (const r of dueReviews) print(deps.stdout, `#${r.number} ${r.title} — review due ${r.due}; to act: ${r.command}`.replace(/\p{Cc}|\p{Zl}|\p{Zp}/gu, ' '));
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
  const verifyOverdue = openIssues.filter((it) => overdueVerifyDate(it, today));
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
    const isVerifyIssue = isVerifyTitle(issue.title);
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
        ? validateDecisionAnswerPointer(repo, issue.number, answer, commentsParsed.value, callGh)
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
    const evidenceComments = evidenceAfterEpoch(commentsParsed.value, reopen, Date.parse(issue.closed_at));
    const { verifiedACs, verifiedLines } = extractVerifiedEvidence(evidenceComments);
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
      const result = validateIssuePointers(repo, issue.number, text, callGh);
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
            const successText = requiresSuccessCriteria && !directSuccess ? sections['Success criteria'] || '' : null;
            deferredValid = !criteriaGap.length && !deferredVerifyProblems(deferredParsed.value, repo, issue.number, {
              missingACs: missing, requiredACs: [...requiredACs], successText,
            }, deps).length;
            if (deferredValid) {
              const terminal = deferredChildProof(deferredParsed.value, repo, deps, callGh);
              if (terminal.status === 'incomplete') truncated.add('closed-as-done review');
              deferredValid = terminal.status === 'ok';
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

    // Close uses the winning criterion lines. Audit those lines and the terminal closure,
    // so an old candidate mentioned in a superseded criterion cannot become current proof.
    const completedClosure = findLatestClosureComment(evidenceComments.filter(
      (comment) => parseDoneClosure(comment, issue.number, repo, isVerifyIssue).ok,
    ));
    const closureReferences = completedClosure
      ? [completedClosure.body]
      : evidenceComments.filter((comment) => /^(?:Done:|Success check:)/im.test(comment.body)).map((comment) => comment.body);
    const prEvidence = [...verifiedLines, ...closureReferences].join('\n');
    for (const ref of pullRequestReferences(prEvidence, repo)) {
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
    const current = resolveCurrentClaimComments(issue, commentsParsed.value, deps, repo, callGh);
    if (!current.ok) {
      truncated.add('quiet-claims review');
      continue;
    }
    const lease = activeClaimStatus(current.comments);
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
    touchSurfaceCollisions: findTouchSurfaceCollisions(openIssues),
    proseDependencies: findUnlinkedProseDependencies(openIssues),
    truncatedSections: [...truncated],
  };

  if (flags.json) {
    print(deps.stdout, JSON.stringify(data, null, 2));
    return truncated.size || acGaps.length || badEvidence.length ? EXIT_CODES.INCOMPLETE : EXIT_CODES.OK;
  }

  const closedWindowLabel = flags.since === undefined ? 'last 7d' : `since ${sinceDate.slice(0, 10)}`;
  const reportLines = formatReportText(data, {
    budgetBasis: budgetBasis(settings),
    closedWindowLabel,
    staleClaimDays: settings.staleClaimDays,
  });
  for (const line of reportLines) print(deps.stdout, line);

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
    '      [--lease-ttl MINUTES] [--lease-escalate MINUTES] [--take-over | --release-only] (release-only needs --owner-file; times are advisory)',
    '  renew <N> --as "<identity>" --claim-token T [--note TEXT] [--dry-run] [--repo O/R] (records holder progress)',
    '      (the four fields are optional and informational; they default from TRACK_WORK_PROVIDER/HOST/SESSION/ORCHESTRATOR and never affect ownership)',
    '  lease <N> --json [--metadata] [--repo O/R] (read-only active claim; metadata omits handoff token and owner record)',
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

const COMMANDS = { new: cmdNew, claim: cmdClaim, renew: cmdRenew, lease: cmdLease, claims: cmdClaims, ready: cmdReady, sweep: cmdSweep, eligible: cmdEligible, owner: cmdOwner, log: cmdLog, state: cmdState, close: cmdClose, answer: cmdAnswer, link: cmdLink, report: cmdReport, setup: cmdSetup };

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
    return await handler(positional.slice(1), flags, deps);
  } catch (e) {
    print(deps.stderr, msg('an internal error occurred', String((e && e.message) || e),
      'report this with the command you ran'));
    return EXIT_CODES.INTERNAL_ERROR;
  }
}

// --- CLI entry ---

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
  const ghBin = resolveGhBin();
  const realDeps = {
    env: process.env,
    gh: (args, opts) => runProcess(ghBin, args, opts),
    ghAsync: (args) => runProcessAsync(ghBin, args),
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
