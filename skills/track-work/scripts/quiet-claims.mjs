import {
  hasCanonicalIssueCommentIdentity,
  ISSUE_SEARCH_FAILURE_CODES,
  isIssueComment,
  processSucceeded,
  readIssueSearch,
  readPaginated,
} from './github-response.mjs';
import { countedOpenIssues } from './issue-backlog.mjs';
import { quietClaimSearchArgs } from './issue-search.mjs';
import { activeClaimStatus, evaluateLeaseAge } from './lease.mjs';

const QUIET_FAILURE_CODES = new Set([
  'capture-failed', 'cleanup-failed', 'identity-mismatch', 'incomplete-results',
  'invalid-comment-response', 'invalid-envelope', 'invalid-settings', 'over-ceiling',
  'process-failed', 'request-failed', 'spawn-failed', 'temp-failed', 'count-mismatch',
]);

export function normalizeQuietFailureCode(code) {
  return QUIET_FAILURE_CODES.has(code) ? code : 'request-failed';
}

function quietProcessFailureCode(result, fallback = 'process-failed') {
  const code = result?.error?.code;
  return QUIET_FAILURE_CODES.has(code) ? code : fallback;
}

function quietSearchFailureCode(result, parsed) {
  if (!processSucceeded(result)) return quietProcessFailureCode(result);
  switch (parsed?.code) {
    case ISSUE_SEARCH_FAILURE_CODES.MALFORMED_INCOMPLETE_RESULTS_FLAG:
    case ISSUE_SEARCH_FAILURE_CODES.INCOMPLETE_RESULTS:
      return 'incomplete-results';
    case ISSUE_SEARCH_FAILURE_CODES.PAGE_TOTALS_DISAGREE:
    case ISSUE_SEARCH_FAILURE_CODES.TRUNCATED_RESULTS:
      return 'count-mismatch';
    case ISSUE_SEARCH_FAILURE_CODES.OVER_CEILING:
      return 'over-ceiling';
    case ISSUE_SEARCH_FAILURE_CODES.MALFORMED_ISSUE_ITEM:
      return 'identity-mismatch';
    default:
      return 'invalid-envelope';
  }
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

async function readQuietCandidate(issue, repo, deps, incrementCalls, resolveActiveClaim) {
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
  if (!parsed.ok) return { ok: false, code: 'invalid-comment-response' };
  if (parsed.value.some((comment) => !hasCanonicalIssueCommentIdentity(comment, repo, issue.number))) {
    return { ok: false, code: 'identity-mismatch' };
  }
  const ids = new Set();
  for (const comment of parsed.value) {
    if (ids.has(comment.id)) return { ok: false, code: 'invalid-comment-response' };
    ids.add(comment.id);
  }
  try {
    const claim = resolveActiveClaim
      ? await resolveActiveClaim(issue, parsed.value, incrementCalls, repo)
      : { ok: true, active: activeClaimStatus(parsed.value) };
    if (!claim?.ok) return { ok: false, code: normalizeQuietFailureCode(claim?.code), examined: true };
    return { ok: true, comments: parsed.value, active: claim.active?.token ? claim.active : null };
  } catch {
    return { ok: false, code: 'invalid-comment-response', examined: true };
  }
}

function emptyScan() {
  return {
    stop: null,
    repo: null,
    settings: null,
    nowMs: null,
    candidates: [],
    outcomes: [],
    eligible: null,
    examined: 0,
    callsUsed: 0,
    updatedSince: null,
  };
}

// Reads open-issue candidates and their comments with at most four concurrent requests. The returned
// progress is complete even on failure so callers can report partial coverage without shared mutation.
export async function scanQuietClaimCandidates(flags, deps, {
  loadSettingsForRepo,
  defaultSettings,
  withinHours = null,
  resolveActiveClaim,
} = {}) {
  const progress = emptyScan();
  const stop = (kind, code, callsUsed = progress.callsUsed) => {
    progress.stop = { kind, ...(code ? { code } : {}), callsUsed };
    progress.callsUsed = callsUsed;
    return progress;
  };

  try {
    const repoResolution = await resolveQuietClaimsRepo(flags, deps);
    if (!repoResolution.ok) return stop('repo');
    progress.repo = repoResolution.repo;

    try {
      progress.settings = loadSettingsForRepo(flags, progress.repo, deps, { write() {} });
    } catch {
      progress.settings = { ...defaultSettings, invalid: true };
    }
    if (progress.settings.invalid) return stop('search', 'invalid-settings', 0);

    try {
      progress.nowMs = deps.now().getTime();
      if (!Number.isFinite(progress.nowMs)) throw new Error('invalid clock');
    } catch {
      return stop('search', 'request-failed', 0);
    }

    progress.updatedSince = withinHours === null ? null
      : new Date(Math.floor((progress.nowMs - withinHours * 3600000) / 1000) * 1000).toISOString().replace('.000Z', 'Z');
    progress.callsUsed = 1;

    let searchResult;
    try {
      searchResult = await deps.ghAsync(quietClaimSearchArgs(progress.repo, progress.updatedSince));
    } catch {
      return stop('search', 'request-failed');
    }
    if (!processSucceeded(searchResult)) {
      return stop('search', quietProcessFailureCode(searchResult));
    }

    let searchParsed;
    try {
      searchParsed = readIssueSearch(searchResult, 'quiet-claim candidate list', { repo: progress.repo });
    } catch {
      searchParsed = { ok: false, reason: 'malformed search envelope' };
    }
    if (!searchParsed.ok) {
      return stop('search', quietSearchFailureCode(searchResult, searchParsed));
    }

    try {
      progress.candidates = countedOpenIssues(searchParsed.value, progress.settings);
      progress.eligible = progress.candidates.length;
      progress.outcomes = new Array(progress.candidates.length);
    } catch {
      return stop('search', 'invalid-envelope');
    }

    let nextIndex = 0;
    const incrementCalls = () => { progress.callsUsed++; };
    const worker = async () => {
      for (;;) {
        const index = nextIndex++;
        if (index >= progress.candidates.length) return;
        try {
          const outcome = await readQuietCandidate(progress.candidates[index], progress.repo, deps, incrementCalls, resolveActiveClaim);
          progress.outcomes[index] = outcome;
          if (outcome.ok || outcome.examined) progress.examined++;
        } catch {
          progress.outcomes[index] = { ok: false, code: 'request-failed' };
        }
      }
    };
    await Promise.allSettled(Array.from({ length: Math.min(4, progress.candidates.length) }, () => worker()));
    return progress;
  } catch (error) {
    // Keep partial candidate outcomes available to the command's incomplete-coverage report.
    for (let index = 0; index < progress.candidates.length; index++) {
      if (!progress.outcomes[index]) progress.outcomes[index] = { ok: false, code: 'request-failed' };
    }
    progress.examined = progress.outcomes.filter((outcome) => outcome?.ok || outcome?.examined).length;
    progress.error = error;
    return stop('exception', 'request-failed');
  }
}

export async function classifyQuietClaims(scan) {
  const { settings, nowMs, candidates, outcomes } = scan;
  const failedCandidates = [];
  const claimedButQuiet = [];
  for (let index = 0; index < candidates.length; index++) {
    const issue = candidates[index];
    const outcome = outcomes[index] || { ok: false, code: 'request-failed' };
    if (!outcome.ok) {
      failedCandidates.push({ number: issue.number, code: normalizeQuietFailureCode(outcome.code) });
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
