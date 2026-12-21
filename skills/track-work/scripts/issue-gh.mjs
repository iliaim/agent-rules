// issue-gh.mjs — GitHub CLI transport, repo/settings resolution, and PR pointer validation.

import { dirname, join, parse as parsePath } from 'node:path';
import {
  hasCanonicalIssueIdentity,
  isIssueComment,
  isRecord,
  processSucceeded,
  readIssueFor,
  readPaginated,
  readPullRequestFor,
} from './github-response.mjs';
import { BUDGET_LANES } from './issue-backlog.mjs';
import { pullRequestReferences } from './issue-text.mjs';
import {
  DEFAULT_SETTINGS,
  EXIT_CODES,
  LEGACY_TRACKER_PATHS,
  hasOwn,
  msg,
  print,
  shJoin,
} from './issue-shared.mjs';

export function reportGhFailure(deps, args, result) {
  const stderrText = (result?.stderr || '').trim();
  let hint = 'run `gh auth status` to confirm you are signed in, then retry';
  if (/label.*(not found|does not exist)|could not find label/i.test(stderrText)) {
    hint = 'run `issue.mjs setup` to create the missing labels';
  } else if (/(404|could not resolve to an issue|not found)/i.test(stderrText)) {
    hint = 'check the issue number and --repo owner/name';
  } else if (/not a git repository/i.test(stderrText)) {
    hint = 'pass --repo owner/name';
  } else if (/(not logged in|authentication|credentials)/i.test(stderrText)) {
    hint = 'run `gh auth status`';
  } else if (/(403|429|rate limit|secondary rate)/i.test(stderrText)) {
    hint = 'wait a few minutes and retry';
  }
  print(deps.stderr, msg('a GitHub command failed', 'the action could not be completed', hint));
  print(deps.stderr, `  Command: gh ${shJoin(args)}`);
  if (stderrText) print(deps.stderr, `  gh said: ${stderrText}`);
  if (result?.error) print(deps.stderr, `  process error: ${result.error.code || result.error.message || result.error}`);
  if (result?.signal) print(deps.stderr, `  process signal: ${result.signal}`);
}

export function execGh(deps, args, opts) {
  const r = deps.gh(args, opts);
  if (!processSucceeded(r)) {
    reportGhFailure(deps, args, r);
    return null;
  }
  return r;
}

export function execMutation(deps, args) {
  const result = deps.gh(args);
  if (processSucceeded(result)) return { ok: true, result, code: EXIT_CODES.OK };
  reportGhFailure(deps, args, result);
  print(deps.stdout, 'The mutation outcome is ambiguous; do not retry until the issue is re-read and reconciled.');
  return { ok: false, result, code: EXIT_CODES.MUTATION_RECONCILE_REQUIRED };
}

export function safeGh(deps, args) {
  try {
    return deps.gh(args);
  } catch {
    return { status: 1, stdout: '', stderr: 'gh call failed' };
  }
}

export function fetchIssue(deps, repo, number, label = `issue #${number}`, { request = deps.gh, reportGh = false, reportParse = false } = {}) {
  const args = ['api', `repos/${repo}/issues/${number}`];
  let result;
  try { result = request(args); } catch { result = null; }
  if (!processSucceeded(result)) {
    if (reportGh) reportGhFailure(deps, args, result);
    return { ok: false, kind: 'gh', args, result };
  }
  const parsed = readIssueFor(repo, number, result, label);
  if (!parsed.ok) {
    if (reportParse) print(deps.stderr, msg(`${label} lookup returned incomplete data`, parsed.reason, 'repair the GitHub response and retry'));
    return { ok: false, kind: 'parse', reason: parsed.reason, args, result };
  }
  return { ok: true, issue: parsed.value, result };
}

export function readIssueComments(deps, repo, number, label, { filter = isIssueComment, request = deps.gh, reportGh = true, reportParse = true } = {}) {
  const args = ['api', `repos/${repo}/issues/${number}/comments`, '--paginate'];
  let result;
  try { result = request(args); } catch { result = null; }
  if (!processSucceeded(result)) {
    if (reportGh) reportGhFailure(deps, args, result);
    return { ok: false, kind: 'gh', args, result };
  }
  const parsed = readPaginated(result, label, filter);
  if (!parsed.ok) {
    if (reportParse) print(deps.stderr, msg(`${label} returned incomplete data`, parsed.reason, 'repair the GitHub response and retry'));
    return { ok: false, kind: 'parse', reason: parsed.reason, args, result };
  }
  return { ok: true, comments: parsed.value };
}

