// issue-lint.mjs — template resolution, front matter, body linting, duplicate/search-word matching, and parent epic ancestry.

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  hasCanonicalIssueIdentity,
  isDuplicateSearch,
  isIssueDetail,
  isRecord,
  processSucceeded,
  readIssueFor,
  readObject,
} from './github-response.mjs';
import { parseWaitRecord } from './eligibility-core.mjs';
import {
  TOUCH_SURFACE_OPS,
  expectsAcceptanceCriteria,
  findProseDependencies,
  isEmptyOrPlaceholder,
  isUnspecifiedVerifyField,
  isUnspecifiedVerifyTrigger,
  parseAcceptanceCriteria,
  parseSections,
  parseTouchSurface,
} from './issue-content.mjs';
import { searchWordsQuery } from './issue-search.mjs';
import { safeGh } from './issue-gh.mjs';
import { KINDS, msg, parseIssueNumber, parseJson, print } from './issue-shared.mjs';

export const SKILL_TEMPLATES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'templates');

export function splitFrontMatter(text) {
  if (!text.startsWith('---')) return null;
  const lines = text.split('\n');
  if (lines[0].trim() !== '---') return null;
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
  if (end === -1) return null;
  return {
    headerLines: lines.slice(1, end),
    body: lines.slice(end + 1).join('\n').replace(/^(?:\r?\n)+/, ''),
  };
}

export function stripFrontMatter(text) {
  return splitFrontMatter(text)?.body ?? text;
}

// Parses the leading `---`-delimited YAML-ish front matter into a plain object. Only understands
// simple `key: value` lines and `key: [...]` JSON arrays — everything else is kept as a raw string
// (or skipped). Unknown keys are tolerated on purpose: a repo's own template may carry extra fields.
export function parseFrontMatter(text) {
  const split = splitFrontMatter(text);
  if (!split) return {};
  const result = {};
  for (const line of split.headerLines) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*):\s*(.*?)\r?$/);
    if (!m) continue;
    let val = m[2].trim();
    if (/^\[.*\]$/.test(val)) {
      const parsed = parseJson(val, null);
      if (parsed !== null) val = parsed;
    } else if (/^".*"$/.test(val)) {
      val = val.slice(1, -1);
    }
    result[m[1]] = val;
  }
  return result;
}

export function resolveTemplatePath(kind, repoRoot, deps) {
  const file = KINDS[kind].template;
  const repoTemplate = join(repoRoot, '.github', 'ISSUE_TEMPLATE', file);
  if (deps.fs.existsSync(repoTemplate)) return repoTemplate;
  return join(SKILL_TEMPLATES_DIR, file);
}

// Reads the `required:` front-matter array off whichever template file `new`/`link` would actually
// use (the repo's own copy once one exists, else the skill's). No hard-coded fallback list: once a
// template drops its `required:` field, that section stops being lint-required — the repo owns it.
export function requiredHeadingsFor(kind, repoRoot, deps) {
  const templatePath = resolveTemplatePath(kind, repoRoot, deps);
  const raw = deps.fs.readFileSync(templatePath, 'utf8');
  const fm = parseFrontMatter(raw);
  return Array.isArray(fm.required) ? fm.required : [];
}

