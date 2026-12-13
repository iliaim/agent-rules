#!/usr/bin/env node
// issue.mjs — zero-dependency GitHub issue CLI for the track-work skill.
//
// Usage:
//   node issue.mjs new <kind> "<title>" [--parent N] [--blocked-by N,M] [--priority P0|P1]
//                     [--body-file F] [--dry-run] [--repo O/R]
//   node issue.mjs claim <N> [--as "<identity>"] [--owner-file F] [--provider P] [--host H] [--session S] [--orchestrator O] [--dry-run] [--repo O/R]
//   node issue.mjs lease <N> --json [--repo O/R]
//   node issue.mjs claims [--json] [--within-hours N] [--repo O/R]
//   node issue.mjs ready [--limit N] [--json] [--repo O/R]
//   node issue.mjs sweep [--apply] [--json] [--repo O/R]
//   node issue.mjs eligible <N> --json [--as "<identity>"] [--owner-file F] [--repo O/R]
//   node issue.mjs owner <N> --owner NAME --next ACTION --acknowledged RECEIPT [--dry-run] [--repo O/R]
//   node issue.mjs log <N> <finding|handoff|verified|blocked> ["<text>"] [--text-file F|-] [--dry-run] [--repo O/R]
//   node issue.mjs close <N> --done "<text>" [--text-file F|-] [--success "<text>"] [--deferred-to M] [--dry-run] [--repo O/R]
//   node issue.mjs close <N> --not-planned --why "<text>" [--text-file F|-] [--dry-run] [--repo O/R]
//   node issue.mjs close <N> --duplicate-of M [--dry-run] [--repo O/R]
//   node issue.mjs answer <N> --read-as "<text>" (--said "<text>" [--from "<where>"] | --source URL) [--dry-run] [--repo O/R]
//   node issue.mjs link <N> [--parent M] [--blocked-by M,K] [--dry-run] [--repo O/R]
//   node issue.mjs report [--json] [--since YYYY-MM-DD] [--repo O/R]
//   node issue.mjs report --claims-only [--json] [--repo O/R]
//   node issue.mjs setup [--dry-run] [--repo O/R]
//   node issue.mjs help | --help
//
// Exports `run(argv, deps)` so tests inject a fake `gh`/`git`/`fs`/clock/cwd/tmpdir/scriptPath — no
// network access and no real `gh` or `git` calls happen in tests.

import * as nodeFs from 'node:fs';
import * as os from 'node:os';
import { fileURLToPath } from 'node:url';

// Compatibility exports retained for callers; tests import from the owning modules.
export { extractWaitingSummary, normalizeLogContent, readNextState } from './issue-log.mjs';
export { uncheckedTaskItems } from './issue-content.mjs';
export { activeClaimStatus, claimFieldsFromBody, claimOwnerFromBody, evaluateClaimAvailability, isOwnClaim, sameClaimOwner, validClaimOwner } from './lease.mjs';
export { resolveGhBin, runProcess, runProcessAsync } from './issue-runtime.mjs';
export { EXIT_CODES } from './issue-shared.mjs';
export { parseDeliveryOwner } from './issue-claims.mjs';
export { flowMeasures } from './issue-report.mjs';

import { resolveGhBin, runProcess, runProcessAsync } from './issue-runtime.mjs';
import { CLAIM_IDENTITY_FORBIDDEN, EXIT_CODES, KINDS, hasOwn, msg, print, printUsage } from './issue-shared.mjs';
import { cmdClaim, cmdEligible, cmdLease, cmdOwner, cmdRenew } from './issue-claims.mjs';
import { cmdLink, cmdNew, cmdSetup } from './issue-create.mjs';
import { cmdLog } from './issue-logging.mjs';
import { cmdClose } from './issue-close.mjs';
import { cmdAnswer, cmdState } from './issue-state-answer.mjs';
import { cmdClaims, cmdReady, cmdSweep } from './issue-triage.mjs';
import { cmdReport } from './issue-report.mjs';

const VALUE_FLAGS = new Set([
  '--parent', '--blocked-by', '--priority', '--domain', '--body-file', '--repo',
  '--done', '--deferred-to', '--why', '--duplicate-of', '--as', '--success', '--reconcile-key', '--claim-token', '--owner-file',
  '--provider', '--host', '--session', '--orchestrator',
  '--lease-ttl', '--lease-escalate', '--note',
  '--owner', '--next', '--acknowledged', '--state',
  '--since', '--within-hours', '--limit', '--text-file', '--blocker-key',
  '--said', '--read-as', '--from', '--source',
]);
const BOOL_FLAGS = new Set(['--dry-run', '--json', '--not-planned', '--claims-only', '--apply', '--replace', '--metadata', '--take-over', '--release-only']);