export function linkedChildIssueNumbers(repo, issueNumber, deps, { quiet = false } = {}) {
  const args = ['api', `repos/${repo}/issues/${issueNumber}/sub_issues`, '--paginate'];
  const result = deps.gh(args);
  if (!processSucceeded(result)) {
    if (!quiet) reportGhFailure(deps, args, result);
    return { ok: false };
  }
  const subs = readPaginated(result, `sub-issues of #${issueNumber}`, (item) => (
    Number.isSafeInteger(item?.number)
    && ['open', 'closed'].includes(item?.state)
  ));
  if (!subs.ok) {
    if (!quiet) print(deps.stderr, msg(`sub-issues of #${issueNumber} returned incomplete data`, subs.reason, 'repair the GitHub response and retry'));
    return { ok: false };
  }
  return {
    ok: true,
    numbers: subs.value
      .filter((child) => hasCanonicalIssueIdentity(child, repo, child.number))
      .map((child) => child.number),
  };
}

const SUPERSEDED_PR_LINE = /^Superseded\s+PR\s+#(\d+)\s+by\s+PR\s+#(\d+)$/i;

export function parseSupersededPrRelations(comments) {
  const relations = new Map();
  for (const comment of Array.isArray(comments) ? comments : []) {
    const body = typeof comment?.body === 'string' ? comment.body : '';
    for (const rawLine of body.split(/\r?\n/)) {
      const match = rawLine.trim().match(SUPERSEDED_PR_LINE);
      if (!match) continue;
      const sourcePr = Number(match[1]);
      const replacementPr = Number(match[2]);
      if (!Number.isSafeInteger(sourcePr) || sourcePr < 1 || !Number.isSafeInteger(replacementPr) || replacementPr < 1) continue;
      if (sourcePr === replacementPr) {
        relations.set(sourcePr, 'ambiguous');
        continue;
      }
      const existing = relations.get(sourcePr);
      if (existing === undefined || existing === replacementPr) {
        relations.set(sourcePr, replacementPr);
      } else {
        relations.set(sourcePr, 'ambiguous');
      }
    }
  }
  return relations;
}

export function checkPrReference(repo, ref, issueNumber, { request, allowChildIssues = false, getChildren, extraNumbers = [] }) {
  if (ref.host !== 'github.com') return { ok: false, kind: 'foreign-host' };
  if (ref.repo !== repo.toLowerCase()) return { ok: false, kind: 'foreign-repo' };
  const args = ['api', `repos/${repo}/pulls/${ref.number}`];
  const result = request(args);
  if (!processSucceeded(result)) return { ok: false, kind: 'gh', args, result };
  const parsed = readPullRequestFor(repo, ref.number, result, `PR #${ref.number}`);
  if (!parsed.ok) return { ok: false, kind: 'parse' };
  const pr = parsed.value;
  if (!pr.merged_at) return { ok: false, kind: 'unmerged', pr };
  const prTitle = pr.title || '';
  const prBody = pr.body || '';
  const directNumbers = [issueNumber, ...extraNumbers];
  if (directNumbers.some((number) => positivelyReferencesIssue(prTitle, prBody, number, repo))) {
    return { ok: true };
  }
  if (allowChildIssues) {
    const children = getChildren();
    if (!children.ok) return { ok: false, kind: 'children' };
    if (children.numbers.some((childNumber) => positivelyReferencesIssue(prTitle, prBody, childNumber, repo))) {
      return { ok: true };
    }
  }
  return { ok: false, kind: 'unreferenced' };
}

