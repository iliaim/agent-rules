import { ISSUE_SEARCH_FAILURE_CODES, readIssueSearch } from './github-response.mjs';
import { issueSearchArgs } from './issue-search.mjs';

// Issue selection and open-backlog budget policy shared across commands.

export const BUDGET_LANES = ['now', 'waiting', 'decisions', 'alerts'];
const PINNED_BACKLOG_TITLE = 'Backlog health';

export function labelName(label) {
  return typeof label === 'string' ? label : (label && label.name) || '';
}

export function hasLabel(issue, name) {
  return (issue.labels || []).some((label) => labelName(label) === name);
}

function isTrackedIssue(issue) {
  return !issue.pull_request;
}

export function isAutomationIssue(issue, settings) {
  return settings.automationTitlePrefixes.some((prefix) => (issue.title || '').startsWith(prefix));
}

export function countedOpenIssues(items, settings) {
  return items.filter(isTrackedIssue).filter((issue) => !isAutomationIssue(issue, settings));
}

// Lane of an open issue: Alerts, then Waiting, then Decisions, then Now.
function budgetLane(issue, settings) {
  const title = issue.title || '';
  if (isAutomationIssue(issue, settings) || title.startsWith('[bot-alert]')) return 'alerts';
  if (title.startsWith('Verify:') || hasLabel(issue, 'waiting')) return 'waiting';
  if (hasLabel(issue, 'needs:owner')) return 'decisions';
  return 'now';
}

// Without openIssueBudgetCounts every non-automation issue counts. Otherwise, count only the
// selected lanes and omit the pinned backlog report itself.
export function budgetCountedIssues(items, settings) {
  if (!settings.openIssueBudgetCounts) return countedOpenIssues(items, settings);
  return items.filter(isTrackedIssue)
    .filter((issue) => (issue.title || '') !== PINNED_BACKLOG_TITLE)
    .filter((issue) => settings.openIssueBudgetCounts.includes(budgetLane(issue, settings)));
}

export function budgetBasis(settings) {
  return settings.openIssueBudgetCounts
    ? settings.openIssueBudgetCounts.join(' + ')
    : 'all open issues except automation (no openIssueBudgetCounts in .github/track-work.json)';
}

export function backlogStatusLine(count, budget) {
  const diff = count - budget;
  const status = diff > 0 ? `over by ${diff}` : diff < 0 ? `under by ${-diff}` : 'at budget';
  return { diff, status };
}

function safeBacklogRefusalReason(parsed) {
  const messages = {
    [ISSUE_SEARCH_FAILURE_CODES.MALFORMED_INCOMPLETE_RESULTS_FLAG]: 'open backlog: malformed incomplete-results flag',
    [ISSUE_SEARCH_FAILURE_CODES.INCOMPLETE_RESULTS]: 'open backlog: GitHub search marked the result incomplete',
    [ISSUE_SEARCH_FAILURE_CODES.MALFORMED_SEARCH_ENVELOPE]: 'open backlog: malformed search envelope',
    [ISSUE_SEARCH_FAILURE_CODES.PAGE_TOTALS_DISAGREE]: 'open backlog: search page totals disagree',
    [ISSUE_SEARCH_FAILURE_CODES.OVER_CEILING]: "open backlog: search result exceeds GitHub's 1000-result ceiling",
    [ISSUE_SEARCH_FAILURE_CODES.TRUNCATED_RESULTS]: 'open backlog: truncated search results',
    [ISSUE_SEARCH_FAILURE_CODES.MALFORMED_ISSUE_ITEM]: 'open backlog: malformed issue-only item',
    [ISSUE_SEARCH_FAILURE_CODES.DUPLICATE_ISSUE_NUMBER]: 'open backlog: duplicate issue number',
    [ISSUE_SEARCH_FAILURE_CODES.INVALID_JSON]: 'open backlog: malformed JSON response',
  };
  return messages[parsed.code] || 'open backlog: search request failed or returned unsupported data';
}

// Fetch the same budget count as report. Map parser codes to bounded caller diagnostics.
export function fetchOpenBacklogCount(deps, repo, settings) {
  const args = issueSearchArgs(repo, 'open');
  const result = deps.gh(args);
  const parsed = readIssueSearch(result, 'open backlog', { repo });
  if (!parsed.ok) return { ok: false, reason: safeBacklogRefusalReason(parsed) };
  return { ok: true, count: budgetCountedIssues(parsed.value, settings).length };
}
