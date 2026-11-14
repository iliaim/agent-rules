#!/usr/bin/env node
// Shared, deterministic admission rule for issue selection and execution claims.
// Input is a GitHub issue, its complete native blocked-by list, and the current
// metadata for every dependency. Comments and due dates never clear a wait.

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const WAIT_BLOCK = /<!-- track-work:wait\s+([\s\S]*?)\s*-->/gi;
const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_IDLE_LEASE_MS = 6 * 60 * 60 * 1000;

// Pure elapsed-time classification for read-only quiet labels (claims, ready, report, sweep). It never moves a claim.
export function evaluateLeaseAge({ lastActivityAt, nowMs, staleDays, idleMs = DEFAULT_IDLE_LEASE_MS } = {}) {
  const lastMs = lastActivityAt instanceof Date ? lastActivityAt.getTime() : Number(lastActivityAt);
  const currentMs = nowMs instanceof Date ? nowMs.getTime() : Number(nowMs);
  if (!Number.isFinite(lastMs) || !Number.isFinite(currentMs)
      || typeof staleDays !== 'number' || !Number.isFinite(staleDays) || staleDays < 0
      || typeof idleMs !== 'number' || !Number.isFinite(idleMs) || idleMs < 0) {
    return { valid: false, elapsedMs: null, elapsedDays: null, stale: false, idle: false };
  }
  const elapsedMs = currentMs - lastMs;
  return {
    valid: true,
    elapsedMs,
    elapsedDays: elapsedMs / DAY_MS,
    stale: elapsedMs >= staleDays * DAY_MS,
    idle: elapsedMs >= idleMs,
  };
}

function parseReviewInstant(value) {
  if (typeof value !== 'string') return null;
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const datetime = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  const match = dateOnly || datetime;
  if (!match) return null;
  const [, year, month, day] = match;
  const calendar = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (calendar.getUTCFullYear() !== Number(year) || calendar.getUTCMonth() !== Number(month) - 1 || calendar.getUTCDate() !== Number(day)) return null;
  const instant = Date.parse(dateOnly ? `${value}T00:00:00.000Z` : value);
  return Number.isFinite(instant) ? instant : null;
}

