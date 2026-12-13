// issue-triage.mjs — read-only queue triage (`claims`, `ready`, `sweep`, and `report --claims-only`).

import { isTimelineEvent, processSucceeded, readIssueFor, readIssueSearch, readPaginated } from './github-response.mjs';
import { deterministicClosureKey } from './closure-evidence.mjs';
import { evaluateIssueEligibility, parseReviewInstant, parseWaitRecord } from './eligibility-core.mjs';
import { countedOpenIssues, hasLabel } from './issue-backlog.mjs';
import { evaluateDoneClosePlan } from './issue-close-plan.mjs';
import { isUnspecifiedVerifyField, isVerifyTitle, parseSections, uncheckedTaskItems, verifyDueDate } from './issue-content.mjs';
import { readNextState } from './issue-log.mjs';
import { issueSearchArgs } from './issue-search.mjs';
import { CLAIM_FIELD_NAMES, DEFAULT_IDLE_LEASE_MS, activeClaimStatus, evaluateLeaseAge } from './lease.mjs';
import {
  classifyQuietClaims,
  emptyQuietDiscovery,
  emptyQuietHistory,
  normalizeQuietFailureCode,
  scanQuietClaimCandidates,
} from './quiet-claims.mjs';
import { DEFAULT_SETTINGS, EXIT_CODES, localDateString, msg, print, printUsage, shJoin } from './issue-shared.mjs';
import { loadSettingsForRepo, readIssueComments, repoOrFail, reportGhFailure } from './issue-gh.mjs';
import {
  activeClaimForIssueAsync,
  claimReleaseRoute,
  loadEligibilityFromIssue,
  repairHintForQuietClaim,
  resolveCurrentClaimComments,
} from './issue-claims.mjs';
import { doneClosePlanHelpers } from './issue-close.mjs';

function latestNextState(comments) {
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    const state = readNextState(comments[i]?.body || '');
    if (state) return state;
  }
  return null;
}

function formatHistoryBreakdown(discovery, history) {
  const d = discovery || emptyQuietDiscovery();
  const h = history || emptyQuietHistory();
  const witness = h.witnessCalls ? `, ${h.witnessCalls} witness` : '';
  const commentBatch = d.commentBatchCalls ? `, ${d.commentBatchCalls} batch` : '';
  return `discovery: ${d.searchCalls} search${commentBatch}, ${d.commentCalls} comments; history: ${h.callsUsed} (${h.batchCalls} batch, ${h.timelineCalls} timeline${witness}; ${h.batchConfirmedNoReopen}/${h.needed} no-reopen confirmed)`;
}

function quietClaimsData({
  eligible = null,
  examined = 0,
  callsUsed = 0,
  discovery = emptyQuietDiscovery(),
  history = emptyQuietHistory(),
  complete = false,
  failedSearch = null,
  failedCandidates = [],
  claimedButQuiet = [],
  repairableFindings = [],
} = {}) {
  return {
    auditScope: 'quiet-claims',
    claimedButQuiet,
    coverage: { quietClaims: { eligible, examined, callsUsed, discovery, history, complete } },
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
  print(deps.stdout, `Quiet-claims review coverage: ${coverage.examined}/${eligible} examined (${coverage.callsUsed} gh invocations${coverage.complete ? ', complete' : ', incomplete'}) [${formatHistoryBreakdown(coverage.discovery, coverage.history)}]`);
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
    discovery: scan.discovery,
    history: scan.history,
    failedSearch: scan.eligible === null ? { code: 'request-failed' } : null,
    failedCandidates: scan.eligible === null ? [] : failed,
  });
}

export async function cmdReportClaimsOnly(args, flags, deps) {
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
      resolveActiveClaim: (issue, comments, countCall, repo, options) => activeClaimForIssueAsync(issue, comments, deps, repo, countCall, options),
    });
  } catch {
    scan = {
      stop: { kind: 'search', code: 'request-failed', callsUsed: 0 },
      repo: null, settings: null, nowMs: null, candidates: [], outcomes: [],
      eligible: null, examined: 0, callsUsed: 0, discovery: emptyQuietDiscovery(), history: emptyQuietHistory(), updatedSince: null,
    };
  }
  if (scan.stop) {
    if (scan.stop.kind === 'repo') {
      print(deps.stderr, 'Quiet-claim repository lookup failed; pass --repo owner/name or repair repository access.');
    } else if (scan.stop.kind === 'exception') {
      printQuietClaimsReport(deps, flags, quietClaimsFailureData(scan));
    } else {
      const data = quietClaimsData({ callsUsed: scan.stop.callsUsed, discovery: scan.discovery, history: scan.history, failedSearch: { code: scan.stop.code } });
      printQuietClaimsReport(deps, flags, data);
    }
    return EXIT_CODES.INCOMPLETE;
  }
  const { repo, candidates, examined, discovery, history } = scan;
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
      discovery,
      history,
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

