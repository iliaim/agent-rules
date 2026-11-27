// Issue selection and open-backlog budget policy shared across commands.

import { findProseDependencies, isVerifyTitle, parseTouchSurface } from './issue-content.mjs';
import { parseWaitRecord } from './eligibility-core.mjs';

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

export function findTouchSurfaceCollisions(issues) {
  const byPath = new Map();
  const waitDeps = new Map();
  for (const issue of issues || []) {
    if (!isTrackedIssue(issue) || !Number.isSafeInteger(issue?.number)) continue;
    const waitDep = parseWaitRecord(issue.body || '')?.dependency ?? null;
    waitDeps.set(issue.number, waitDep);
    const { entries } = parseTouchSurface(issue.body || '');
    const seenPaths = new Set();
    for (const entry of entries) {
      if (!entry.isWrite || !entry.path || seenPaths.has(entry.path)) continue;
      seenPaths.add(entry.path);
      if (!byPath.has(entry.path)) byPath.set(entry.path, []);
      byPath.get(entry.path).push(issue.number);
    }
  }
  const collisions = [];
  for (const [path, nums] of [...byPath.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (nums.length < 2) continue;
    const unlinked = new Set();
    for (let i = 0; i < nums.length; i++) {
      for (let j = i + 1; j < nums.length; j++) {
        const a = nums[i];
        const b = nums[j];
        if (waitDeps.get(a) !== b && waitDeps.get(b) !== a) {
          unlinked.add(a);
          unlinked.add(b);
        }
      }
    }
    if (unlinked.size >= 2) collisions.push({ path, issues: [...unlinked].sort((a, b) => a - b) });
  }
  return collisions;
}

export function findUnlinkedProseDependencies(issues) {
  const findings = [];
  for (const issue of issues || []) {
    if (!isTrackedIssue(issue) || !Number.isSafeInteger(issue?.number)) continue;
    const waitDep = parseWaitRecord(issue.body || '')?.dependency ?? null;
    const deps = findProseDependencies(issue.body || '')
      .filter((dep) => dep.number !== waitDep)
      .map((dep) => ({ target: dep.number, kind: dep.kind }));
    if (deps.length) findings.push({ number: issue.number, dependencies: deps });
  }
  return findings;
}
