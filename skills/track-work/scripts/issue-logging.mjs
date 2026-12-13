// issue-logging.mjs — `log` command, log-entry linting, and verified AC summary.

import { createHash } from 'node:crypto';
import { processSucceeded, readIssueFor } from './github-response.mjs';
import {
  canonicalTimelineUrl,
  evidenceAfterEpoch,
  extractVerifiedEvidence,
} from './closure-evidence.mjs';
import { parseAcceptanceCriteria, parseAcceptanceDecisions } from './issue-content.mjs';
import {
  NEXT_STATE_FORMS,
  NO_NEXT_STATE_ADVICE,
  citesOwnerDecisionWithoutWords,
  ownerDecisionHoldWarning,
  extractBlockerKey,
  extractLogEvent,
  extractWaitingSummary,
  nextStateLine,
  normalizeLogContent,
  parseNextState,
} from './issue-log.mjs';
import {
  evidenceContextProblem,
  explicitlyFailedCheck,
  hasDurableEvidenceUrl,
  hasEvidenceContext,
} from './issue-text.mjs';
import { RELEASE_ONLY_CLAIM_LINE, activeClaimStatus, confirmsProtectedRelease, isClaimComment } from './lease.mjs';
import {
  EXIT_CODES,
  LOG_EVENTS,
  handoffHint,
  msg,
  parseIssueNumber,
  print,
  printDryRun,
  printUsage,
  resolveTextInput,
} from './issue-shared.mjs';
import { execMutation, readIssueComments, repoOrFail } from './issue-gh.mjs';
import {
  computeIdentity,
  latestReopenTime,
  loadClaimIssue,
  nextStateDependencyAdvice,
  resolveCurrentClaimComments,
} from './issue-claims.mjs';

export function lintLogText(event, text) {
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

// Best-effort non-blocking AC echo after `log verified`: never fails the command if the issue read fails.
export function printVerifiedAcSummary(deps, repo, n, loadedIssue, commentsList, commentBody) {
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

export function cmdLog(args, flags, deps) {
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
  // Report-only: a recorded hold that leans on an owner decision must link the owner's words.
  if ((event === 'handoff' || event === 'blocked') && citesOwnerDecisionWithoutWords(text)
    && (event === 'blocked' || /^(?:waiting|owner)/.test(String(flags.state ?? '')) || /\b(?:wait|waiting|hold|held|until|after|window)\b/i.test(text))) {
    print(lintWarningsStream, ownerDecisionHoldWarning(`this ${event}`));
  }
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
    parsedComments = readIssueComments(deps, repo, n, 'log comments');
    if (!parsedComments.ok) return parsedComments.kind === 'gh' ? EXIT_CODES.GH_FAILURE : EXIT_CODES.INCOMPLETE;
    const commentsList = parsedComments.comments || [];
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
    parsedComments = readIssueComments(deps, repo, n, 'log comments');
    if (!parsedComments.ok) return parsedComments.kind === 'gh' ? EXIT_CODES.GH_FAILURE : EXIT_CODES.INCOMPLETE;
  }
  if (event !== 'handoff' && parsedComments.comments.some((comment) => comment.body.includes(`Log key: ${logKey}`))) {
    print(deps.stdout, `Already logged on #${n} with key ${logKey}; do not retry the mutation.`);
    return EXIT_CODES.OK;
  }

  const posted = execMutation(deps, commentArgs);
  if (!posted.ok) return posted.code;
  if (event === 'handoff') {
    const verified = readIssueComments(deps, repo, n, 'handoff confirmation comments', { reportParse: false });
    if (!verified.ok) {
      print(deps.stdout, 'Handoff comment may have been recorded, but lease release confirmation is incomplete; re-read the issue before retrying.');
      return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
    }
    const recorded = verified.comments.some((comment) => comment.body === commentBody);
    if (!recorded) {
      print(deps.stdout, 'Handoff comment is not present in the post-write read; reconcile before retrying.');
      return EXIT_CODES.MUTATION_RECONCILE_REQUIRED;
    }
    const issueNow = loadClaimIssue(deps, repo, n);
    if (!issueNow.ok) {
      print(deps.stdout, 'Handoff comment is recorded, but current issue state is unknown; re-read before relying on claim release.');
      return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
    }
    const currentAfter = resolveCurrentClaimComments(issueNow.issue, verified.comments, deps, repo);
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
    printVerifiedAcSummary(deps, repo, n, loadedIssue, currentEpochComments ?? parsedComments.comments, commentBody);
  }
  return EXIT_CODES.OK;
}
