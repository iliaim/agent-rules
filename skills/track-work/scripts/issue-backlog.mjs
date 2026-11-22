// Issue selection and open-backlog budget policy shared across commands.

import { isVerifyTitle } from './issue-content.mjs';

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
  if (isVerifyTitle(title) || hasLabel(issue, 'waiting')) return 'waiting';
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
