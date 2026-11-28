import {
  hasCanonicalIssueCommentIdentity,
  isHttpUrl,
  processSucceeded,
  readIssueFor,
} from './github-response.mjs';

// Evidence text rules shared across authoring, logs, closure, and reports.

const EVIDENCE_STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'is', 'are',
  'with', 'this', 'that', 'it', 'be', 'as', 'at', 'by', 'from',
]);
const EVIDENCE_SIGNAL_WORDS = new Set([
  'pass', 'passed', 'passes', 'fail', 'failed', 'fails', 'check', 'checked', 'checks',
  'observe', 'observed', 'confirm', 'confirmed', 'verified', 'reproduce', 'reproduced', 'render',
  'renders', 'rendered', 'load', 'loads', 'loaded', 'show', 'shows', 'showed', 'return',
  'returns', 'returned', 'match', 'matches', 'matched', 'run', 'ran', 'measure', 'measured',
  'find', 'found', 'missing', 'blocked', 'inconclusive',
]);
const EVIDENCE_PLACEHOLDER_WORDS = new Set(['tbd', 'todo', 'unknown', 'placeholder', 'pending', 'n/a', 'na']);

// Classify outcome prose independently of its evidence pointers. An angle bracket or the
// unmatched closing parenthesis of a delimited destination ends the URL, even without a space.
export function withoutEvidenceUrls(text) {
  const value = String(text);
  const starts = /https?:\/\//gi;
  const body = /[^\s<>]*/y;
  const angleDestination = /(?:\\[<>\\]|[^\s<>\\])+>/y;
  let prose = '';
  let previous = 0;
  for (let match; (match = starts.exec(value)); ) {
    const start = match.index;
    body.lastIndex = starts.lastIndex;
    const token = body.exec(value)[0];
    let end = body.lastIndex;
    const prefix = value.slice(previous, start).trimEnd();
    if (prefix.endsWith('<') && /(?<!\\)\[[^\[\]\n]+\]\(\s*<$/.test(prefix)) {
      // Only a complete Markdown destination can extend past an escaped angle bracket.
      angleDestination.lastIndex = starts.lastIndex;
      if (angleDestination.test(value) && /^\s*\)/.test(value.slice(angleDestination.lastIndex))) {
        end = angleDestination.lastIndex - 1;
      }
    } else if (prefix.endsWith('(')) {
      let depth = 0;
      for (let index = 0; index < token.length; index += 1) {
        const char = token[index];
        if (char === '\\' && ['\\', '(', ')'].includes(token[index + 1])) {
          index += 1;
        } else if (char === '(') {
          depth += 1;
        } else if (char === ')') {
          if (depth === 0) {
            end = starts.lastIndex + index;
            break;
          }
          depth -= 1;
        }
      }
    }
    // Malformed URL-looking tokens cannot supply result words. Pointer admission still evaluates
    // the original record. Resume at the boundary so an adjacent second URL is masked as well.
    prose += value.slice(previous, start) + ' ';
    previous = end;
    starts.lastIndex = end;
  }
  return prose + value.slice(previous);
}