// Read-only list of every active claim. Cost: one search plus bounded combined GraphQL batches for
// comments and no-reopen pre-checks, falling back to paginated REST comments for >100-comment or
// unconfirmed issues and ordered REST timelines only for reopened or unconfirmed issues. Candidates
// are the same as the quiet-claim audit's: open issues minus the pinned report issue and
// automation-prefixed ones. State is a read-only label by age: live < 6h <= idle < staleClaimDays <= stale;
// no label moves a claim.
export async function cmdClaims(args, flags, deps) {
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
    resolveActiveClaim: (issue, comments, countCall, repo, options) => activeClaimForIssueAsync(issue, comments, deps, repo, countCall, options),
  });
  const scanFailure = scan.stop?.kind === 'exception'
    ? { kind: 'search', code: 'request-failed', callsUsed: scan.callsUsed }
    : scan.stop;
  if (scanFailure) {
    if (scanFailure.kind === 'repo') {
      print(deps.stderr, 'Claim repository lookup failed; pass --repo owner/name or repair repository access.');
    } else {
      const data = {
        claims: [],
        coverage: { scope, eligible: null, examined: 0, callsUsed: scanFailure.callsUsed, discovery: scan.discovery, history: scan.history, complete: false },
        failedSearch: { code: scanFailure.code },
        failedCandidates: [],
      };
      print(deps.stdout, flags.json ? JSON.stringify(data, null, 2) : `Claim search failure: ${scanFailure.code}`);
    }
    return EXIT_CODES.INCOMPLETE;
  }
  const { settings, nowMs, candidates, outcomes, examined, callsUsed, discovery, history } = scan;
  const claims = [];
  const failedCandidates = [];
  candidates.forEach((issue, index) => {
    const outcome = outcomes[index] || { ok: false, code: 'request-failed' };
    if (!outcome.ok) {
      failedCandidates.push({ number: issue.number, code: normalizeQuietFailureCode(outcome.code) });
      return;
    }
    if (!outcome.active) return;
    const age = evaluateLeaseAge({ lastActivityAt: outcome.active.lastActivityAt, nowMs, staleDays: settings.staleClaimDays, idleMs: DEFAULT_IDLE_LEASE_MS });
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
  const data = {
    claims,
    coverage: { scope, eligible: candidates.length, examined, callsUsed, discovery, history, complete },
    failedSearch: null,
    failedCandidates,
  };
  if (flags.json) {
    print(deps.stdout, JSON.stringify(data, null, 2));
  } else {
    print(deps.stdout, `Active claims: ${claims.length}`);
    for (const claim of claims) {
      const extra = CLAIM_FIELD_NAMES.map((name) => `${name}=${claim.fields?.[name] ?? 'unknown'}`).join(' ');
      const line = `#${claim.number} ${claim.state} ${claim.ageHours}h — ${claim.identity} — ${claim.title} [${extra}] (claimed ${claim.claimedAt}, last activity ${claim.lastActivityAt})`;
      print(deps.stdout, line.replace(/\p{Cc}|\p{Zl}|\p{Zp}/gu, ' '));
    }
    print(deps.stdout, `Coverage: ${examined}/${candidates.length} examined (${callsUsed} gh invocations${complete ? ', complete' : ', incomplete'}) [${formatHistoryBreakdown(discovery, history)}] scope=${scope}${withinHours === null ? '' : ' — claims on issues with no update in that window are NOT listed'}`);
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

export function cmdReady(args, flags, deps) {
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
    const comments = readIssueComments(deps, repo, issue.number, `claim comments for #${issue.number}`, { reportParse: false });
    if (!comments.ok) { unknown.push(issue.number); continue; }
    const current = resolveCurrentClaimComments(issue, comments.comments, deps, repo);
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
    const item = { number: issue.number, title: issue.title, priority: readyPriority(issue), createdAt: issue.created_at, ...readStartedBefore(deps, repo, issue.number, comments.comments) };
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
export async function cmdSweep(args, flags, deps) {
  if (args.length) {
    printUsage(deps, 'sweep does not accept positional arguments', 'sweep works on the whole repository queue',
      'use sweep [--apply] [--json] [--repo O/R]');
    return EXIT_CODES.USAGE_ERROR;
  }
  const scan = await scanQuietClaimCandidates(flags, deps, {
    loadSettingsForRepo,
    defaultSettings: DEFAULT_SETTINGS,
    resolveActiveClaim: (issue, comments, countCall, repo, options) => activeClaimForIssueAsync(issue, comments, deps, repo, countCall, options),
  });
  if (scan.stop?.kind === 'exception') throw scan.error || new Error('quiet-claim scan failed unexpectedly');
  if (scan.stop) {
    print(deps.stderr, scan.stop.kind === 'repo'
      ? 'Sweep repository lookup failed; pass --repo owner/name or repair repository access.'
      : `Sweep search failure: ${scan.stop.code}`);
    return EXIT_CODES.INCOMPLETE;
  }
  const { repo, settings, candidates, examined, discovery, history } = scan;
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
  localDateString(deps.now());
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
  const data = { dryRun, releasedClaims, heldClaims, overdueVerifies, dueReviews, finishedParents, parentsWithOpenItems, failedCandidates, coverage: { eligible: candidates.length, examined, callsUsed, discovery, history, complete }, complete };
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