export function validatePullRequestPointers(repo, issueNumber, text, deps, parentNumber = null, options = {}) {
  let cachedChildren = null;
  const getChildren = () => (cachedChildren ??= linkedChildIssueNumbers(repo, issueNumber, deps));
  for (const ref of pullRequestReferences(text, repo)) {
    // A comment on a merged PR may also cite a Verify issue's parent, when the PR references that parent.
    const extraNumbers = ref.comment && parentNumber !== null ? [parentNumber] : [];
    const check = checkPrReference(repo, ref, issueNumber, {
      request: deps.gh, allowChildIssues: options.allowChildIssues, getChildren, extraNumbers,
    });
    if (check.ok) continue;
    const sourcePr = Number(ref.number);
    if (check.kind === 'unmerged' && options.supersededBy instanceof Map && options.supersededBy.has(sourcePr)) {
      const replacement = options.supersededBy.get(sourcePr);
      if (replacement === 'ambiguous') {
        print(deps.stdout, msg(
          `PR #${ref.number} has an ambiguous historical-to-current supersession relation`,
          'conflicting or self-referencing `Superseded PR #S by PR #R` lines cannot establish immutable provenance',
          'record a single unambiguous `Superseded PR #S by PR #R` comment pointing at the merged replacement PR'
        ));
        return false;
      }
      if (check.pr?.state !== 'closed' || check.pr?.merged_at) {
        print(deps.stdout, msg(
          `PR #${ref.number} is not closed-unmerged`,
          'only a closed-unmerged historical source PR may be accepted via supersession provenance',
          'link the merged PR that delivered this issue, or wait until the historical PR is closed without merging'
        ));
        return false;
      }
      const replacementCheck = checkPrReference(repo, { ...ref, number: replacement }, issueNumber, {
        request: deps.gh, allowChildIssues: options.allowChildIssues, getChildren, extraNumbers,
      });
      if (replacementCheck.ok) continue;
      if (replacementCheck.kind === 'gh') {
        reportGhFailure(deps, replacementCheck.args, replacementCheck.result);
      } else if (replacementCheck.kind !== 'children') {
        print(deps.stdout, msg(
          `replacement PR #${replacement} for superseded PR #${ref.number} is not valid closure evidence`,
          `the replacement PR must be merged and reference this issue (got ${replacementCheck.kind})`,
          'record a `Superseded PR #S by PR #R` comment pointing at a merged PR that references this issue'
        ));
      }
      return false;
    }
    if (check.kind === 'foreign-host' || check.kind === 'foreign-repo') {
      print(deps.stdout, msg(
        'closure evidence references a different PR repository or host',
        'the referenced change cannot prove this issue was delivered here',
        'link a merged PR from this repository, or defer the criterion to Verify; a change delivered in another repository is tracked by an issue there, and this repository tracks only its own part (such as refreshing a copy)'
      ));
    } else if (check.kind === 'gh') {
      reportGhFailure(deps, check.args, check.result);
    } else if (check.kind !== 'children') {
      print(deps.stdout, msg(
        `PR #${ref.number} is not valid closure evidence`,
        check.kind === 'unmerged' && options.supersededBy instanceof Map
          ? 'the PR is unmerged and no unambiguous `Superseded PR #S by PR #R` relation is recorded'
          : options.allowChildIssues
            ? 'the PR must be merged and reference this epic or a linked child issue'
            : 'the PR must be merged and reference this issue, or its parent for a comment',
        'link the merged PR that delivered this issue, or defer the criterion to Verify'
      ));
    }
    return false;
  }
  return true;
}

// The parent a Verify issue was split from, read the same way deferred closures read it.
export function verifyParentNumber(issue, repo) {
  const parent = issue?.parent || issue?.parent_issue;
  if (isRecord(parent) && hasCanonicalIssueIdentity(parent, repo, parent.number)) return parent.number;
  const match = typeof issue?.parent_issue_url === 'string' ? issue.parent_issue_url.match(/\/issues\/(\d+)$/) : null;
  if (!match) return null;
  const number = Number(match[1]);
  return hasCanonicalIssueIdentity({ number, html_url: issue.parent_issue_url }, repo, number) ? number : null;
}

