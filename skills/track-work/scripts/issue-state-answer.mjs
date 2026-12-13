// issue-state-answer.mjs — `state` and `answer` commands.

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { processSucceeded, readIssueFor } from './github-response.mjs';
import {
  NEXT_STATE_FORMS,
  citesOwnerDecisionWithoutWords,
  nextStateLine,
  ownerDecisionHoldWarning,
  parseNextState,
  readNextState,
} from './issue-log.mjs';
import { decisionCommentLinks, validateDecisionAnswerPointer } from './issue-text.mjs';
import { activeClaimStatus } from './lease.mjs';
import {
  EXIT_CODES,
  msg,
  parseIssueNumber,
  parseJson,
  print,
  printDryRun,
  printUsage,
  resolveTextInput,
  shJoin,
} from './issue-shared.mjs';
import { execGh, execMutation, readIssueComments, repoOrFail } from './issue-gh.mjs';
import { nextStateDependencyAdvice, resolveCurrentClaimComments } from './issue-claims.mjs';
import { cmdClose } from './issue-close.mjs';

// `state <N> "<value>"`: whoever read an open issue nobody holds records its next state, in the same exact form a
// handoff uses, without taking a claim. The comment carries no claim token or identity, so it cannot start, move
// or release a claim. On a held issue it changes nothing: the holder records the state with its handoff.
export function cmdState(args, flags, deps) {
  const n = parseIssueNumber(args[0]);
  if (n === null) {
    printUsage(deps, `'${args[0] ?? ''}' is not a valid issue number`, 'state needs a specific issue',
      'run `issue.mjs state <number> "<value>"`');
    return EXIT_CODES.USAGE_ERROR;
  }
  const state = args[1] === undefined ? null : parseNextState(args[1]);
  if (!state) {
    printUsage(deps, args[1] === undefined ? 'no next state was given' : `${JSON.stringify(String(args[1]).slice(0, 60))} is not a valid next state`,
      'the helper records only an exact value, not free text', `run \`issue.mjs state ${n} "<value>"\` with one of: ${NEXT_STATE_FORMS}`);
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
    const res = readIssueComments(deps, repo, n, 'state comments');
    if (!res.ok) return { code: res.kind === 'gh' ? EXIT_CODES.GH_FAILURE : EXIT_CODES.INCOMPLETE };
    return { comments: res.comments };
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
  // Report-only: a clock wait that leans on an owner decision must link the owner's words. The state value
  // is exact and carries no prose, so the reason is read from the issue body and its latest comment.
  if (state.startsWith('waiting until') && citesOwnerDecisionWithoutWords(`${issue.value.body || ''}\n\n${latest?.body || ''}`)) {
    print(deps.stderr, ownerDecisionHoldWarning(`#${n}, which now waits until ${state.slice('waiting until '.length)},`));
  }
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

// Records an owner answer on its Decide issue in one step, wherever the owner gave it: posts the
// owner's exact words (unless --source already points at the owner's own comment), points the
// Answer line at that comment, removes needs:owner, then closes through the normal close checks.
export function cmdAnswer(args, flags, deps) {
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
    || /^<[^>]+>$/.test(existingAnswer)
    || /^(?:pending|tbd|none|n\/a)$/i.test(existingAnswer)
    || !/https?:\/\//i.test(existingAnswer);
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
  const readComments = (afterPostUrl = null) => {
    const res = readIssueComments(deps, repo, n, 'answer comments', { reportGh: true, reportParse: true });
    if (!res.ok) {
      if (afterPostUrl) {
        print(deps.stdout, `The answer comment was posted at ${afterPostUrl} but comments ${res.kind === 'gh' ? 'could not be verified' : 'were incomplete'}; do not retry. Reconcile the comment before continuing.`);
        return { ok: false, code: EXIT_CODES.MUTATION_RECONCILE_REQUIRED };
      }
      return { ok: false, code: res.kind === 'gh' ? EXIT_CODES.GH_FAILURE : EXIT_CODES.INCOMPLETE };
    }
    return { ok: true, value: res.comments };
  };
  const commentTime = (comments, urlText) => decisionCommentLinks(urlText, repo, n)
    .map((link) => Date.parse(comments.find((item) => item.id === link.id)?.created_at || ''))
    .filter(Number.isFinite);
  const savedPointerToken = existingAnswer.split(/\s+/, 1)[0] || '';
  if (!isTemplatePlaceholder && flags.replace) {
    const preComments = readComments();
    if (!preComments.ok) return preComments.code;
    const existingTimes = commentTime(preComments.value, savedPointerToken);
    if (!existingTimes.length) {
      print(deps.stdout, msg('existing Answer comment timestamp could not be verified',
        'cannot prove the replacement comment is newer than the existing Answer',
        'verify or reconcile the existing Answer pointer before replacing it'));
      return EXIT_CODES.INCOMPLETE;
    }
    if (flags.source) {
      const answerPointer = validateDecisionAnswerPointer(repo, n, flags.source, preComments.value, deps.gh);
      if (!answerPointer.ok) {
        print(deps.stdout, msg('Decide issue answer pointer is not resolvable', answerPointer.reason,
          'Answer must point to an owner comment; leave existing Answer unchanged and post scope notes as a plain comment or on the affected task'));
        return EXIT_CODES.INCOMPLETE;
      }
      const candidateComments = decisionCommentLinks(flags.source, repo, n)
        .map((link) => preComments.value.find((item) => item.id === link.id))
        .filter(Boolean);
      const isDecisionText = candidateComments.length > 0
        && candidateComments.every((item) => /^\s*(?:ANSWER(?:\s*\([^)]*\))?:|Owner answer,\s*said in\b)/.test(String(item.body || '')));
      if (!isDecisionText) {
        print(deps.stdout, msg('replacement Answer must point to an owner decision comment',
          '--source does not start with ANSWER: or Owner answer, said in',
          'point --source at an explicit owner decision comment, or leave the existing Answer untouched'));
        return EXIT_CODES.INCOMPLETE;
      }
      const newTimes = commentTime(preComments.value, flags.source);
      if (!newTimes.length || Math.min(...newTimes) <= Math.max(...existingTimes)) {
        print(deps.stdout, msg('replacement Answer must point to a newer owner comment',
          'the candidate comment is not newer than the existing Answer comment',
          'point --source at a newer owner comment, or leave the existing Answer untouched'));
        return EXIT_CODES.INCOMPLETE;
      }
    }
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
  if (isTemplatePlaceholder || !flags.source || !flags.replace) {
    const postComments = readComments(flags.source ? null : answerUrl);
    if (!postComments.ok) return postComments.code;
    const answerPointer = validateDecisionAnswerPointer(repo, n, answerUrl, postComments.value, deps.gh);
    if (!answerPointer.ok) {
      print(deps.stdout, msg('Decide issue answer pointer is not resolvable', answerPointer.reason,
        'Answer must point to an owner comment; leave existing Answer unchanged and post scope notes as a plain comment or on the affected task'));
      if (!flags.source) print(deps.stdout, `The answer comment was posted at ${answerUrl} and needs reconciliation; Answer was not updated.`);
      return flags.source ? EXIT_CODES.INCOMPLETE : EXIT_CODES.MUTATION_RECONCILE_REQUIRED;
    }
    if (!isTemplatePlaceholder && flags.replace) {
      const existingTimes = commentTime(postComments.value, savedPointerToken);
      const newTimes = commentTime(postComments.value, answerUrl);
      if (!newTimes.length || Math.min(...newTimes) <= Math.max(...existingTimes)) {
        print(deps.stdout, msg('replacement Answer must point to a newer owner comment',
          'the candidate comment is not newer than the existing Answer comment',
          'point --source at a newer owner comment, or leave the existing Answer untouched'));
        print(deps.stdout, `The answer comment was posted at ${answerUrl} and needs reconciliation; Answer was not updated.`);
        return EXIT_CODES.MUTATION_RECONCILE_REQUIRED;
      }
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