export function lintBody(kind, required, bodyText, flags) {
  const gaps = [];
  const sections = parseSections(bodyText);

  for (const heading of required) {
    const content = sections[heading];
    if (content === undefined) {
      gaps.push({
        what: `the '${heading}' section is missing`,
        fix: `add a '## ${heading}' heading with real content`,
        example: `## ${heading}\n<fill this in>`,
      });
      continue;
    }
    if (isEmptyOrPlaceholder(content)) {
      gaps.push({
        what: `'${heading}' still has the template placeholder (or is empty)`,
        fix: `replace the <...> placeholder under '## ${heading}' with real content`,
        example: `## ${heading}\nActual details go here, not the <angle-bracket> hint.`,
      });
    }
  }

  // Same parser and rule as `close --done`, so a body it will refuse is named here, while the issue is still
  // being filed. Advisory: the issue is filed anyway.
  const closeRefuses = 'close --done will refuse it';
  const kindDef = KINDS[kind];
  const { numbers: acNumbers, malformed: acMalformed } = parseAcceptanceCriteria(bodyText);
  // A missing or placeholder section already has its own gap above when the template requires it.
  const placeholderGapShown = required.includes('Acceptance criteria') && isEmptyOrPlaceholder(sections['Acceptance criteria']);
  for (const line of acMalformed) {
    const duplicate = /^duplicate AC\d+$/.test(line);
    gaps.push({
      what: duplicate
        ? `${line} in the acceptance criteria: ${closeRefuses}`
        : /AC\d+/.test(line)
          ? `an acceptance-criteria line is not in the form \`- [ ] AC<n>: <text>\`: "${line}" — ${closeRefuses}`
          : `an acceptance-criteria line is not numbered: "${line}" — ${closeRefuses}`,
      fix: duplicate ? 'give each criterion its own number' : 'use the form `- [ ] AC<n>: <text>`',
      example: '- [ ] AC1: the fix stops the crash on reload',
    });
  }
  if (!placeholderGapShown && !acNumbers.size && !acMalformed.length
    && expectsAcceptanceCriteria(kindDef.titlePrefix, kindDef.labels, sections)) {
    gaps.push({
      what: `no numbered acceptance criteria: ${closeRefuses} (it reads only \`- [ ] ACn:\` checkboxes that start the 'Acceptance criteria' section)`,
      fix: "under '## Acceptance criteria', start with one `- [ ] AC<n>: <text>` line per criterion, before any prose",
      example: '## Acceptance criteria\n- [ ] AC1: the fix stops the crash on reload\n- [ ] AC2: a regression test fails before the fix and passes after',
    });
  }

  if (required.includes('Acceptance criteria') && sections['Acceptance criteria'] !== undefined) {
    const acCount = acNumbers.size + acMalformed.filter((line) => !/^duplicate AC\d+$/.test(line)).length;
    if (acCount > 4) {
      gaps.push({
        what: `${acCount} acceptance criteria (> 4) — split into smaller child issues or file as type:epic (advisory; does not block filing)`,
        fix: 'keep 1-4 criteria per issue for single-turn focus',
        example: '- [ ] AC1 to AC4 only; move extra criteria to child tasks',
      });
    }
  }

  // A bug fix is only proven if something would catch it coming back; agents rewriting the template's
  // criteria tend to drop that one, so name it when no criterion covers it.
  if (kind === 'bug' && sections['Acceptance criteria'] !== undefined
      && !/regression|fails? before|not feasible/i.test(sections['Acceptance criteria'])) {
    gaps.push({
      what: 'no acceptance criterion says how a return of this bug would be caught',
      fix: 'add a regression criterion, or say why one is not feasible',
      example: '- [ ] AC2: A regression test fails before the fix and passes after',
    });
  }

  if (required.includes('Verification') && sections['Verification'] !== undefined) {
    const v = sections['Verification'].trim();
    if (v.length < 15 || /^(test it|check it)\.?$/i.test(v)) {
      gaps.push({
        what: "'Verification' is too vague to act on",
        fix: 'name the exact command, URL or check that proves it',
        example: 'run `npm test -- odds.spec.js` and confirm it passes',
      });
    }
  }

  if (flags && flags.priority === 'P0' && required.includes('Impact')) {
    if (isEmptyOrPlaceholder(sections['Impact'])) {
      gaps.push({
        what: "priority:P0 was requested but 'Impact' is empty",
        fix: 'describe who is affected right now, or drop --priority P0',
        example: 'Every checkout on the odds page shows "coming soon" since 14:00 UTC.',
      });
    }
  }

  // Missing and template-filled triggers already get the required-heading advisory.
  if (kind === 'verify' && !isEmptyOrPlaceholder(sections['Check when'])
    && isUnspecifiedVerifyTrigger(sections['Check when'])) {
    gaps.push({
      what: "'Check when' has no concrete trigger",
      fix: 'name a date or an event the checker can recognise',
      example: '## Check when\nThe first production deploy after #42 merges.',
    });
  }
  if (kind === 'verify' && isUnspecifiedVerifyField(sections['Who checks'])) {
    gaps.push({
      what: "'Who checks' names nobody",
      fix: 'name who performs the check (a person, a session role or the owner) so `sweep` can show it once the date has passed',
      example: '## Who checks\nthe orchestrator session on duty',
    });
  }

  if (['task', 'bug', 'change'].includes(kind)) {
    if (!required.includes('Touch surface') && sections['Touch surface'] === undefined) {
      gaps.push({
        what: "the 'Touch surface' section is missing (advisory)",
        fix: "add a '## Touch surface' section with file paths and ops, or '- None — <reason>'",
        example: "## Touch surface\n- `scripts/example.mjs` (`modify`) — what changes",
      });
    } else if (sections['Touch surface'] !== undefined && !isEmptyOrPlaceholder(sections['Touch surface'])) {
      const ts = parseTouchSurface(bodyText);
      if (ts.malformed.length) {
        gaps.push({
          what: `'Touch surface' has malformed line(s): ${ts.malformed.join('; ')} (allowed ops: ${[...TOUCH_SURFACE_OPS].filter((op) => op !== 'none').join(', ')}, or '- None — <reason>')`,
          fix: 'use `- \`path/to/file\` (\`op\`) — description` or `- None — <reason>`',
          example: '- `scripts/example.mjs` (`modify`) — brief description',
        });
      } else if (!ts.entries.length) {
        gaps.push({
          what: "'Touch surface' has no file entries or 'None — <reason>'",
          fix: 'list at least one `- \`path\` (\`op\`) — description` entry or `- None — <reason>`',
          example: '- `scripts/example.mjs` (`modify`) — brief description',
        });
      }
    }
  }

  const waitDep = parseWaitRecord(bodyText)?.dependency ?? null;
  const blockedByNums = new Set(
    String(flags?.['blocked-by'] || '')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isSafeInteger(n) && n > 0)
  );
  if (waitDep) blockedByNums.add(waitDep);
  const parentNum = parseIssueNumber(flags?.parent);
  for (const dep of findProseDependencies(bodyText)) {
    const linked = dep.kind === 'blocked-by' ? blockedByNums.has(dep.number) : parentNum === dep.number;
    if (linked) continue;
    gaps.push({
      what: `prose dependency (${dep.phrase} #${dep.number}) is not linked via --${dep.kind}`,
      fix: `pass --${dep.kind} ${dep.number} on \`new\` (or run \`issue.mjs link <N> --${dep.kind} ${dep.number}\`)`,
      example: `--${dep.kind} ${dep.number}`,
    });
  }

  return gaps;
}