export function positivelyReferencesIssue(title, body, issueNumber, repo) {
  const text = `${title}\n${body}`;
  const escapedRepo = repo.split('/').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\/');
  // A bare #N must not be the tail of another repository's qualified reference or URL fragment.
  const target = `(?<![\\w./#-])(?:${escapedRepo}#${issueNumber}\\b|#${issueNumber}\\b|https?:\\/\\/(?:www\\.)?github\\.com\\/${escapedRepo}\\/issues\\/${issueNumber}\\b|https?:\\/\\/api\\.github\\.com\\/repos\\/${escapedRepo}\\/issues\\/${issueNumber}\\b)`;
  if (!new RegExp(target, 'i').test(text)) return false;
  const references = new RegExp(target, 'gi');
  let match;
  while ((match = references.exec(text))) {
    const lineStart = text.lastIndexOf('\n', match.index - 1) + 1;
    const beforeOnLine = text.slice(lineStart, match.index).split(/[.;]\s+/).at(-1);
    const lineEnd = text.indexOf('\n', match.index);
    const afterOnLine = text.slice(match.index + match[0].length, lineEnd === -1 ? text.length : lineEnd);
    const explicitReferenceMarker = /\(\s*(?:refs?|references)\s*:?\s*$/i.test(beforeOnLine);
    const negatedReferenceMarker = /\b(?:not|never|unrelated(?:\s+to)?)\s*(?:(?:address|resolve|fix|relate|related|close|deliver|implement|reference|referencing|refer|referring|apply|cover|touch|see)\b[^();.\n]*)?\(\s*(?:refs?|references)\s*:?\s*$/i.test(beforeOnLine);
    const negatedBefore = /\bunrelated\s+to\b|\b(?:is|are|was|were)\s+unrelated\s*$|\b(?:does\s+not|doesn't|do\s+not|did(?:n't| not)|won(?:'t| not)|would(?:n't| not)|is(?:n't| not)|are(?:n't| not)|was(?:n't| not)|were(?:n't| not)|not)\b/i.test(beforeOnLine);
    if (negatedReferenceMarker || (negatedBefore && !explicitReferenceMarker)
      || /^\s*(?:(?:but|and)\s+)?(?:(?:is|was|does|do|did|will|would)\s+)?(?:not|isn't|wasn't|doesn't|don't|didn't|won't|wouldn't)\s+(?:address|resolve|fix|relate|close|deliver|implement|reference|apply|cover|touch)\b/i.test(afterOnLine)) return false;
  }
  return true;
}

export function resolveRepo(flags, deps) {
  if (flags.repo) return { ok: true, repo: flags.repo };
  const args = ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'];
  const r = deps.gh(args);
  if (!processSucceeded(r)) return { ok: false, args, result: r };
  return { ok: true, repo: r.stdout.trim() };
}

// Resolves --repo (or `gh repo view`) and reports a GH_FAILURE on the caller's behalf.
// Returns the repo string, or null after already printing the failure.
export function repoOrFail(flags, deps) {
  const r = resolveRepo(flags, deps);
  if (r.ok) return r.repo;
  reportGhFailure(deps, r.args, r.result);
  return null;
}

export function findRepoRoot(deps) {
  let dir = deps.cwd();
  const { root } = parsePath(dir);
  for (;;) {
    if (deps.fs.existsSync(join(dir, '.git'))) return dir;
    if (dir === root) return deps.cwd();
    dir = dirname(dir);
  }
}

export function githubRepoFromRemote(value) {
  const text = String(value || '').trim();
  const match = text.match(/github\.com[/:]([^/\s:]+\/[^/\s]+?)(?:\.git)?$/i);
  return match ? match[1].toLowerCase() : null;
}

export function localGitHubRepo(deps) {
  const result = deps.git(['config', '--get', 'remote.origin.url']);
  if (!processSucceeded(result)) return null;
  return githubRepoFromRemote(result.stdout);
}

export function explicitRepoBinding(flags, repo, deps, diagnosticStream = deps.stdout) {
  if (!flags.repo) return { ok: true, localRepo: null };
  const localRepo = localGitHubRepo(deps);
  if (localRepo && localRepo !== repo.toLowerCase()) {
    print(diagnosticStream, msg(
      'explicit --repo does not match the current checkout',
      `local policy belongs to ${localRepo}, not ${repo}`,
      'run the helper from the target checkout or remove --repo'
    ));
    return { ok: false, localRepo };
  }
  return { ok: true, localRepo };
}

export function loadSettingsForRepo(flags, repo, deps, diagnosticStream = deps.stdout) {
  const binding = explicitRepoBinding(flags, repo, deps, diagnosticStream);
  if (!binding.ok) return { ...DEFAULT_SETTINGS, invalid: true };
  // An explicit --repo can also run outside a checkout. Its settings cannot come from there.
  if (flags.repo && !binding.localRepo) return { ...DEFAULT_SETTINGS, invalid: false };
  return loadRepoSettings(deps, findRepoRoot(deps), diagnosticStream);
}

export function loadRepoSettings(deps, repoRoot, diagnosticStream = deps.stdout) {
  const settingsPath = join(repoRoot, '.github', 'track-work.json');
  if (!deps.fs.existsSync(settingsPath)) return { ...DEFAULT_SETTINGS, invalid: false };
  try {
    const parsed = JSON.parse(deps.fs.readFileSync(settingsPath, 'utf8'));
    if (!isRecord(parsed)) {
      print(diagnosticStream, msg('track-work settings are incomplete', 'the settings root must be a JSON object', 'replace the array or scalar with an object containing the supported settings'));
      return { ...DEFAULT_SETTINGS, invalid: true };
    }
    const hasPrefixes = hasOwn(parsed, 'automationTitlePrefixes');
    const automationTitlePrefixes = hasPrefixes && Array.isArray(parsed.automationTitlePrefixes)
      ? parsed.automationTitlePrefixes
      : DEFAULT_SETTINGS.automationTitlePrefixes;
    const invalidPrefixes = (hasPrefixes && !Array.isArray(parsed.automationTitlePrefixes))
      || automationTitlePrefixes.some((prefix) => typeof prefix !== 'string' || !prefix.length);
    const openIssueBudget = hasOwn(parsed, 'openIssueBudget') ? parsed.openIssueBudget : DEFAULT_SETTINGS.openIssueBudget;
    const staleClaimDays = hasOwn(parsed, 'staleClaimDays') ? parsed.staleClaimDays : DEFAULT_SETTINGS.staleClaimDays;
    const openIssueBudgetCounts = hasOwn(parsed, 'openIssueBudgetCounts') ? parsed.openIssueBudgetCounts : DEFAULT_SETTINGS.openIssueBudgetCounts;
    const hasDomainLabels = hasOwn(parsed, 'domainLabels');
    const domainLabels = hasDomainLabels && Array.isArray(parsed.domainLabels)
      ? parsed.domainLabels
      : DEFAULT_SETTINGS.domainLabels;
    const invalidDomainLabels = (hasDomainLabels && !Array.isArray(parsed.domainLabels))
      || domainLabels.some((label) => typeof label !== 'string' || !/^domain:\S+$/.test(label));
    const isValidLeaseRule = (policy) => isRecord(policy)
      && Number.isInteger(policy.ttlMinutes) && policy.ttlMinutes >= 1 && policy.ttlMinutes <= 1440
      && (policy.escalateMinutes === undefined || (Number.isInteger(policy.escalateMinutes)
        && policy.escalateMinutes >= 1 && policy.escalateMinutes < policy.ttlMinutes));
    const claimLeasePolicy = hasOwn(parsed, 'claimLeasePolicy') ? parsed.claimLeasePolicy : null;
    const validLeasePolicy = claimLeasePolicy === null || (isRecord(claimLeasePolicy)
      && (claimLeasePolicy.labels !== undefined || claimLeasePolicy.default !== undefined)
      && (claimLeasePolicy.labels === undefined || (isRecord(claimLeasePolicy.labels)
        && Object.values(claimLeasePolicy.labels).every(isValidLeaseRule)))
      && (claimLeasePolicy.default === undefined || isValidLeaseRule(claimLeasePolicy.default)));
    const invalidCounts = openIssueBudgetCounts !== null && (!Array.isArray(openIssueBudgetCounts)
      || !openIssueBudgetCounts.length || openIssueBudgetCounts.some((lane) => !BUDGET_LANES.includes(lane)));
    const invalidBudget = !Number.isInteger(openIssueBudget) || openIssueBudget < 0;
    const invalidStaleDays = typeof staleClaimDays !== 'number'
      || !Number.isFinite(staleClaimDays) || staleClaimDays < 0;
    if (invalidPrefixes || invalidBudget || invalidStaleDays || invalidCounts || invalidDomainLabels || !validLeasePolicy) {
      print(diagnosticStream, msg(
        'track-work settings are incomplete',
        'automationTitlePrefixes must contain non-empty strings, openIssueBudget must be a non-negative integer, staleClaimDays must be a non-negative finite number, domainLabels must be domain:<name> strings, and openIssueBudgetCounts must be a non-empty list of lanes (now, waiting, decisions, alerts); refusing a potentially false-clean backlog',
        'repair the numeric settings, domainLabels, and title prefixes'
      ));
      return { ...DEFAULT_SETTINGS, invalid: true };
    }
    return {
      openIssueBudget,
      automationTitlePrefixes,
      staleClaimDays,
      openIssueBudgetCounts,
      claimLeasePolicy,
      domainLabels,
      invalid: false,
    };
  } catch {
    print(diagnosticStream, msg(
      `.github/track-work.json is not valid JSON`,
      'repo settings could not be read, so the command refuses to proceed',
      'fix the JSON or remove the file, then retry'
    ));
    return { ...DEFAULT_SETTINGS, invalid: true };
  }
}

export function findLegacyTrackers(deps, repoRoot) {
  return LEGACY_TRACKER_PATHS.filter((p) => deps.fs.existsSync(join(repoRoot, p)));
}

export function printLegacyLine(deps, repoRoot) {
  const found = findLegacyTrackers(deps, repoRoot);
  print(deps.stdout, found.length ? `Legacy trackers present: ${found.join(', ')} — migrate or retire.` : 'Legacy trackers present: none.');
}