function evidenceContextWords(line) {
  return withoutEvidenceUrls(line)
    .replace(/^.*?AC\d+\s*✔/i, ' ')
    .replace(/[^A-Za-z0-9_-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 1 && !EVIDENCE_STOPWORDS.has(word.toLowerCase()));
}

export function evidenceContextProblem(line) {
  const words = evidenceContextWords(line).filter((word) => !EVIDENCE_PLACEHOLDER_WORDS.has(word.toLowerCase()));
  if (words.length < 2) return 'fewer than two descriptive context words';
  if (!words.some((word) => EVIDENCE_SIGNAL_WORDS.has(word.toLowerCase()))) return 'no recognized observation or result word; use observed, checked or passed';
  return null;
}

export function hasEvidenceContext(line) {
  return evidenceContextProblem(line) === null;
}

export function explicitlyFailedCheck(line) {
  const observation = withoutEvidenceUrls(line).replace(/^.*?AC\d+\s*✔\s*/i, '').trim();
  // Accept only an unqualified result for the same regression, optionally followed by its passing test count.
  const pairedRegression = /^(?:the\s+)?regression(?:\s+(?:test|fixture))?\s+failed\s+with\s+(?:(?!\b(?:and|but)\b)[^.;\r\n])+?\s+on\s+(?:the\s+)?(?:baseline|unchanged source)\s+and\s+passed\s+on\s+(?:the\s+)?(?:fix|candidate)(?:\.\s+All\s+\d+\s+(?:[\w-]+\s+)*tests passed)?\.?$/i;
  if (pairedRegression.test(observation)) return false;
  const clauses = observation.split(/[.;]\s+|,?\s+(?:and|but)\s+/i);
  // Keep explicit failures by check. A pass only resolves that check or one explicit candidate retry.
  const result = /^(?:(?:the|a|an)\s+)?(candidate|(?:(?:required|candidate|current|production|live|smoke|regression)\s+)*(?:regression|checks?|tests?|probes?|assertions?|verification))\s+(?:has\s+|have\s+)?(passed|failed)\b(?=\s*(?:[.!]?$|[:(<\[])|\s+(?:after|with|because|due to)\b)/i;
  const failedChecks = new Set();
  for (const clause of clauses) {
    const match = result.exec(clause.trim());
    if (!match) continue;
    const check = match[1].toLowerCase().replace(/\s+/g, ' ');
    if (match[2].toLowerCase() === 'failed') {
      failedChecks.add(check);
    } else if (!failedChecks.delete(check) && check === 'candidate' && failedChecks.size === 1
      && /^\s+after\s+retry\b/i.test(clause.trim().slice(match[0].length))) {
      failedChecks.clear();
    }
  }
  return failedChecks.size > 0;
}

export function positiveEvidenceProblem(line) {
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
    .replace(/\bfails?[- ]open\b/gi, 'open-mode')
    .replace(/\bfailure(?=[-/]state\b|\/symlink\b)/gi, 'scenario')
    .replace(/\b(?:actual|historical|earlier)\s+failures\s+(?:retained|recorded)\b/gi, 'historical observations retained');
  const contextProblem = evidenceContextProblem(result);
  if (contextProblem) return contextProblem;
  const negative = result.match(/\b(?:didn't|doesn't|don't|isn't|aren't|wasn't|weren't|couldn't|shouldn't|hasn't|haven't|cannot|can't|unable)\b/i)
    || result.match(incomplete) || result.match(negatedObservation);
  return negative ? `unfinished or negative wording matched "${negative[0]}"` : null;
}

export function hasPositiveEvidenceContext(line) {
  return positiveEvidenceProblem(line) === null;
}

export function deferredTargetText(text) {
  const value = String(text || '');
  return value.replace(/[.;\n]\s*Close only after\b[^.;\n]*/gi, (instruction) => {
    const condition = instruction.replace(/^[.;\n]\s*Close only after\b/i, '');
    // A separate instruction cannot supply AC coverage or a success target.
    // Keep unknown ACs and additional target conditions visible to the validators.
    return !/\bAC\d+\b/i.test(instruction) && !hasUnsupportedResultModality(condition) ? '.' : instruction;
  });
}

export function unsupportedResultModalityMatch(text) {
  return /\b(?:if|when|unless|should|shall|will|would|could|may|might|maybe|possibly|expect(?:ed)?|hopefully|later|eventually|conditional(?:ly)?|caveat(?:ed)?|assuming)\b/i.exec(String(text))
    || /\b(?:provided(?:\s+that)?|subject\s+to|except\s+for|with\s+(?:a\s+)?caveat|as\s+long\s+as|dependent\s+on|depending\s+on)\b/i.exec(String(text))
    || /\bonly\s+(?:if|when|after|once|with|under|unless)\b/i.exec(String(text));
}

export function hasUnsupportedResultModality(text) {
  return !!unsupportedResultModalityMatch(text);
}

export function positiveSuccessProblem(text) {
  const value = withoutEvidenceUrls(text);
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
  const check = /(?:tests?|checks?|probes?|assertions?|verification|validation|audits?|readbacks?)/.source;
  const unperformedCheck = new RegExp(
    `\\b${check}\\s+(?:was|were|is|are|(?:has|have) been)\\s+(?:[\\w-]+ly\\s+)*(?:skipped|omitted)\\b`
    + `|\\b(?:skipped|omitted)\\s+(?:a|an|the)\\s+(?:[\\w-]+\\s+){0,4}${check}\\b(?=\\s*(?:$|[.,;!?<(\\[]|(?:in|on|for)\\b))`, 'i',
  ).exec(withoutObservedCounts);
  if (unperformedCheck) return `negative or unfinished wording matched "${unperformedCheck[0]}"`;
  const negative = /\b(?:no|not|never|without|pending|tbd|todo|unknown|unverified|unconfirmed|unchecked|unvalidated|impossible|unattainable|fail(?:ure|ed|ing|s)?|inconclusive|error|missing|blocked|did(?:n't| not)|does(?:n't| not)|do(?:n't| not)|is(?:n't| not)|are(?:n't| not)|was(?:n't| not)|were(?:n't| not)|would(?:n't| not)|won(?:'t| not)|could(?:n't| not)|should(?:n't| not)|has(?:n't| not)|have(?:n't| not)|cannot|can't|unable|unavailable|broken|zero)\b/i.exec(withoutObservedCounts);
  if (negative) return `negative or unfinished wording matched "${negative[0]}"`;
  return /\b(?:pass(?:ed|es)?|success(?:ful(?:ly)?)?|succeed(?:ed|s)?|verified|observed|rendered|matched|confirmed|shows?|returns?)\b/i.test(value) ? null : 'no explicit positive result word; state passed, observed or confirmed';
}

export function hasPositiveSuccessResult(text) {
  return positiveSuccessProblem(text) === null;
}

export function durableEvidenceUrls(line) {
  return (line.match(/https?:\/\/\S+/gi) || []).filter(isHttpUrl);
}

export function hasDurableEvidenceUrl(line) {
  return durableEvidenceUrls(line).length > 0;
}

export function hasDurablePointer(text) {
  return /#\d+\b/.test(text) || hasDurableEvidenceUrl(text);
}

export function issueUrlReferences(text) {
  const refs = [];
  const value = String(text);
  const browser = /https?:\/\/(?:www\.)?github\.com\/([^/\s]+\/[^/\s]+)\/issues\/(\d+)\b/gi;
  const api = /https?:\/\/api\.github\.com\/repos\/([^/\s]+\/[^/\s]+)\/issues\/(\d+)\b/gi;
  let match;
  while ((match = browser.exec(value))) refs.push({ host: 'github.com', repo: match[1].toLowerCase(), number: Number(match[2]) });
  while ((match = api.exec(value))) refs.push({ host: 'github.com', repo: match[1].toLowerCase(), number: Number(match[2]) });
  return refs;
}

export function issueNumberReferences(text, typedPRRefs = []) {
  const matches = [...String(text).matchAll(/#(\d+)\b/g)];
  return [...new Set(matches
    .filter((match) => !typedPRRefs.some((ref) => match.index >= ref.start && match.index < ref.end))
    .map((match) => Number(match[1])))];
}

export function hasExternalDurablePointer(text, issueNumber, repo = null) {
  if (!hasDurablePointer(text) || new RegExp(`#${issueNumber}\\b`).test(String(text))) return false;
  return !issueUrlReferences(text).some((ref) => ref.number === issueNumber
    && ref.host === 'github.com'
    && (!repo || ref.repo === repo.toLowerCase()));
}

export function validateIssuePointers(repo, issueNumber, text, request) {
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

export function decisionCommentLinks(text, repo, issueNumber) {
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

export function validateDecisionAnswerPointer(repo, issueNumber, text, comments, request) {
  const value = String(text || '');
  if (!hasDurablePointer(value)) return { ok: false, reason: 'missing' };
  if (issueNumberReferences(value).includes(Number(issueNumber))) return { ok: false, reason: 'self-reference' };

  const sameIssueReferences = issueUrlReferences(value).filter((ref) => ref.repo === repo.toLowerCase()
    && ref.number === Number(issueNumber));
  if (!sameIssueReferences.length) return validateIssuePointers(repo, issueNumber, value, request);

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
    ? validateIssuePointers(repo, issueNumber, remaining, request)
    : { ok: true };
}

export function pullRequestReferences(text, defaultRepo = null) {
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

export function hasConcreteDeferredTarget(text, parentNumber, parentSuccessText) {
  const normalize = (value) => String(value || '')
    .replace(/^[ \t]*(?:[-*+]\s+)?(?:\[[ x]\]\s+)?(?:the\s+)?/gim, '')
    .replace(/[.!?]+(?=\s*$)/, '')
    .replace(/\s+/g, ' ').trim().toLowerCase();
  const target = String(text).trim()
    .replace(new RegExp(`^success criteria(?: for #${parentNumber})?\\s*:\\s*`, 'i'), '')
    .replace(new RegExp(`\\s+for #${parentNumber}[.!?]*$`, 'i'), '');
  const expected = normalize(parentSuccessText);
  return Boolean(expected) && normalize(target) === expected;
}
