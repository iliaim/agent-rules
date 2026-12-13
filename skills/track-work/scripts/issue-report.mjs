// issue-report.mjs — `report` command and flow-measure computation.

import {
  isCloseComment,
  isIssueComment,
  processFailureReason,
  processSucceeded,
  readIssueFor,
  readIssueSearch,
  readPaginated,
} from './github-response.mjs';
import {
  CLOSURE_FIELD_BOUNDARY_RE,
  deferredVerifyNumber,
  evidenceAfterEpoch,
  extractVerifiedEvidence,
  findLatestClosureComment,
  hasSuccessEvidence,
  parseDoneClosure,
  verifyClosureEvidence,
} from './closure-evidence.mjs';
import {
  backlogStatusLine,
  budgetBasis,
  budgetCountedIssues,
  countedOpenIssues,
  findTouchSurfaceCollisions,
  findUnlinkedProseDependencies,
  hasLabel,
  isAutomationIssue,
  labelName,
} from './issue-backlog.mjs';
import {
  expectsAcceptanceCriteria,
  isEmptyOrPlaceholder,
  isVerifyTitle,
  parseAcceptanceCriteria,
  parseSections,
  verifyDueDate,
} from './issue-content.mjs';
import { formatReportText } from './issue-report-text.mjs';
import { issueSearchArgs, quietClaimSearchArgs, readClosedPopulation } from './issue-search.mjs';
import { hasDurablePointer, pullRequestReferences, validateDecisionAnswerPointer, validateIssuePointers } from './issue-text.mjs';
import { activeClaimStatus, evaluateLeaseAge } from './lease.mjs';
import {
  DAY,
  EXIT_CODES,
  localDateString,
  msg,
  parseReportSince,
  print,
  printUsage,
  repairHintForClosedFinding,
} from './issue-shared.mjs';
import {
  checkPrReference,
  findLegacyTrackers,
  findRepoRoot,
  linkedChildIssueNumbers,
  loadSettingsForRepo,
  repoOrFail,
  reportGhFailure,
} from './issue-gh.mjs';
import {
  latestReopenTime,
  repairHintForQuietClaim,
  resolveCurrentClaimComments,
} from './issue-claims.mjs';
import {
  deferredChildProof,
  deferredVerifyProblems,
  resolveAcceptanceDecisions,
} from './issue-close.mjs';
import { cmdReportClaimsOnly } from './issue-triage.mjs';

function overdueVerifyDate(issue, today) {
  if (!isVerifyTitle(issue.title)) return null;
  const due = verifyDueDate(parseSections(issue.body)['Check when']);
  return due && due < today ? due : null;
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

export function cmdReport(args, flags, deps) {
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
  const topByAge = (field, key) => [...openIssues]
    .sort((a, b) => new Date(a[field]) - new Date(b[field]))
    .slice(0, 3)
    .map((it) => ({ number: it.number, title: it.title, [key]: Math.floor((nowMs - new Date(it[field]).getTime()) / DAY) }));
  const oldest = topByAge('created_at', 'ageDays');
  const quietest = topByAge('updated_at', 'quietDays');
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
    const successCheckLines = [];
    const strictClosureLines = [];
    for (const body of closureReferences) {
      let inSuccessCheck = false;
      for (const line of body.split('\n')) {
        if (/^Success check:/i.test(line)) {
          inSuccessCheck = true;
          successCheckLines.push(line);
        } else if (CLOSURE_FIELD_BOUNDARY_RE.test(line)) {
          inSuccessCheck = false;
          strictClosureLines.push(line);
        } else if (inSuccessCheck) {
          successCheckLines.push(line);
        } else {
          strictClosureLines.push(line);
        }
      }
    }
    let cachedChildren = null;
    const getChildren = () => (cachedChildren ??= linkedChildIssueNumbers(repo, issue.number, { ...deps, gh: callGh }, { quiet: true }));
    for (const { text: prEvidence, allowChildIssues } of [
      { text: [...verifiedLines, ...strictClosureLines].join('\n'), allowChildIssues: false },
      { text: successCheckLines.join('\n'), allowChildIssues: isEpicIssue },
    ]) {
      for (const ref of pullRequestReferences(prEvidence, repo)) {
        const check = checkPrReference(repo, ref, issue.number, { request: callGh, allowChildIssues, getChildren });
        if (check.ok) continue;
        if (check.kind === 'foreign-host') {
          badEvidence.push({ issue: issue.number, pr: `${ref.host}/${ref.repo}#${ref.number}`, reason: 'references an unsupported PR host' });
        } else if (check.kind === 'foreign-repo') {
          badEvidence.push({ issue: issue.number, pr: `${ref.repo}#${ref.number}`, reason: 'references a different repository' });
        } else if (check.kind === 'gh' || check.kind === 'parse' || check.kind === 'children') {
          truncated.add('evidence check');
          truncated.add('closed-as-done review');
        } else {
          badEvidence.push({
            issue: issue.number,
            pr: ref.number,
            reason: check.kind === 'unmerged'
              ? 'not merged'
              : (allowChildIssues ? `does not reference #${issue.number} or a linked child issue` : `does not reference #${issue.number}`),
          });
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
  } else {
    const closedWindowLabel = flags.since === undefined ? 'last 7d' : `since ${sinceDate.slice(0, 10)}`;
    const reportLines = formatReportText(data, {
      budgetBasis: budgetBasis(settings),
      closedWindowLabel,
      staleClaimDays: settings.staleClaimDays,
    });
    for (const line of reportLines) print(deps.stdout, line);
  }
  return truncated.size || acGaps.length || badEvidence.length ? EXIT_CODES.INCOMPLETE : EXIT_CODES.OK;
}
