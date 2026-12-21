import { isCloseComment, processSucceeded, readPaginated } from './github-response.mjs';
import { parseSupersededPrRelations } from './issue-gh.mjs';
import { hasLabel, labelName } from './issue-backlog.mjs';
import {
  canonicalTimelineUrl,
  closureCommentMatches,
  evidenceAfterEpoch,
  extractVerifiedEvidence,
  findLatestClosureComment,
} from './closure-evidence.mjs';
import {
  durableEvidenceUrls,
  evidenceContextProblem,
  hasDurablePointer,
  hasEvidenceContext,
  hasExternalDurablePointer,
  hasPositiveSuccessResult,
  issueNumberReferences,
  positiveEvidenceProblem,
  positiveSuccessProblem,
} from './issue-text.mjs';
import {
  expectsAcceptanceCriteria,
  isEmptyOrPlaceholder,
  isVerifyTitle,
  parseAcceptanceCriteria,
  parseSections,
  tickAcceptanceCriteria,
  uncheckedTaskItems,
  uncheckedTaskItemsSummary,
} from './issue-content.mjs';

// Evaluate only the read-only `close --done` gate and return its planned writes. Callers own
// issue loading, closed-issue reconciliation, output policy, dry-run reporting and mutations.
export function evaluateDoneClosePlan({ issue, number, repo, flags, closureKey, deps, helpers }) {
  const writeCommands = [];
  const reject = (status = 'incomplete') => ({ status, writeCommands: [] });
  const { msg, print, reportGhFailure, resolveAcceptanceDecisions, latestReopenTime,
    validateDeferredIssue, validatePullRequestPointers, validateIssuePointers,
    verifyParentNumber, verifyHint } = helpers;

  if (!canonicalTimelineUrl(issue, repo)) {
    print('stderr', msg('issue timeline identity is invalid', 'reopen history cannot be checked safely', 'repair the GitHub issue identity and retry'));
    return reject();
  }

  const sections = parseSections(issue.body || '');
  const isVerifyIssue = isVerifyTitle(issue.title);
  const isEpicIssue = hasLabel(issue, 'type:epic');
  const hasSuccessSection = sections['Success criteria'] !== undefined;
  if (/^Decide:\s+/i.test(issue.title || '')) {
    const answer = (issue.body || '').match(/^Answer:\s*(.+)$/im)?.[1] || '';
    if (!answer || isEmptyOrPlaceholder(answer) || !hasDurablePointer(answer)) {
      print('stdout', msg('Decide issue has no recorded answer', 'a decision without an owner answer is not complete', 'write `Answer: <durable owner comment or decision-record link>` before closing'));
      return reject();
    }
  }
  if (/^Investigate:\s+/i.test(issue.title || '')) {
    const missingInvestigationSections = ['Findings', 'Recommendation', 'Follow-ups']
      .filter((heading) => isEmptyOrPlaceholder(sections[heading]));
    if (missingInvestigationSections.length) {
      print('stdout', msg('Investigate issue has incomplete findings', `required sections are missing or placeholders: ${missingInvestigationSections.join(', ')}`, 'record findings, recommendation and follow-ups before closing'));
      return reject();
    }
  }
  if (isEpicIssue && isEmptyOrPlaceholder(sections['Success criteria'])) {
    print('stdout', msg(
      'the epic has no concrete Success criteria section',
      'an epic cannot close without a measurable outcome contract',
      'add a non-empty Success criteria section or close with --not-planned / --duplicate-of'
    ));
    return reject();
  }
  const { numbers: requiredACs, malformed: malformedACs, criteria } = parseAcceptanceCriteria(issue.body || '');
  const expectsCriteria = expectsAcceptanceCriteria(issue.title, (issue.labels || []).map(labelName), sections);

  if (malformedACs.length) {
    print('stdout', msg(
      'the issue has malformed acceptance criteria',
      'every acceptance criterion must be a non-empty numbered `- [ ] ACn:` checkbox with no duplicates',
      'repair the Acceptance criteria section before closing, or close with --not-planned / --duplicate-of'
    ));
    return reject();
  }
  if (expectsCriteria && !requiredACs.size) {
    print('stdout', msg(
      'the issue has no parseable acceptance criteria',
      'closing with zero criteria would make the evidence gate vacuously pass',
      'add numbered `- [ ] ACn:` criteria, or close with --not-planned / --duplicate-of'
    ));
    return reject();
  }
  const openItems = uncheckedTaskItems(issue.body || '');
  if (openItems.length) {
    print('stdout', msg(
      `the issue body has ${uncheckedTaskItemsSummary(openItems)}`,
      'closing as done would leave listed work open with no record of what happened to it',
      'tick each item that is done (`- [x]`), move remaining work to a sub-issue and tick the line with its link, or tick a dropped item as `- [x] ~~item~~ dropped — <why>`; or close with --not-planned --why'
    ));
    return reject();
  }

  const commentsArgs = ['api', `repos/${repo}/issues/${number}/comments`, '--paginate'];
  const commentsResult = deps.gh(commentsArgs);
  if (!processSucceeded(commentsResult)) {
    reportGhFailure(commentsArgs, commentsResult);
    return reject('gh-failure');
  }
  const parsedComments = readPaginated(commentsResult, 'close comments', isCloseComment);
  if (!parsedComments.ok) {
    print('stderr', msg('close comments returned incomplete data', parsedComments.reason, 'repair the GitHub response and retry'));
    return reject();
  }
  if (/^Decide:\s+/i.test(issue.title || '')) {
    const answer = (issue.body || '').match(/^Answer:\s*(.+)$/im)?.[1] || '';
    const answerPointer = helpers.validateDecisionAnswerPointer(repo, number, answer, parsedComments.value);
    if (!answerPointer.ok) {
      print('stdout', msg('Decide issue answer pointer is not resolvable', answerPointer.reason, 'repair the Answer line before closing'));
      return reject();
    }
  }
  const reopen = latestReopenTime(issue);
  if (!reopen.ok) return reject();
  const evidenceComments = evidenceAfterEpoch(parsedComments.value, reopen);
  const { verifiedACs, verifiedComments, verifiedLines, wordingWarnings } = extractVerifiedEvidence(evidenceComments);
  // Historical supersession comments remain readable across reopen epochs, apply only to verifiedLines
  // (never flags.done/flags.success), and never count as acceptance evidence on their own.
  const supersededBy = parseSupersededPrRelations(parsedComments.value);
  for (const line of verifiedLines) {
    if (!validatePullRequestPointers(repo, number, line, null, { supersededBy })) return reject();
  }
  for (const warning of wordingWarnings) {
    print('stdout', `Warning: evidence wording reads as unfinished — accepted on its pass marker and link (${positiveEvidenceProblem(warning)}), reword it if it is wrong: ${warning}`);
  }

  const acceptanceDecisions = resolveAcceptanceDecisions(issue.body || '', repo, number, requiredACs, parsedComments.value);
  if (!acceptanceDecisions.ok) {
    print('stdout', msg('the acceptance decision record is incomplete', acceptanceDecisions.reason,
      'under `Acceptance decisions`, use `- ACn: changed — <decision>` or `- ACn: dropped — <decision>`, then point `Answer:` at the owner decision'));
    return reject();
  }
  const missingACs = [...requiredACs].filter((ac) => !verifiedACs.has(ac) && !acceptanceDecisions.decisions.has(ac));
  const successText = hasSuccessSection && !flags.success ? sections['Success criteria'] : null;
  if (flags['deferred-to'] !== undefined) {
    if (!missingACs.length && successText === null) {
      print('stdout', msg(
        'the issue has no unresolved acceptance criteria or success criteria to defer',
        'a Verify issue cannot supply a closing contract after the parent is otherwise complete',
        'add a concrete Success criteria section or remove --deferred-to'
      ));
      return reject();
    }
    const deferred = validateDeferredIssue(repo, number, flags['deferred-to'], missingACs, successText, [...requiredACs]);
    if (deferred.status === 'gh-failure') return reject('gh-failure');
    if (deferred.status === 'incomplete') return reject();
  } else {
    for (const ac of missingACs) {
      print('stdout', msg(`AC${ac} has no verified evidence linked`,
        'closing without proof makes the record unreliable', verifyHint(number, ac)));
    }
    if (missingACs.length) return reject();
  }

  if (!flags.success && flags['deferred-to'] === undefined && hasSuccessSection) {
    print('stdout', msg('Success criteria not addressed',
      'the issue defines success criteria but nothing here confirms them',
      'add --success "..." or --deferred-to <Verify issue>'));
    return reject();
  }
  if (flags.success && !hasExternalDurablePointer(flags.success, number, repo)) {
    print('stdout', msg('Success check has no durable evidence pointer',
      'a free-text assertion cannot be checked later',
      'include the check URL or linked issue in --success (e.g. --success "verified live response on https://example.com/ — 200 OK"), or defer it to a Verify issue'));
    return reject();
  }
  if (flags.success && !hasEvidenceContext(flags.success)) {
    print('stdout', msg('Success check has no observation context',
      evidenceContextProblem(flags.success),
      'describe the check and result, then include its URL or linked issue in --success (e.g. --success "verified live headers on https://example.com/ returned 304")'));
    return reject();
  }
  if (flags.success && !hasPositiveSuccessResult(flags.success)) {
    print('stdout', msg(
      'Success check is not a positive result',
      positiveSuccessProblem(flags.success),
      'record a passing or positively observed result (e.g. --success "checked live route on https://example.com/ — passed"), or defer the criterion to a Verify issue'
    ));
    return reject();
  }
  if (flags.success && !validateIssuePointers(repo, number, flags.success).ok) {
    print('stdout', msg('Success check issue pointer is not resolvable', 'a referenced issue must exist and cannot be the issue being closed', 'repair the success evidence pointer or defer the criterion to Verify'));
    return reject();
  }
  const parentNumber = isVerifyIssue ? verifyParentNumber(issue, repo) : null;
  if (!validatePullRequestPointers(repo, number, flags.done, parentNumber)) return reject();
  if (flags.success && !validatePullRequestPointers(repo, number, flags.success, parentNumber, { allowChildIssues: isEpicIssue })) return reject();
  const terminalResult = /^\s*(pass|fail|inconclusive)\s*[:\-–—]/i.test(flags.done);
  if (isVerifyIssue && !terminalResult) {
    print('stdout', msg(
      'Verify closure has no terminal result',
      'a deferred check must record pass, fail or inconclusive',
      'start --done with `pass:`, `fail:` or `inconclusive:` and link its evidence'
    ));
    return reject();
  }
  if (isVerifyIssue && !hasDurablePointer(flags.done)) {
    print('stdout', msg(
      'Verify closure has no durable evidence pointer',
      'a free-text check result cannot be audited later',
      'include the check URL or linked issue in --done'
    ));
    return reject();
  }
  if (isVerifyIssue && /^\s*pass\s*[:\-–—]/i.test(flags.done)
    && !hasPositiveSuccessResult(flags.done.replace(/^\s*pass\s*[:\-–—]\s*/i, ''))) {
    print('stdout', msg(
      'Verify closure pass result is not positive',
      'a pass label cannot turn a pending, missing or negative observation into evidence',
      'record what was positively checked, or use fail/inconclusive with the actual result'
    ));
    return reject();
  }
  if (isVerifyIssue) {
    const donePointer = validateIssuePointers(repo, number, flags.done);
    if (!donePointer.ok) {
      print('stdout', msg(
        'Verify closure evidence issue pointer is not resolvable',
        'a referenced issue must exist, belong to this repository and cannot be the issue being closed',
        'repair the evidence pointer or use a durable check URL'
      ));
      return reject();
    }
  }

  if (flags['deferred-to'] !== undefined && missingACs.length) {
    print('stdout', msg(
      `AC evidence is deferred to Verify #${flags['deferred-to']}`,
      'the parent has not yet collected direct proof for every acceptance criterion',
      'make the Verify issue prove the missing criteria and close it according to its result'
    ));
  }

  const evidenceUrls = verifiedComments.map((comment) => comment.html_url);
  if (isVerifyIssue && !evidenceUrls.length) {
    evidenceUrls.push(...durableEvidenceUrls(flags.done));
    if (!evidenceUrls.length) evidenceUrls.push(...issueNumberReferences(flags.done).map((ref) => '#' + ref));
  }
  const evidenceLine = evidenceUrls.length ? evidenceUrls.join(', ') : 'none recorded';
  let closingBody = `Done: ${flags.done}\nEvidence: ${evidenceLine}\nClosure key: ${closureKey}`;
  for (const [ac, decision] of acceptanceDecisions.decisions) {
    closingBody += `\nDisposition: AC${ac} ${decision.disposition} — ${decision.decision}; Answer: ${acceptanceDecisions.answer}`;
  }
  if (flags.success) closingBody += `\nSuccess check: ${flags.success}`;
  if (flags['deferred-to'] !== undefined) closingBody += `\nVerification deferred to #${flags['deferred-to']}`;
  const latestClosure = findLatestClosureComment(evidenceComments);
  const existingClosure = latestClosure && closureCommentMatches(latestClosure, flags, closureKey, repo, number, isVerifyIssue);
  if (!existingClosure) writeCommands.push(['issue', 'comment', String(number), '--repo', repo, '--body', closingBody]);
  writeCommands.push(['issue', 'close', String(number), '--repo', repo, '--reason', 'completed']);
  const tickableACs = [...verifiedACs].filter((ac) => !acceptanceDecisions.decisions.has(ac));
  const tickResult = tickableACs.length
    ? tickAcceptanceCriteria(issue.body || '', new Set(tickableACs))
    : { body: issue.body || '', changed: false, ticked: [] };
  const tickedSet = new Set(tickResult.ticked);
  const acSummary = [...requiredACs].map((ac) => {
    const text = criteria.get(ac) || '';
    if (acceptanceDecisions.decisions.has(ac)) {
      return { ac, status: 'disposed', disposition: acceptanceDecisions.decisions.get(ac).disposition, text };
    }
    if (!verifiedACs.has(ac) && flags['deferred-to'] !== undefined) {
      return { ac, status: 'deferred', deferredTo: String(flags['deferred-to']), text };
    }
    return { ac, status: tickedSet.has(ac) ? 'ticked' : 'already-ticked', text };
  });
  return {
    status: 'ready',
    writeCommands,
    acSummary,
    bodyEdit: tickResult.changed
      ? {
          tickableACs,
          requiredACs: [...requiredACs],
          acceptanceDecisionsSection: sections['Acceptance decisions'] ?? null,
          successSection: sections['Success criteria'] ?? null,
          answerLine: acceptanceDecisions.decisions.size ? ((issue.body || '').match(/^Answer:\s*(.+)$/im)?.[0]?.trim() || null) : null,
          ticked: tickResult.ticked,
          body: tickResult.body,
        }
      : null,
  };
}
