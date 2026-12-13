// issue-shared.mjs — shared constants, output helpers, and small utilities for issue.mjs.

import { join } from 'node:path';
import { hasOwn } from './github-response.mjs';

export const EXIT_CODES = {
  OK: 0,
  GH_FAILURE: 1,
  USAGE_ERROR: 2,
  DRAFT_WRITTEN: 3,
  CLAIM_LOST: 4,
  INTERNAL_ERROR: 5,
  INCOMPLETE: 6,
  MUTATION_AUDIT_INCOMPLETE: 7,
  MUTATION_RECONCILE_REQUIRED: 8,
};

export const LABELS = [
  { name: 'type:bug', color: 'd73a4a', description: 'Something is broken or wrong' },
  { name: 'type:change', color: 'a2eeef', description: 'A new capability, improvement, removal or refactor' },
  { name: 'type:task', color: '7057ff', description: 'One unit of work an agent can pick up cold' },
  { name: 'type:epic', color: '5319e7', description: 'A multi-issue initiative with a measurable outcome' },
  { name: 'priority:P0', color: 'b60205', description: 'Live impact right now — drop other work' },
  { name: 'priority:P1', color: 'd93f0b', description: 'Important, but not on fire' },
  { name: 'needs:owner', color: 'fbca04', description: 'Blocked on a decision only the owner can make' },
];

export const KINDS = {
  bug: { template: 'bug.md', labels: ['type:bug'], titlePrefix: '' },
  change: { template: 'change.md', labels: ['type:change'], titlePrefix: '' },
  task: { template: 'task.md', labels: ['type:task'], titlePrefix: '' },
  verify: { template: 'verify.md', labels: ['type:task'], titlePrefix: 'Verify: ' },
  decide: { template: 'decide.md', labels: ['type:task', 'needs:owner'], titlePrefix: 'Decide: ' },
  investigate: { template: 'investigate.md', labels: ['type:task'], titlePrefix: 'Investigate: ' },
  epic: { template: 'epic.md', labels: ['type:epic'], titlePrefix: '' },
};

export const LOG_EVENTS = new Set(['finding', 'handoff', 'verified', 'blocked']);

export const LEGACY_TRACKER_PATHS = [
  '.tasks', 'tasks', 'TASKS.md', '.pm', join('.claude', 'tasks-system'), join('.claude', 'TASKS.md'),
];

export const DEFAULT_SETTINGS = {
  openIssueBudget: 100,
  automationTitlePrefixes: [],
  staleClaimDays: 3,
  openIssueBudgetCounts: null,
  claimLeasePolicy: null,
  domainLabels: [],
};

export const DAY = 86400000;

// C0/C1 controls (includes CR, LF, NEL, DEL) plus the Unicode line and paragraph separators.
export const CLAIM_IDENTITY_FORBIDDEN = /\p{Cc}|\p{Zl}|\p{Zp}/u;

export { hasOwn };

export function print(stream, text) {
  stream.write(text + '\n');
}

export function msg(what, why, fix) {
  const clean = (s) => String(s).replace(/\.+$/, '');
  return `issue.mjs: ${clean(what)}. ${clean(why)}. Fix: ${clean(fix)}.`;
}

export function printUsage(deps, what, why, fix) {
  print(deps.stderr, msg(what, why, fix));
}

export function shQuote(arg) {
  const s = String(arg);
  if (/^[A-Za-z0-9_\-.,:/@=]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function shJoin(args) {
  return args.map(shQuote).join(' ');
}

export function printDryRun(deps, commandArrays) {
  print(deps.stdout, 'issue.mjs: --dry-run, no GitHub writes. These commands would run:');
  for (const args of commandArrays) print(deps.stdout, `  gh ${shJoin(args)}`);
}

export function parseJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function hasExactSubmissionMarker(body, key) {
  const marker = `<!-- track-work submission-key: ${key} -->`;
  return String(body || '').split(/\r?\n/).some((line) => line.trim() === marker);
}

export function parseIssueNumber(raw) {
  if (raw === undefined || !/^\d+$/.test(raw)) return null;
  return parseInt(raw, 10);
}

export function isNumeric(raw) {
  return /^\d+$/.test(String(raw));
}

export function isNumericList(raw) {
  const parts = String(raw).split(',').map((s) => s.trim());
  return parts.length > 0 && parts.every((p) => /^\d+$/.test(p));
}

export function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function localDateString(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function reconstructFlags(flags, skip) {
  const parts = [];
  for (const [k, v] of Object.entries(flags)) {
    if (skip.has(k)) continue;
    if (v === true) parts.push(`--${k}`);
    else parts.push(`--${k}`, String(v));
  }
  return parts;
}

export function readTextFlag(value, deps, label = 'text') {
  if (value === '-') {
    return deps.readStdin ? deps.readStdin() : (deps.fs.readFileSync ? deps.fs.readFileSync(0, 'utf8') : '');
  }
  try {
    return deps.fs.readFileSync(value, 'utf8');
  } catch {
    printUsage(deps, `--text-file '${value}' could not be read`, `the ${label} text has to come from somewhere`,
      'check the path and try again');
    return null;
  }
}

export function resolveTextInput(textVal, fileVal, deps, label = 'text') {
  if (fileVal !== undefined) return readTextFlag(fileVal, deps, label);
  if (textVal === '-') return readTextFlag('-', deps, label);
  if (typeof textVal === 'string' && textVal.startsWith('@') && textVal.length > 1) {
    try {
      return deps.fs.readFileSync(textVal.slice(1), 'utf8');
    } catch {
      return textVal;
    }
  }
  return textVal;
}

export function handoffHint(word) {
  if (word === 'stopped') return "say exactly what you stopped doing";
  if (word === 'next') return 'say what to do next';
  return 'say what uncommitted work, if any, is sitting in the tree';
}

export function verifyHint(n, ac) {
  return `run "issue.mjs log ${n} verified 'AC${ac} ✔ scenario/result/context <url>'" first, or close with --deferred-to <issue>`;
}

export function repairHintForClosedFinding(repo, finding) {
  const missing = finding.missing || [];
  const criteria = missing
    .filter((item) => /^\d+$/.test(String(item)))
    .map((item) => `AC${item}`);
  const hasSuccessGap = missing.some((item) => /success criteria/i.test(item));
  const steps = [`reopen #${finding.number}`];
  if (criteria.length) {
    for (const criterion of criteria) {
      steps.push(`run "issue.mjs log ${finding.number} verified '${criterion} ✔ scenario/result/context <url>' --repo ${repo}"`);
    }
  }
  if (hasSuccessGap) {
    steps.push(`close it with --success "positive observation and durable URL" or defer it with --deferred-to <Verify issue>`);
  } else if (criteria.length) {
    steps.push('close it again with the completed evidence');
  } else {
    steps.push(`repair ${missing.join(', ')} and close it again`);
  }
  return steps.join('; ') + '.';
}

export function parseReportSince(raw) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const parsed = new Date(`${raw}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === raw
    ? parsed.toISOString()
    : null;
}
