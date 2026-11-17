#!/usr/bin/env node
// CLI wrapper for the deterministic admission rules in eligibility-core.mjs.
// Comments and due dates never clear a wait on their own.

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Keep the previous module exports available for existing callers; lease rules live in lease.mjs.
export { DEFAULT_IDLE_LEASE_MS, evaluateLeaseAge } from './lease.mjs';

import { evaluateIssueEligibility, requiredDependencyNumbers } from './eligibility-core.mjs';
export { evaluateIssueEligibility, parseWaitRecord, requiredDependencyNumbers } from './eligibility-core.mjs';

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