export function formatGapsReport(file, gaps) {
  if (gaps.length === 0) return '';
  const lines = [msg(
    `${gaps.length} gap${gaps.length === 1 ? '' : 's'} found in ${file}`,
    'advisory — the issue will still be filed',
    'see each item below'
  )];
  gaps.forEach((g, i) => {
    lines.push(`  ${i + 1}. ${g.what}`);
    lines.push(`     Fix: ${g.fix}`);
    if (g.example) lines.push(`     Example: ${g.example}`);
  });
  return lines.join('\n');
}

// Advice only: whatever this search does, filing continues with the same exit code, and nothing it finds is
// written into the issue (the `Possible duplicates:` line that `report` reads stays the title search's).
// The one search that waits on GitHub for advice only: it gets a time limit so it can never hold a filing back.
const SEARCH_WORDS_TIMEOUT_MS = 15000;

export function printSearchWordMatches(deps, repo, terms, alreadyListed) {
  const args = ['api', '-X', 'GET', 'search/issues', '-f', `q=${searchWordsQuery(repo, terms)}`, '-f', 'per_page=10'];
  let raw;
  try { raw = deps.gh(args, { timeoutMs: SEARCH_WORDS_TIMEOUT_MS }); } catch { raw = null; }
  if (!processSucceeded(raw)) {
    const timedOut = raw?.error?.code === 'ETIMEDOUT';
    print(deps.stdout, msg(timedOut ? `the Search words search did not return within ${SEARCH_WORDS_TIMEOUT_MS / 1000} seconds` : 'the Search words search failed',
      'it only advises, so filing continues without it',
      'run `gh issue list --state all --search "<search words>"` manually if related issues matter here'));
    return;
  }
  const parsed = readObject(raw, 'search words search', (value) => isRecord(value)
    && Array.isArray(value.items) && value.items.every((item) => isDuplicateSearch(item)
      && hasCanonicalIssueIdentity(item, repo, item.number)));
  if (!parsed.ok) {
    print(deps.stdout, msg('the Search words search returned incomplete data', parsed.reason, 'filing continues; search by hand if related issues matter here'));
    return;
  }
  const listed = new Set(alreadyListed.map((d) => d.number));
  const matches = parsed.value.items.filter((item) => !listed.has(item.number));
  if (matches.length) {
    print(deps.stdout, 'Related issues for your Search words (open and closed, advice only; open one whose title does not settle it, the answer may sit in its comments):');
    for (const item of matches) print(deps.stdout, `  #${item.number} [${item.state}] ${item.title}`);
  }
  // GitHub marks a partial answer with incomplete_results: true; a missing flag is not trusted as complete either.
  if (parsed.value.incomplete_results !== false) {
    print(deps.stdout, msg('the Search words search was incomplete', 'GitHub did not finish it, so more related issues may exist',
      'filing continues; search by hand if related issues matter here'));
  }
}