export function parseWaitRecord(body = '') {
  if (typeof body !== 'string') return { invalid: true };
  const blocks = [...body.matchAll(WAIT_BLOCK)];
  const starts = [...body.matchAll(/<!--\s*track-work:wait\b/gi)];
  if (blocks.length !== starts.length || blocks.length > 1) return { invalid: true };
  if (!blocks.length) {
    let waiting = [...body.matchAll(/^\s*Waiting:\s*(.+?)\s*$/gim)];
    const reviews = [...body.matchAll(/^\s*Review by:\s*(\S+)\s*$/gim)];
    const reviewSection = body.match(/##\s*Review by\b([\s\S]*?)(?=(?:\r?\n##\s+)|$)/i);
    if (waiting.length > 1) {
      const sectionWaiting = reviewSection ? [...reviewSection[1].matchAll(/^\s*Waiting:\s*(.+?)\s*$/gim)] : [];
      if (sectionWaiting.length === 1) {
        waiting = sectionWaiting;
      } else {
        waiting = [waiting.at(-1)];
      }
    }
    if (reviews.length > 1) return { invalid: true };
    const reviewBy = reviews[0]?.[1] || null;
    if (reviewBy && parseReviewInstant(reviewBy) === null) return { invalid: true };
    if (!waiting.length && !reviewBy) return null;
    if (!waiting.length) {
      const inDedicatedSection = Boolean(reviewSection && /^\s*Review by:\s*(\S+)\s*$/im.test(reviewSection[1]));
      return { reason: 'scheduled review', resolution: 'review date reached', reviewBy, condition: 'time', reviewOnly: !inDedicatedSection };
    }
    const reason = waiting[0][1];
    const depMatch = reason.match(/\b(?:needs|dependency):\s*#?([1-9]\d*)\b/i);
    const dependency = depMatch ? Number(depMatch[1]) : null;
    const namesTime = /\b(?:time|scheduled|cadence|soak|window|re-?check|review\s+date|wait\s+for\s+\d+|hours?|days?|minutes?)\b/i.test(reason);
    const namesOwner = /\b(?:owner|provider|coordinator|orchestrator|human|external|upstream|vendor|artifact|credential|secret|token|permission)\b/i.test(reason);
    const condition = (reviewBy && namesTime && !namesOwner && !dependency) ? 'time' : 'external';
    return { reason, resolution: reason, reviewBy, condition, dependency };
  }
  const fields = {};
  for (const line of blocks[0][1].split(/\r?\n/)) {
    const field = line.match(/^\s*([a-z][a-z-]*):\s*(.*?)\s*$/i);
    if (field) {
      const key = field[1].toLowerCase();
      if (Object.hasOwn(fields, key)) return { invalid: true };
      fields[key] = field[2];
    }
  }
  if (!fields.reason || !fields.resolution) return { invalid: true };
  if (fields['review-by'] && parseReviewInstant(fields['review-by']) === null) return { invalid: true };
  if (fields.condition && !['external', 'time'].includes(fields.condition.toLowerCase())) return { invalid: true };
  if (fields.condition?.toLowerCase() === 'time' && !fields['review-by']) return { invalid: true };
  if (fields.dependency && !/^#?[1-9]\d*$/.test(fields.dependency)) return { invalid: true };
  const dependency = fields.dependency ? Number(fields.dependency.replace(/^#/, '')) : null;
  if (dependency !== null && !Number.isSafeInteger(dependency)) return { invalid: true };
  const inferredCondition = fields.condition
    ? fields.condition.toLowerCase()
    : (fields['review-by'] && !dependency
      && /\b(?:time|scheduled|cadence|soak|window|re-?check|review\s+date)\b/i.test(`${fields.reason} ${fields.resolution}`)
      && !/\b(?:owner|provider|coordinator|orchestrator|human|external|upstream|vendor|artifact|credential|secret|token|permission)\b/i.test(`${fields.reason} ${fields.resolution}`))
      ? 'time'
      : 'external';
  return {
    reason: fields.reason,
    resolution: fields.resolution,
    reviewBy: fields['review-by'] || null,
    condition: inferredCondition,
    dependency,
  };
}

// Return the complete dependency-number set callers must resolve before they
// can make an admission decision. `null` means the issue metadata or wait
// record is malformed/incomplete and must fail closed.
export function requiredDependencyNumbers(issue) {
  if (!issue || typeof issue !== 'object' || !Array.isArray(issue.blockedBy)) return null;
  const wait = parseWaitRecord(issue.body);
  if (wait?.invalid) return null;
  const numbers = new Set();
  for (const dependency of issue.blockedBy) {
    if (!Number.isSafeInteger(dependency?.number) || dependency.number <= 0) return null;
    numbers.add(dependency.number);
  }
  if (wait?.dependency) numbers.add(wait.dependency);
  return [...numbers].sort((a, b) => a - b);
}

export function evaluateIssueEligibility({ issue, dependencies, now = new Date() } = {}) {
  const reasons = [];
  if (!issue || typeof issue !== 'object') return { eligible: false, reasons: ['invalid-issue'], reviewDue: false };
  if (!Number.isSafeInteger(issue.number) || issue.number <= 0 || !['open', 'closed'].includes(issue.state)
      || typeof issue.body !== 'string' || !Array.isArray(issue.labels)
      || issue.labels.some((label) => (typeof label === 'string' && !label)
        || (typeof label !== 'string' && (typeof label?.name !== 'string' || !label.name)))) {
    return { eligible: false, reasons: ['unknown-metadata'], reviewDue: false };
  }
  if (issue.state !== 'open') reasons.push('issue-not-open');

  const labels = issue.labels.map((label) => typeof label === 'string' ? label : label.name);
  if (labels.includes('type:epic')) reasons.push('umbrella-issue');
  const waitRecord = parseWaitRecord(issue.body);
  if (waitRecord?.invalid) reasons.push('invalid-wait-record');
  if (labels.includes('needs:owner')) reasons.push('owner-needed');

  const byNumber = new Map();
  if (!Array.isArray(dependencies)) {
    reasons.push('unknown-dependency');
  } else {
    for (const dependency of dependencies) {
      if (!dependency || !Number.isSafeInteger(dependency.number) || dependency.number <= 0 || !['open', 'closed'].includes(dependency.state)) {
        reasons.push('unknown-dependency');
        continue;
      }
      if (byNumber.has(dependency.number) && byNumber.get(dependency.number) !== dependency.state) {
        reasons.push('unknown-dependency');
      }
      byNumber.set(dependency.number, dependency.state);
      if (dependency.state === 'open') reasons.push(`dependency-open:${Number(dependency.number)}`);
    }
  }

  const dependencyWaitResolved = Boolean(waitRecord?.dependency && byNumber.get(waitRecord.dependency) === 'closed');
  const timeWaitResolved = Boolean(waitRecord?.condition === 'time' && waitRecord.reviewBy
    && (!labels.includes('waiting') || !waitRecord.reviewOnly)
    && Number.isFinite(now?.getTime?.()) && now.getTime() >= parseReviewInstant(waitRecord.reviewBy));
  const waitResolved = dependencyWaitResolved || timeWaitResolved;
  if ((labels.includes('waiting') || waitRecord) && !waitResolved) reasons.push('waiting');
  if (waitRecord?.dependency && !byNumber.has(waitRecord.dependency)) reasons.push('unknown-dependency');

  const reviewDue = Boolean(waitRecord?.reviewBy && Number.isFinite(now?.getTime?.())
    && now.getTime() >= parseReviewInstant(waitRecord.reviewBy));
  return { eligible: reasons.length === 0, reasons: [...new Set(reasons)], reviewDue };
}

async function readJsonStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

let cliInvocation = false;
try {
  cliInvocation = Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
} catch { /* imports and unavailable entry paths do not invoke the CLI */ }

if (cliInvocation) {
  try {
    const mode = process.argv[2];
    if (!['--stdin-json', '--batch-json', '--required-dependencies-json'].includes(mode)) throw new Error('usage: issue-eligibility.mjs --stdin-json | --batch-json | --required-dependencies-json');
    const input = await readJsonStdin();
    if (mode === '--required-dependencies-json') {
      if (!Array.isArray(input?.issues)) throw new Error('dependency batch input requires an issues array');
      const results = input.issues.map((entry) => ({
        number: entry?.issue?.number ?? null,
        dependencyNumbers: requiredDependencyNumbers(entry?.issue),
      }));
      process.stdout.write(`${JSON.stringify({ results })}\n`);
    } else if (mode === '--batch-json') {
      if (!Array.isArray(input?.issues)) throw new Error('batch input requires an issues array');
      const results = input.issues.map((entry) => ({
        number: entry?.issue?.number ?? null,
        ...evaluateIssueEligibility({ issue: entry?.issue, dependencies: entry?.dependencies, now: input.now ? new Date(input.now) : new Date() }),
      }));
      process.stdout.write(`${JSON.stringify({ results })}\n`);
      process.exitCode = results.some((result) => !result.eligible) ? 1 : 0;
    } else {
      const result = evaluateIssueEligibility({ ...input, now: input.now ? new Date(input.now) : new Date() });
      process.stdout.write(`${JSON.stringify(result)}\n`);
      process.exitCode = result.eligible ? 0 : 1;
    }
  } catch (error) {
    process.stderr.write(`issue-eligibility: ${error.message}\n`);
    process.exitCode = 2;
  }
}
