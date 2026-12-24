// issue-close.mjs — `close` command and deferred-Verify / closure-plan helpers.

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  hasCanonicalIssueIdentity,
  isIssueComment,
  isRecord,
  processSucceeded,
  readIssueFor,
  readPaginated,
} from './github-response.mjs';
import {
  canonicalTimelineUrl,
  closureCommentMatches,
  deterministicClosureKey,
  evidenceAfterEpoch,
  extractVerifiedEvidence,
  findLatestClosureComment,
  hasSuccessEvidence,
  verifyClosureEvidence,
} from './closure-evidence.mjs';
import { labelName } from './issue-backlog.mjs';
import { evaluateDoneClosePlan } from './issue-close-plan.mjs';
import {
  expectsAcceptanceCriteria,
  extractAnswerLine,
  isEmptyOrPlaceholder,
  isUnspecifiedVerifyField,
  isUnspecifiedVerifyTrigger,
  isVerifyTitle,
  parseAcceptanceCriteria,
  parseAcceptanceDecisions,
  parseSections,
  tickAcceptanceCriteria,
  uncheckedTaskItems,
} from './issue-content.mjs';
import {
  deferredTargetText,
  hasConcreteDeferredTarget,
  hasUnsupportedResultModality,
  validateDecisionAnswerPointer,
  validateIssuePointers,
} from './issue-text.mjs';
import {
  EXIT_CODES,
  isNumeric,
  msg,
  parseIssueNumber,
  print,
  printDryRun,
  printUsage,
  resolveTextInput,
  verifyHint,
} from './issue-shared.mjs';
import {
  execMutation,
  explicitRepoBinding,
  readIssueComments,
  repoOrFail,
  reportGhFailure,
  validatePullRequestPointers,
  verifyParentNumber,
} from './issue-gh.mjs';
import { latestReopenTime } from './issue-claims.mjs';