export function hasSubstantiveOutcome(body) {
  const sections = parseSections(body);
  const outcome = sections['Outcome'];
  if (outcome === undefined) return { ok: false, reason: "the 'Outcome' section is missing" };
  if (isEmptyOrPlaceholder(outcome)) return { ok: false, reason: "'Outcome' is empty or still has a template placeholder" };
  if (/^(?:[-*+]\s+)?[*_`]*(?:TBD|TODO|N\/A|none|later|unassigned|unknown|pending)[.!]?[*_`]*[.!]?$/i.test(outcome.trim())) {
    return { ok: false, reason: "'Outcome' is not substantive" };
  }
  return { ok: true };
}

export function readNativeParentFromIssue(issue, repo, deps) {
  for (const field of ['parent', 'parent_issue']) {
    const val = issue?.[field];
    if (val !== undefined && val !== null) {
      if (!isRecord(val) || !Number.isSafeInteger(val.number) || val.number < 1 || !hasCanonicalIssueIdentity(val, repo, val.number)) {
        return { status: 'wrong', reason: `issue #${issue.number} has malformed ${field} metadata` };
      }
      return { status: 'parent', number: val.number };
    }
  }
  if (issue?.parent_issue_url !== undefined && issue?.parent_issue_url !== null) {
    if (typeof issue.parent_issue_url !== 'string') {
      return { status: 'wrong', reason: `issue #${issue.number} has malformed parent_issue_url` };
    }
    const match = issue.parent_issue_url.match(/\/issues\/(\d+)$/);
    const number = match ? Number(match[1]) : null;
    if (!number || !hasCanonicalIssueIdentity({ number, html_url: issue.parent_issue_url }, repo, number)) {
      return { status: 'wrong', reason: `issue #${issue.number} has malformed parent_issue_url` };
    }
    return { status: 'parent', number };
  }
  const parentRes = safeGh(deps, ['api', `repos/${repo}/issues/${issue.number}/parent`]);
  if (!processSucceeded(parentRes)) {
    if (/(404|could not resolve to an issue|not found)/i.test(parentRes?.stderr || '')) {
      return { status: 'none' };
    }
    return { status: 'unknown', reason: `parent lookup for #${issue.number} could not be read` };
  }
  const raw = (parentRes.stdout || '').trim();
  if (!raw || raw === 'null') return { status: 'none' };
  const parsed = readObject(parentRes, `parent of #${issue.number}`, isIssueDetail);
  if (!parsed.ok || !Number.isSafeInteger(parsed.value.number) || parsed.value.number < 1
      || !hasCanonicalIssueIdentity(parsed.value, repo, parsed.value.number)) {
    return { status: 'wrong', reason: `parent lookup for #${issue.number} returned malformed parent metadata` };
  }
  return { status: 'parent', number: parsed.value.number, preloadedResult: parentRes };
}