function parseArgv(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith('--')) {
      if (VALUE_FLAGS.has(tok)) {
        const val = argv[i + 1];
        if (val === undefined || val.startsWith('--') || val === '') {
          return { error: `'${tok}' needs a value` };
        }
        flags[tok.slice(2)] = val;
        i++;
      } else if (BOOL_FLAGS.has(tok)) {
        flags[tok.slice(2)] = true;
      } else {
        return { error: `unknown flag '${tok}'` };
      }
    } else {
      positional.push(tok);
    }
  }
  return { positional, flags };
}

const COMMAND_USAGE = Object.assign(Object.create(null), {
  new: 'new <kind> "<title>" [--parent N] [--blocked-by N,M] [--priority P0|P1] [--body-file F] [--reconcile-key K] [--dry-run] [--repo O/R]',
  claim: 'claim <N> [--as "<identity>"] [--owner-file F] [--provider P] [--host H] [--session S] [--orchestrator O] [--dry-run] [--repo O/R]\n      [--lease-ttl MINUTES] [--lease-escalate MINUTES] [--take-over | --release-only] (takeover names the active stale lease token; release-only needs --owner-file and its times are advisory)',
  renew: 'renew <N> --as "<identity>" --claim-token T [--note TEXT] [--dry-run] [--repo O/R] (records holder progress)\n      (the four fields are optional and informational; they default from TRACK_WORK_PROVIDER/HOST/SESSION/ORCHESTRATOR and never affect ownership)',
  lease: 'lease <N> --json [--metadata] [--repo O/R] (read-only active claim; metadata omits handoff token and owner record)',
  claims: 'claims [--json] [--within-hours N] [--repo O/R] (read-only list of every active claim: issue, identity, claimed-at, last activity, age, live/idle/stale label (labels never move a claim); 1 search + 1 comments call per issue with a claim comment; --within-hours N lists only issues updated in the last N hours)',
  ready: 'ready [--limit N] [--json] [--repo O/R] (read-only: issues you can start now, P0 then P1 then oldest; `claim` stays the gate)',
  sweep: 'sweep [--apply] [--json] [--repo O/R] (read-only, with or without --apply: never releases a claim; lists quiet claims as held with the handoff route, and parents the close gate would pass, with the command)',
  eligible: 'eligible <N> --json [--as "<identity>"] [--owner-file F] [--repo O/R] (read-only issue and lease admission snapshot)',
  owner: 'owner <N> --owner NAME --next ACTION --acknowledged RECEIPT [--dry-run] [--repo O/R] (durable delivery owner)',
  log: 'log <N> <finding|handoff|verified|blocked> ["<text>"] [--text-file F|-] [--blocker-key K] [--claim-token T] [--state ready|waiting #N|waiting until YYYY-MM-DD|owner|verify #N (handoff)] [--dry-run] [--repo O/R]',
  state: 'state <N> "<value>" [--dry-run] [--repo O/R] (records the next state of an open issue nobody holds, in the form `log --state` takes; changes nothing if the issue is claimed)',
  close: 'close <N> --done "<text>" [--text-file F|-] [--success "<text>"] [--deferred-to M] [--dry-run] [--repo O/R]\n  close <N> --not-planned --why "<text>" [--text-file F|-] [--dry-run] [--repo O/R]\n  close <N> --duplicate-of M [--dry-run] [--repo O/R]',
  answer: 'answer <N> --read-as "<what it decides>" (--said "<the owner exact words>" [--from "<where>"] | --source <owner comment URL>) [--dry-run] [--repo O/R]',
  link: 'link <N> [--parent M] [--blocked-by M,K] [--dry-run] [--repo O/R]',
  report: 'report [--json] [--since YYYY-MM-DD] [--repo O/R]\n  report --claims-only [--json] [--repo O/R] (quiet-claim audit only)',
  setup: 'setup [--dry-run] [--repo O/R]',
});