export function resolveAcceptanceDecisions(body, repo, issueNumber, requiredACs, comments, deps, request = deps.gh) {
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

export function deferredVerifyProblems(issue, repo, parentNumber, { missingACs, requiredACs, successText, newTransfer = false }, deps) {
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

export function deferredChildProof(issue, repo, deps, request = deps.gh) {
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

export function validateDeferredIssue(repo, parentNumber, deferredNumber, missingACs, successText, requiredACs, deps) {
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

export function doneClosePlanHelpers(deps, repo) {
  return {
    msg,
    print: (stream, text) => print(stream === 'stderr' ? deps.stderr : deps.stdout, text),
    reportGhFailure: (args, result) => reportGhFailure(deps, args, result),
    resolveAcceptanceDecisions: (body, issueRepo, number, requiredACs, comments) =>
      resolveAcceptanceDecisions(body, issueRepo, number, requiredACs, comments, deps),
    latestReopenTime: (issue) => latestReopenTime(issue, deps, deps.gh, repo),
    validateDeferredIssue: (...args) => validateDeferredIssue(...args, deps),
    validatePullRequestPointers: (issueRepo, number, text, parentNumber = null, options = {}) =>
      validatePullRequestPointers(issueRepo, number, text, deps, parentNumber, options),
    validateIssuePointers: (issueRepo, number, text) => validateIssuePointers(issueRepo, number, text, deps.gh),
    validateDecisionAnswerPointer: (issueRepo, number, answer, comments) =>
      validateDecisionAnswerPointer(issueRepo, number, answer, comments, deps.gh),
    verifyParentNumber,
    verifyHint,
  };
}

function applyDoneBodyEdit(deps, repo, n, issueArgs, bodyEdit) {
  // Re-read immediately before editing so concurrent body updates are preserved and verified.
  let latestResult;
  try { latestResult = deps.gh(issueArgs); } catch { latestResult = null; }
  if (!processSucceeded(latestResult)) {
    print(deps.stderr, msg(`issue #${n} changed or became unreadable before AC update`, 'the current canonical body is required to preserve concurrent work', 're-read the issue and retry'));
    return { ok: false, code: EXIT_CODES.INCOMPLETE };
  }
  const latestParsed = readIssueFor(repo, n, latestResult, `issue #${n}`);
  if (!latestParsed.ok || latestParsed.value.state !== 'open') {
    print(deps.stderr, msg(`issue #${n} is unavailable immediately before AC update`, latestParsed.ok ? 'the issue is no longer open' : latestParsed.reason, 're-read the issue and retry'));
    return { ok: false, code: EXIT_CODES.INCOMPLETE };
  }
  const latestBody = latestParsed.value.body || '';
  const latestSections = parseSections(latestBody);
  const latestLabels = (latestParsed.value.labels || []).map(labelName);
  const latestACs = parseAcceptanceCriteria(latestBody);
  if (latestACs.malformed.length) {
    print(deps.stdout, msg('the issue has malformed acceptance criteria', latestACs.malformed.join('; '), 'repair the acceptance criteria before closing'));
    return { ok: false, code: EXIT_CODES.INCOMPLETE };
  }
  if (expectsAcceptanceCriteria(latestParsed.value.title, latestLabels, latestSections) && !latestACs.numbers.size) {
    print(deps.stdout, msg('the issue has no parseable acceptance criteria', 'acceptance criteria were removed before closing', 'restore the acceptance criteria before closing'));
    return { ok: false, code: EXIT_CODES.INCOMPLETE };
  }
  const initialRequired = new Set(bodyEdit.requiredACs);
  const addedACs = [...latestACs.numbers].filter((ac) => !initialRequired.has(ac));
  const removedACs = bodyEdit.requiredACs.filter((ac) => !latestACs.numbers.has(ac));
  if (addedACs.length || removedACs.length) {
    const detail = [...addedACs.map((ac) => 'AC' + ac + ' added'), ...removedACs.map((ac) => 'AC' + ac + ' removed')].join(', ');
    print(deps.stdout, msg(`acceptance criteria changed before close (${detail})`, 'changed acceptance criteria require re-verification before closing', 're-read the issue, verify the updated criteria, and retry'));
    return { ok: false, code: EXIT_CODES.INCOMPLETE };
  }
  if ((latestSections['Success criteria'] ?? null) !== bodyEdit.successSection) {
    print(deps.stdout, msg('Success criteria changed before close', 'success criteria were added or altered before closing', 're-read the issue and supply --success or --deferred-to'));
    return { ok: false, code: EXIT_CODES.INCOMPLETE };
  }
  const latestAnswerLine = bodyEdit.answerLine !== null ? extractAnswerLine(latestBody) : null;
  if ((latestSections['Acceptance decisions'] ?? null) !== bodyEdit.acceptanceDecisionsSection
    || latestAnswerLine !== bodyEdit.answerLine
    || parseAcceptanceDecisions(latestBody, latestACs.numbers).malformed.length) {
    print(deps.stdout, msg('the acceptance decision record changed before close', 'an acceptance decision was added or altered before closing', 're-read the issue and retry'));
    return { ok: false, code: EXIT_CODES.INCOMPLETE };
  }
  const latestUnchecked = uncheckedTaskItems(latestBody);
  if (latestUnchecked.length) {
    print(deps.stdout, msg('the issue still has unchecked checklist items', latestUnchecked[0], 'complete or remove each remaining task item before closing'));
    return { ok: false, code: EXIT_CODES.INCOMPLETE };
  }
  const latestTick = tickAcceptanceCriteria(latestBody, new Set(bodyEdit.tickableACs));
  if (!latestTick.changed) return { ok: true, wrote: false, criteria: latestACs.criteria };
  const bodyPath = join(deps.tmpdir(), `track-work-close-${n}-${randomUUID()}.md`);
  deps.fs.writeFileSync(bodyPath, latestTick.body, { mode: 0o600 });
  let edited;
  try {
    edited = execMutation(deps, ['issue', 'edit', String(n), '--repo', repo, '--body-file', bodyPath]);
  } finally {
    try { deps.fs.unlinkSync(bodyPath); } catch { /* best effort cleanup */ }
  }
  if (!edited.ok) return { ok: false, code: edited.code };
  return { ok: true, wrote: true, criteria: latestACs.criteria };
}

function printCloseAcSummary(deps, acSummary, latestCriteria) {
  if (!acSummary?.length) return;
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

export function cmdClose(args, flags, deps) {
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
  const textFileTarget = flags.done !== undefined ? 'done' : flags.why !== undefined ? 'why' : null;
  for (const key of ['done', 'why', 'success']) {
    if (flags[key] === undefined) continue;
    const resolved = resolveTextInput(flags[key], key === textFileTarget ? flags['text-file'] : undefined, deps, key);
    if (resolved === null) return EXIT_CODES.USAGE_ERROR;
    flags[key] = resolved;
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
    const parsedComments = readIssueComments(deps, repo, n, 'closure reconciliation');
    if (!parsedComments.ok) return parsedComments.kind === 'gh' ? EXIT_CODES.GH_FAILURE : EXIT_CODES.INCOMPLETE;
    const reopen = latestReopenTime(issue, deps, deps.gh, repo);
    if (!reopen.ok) return EXIT_CODES.INCOMPLETE;
    const currentEpochComments = evidenceAfterEpoch(parsedComments.comments, reopen, Date.parse(issue.closed_at));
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
        const decisions = resolveAcceptanceDecisions(issue.body || '', repo, n, requiredACs, parsedComments.comments, deps);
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
  } else {
    const notPlanned = Boolean(flags['not-planned']);
    const parsedComments = readIssueComments(deps, repo, n, notPlanned ? 'close comments' : 'duplicate closure comments');
    if (!parsedComments.ok) return parsedComments.kind === 'gh' ? EXIT_CODES.GH_FAILURE : EXIT_CODES.INCOMPLETE;
    const closingBody = notPlanned
      ? `Closed as not planned: ${flags.why}\nClosure key: ${closureKey}`
      : `Closed as duplicate of #${flags['duplicate-of']}\nClosure key: ${closureKey}`;
    const reopen = latestReopenTime(issue, deps, deps.gh, repo);
    if (!reopen.ok) return EXIT_CODES.INCOMPLETE;
    const currentEpochComments = evidenceAfterEpoch(parsedComments.comments, reopen);
    const latestClosure = findLatestClosureComment(currentEpochComments);
    if (!latestClosure || !closureCommentMatches(latestClosure, flags, closureKey, repo, n)) {
      writeCommands.push(['issue', 'comment', String(n), '--repo', repo, '--body', closingBody]);
    }
    writeCommands.push(['issue', 'close', String(n), '--repo', repo, ...(notPlanned ? ['--reason', 'not planned'] : ['--duplicate-of', flags['duplicate-of']])]);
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
    const applied = applyDoneBodyEdit(deps, repo, n, issueArgs, bodyEdit);
    if (!applied.ok) return applied.code;
    latestCriteria = applied.criteria;
    if (applied.wrote) priorWrites = 1;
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
  printCloseAcSummary(deps, acSummary, latestCriteria);
  return EXIT_CODES.OK;
}
