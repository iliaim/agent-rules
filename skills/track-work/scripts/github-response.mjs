// GitHub CLI response contracts shared by issue workflows.

const CLOSED_STATE_REASONS = new Set([null, 'completed', 'not_planned', 'duplicate']);

// Stable failure categories for readIssueSearch callers. `reason` remains the diagnostic text.
export const ISSUE_SEARCH_FAILURE_CODES = Object.freeze({
  PROCESS_FAILED: 'process-failed',
  INVALID_JSON: 'invalid-json',
  EXPECTED_SEARCH_ENVELOPES: 'expected-search-envelopes',
  MALFORMED_INCOMPLETE_RESULTS_FLAG: 'malformed-incomplete-results-flag',
  INCOMPLETE_RESULTS: 'incomplete-results',
  MALFORMED_SEARCH_ENVELOPE: 'malformed-search-envelope',
  PAGE_TOTALS_DISAGREE: 'page-totals-disagree',
  OVER_CEILING: 'over-ceiling',
  TRUNCATED_RESULTS: 'truncated-results',
  MALFORMED_ISSUE_ITEM: 'malformed-issue-item',
  DUPLICATE_ISSUE_NUMBER: 'duplicate-issue-number',
});

function issueSearchFailure(code, reason) {
  return { ok: false, code, reason };
}

export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function processSucceeded(result) {
  return Boolean(result && result.status === 0 && !result.error && !result.signal);
}

export function processFailureReason(result) {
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
    return { ok: false, reason: `${label}: malformed JSON (${error.message})` };
  }
}

function readJsonDocuments(result, label) {
  if (!processSucceeded(result)) {
    return issueSearchFailure(ISSUE_SEARCH_FAILURE_CODES.PROCESS_FAILED, `${label}: ${processFailureReason(result)}`);
  }
  const text = typeof result.stdout === 'string' ? result.stdout : '';
  const documents = [];
  let position = 0;

  while (position < text.length) {
    while (position < text.length && /\s/.test(text[position])) position++;
    if (position >= text.length) break;

    const start = position;
    const first = text[position];
    if (first !== '{' && first !== '[') {
      return issueSearchFailure(ISSUE_SEARCH_FAILURE_CODES.INVALID_JSON,
        `${label}: malformed JSON (expected an object or array document)`);
    }
    const stack = [first];
    let inString = false;
    let escaped = false;
    position++;

    while (position < text.length && stack.length > 0) {
      const char = text[position];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
      } else if (char === '"') {
        inString = true;
      } else if (char === '{' || char === '[') {
        stack.push(char);
      } else if (char === '}' || char === ']') {
        stack.pop();
      }
      position++;
    }

    if (stack.length > 0 || inString || escaped) {
      return issueSearchFailure(ISSUE_SEARCH_FAILURE_CODES.INVALID_JSON, `${label}: malformed JSON (truncated JSON document)`);
    }
    try {
      documents.push(JSON.parse(text.slice(start, position)));
    } catch (error) {
      return issueSearchFailure(ISSUE_SEARCH_FAILURE_CODES.INVALID_JSON, `${label}: malformed JSON (${error.message})`);
    }
  }

  if (documents.length === 0) {
    return issueSearchFailure(ISSUE_SEARCH_FAILURE_CODES.INVALID_JSON, `${label}: malformed JSON (no JSON documents)`);
  }
  return { ok: true, value: documents };
}

export function readPaginated(result, label, isItem = () => true) {
  const parsed = readJsonDocuments(result, label);
  if (!parsed.ok) return { ok: false, reason: parsed.reason };
  if (parsed.value.some((document) => !Array.isArray(document))) {
    return { ok: false, reason: `${label}: expected array page documents` };
  }
  const items = parsed.value.flat();
  const invalid = items.findIndex((item) => !isItem(item));
  if (invalid !== -1) return { ok: false, reason: `${label}: malformed item at index ${invalid}` };
  return { ok: true, value: items };
}