function printHelp(deps) {
  const lines = [
    'issue.mjs — zero-dependency GitHub issue CLI for the track-work skill.',
    '',
    'Commands:',
    ...Object.values(COMMAND_USAGE).map((line) => `  ${line}`),
    '  help | --help',
    '',
    `Kinds: ${Object.keys(KINDS).join(', ')}`,
    '',
    'Exit codes:',
    '  0 ok',
    '  1 GitHub failed',
    '  2 usage error',
    '  3 draft written — fill it in and re-run',
    '  4 claimed by someone else',
    '  5 internal error',
    '  6 incomplete proof or coverage',
    '  7 mutation succeeded but ownership confirmation was incomplete — do not retry; re-read the issue',
    '  8 mutation outcome ambiguous or partially applied — do not retry; reconcile the issue first',
  ];
  for (const l of lines) print(deps.stdout, l);
}

const COMMANDS = {
  new: cmdNew,
  claim: cmdClaim,
  renew: cmdRenew,
  lease: cmdLease,
  claims: cmdClaims,
  ready: cmdReady,
  sweep: cmdSweep,
  eligible: cmdEligible,
  owner: cmdOwner,
  log: cmdLog,
  state: cmdState,
  close: cmdClose,
  answer: cmdAnswer,
  link: cmdLink,
  report: cmdReport,
  setup: cmdSetup,
};

export async function run(argv, deps) {
  if (argv.includes('--claims-only') && argv[0] !== 'report') {
    printUsage(deps, '--claims-only is only valid with report', 'quiet-claim review is a report-only audit mode',
      'use report --claims-only');
    return EXIT_CODES.USAGE_ERROR;
  }
  if (argv[0] === 'help' || argv.includes('--help')) {
    printHelp(deps);
    return EXIT_CODES.OK;
  }
  const parsed = parseArgv(argv);
  if (parsed.error) {
    const cmdUsage = hasOwn(COMMAND_USAGE, argv[0]) ? COMMAND_USAGE[argv[0]].split('\n')[0] : '';
    const fix = cmdUsage ? `check the flag spelling and its value; use: issue.mjs ${cmdUsage}` : 'check the flag spelling and its value';
    printUsage(deps, parsed.error, 'the command line could not be understood', fix);
    return EXIT_CODES.USAGE_ERROR;
  }
  const { positional, flags } = parsed;
  if (typeof flags.as === 'string' && CLAIM_IDENTITY_FORBIDDEN.test(flags.as)) {
    printUsage(deps, '--as contains a control character or line separator',
      'the claim identity is written into line-oriented comments and compared exactly, so a line break could forge a claim line',
      'pass a single-line label without control characters');
    return EXIT_CODES.USAGE_ERROR;
  }
  const command = positional[0];
  const handler = COMMANDS[command];
  if (!handler) {
    printUsage(deps, `'${command ?? ''}' is not a known command`, 'issue.mjs only understands a fixed set of commands',
      `use one of: ${Object.keys(COMMANDS).join(', ')}`);
    return EXIT_CODES.USAGE_ERROR;
  }
  try {
    return await handler(positional.slice(1), flags, deps);
  } catch (e) {
    print(deps.stderr, msg('an internal error occurred', String((e && e.message) || e),
      'report this with the command you ran'));
    return EXIT_CODES.INTERNAL_ERROR;
  }
}

function isMainModule(moduleUrl, invokedPath) {
  if (!invokedPath) return false;
  const evalMode = process.execArgv.some((arg) => (
    arg === '-e' || arg === '--eval' || arg.startsWith('--eval=')
    || arg === '-p' || arg === '--print' || arg.startsWith('--print=')
  ));
  if (evalMode) return false;
  try {
    return nodeFs.realpathSync(fileURLToPath(moduleUrl)) === nodeFs.realpathSync(invokedPath);
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const ghBin = resolveGhBin();
  const realDeps = {
    env: process.env,
    gh: (args, opts) => runProcess(ghBin, args, opts),
    ghAsync: (args) => runProcessAsync(ghBin, args),
    git: (args, opts) => runProcess('git', args, opts),
    fs: nodeFs,
    now: () => new Date(),
    cwd: () => process.cwd(),
    stdout: process.stdout,
    stderr: process.stderr,
    tmpdir: () => os.tmpdir(),
    scriptPath: () => {
      try { return nodeFs.realpathSync(process.argv[1]); } catch { return process.argv[1] || 'issue.mjs'; }
    },
  };
  run(process.argv.slice(2), realDeps).then((code) => {
    process.exitCode = code;
  });
}