export function inspectParentEpicAncestry(repo, parentNumber, deps, { childNumber = null, preloadedParentResult = null } = {}) {
  const chain = [];
  if (childNumber !== null && parentNumber === childNumber) {
    return { status: 'wrong', reason: `issue #${childNumber} cannot be its own parent`, epicNumber: null, chain };
  }
  const visited = new Set();
  let current = parentNumber;
  let nextPreloaded = preloadedParentResult;
  const MAX_ANCESTRY_DEPTH = 20;

  while (current !== null) {
    if (visited.has(current)) {
      return { status: 'wrong', reason: `parent ancestry contains a cycle at #${current}`, epicNumber: null, chain };
    }
    if (chain.length >= MAX_ANCESTRY_DEPTH) {
      return { status: 'wrong', reason: `parent ancestry exceeds ${MAX_ANCESTRY_DEPTH} levels (possible cycle)`, epicNumber: null, chain };
    }
    visited.add(current);

    const res = nextPreloaded !== null ? nextPreloaded : safeGh(deps, ['api', `repos/${repo}/issues/${current}`]);
    nextPreloaded = null;
    if (!processSucceeded(res)) {
      return { status: 'unknown', reason: `could not read parent #${current}`, epicNumber: null, chain };
    }
    const parsed = readIssueFor(repo, current, res, `parent #${current}`);
    if (!parsed.ok) {
      return { status: 'wrong', reason: `parent #${current} metadata is malformed (${parsed.reason})`, epicNumber: null, chain };
    }
    const issue = parsed.value;
    chain.push(current);

    const labelNames = Array.isArray(issue.labels)
      ? issue.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean)
      : [];
    if (labelNames.includes('type:epic')) {
      return { status: 'epic', epicNumber: current, epicIssue: issue, chain };
    }

    const next = readNativeParentFromIssue(issue, repo, deps);
    if (next.status === 'none') {
      return { status: 'standalone', epicNumber: null, chain };
    }
    if (next.status === 'wrong' || next.status === 'unknown') {
      return { status: next.status, reason: next.reason, epicNumber: null, chain };
    }
    if (childNumber !== null && next.number === childNumber) {
      return { status: 'wrong', reason: `parent ancestry for #${parentNumber} loops back to #${childNumber}`, epicNumber: null, chain };
    }
    current = next.number;
    nextPreloaded = next.preloadedResult || null;
  }
  return { status: 'standalone', epicNumber: null, chain };
}

export function reportParentOutcomeAdvisory(deps, { repo, parentNumber, kind = null, bodyText = null, childNumber = null, ancestry }) {
  if (ancestry.status === 'wrong') {
    print(deps.stdout, `Advisory (wrong parent ancestry): ${ancestry.reason}; continuing without blocking, but repair the parent hierarchy.`);
    return;
  }
  if (ancestry.status === 'unknown') {
    print(deps.stdout, `Advisory (unknown parent ancestry): ${ancestry.reason}; cannot confirm whether #${parentNumber} is under a native epic.`);
    return;
  }
  if (ancestry.status !== 'epic') return;

  let isOutcomeChange = kind === 'change';
  let targetBody = bodyText;
  if (childNumber !== null && (kind === null || targetBody === null)) {
    const childRes = safeGh(deps, ['api', `repos/${repo}/issues/${childNumber}`]);
    if (!processSucceeded(childRes)) {
      print(deps.stdout, `Advisory (unknown child shape): could not read #${childNumber} to verify ## Outcome under native epic #${ancestry.epicNumber}.`);
      return;
    }
    const parsedChild = readIssueFor(repo, childNumber, childRes, `issue #${childNumber}`);
    if (!parsedChild.ok) {
      print(deps.stdout, `Advisory (wrong child shape): issue #${childNumber} metadata is malformed (${parsedChild.reason}).`);
      return;
    }
    const childLabels = Array.isArray(parsedChild.value.labels)
      ? parsedChild.value.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean)
      : [];
    isOutcomeChange = childLabels.includes('type:change');
    targetBody = parsedChild.value.body || '';
  }

  if (!isOutcomeChange) return;
  const outcomeCheck = hasSubstantiveOutcome(targetBody || '');
  if (!outcomeCheck.ok) {
    print(deps.stdout, `Advisory (missing substantive ## Outcome): ${outcomeCheck.reason}; type:change outcomes under native epic #${ancestry.epicNumber} should declare an explicit ## Outcome section.`);
  }
}