export function readIssueSearch(result, label, { closed = false, repo } = {}) {
  const parsed = readJsonDocuments(result, label);
  if (!parsed.ok) return parsed;
  const pages = parsed.value;
  if (pages.length === 0) {
    return issueSearchFailure(ISSUE_SEARCH_FAILURE_CODES.EXPECTED_SEARCH_ENVELOPES, `${label}: expected search envelopes`);
  }
  if (pages.some((page) => !isRecord(page))) {
    return issueSearchFailure(ISSUE_SEARCH_FAILURE_CODES.EXPECTED_SEARCH_ENVELOPES, `${label}: expected search envelopes`);
  }
  if (pages.some((page) => typeof page.incomplete_results !== 'boolean')) {
    return issueSearchFailure(ISSUE_SEARCH_FAILURE_CODES.MALFORMED_INCOMPLETE_RESULTS_FLAG,
      `${label}: malformed incomplete-results flag`);
  }
  if (pages.some((page) => page.incomplete_results)) {
    return issueSearchFailure(ISSUE_SEARCH_FAILURE_CODES.INCOMPLETE_RESULTS,
      `${label}: GitHub search marked the result incomplete`);
  }
  if (pages.some((page) => !Array.isArray(page.items)
    || !isNonNegativeInteger(page.total_count))) {
    return issueSearchFailure(ISSUE_SEARCH_FAILURE_CODES.MALFORMED_SEARCH_ENVELOPE, `${label}: malformed search envelope`);
  }
  const expectedCount = pages[0]?.total_count ?? 0;
  if (pages.some((page) => page.total_count !== expectedCount)) {
    return issueSearchFailure(ISSUE_SEARCH_FAILURE_CODES.PAGE_TOTALS_DISAGREE, `${label}: search page totals disagree`);
  }
  if (expectedCount > 1000) {
    return issueSearchFailure(ISSUE_SEARCH_FAILURE_CODES.OVER_CEILING,
      `${label}: search result exceeds GitHub's 1000-result ceiling`);
  }
  const items = pages.flatMap((page) => page.items);
  if (expectedCount !== items.length) {
    return issueSearchFailure(ISSUE_SEARCH_FAILURE_CODES.TRUNCATED_RESULTS,
      `${label}: search result is truncated (${items.length} of ${expectedCount} items)`);
  }
  const invalid = items.findIndex((item) => !isIssueListItem(item, { closed, repo })
    || (item.pull_request !== undefined && item.pull_request !== null));
  if (invalid !== -1) {
    return issueSearchFailure(ISSUE_SEARCH_FAILURE_CODES.MALFORMED_ISSUE_ITEM,
      `${label}: malformed issue-only item at index ${invalid}`);
  }
  const seenNumbers = new Set();
  const duplicate = items.findIndex((item) => {
    if (seenNumbers.has(item.number)) return true;
    seenNumbers.add(item.number);
    return false;
  });
  if (duplicate !== -1) {
    return issueSearchFailure(ISSUE_SEARCH_FAILURE_CODES.DUPLICATE_ISSUE_NUMBER,
      `${label}: duplicate issue number at index ${duplicate}`);
  }
  return { ok: true, value: items };
}

export function readObject(result, label, predicate = isRecord) {
  const parsed = readJsonValue(result, label);
  if (!parsed.ok) return parsed;
  if (!predicate(parsed.value)) return { ok: false, reason: `${label}: malformed object envelope` };
  return parsed;
}

function isTimestamp(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

export function hasOwn(value, key) {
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

export function isIssueDetail(item) {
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

export function isIssueComment(item) {
  return isRecord(item) && typeof item.body === 'string' && isTimestamp(item.created_at);
}

export function hasCanonicalIssueCommentIdentity(item, repo, issueNumber) {
  if (!isIssueComment(item) || !Number.isSafeInteger(item.id) || item.id < 1
    || !isHttpUrl(item.issue_url) || !isHttpUrl(item.html_url) || !isHttpUrl(item.url)) return false;
  const expectedRepo = repo.toLowerCase();
  const expectedIssuePath = `/repos/${expectedRepo}/issues/${issueNumber}`;
  try {
    const issueUrl = new URL(item.issue_url);
    const htmlUrl = new URL(item.html_url);
    const commentUrl = new URL(item.url);
    return issueUrl.protocol === 'https:'
      && issueUrl.hostname.toLowerCase() === 'api.github.com'
      && issueUrl.pathname.toLowerCase() === expectedIssuePath
      && htmlUrl.protocol === 'https:'
      && htmlUrl.hostname.toLowerCase() === 'github.com'
      && htmlUrl.pathname.toLowerCase() === `/${expectedRepo}/issues/${issueNumber}`
      && htmlUrl.hash === `#issuecomment-${item.id}`
      && commentUrl.protocol === 'https:'
      && commentUrl.hostname.toLowerCase() === 'api.github.com'
      && commentUrl.pathname.toLowerCase() === `/repos/${expectedRepo}/issues/comments/${item.id}`;
  } catch {
    return false;
  }
}

export function isTimelineEvent(item) {
  return isRecord(item) && typeof item.event === 'string' && isTimestamp(item.created_at);
}

export function isCloseComment(item) {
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

export function hasCanonicalIssueIdentity(item, repo, number) {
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

export function canonicalCreatedIssueUrl(output, repo) {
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

export function readIssueFor(repo, number, result, label) {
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

export function readPullRequestFor(repo, number, result, label) {
  const parsed = readObject(result, label, isPullRequest);
  if (!parsed.ok) return parsed;
  if (!hasCanonicalPullRequestIdentity(parsed.value, repo, number)) {
    return { ok: false, reason: `${label}: returned pull request identity does not match ${repo}#${number}` };
  }
  return parsed;
}

export function isHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isDuplicateSearch(item) {
  return isRecord(item)
    && Number.isInteger(item.number)
    && item.number > 0
    && typeof item.title === 'string'
    && (item.state === 'open' || item.state === 'closed')
    && (!hasOwn(item, 'pull_request') || item.pull_request === null);
}
