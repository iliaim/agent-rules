// issue-claims.mjs — execution claims, leases, eligibility, and delivery ownership.

import { createHash, randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import {
  hasCanonicalIssueIdentity,
  isTimelineEvent,
  processSucceeded,
  readIssueFor,
  readPaginated,
} from './github-response.mjs';
import { canonicalTimelineUrl } from './closure-evidence.mjs';
import {
  corroboratesClaimTimeline,
  currentClaimComments as filterCurrentClaimComments,
  latestReopenEpoch,
  needsReopenWitness,
  reopenWitnessArgs,
} from './issue-history.mjs';
import { evaluateIssueEligibility, parseWaitRecord } from './eligibility-core.mjs';
import {
  CLAIM_FIELD_NAMES,
  FIRST_HOLDS_CLAIM_LINE,
  RELEASE_ONLY_CLAIM_LINE,
  activeClaimStatus,
  claimCustodyMetadata,
  evaluateClaimAvailability,
  isOwnClaim,
  leaseProjection,
  routineClaimMetadata,
  validClaimModel,
  validClaimOwner,
  wakeClaimLease,
} from './lease.mjs';
import {
  CLAIM_IDENTITY_FORBIDDEN,
  EXIT_CODES,
  msg,
  parseIssueNumber,
  print,
  printDryRun,
  printUsage,
  shJoin,
  shQuote,
} from './issue-shared.mjs';
import {
  execGh,
  execMutation,
  fetchIssue,
  loadSettingsForRepo,
  readIssueComments,
  repoOrFail,
  reportGhFailure,
} from './issue-gh.mjs';

export function latestReopenTime(issue, deps, request = deps.gh, repo = null) {
  const timelineUrl = canonicalTimelineUrl(issue, repo);
  if (!timelineUrl) {
    print(deps.stderr, msg('issue timeline identity is invalid', 'reopen history cannot be checked safely', 'repair the GitHub issue identity and retry'));
    return { ok: false };
  }
  // No --slurp: gh 2.46 merges paginated arrays itself; readPaginated handles both shapes.
  const args = ['api', timelineUrl, '--paginate'];
  let result;
  try { result = request(args); } catch { result = null; }
  if (!processSucceeded(result)) {
    reportGhFailure(deps, args, result);
    return { ok: false };
  }
  const parsed = readPaginated(result, 'issue timeline', isTimelineEvent);
  if (!parsed.ok) {
    print(deps.stderr, msg('issue timeline returned incomplete data', parsed.reason, 'repair the GitHub response and retry'));
    return { ok: false };
  }
  return { ok: true, ...latestReopenEpoch(parsed.value), events: parsed.value };
}

export function resolveCurrentClaimComments(issue, comments, deps, repo, request = deps.gh) {
  const current = filterCurrentClaimComments(issue, comments);
  if (current.ok || current.reason !== 'timeline-required') return current;
  const reopen = latestReopenTime(issue, deps, request, repo);
  if (!reopen.ok) return { ok: false };
  if (needsReopenWitness(reopen.events) || needsReopenWitness(comments)) {
    let witness;
    try { witness = request(reopenWitnessArgs(repo, issue.number)); } catch { witness = null; }
    if (!corroboratesClaimTimeline(issue, repo, comments, reopen.events, witness)) {
      reportUnconfirmedReopen(deps);
      return { ok: false };
    }
  }
  return filterCurrentClaimComments(issue, comments, reopen.events);
}

function reportUnconfirmedReopen(deps) {
  print(deps.stderr, msg('current open period could not be corroborated',
    'GitHub reopen or same-second claim evidence was unavailable or disagreed',
    'compare the REST issue timeline with the GraphQL reopen history before retrying'));
}

export async function currentClaimCommentsAsync(issue, comments, deps, repo, countCall = () => {}, { noReopenConfirmed = false } = {}) {
  const current = filterCurrentClaimComments(issue, comments);
  if (current.ok || current.reason !== 'timeline-required') {
    return current.ok ? current : { ...current, code: 'identity-mismatch' };
  }

  const timelineUrl = canonicalTimelineUrl(issue, repo);
  if (!timelineUrl) {
    print(deps.stderr, msg('issue timeline identity is invalid', 'reopen history cannot be checked safely', 'repair the GitHub issue identity and retry'));
    return { ok: false, code: 'identity-mismatch' };
  }
  if (noReopenConfirmed) {
    const resolved = filterCurrentClaimComments(issue, comments, []);
    return resolved.ok ? resolved : { ...resolved, code: 'invalid-comment-response' };
  }
  const args = ['api', `${timelineUrl}?per_page=100`, '--paginate'];
  countCall('timeline');
  let result;
  try { result = await deps.ghAsync(args); } catch { result = null; }
  if (!processSucceeded(result)) {
    reportGhFailure(deps, args, result);
    return { ok: false, code: 'request-failed' };
  }
  const parsed = readPaginated(result, 'issue timeline', isTimelineEvent);
  if (!parsed.ok) {
    print(deps.stderr, msg('issue timeline returned incomplete data', parsed.reason, 'repair the GitHub response and retry'));
    return { ok: false, code: 'invalid-comment-response' };
  }
  if (needsReopenWitness(parsed.value) || needsReopenWitness(comments)) {
    countCall('witness');
    let witness;
    try { witness = await deps.ghAsync(reopenWitnessArgs(repo, issue.number)); } catch { witness = null; }
    if (!corroboratesClaimTimeline(issue, repo, comments, parsed.value, witness)) {
      reportUnconfirmedReopen(deps);
      return { ok: false, code: 'invalid-comment-response' };
    }
  }
  const resolved = filterCurrentClaimComments(issue, comments, parsed.value);
  return resolved.ok ? resolved : { ...resolved, code: 'invalid-comment-response' };
}

export async function activeClaimForIssueAsync(issue, comments, deps, repo, countCall, options) {
  const current = await currentClaimCommentsAsync(issue, comments, deps, repo, countCall, options);
  return current.ok ? { ok: true, active: activeClaimStatus(current.comments) } : current;
}

// --- Claim identity (shared by `claim`, `log`, `eligible` and `report`) ---

export function computeIdentity(flags, deps) {
  // A supplied label is used exactly as given, so later log/handoff/eligible calls with the same
  // --as match from any checkout.
  if (flags.as) return flags.as;
  const branchResult = deps.git(['rev-parse', '--abbrev-ref', 'HEAD']);
  const topResult = deps.git(['rev-parse', '--show-toplevel']);
  if (branchResult.status !== 0 || topResult.status !== 0) {
    return `no branch · ${basename(deps.cwd())}`;
  }
  const branch = branchResult.stdout.trim() || 'no branch';
  const top = topResult.stdout.trim();
  const checkoutKey = createHash('sha256').update(top).digest('hex').slice(0, 8);
  return `${branch} · ${basename(top)} · checkout-${checkoutKey}`;
}

export function cmdLease(args, flags, deps) {
  const number = parseIssueNumber(args[0]);
  if (number === null || !flags.json) {
    printUsage(deps, number === null ? `'${args[0] ?? ''}' is not a valid issue number` : 'lease requires --json',
      'lease reads the active claim and does not mutate issue state', 'run `issue.mjs lease <number> --json [--metadata]`');
    return EXIT_CODES.USAGE_ERROR;
  }
  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;
  const issueRead = loadClaimIssue(deps, repo, number);
  if (!issueRead.ok) {
    print(deps.stderr, msg(`issue state for #${number} could not be confirmed`, issueRead.reason, 'repair issue access and re-run this read-only lookup'));
    return EXIT_CODES.INCOMPLETE;
  }
  if (issueRead.issue.state === 'closed') {
    print(deps.stdout, JSON.stringify(flags.metadata
      ? { number, state: 'closed', claimStatus: 'closed', active: null }
      : { number, active: null }));
    return EXIT_CODES.OK;
  }
  const comments = readIssueComments(deps, repo, number, `claim comments for #${number}`, { reportParse: false });
  if (!comments.ok) {
    print(deps.stderr, msg(
      comments.kind === 'gh' ? `claim state for #${number} could not be read` : `claim state for #${number} could not be confirmed`,
      comments.kind === 'gh' ? 'the paginated comment history is incomplete' : comments.reason,
      comments.kind === 'gh' ? 'repair issue access and re-run this read-only lookup' : 'repair the comments response and re-run this read-only lookup'
    ));
    return EXIT_CODES.INCOMPLETE;
  }
  const current = resolveCurrentClaimComments(issueRead.issue, comments.comments, deps, repo);
  if (!current.ok) return EXIT_CODES.INCOMPLETE;
  const lease = activeClaimStatus(current.comments);
  const active = lease?.token ? lease : null;
  if (flags.metadata) {
    print(deps.stdout, JSON.stringify({
      number,
      state: 'open',
      claimStatus: active ? 'active' : 'inactive',
      active: routineClaimMetadata(active, deps.now()),
    }));
    return EXIT_CODES.OK;
  }
  print(deps.stdout, JSON.stringify({ number, active: active ? {
    identity: active.identity,
    token: active.token,
    lastActivityAt: Number.isFinite(active.lastActivityAt) ? new Date(active.lastActivityAt).toISOString() : null,
    owner: active.owner,
    ownerStatus: active.ownerStatus,
    ...(Object.keys(active.fields || {}).length ? { fields: active.fields } : {}),
    lease: leaseProjection(active, deps.now()),
    ...claimCustodyMetadata(active, deps.now()),
  } : null }));
  return EXIT_CODES.OK;
}

export function loadClaimIssue(deps, repo, issueNumber) {
  const issueArgs = ['api', `repos/${repo}/issues/${issueNumber}`];
  let issueResult;
  try { issueResult = deps.gh(issueArgs); } catch { return { ok: false, reason: 'issue metadata could not be read' }; }
  if (!processSucceeded(issueResult)) return { ok: false, reason: 'issue metadata could not be read' };
  let issue;
  try { issue = JSON.parse(issueResult.stdout); } catch { return { ok: false, reason: 'issue metadata was malformed' }; }
  if (!issue || issue.number !== issueNumber || !hasCanonicalIssueIdentity(issue, repo, issueNumber)
      || !['open', 'closed'].includes(issue.state)) {
    return { ok: false, reason: 'issue metadata was incomplete' };
  }
  return { ok: true, issue };
}

export function loadClaimEligibility(deps, repo, issueNumber) {
  const loaded = loadClaimIssue(deps, repo, issueNumber);
  if (!loaded.ok) return loaded;
  const { issue } = loaded;
  if (typeof issue.body !== 'string' || !Array.isArray(issue.labels)
      || issue.labels.some((label) => (typeof label === 'string' && !label)
        || (typeof label !== 'string' && (typeof label?.name !== 'string' || !label.name)))) {
    return { ok: false, reason: 'issue metadata was incomplete' };
  }
  return { ...loadEligibilityFromIssue(deps, repo, issue), issue };
}

export function readNativeBlockers(deps, repo, issueNumber) {
  const dependencyArgs = ['api', `repos/${repo}/issues/${issueNumber}/dependencies/blocked_by`, '--paginate'];
  let dependencyResult;
  try { dependencyResult = execGh(deps, dependencyArgs); } catch { return { ok: false, reason: 'native dependency list is unknown' }; }
  if (!dependencyResult) return { ok: false, reason: 'native dependency list is unknown' };
  return readPaginated(dependencyResult, 'native dependency list', (item) => Number.isSafeInteger(item?.number) && item.number > 0);
}

export function nextStateDependencyAdvice(state, n, repo, deps, issue) {
  const match = state?.match(/^waiting #([1-9]\d*)$/);
  if (!match) return null;
  const dependency = Number(match[1]);
  const loaded = issue ? { ok: true, issue } : loadClaimIssue(deps, repo, n);
  if (loaded.ok && parseWaitRecord(loaded.issue.body)?.dependency === dependency) return null;
  const native = readNativeBlockers(deps, repo, n);
  if (native.ok && native.value.some(item => hasCanonicalIssueIdentity(item, repo, dependency))) return null;
  return `Note: no verified dependency on #${dependency} backs this next state. Check the native dependency and use \`link ${n} --blocked-by ${dependency}\` if it is missing.`;
}

// Reads the native blocked-by list and dependency states for an issue already in hand.
export function loadEligibilityFromIssue(deps, repo, issue) {
  const parsedDependencies = readNativeBlockers(deps, repo, issue.number);
  if (!parsedDependencies.ok) return parsedDependencies;
  const blockedBy = parsedDependencies.value;
  const dependencies = [];
  const dependencyNumbers = new Set(blockedBy.map((dependency) => dependency.number));
  const waitDependency = parseWaitRecord(issue.body)?.dependency;
  if (waitDependency) dependencyNumbers.add(waitDependency);
  for (const dependencyNumber of dependencyNumbers) {
    const depArgs = ['api', `repos/${repo}/issues/${dependencyNumber}`];
    let result;
    try { result = deps.gh(depArgs); } catch { return { ok: false, reason: `dependency #${dependencyNumber} status is unknown` }; }
    if (!processSucceeded(result)) return { ok: false, reason: `dependency #${dependencyNumber} status is unknown` };
    try {
      const record = JSON.parse(result.stdout);
      if (record.number !== dependencyNumber || !['open', 'closed'].includes(record.state)) {
        return { ok: false, reason: `dependency #${dependencyNumber} status is incomplete` };
      }
      dependencies.push({ number: record.number, state: record.state });
    } catch {
      return { ok: false, reason: `dependency #${dependencyNumber} status was malformed` };
    }
  }
  return { ok: true, issue, dependencies, decision: evaluateIssueEligibility({ issue, dependencies, now: deps.now() }) };
}

export function readClaimOwnerFile(flags, deps) {
  if (flags['owner-file'] === undefined) return { ok: true, owner: null };
  try {
    const supplied = JSON.parse(deps.fs.readFileSync(flags['owner-file'], 'utf8'));
    if (!validClaimOwner(supplied)) throw new Error('invalid owner schema');
    return { ok: true, owner: { version: 1, ...supplied } };
  } catch {
    printUsage(deps, '--owner-file is not a valid owner record',
      'owner metadata requires provider, nativeId, host and absolute cwd, with optional projectId, model and version: 1',
      'supply a readable JSON file with those non-empty string fields and optional version: 1');
    return { ok: false };
  }
}

export function cmdEligible(args, flags, deps) {
  const number = parseIssueNumber(args[0]);
  if (number === null) {
    printUsage(deps, `'${args[0] ?? ''}' is not a valid issue number`, 'eligible needs a specific issue', 'run `issue.mjs eligible <number> --json`');
    return EXIT_CODES.USAGE_ERROR;
  }
  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;
  const settings = loadSettingsForRepo(flags, repo, deps);
  if (settings.invalid) {
    const result = { number, eligible: false, issueEligible: null, claimable: null, claimStatus: 'settings-unknown', reasons: ['unknown-settings'], reviewDue: false };
    print(deps.stdout, flags.json ? JSON.stringify(result) : `#${number} admission unknown: settings validation failed`);
    return EXIT_CODES.INCOMPLETE;
  }
  const loaded = loadClaimEligibility(deps, repo, number);
  if (!loaded.ok) {
    const result = { number, eligible: false, issueEligible: false, claimable: null, claimStatus: 'issue-state-unknown', reasons: ['unknown-metadata'], detail: loaded.reason, reviewDue: false };
    print(deps.stdout, flags.json ? JSON.stringify(result) : `#${number} admission unknown: ${loaded.reason}`);
    return EXIT_CODES.INCOMPLETE;
  }
  const base = loaded.decision;
  let availability;
  const identity = computeIdentity(flags, deps);
  const ownerRead = readClaimOwnerFile(flags, deps);
  if (!ownerRead.ok) return EXIT_CODES.USAGE_ERROR;
  if (loaded.issue.state === 'closed') {
    availability = { claimable: false, status: 'issue-not-open' };
  } else {
    const comments = readIssueComments(deps, repo, number, 'claim comments', { reportParse: false });
    if (!comments.ok) availability = { claimable: null, status: 'claim-comments-unknown' };
    else {
      const current = resolveCurrentClaimComments(loaded.issue, comments.comments, deps, repo);
      availability = current.ok
        ? evaluateClaimAvailability({ identity, owner: ownerRead.owner, comments: current.comments })
        : { claimable: null, status: 'issue-timeline-unknown' };
    }
  }
  const eligible = base.eligible && availability.claimable === true;
  const result = { number, ...base, issueEligible: base.eligible, claimable: availability.claimable, claimStatus: availability.status, eligible };
  const message = !base.eligible
    ? `#${number} not eligible: ${base.reasons.join(', ')}`
    : availability.claimable === true
      ? `#${number} eligible for an execution claim (${availability.status})`
      : availability.claimable === null
        ? `#${number} admission unknown: ${availability.status}`
        : `#${number} not claimable: ${availability.status}`;
  print(deps.stdout, flags.json ? JSON.stringify(result) : message);
  if (availability.claimable === null) return EXIT_CODES.INCOMPLETE;
  return eligible ? EXIT_CODES.OK : EXIT_CODES.CLAIM_LOST;
}

const DELIVERY_OWNER_BLOCK = /<!-- track-work:delivery-owner\s+([\s\S]*?)\s*-->/i;

export function parseDeliveryOwner(body = '') {
  const match = String(body).match(DELIVERY_OWNER_BLOCK);
  if (!match) return null;
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const field = line.match(/^\s*([a-z][a-z-]*):\s*(.*?)\s*$/i);
    if (field) fields[field[1].toLowerCase()] = field[2];
  }
  if (!fields.owner || !fields.next || !fields.acknowledged) return { invalid: true };
  return { owner: fields.owner, next: fields.next, acknowledged: fields.acknowledged };
}

export function cmdOwner(args, flags, deps) {
  const number = parseIssueNumber(args[0]);
  if (number === null) {
    printUsage(deps, `'${args[0] ?? ''}' is not a valid issue number`, 'owner needs a specific issue', 'run `issue.mjs owner <N> --owner NAME --next ACTION --acknowledged RECEIPT`');
    return EXIT_CODES.USAGE_ERROR;
  }
  const fields = [flags.owner, flags.next, flags.acknowledged];
  if (fields.some((value) => typeof value !== 'string' || !value.trim() || /[\r\n]|<!--|-->/.test(value))) {
    printUsage(deps, 'delivery owner, next action and acknowledgement are required single-line values', 'delivery ownership is durable issue state, separate from an execution claim', 'provide --owner, --next and --acknowledged with the recipient acceptance reference');
    return EXIT_CODES.USAGE_ERROR;
  }
  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;
  const readArgs = ['api', `repos/${repo}/issues/${number}`];
  const initial = fetchIssue(deps, repo, number, `issue #${number}`);
  if (!initial.ok) {
    print(deps.stderr, initial.kind === 'gh'
      ? msg(`issue #${number} could not be read`, 'delivery ownership update needs the current canonical body', 'repair issue access and retry')
      : msg(`issue #${number} is unavailable for an owner update`, initial.reason, 'read the current open issue and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  if (initial.issue.state !== 'open') {
    print(deps.stderr, msg(`issue #${number} is unavailable for an owner update`, 'closed issues retain their final record', 'read the current open issue and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  const ownerBlock = `<!-- track-work:delivery-owner\nowner: ${flags.owner.trim()}\nnext: ${flags.next.trim()}\nacknowledged: ${flags.acknowledged.trim()}\n-->`;
  const parseOwnerState = (source) => {
    if ([...source.matchAll(/<!-- track-work:delivery-owner\s+[\s\S]*?-->/gi)].length > 1) return { error: 'multiple' };
    const parsedOwner = parseDeliveryOwner(source);
    return parsedOwner?.invalid ? { error: 'invalid' } : { owner: parsedOwner };
  };
  let body = initial.issue.body || '';
  let ownerState = parseOwnerState(body);
  if (ownerState.error) {
    print(deps.stderr, ownerState.error === 'multiple'
      ? msg(`delivery ownership on #${number} has multiple owner blocks`, 'the current owner cannot be determined safely', 'retain one canonical owner block and retry')
      : msg(`delivery ownership on #${number} is malformed`, 'the existing owner record cannot be safely replaced', 'repair its owner/next/acknowledged fields and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  const composeBody = (source, owner) => owner ? source.replace(DELIVERY_OWNER_BLOCK, ownerBlock) : `${source.trimEnd()}${source.trim() ? '\n\n' : ''}${ownerBlock}\n`;
  const bodyPath = join(deps.tmpdir(), `track-work-owner-${number}-${randomUUID()}.md`);
  deps.fs.writeFileSync(bodyPath, composeBody(body, ownerState.owner), { mode: 0o600 });
  const editArgs = ['issue', 'edit', String(number), '--repo', repo, '--body-file', bodyPath];
  if (flags['dry-run']) {
    printDryRun(deps, [editArgs]);
    print(deps.stdout, `Owner body prepared: ${bodyPath}`);
    return EXIT_CODES.OK;
  }
  // Re-read immediately before writing so a concurrent body edit is preserved.
  const latest = fetchIssue(deps, repo, number, `issue #${number}`);
  if (!latest.ok || latest.issue.state !== 'open') {
    try { deps.fs.unlinkSync(bodyPath); } catch { /* best effort cleanup */ }
    print(deps.stderr, !latest.ok && latest.kind === 'gh'
      ? msg(`issue #${number} changed or became unreadable before owner update`, 'the current canonical body is required to preserve concurrent work', 're-read the issue and retry')
      : msg(`issue #${number} is unavailable immediately before owner update`, latest.ok ? 'the issue is no longer open' : latest.reason, 're-read the issue and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  body = latest.issue.body || '';
  ownerState = parseOwnerState(body);
  if (ownerState.error) {
    try { deps.fs.unlinkSync(bodyPath); } catch { /* best effort cleanup */ }
    print(deps.stderr, ownerState.error === 'multiple'
      ? msg(`delivery ownership on #${number} changed to multiple owner blocks`, 'the owner cannot be determined safely', 'retain one canonical owner block and retry')
      : msg(`delivery ownership on #${number} became malformed before write`, 'the current owner cannot be safely replaced', 'repair the owner block and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  deps.fs.writeFileSync(bodyPath, composeBody(body, ownerState.owner), { mode: 0o600 });
  const edited = execMutation(deps, editArgs);
  try { deps.fs.unlinkSync(bodyPath); } catch { /* best effort cleanup */ }
  if (!edited.ok) return edited.code;
  let verifyResult;
  try { verifyResult = deps.gh(readArgs); } catch { verifyResult = null; }
  if (!processSucceeded(verifyResult)) {
    print(deps.stdout, `Delivery owner update on #${number} may have applied; do not retry before re-reading the issue.`);
    return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
  }
  const verifyParsed = readIssueFor(repo, number, verifyResult, `owner verification for #${number}`);
  const verifiedOwner = verifyParsed.ok ? parseDeliveryOwner(verifyParsed.value.body || '') : null;
  if (!verifyParsed.ok || verifyParsed.value.state !== 'open' || verifiedOwner?.owner !== flags.owner.trim()
    || verifiedOwner?.next !== flags.next.trim() || verifiedOwner?.acknowledged !== flags.acknowledged.trim()) {
    print(deps.stdout, `Delivery owner update on #${number} did not match its postcondition; re-read and reconcile before retrying.`);
    return EXIT_CODES.MUTATION_RECONCILE_REQUIRED;
  }
  print(deps.stdout, `Delivery owner recorded on #${number}; execution claims remain independent.`);
  return EXIT_CODES.OK;
}

// The only exit for another session's claim besides the holder's own handoff: evidence that the session recorded
// on the claim has ended, written into the same exact identity-and-token handoff a worker-exit wrapper issues.
// Age, silence, a missing branch and a failed or empty lookup are not evidence.
export function claimReleaseRoute(n, identity) {
  return `if you hold evidence that the claimant's session has ended (session gone: a provider or host record that the session named on the claim stopped, not quiet activity or a failed lookup), read the token with \`lease ${n} --json\`, then run \`${shJoin(['log', n, 'handoff', 'stopped (session gone): <session, state, source, time>; next: ...; uncommitted: ...', '--as', identity, '--claim-token', '<token>'])}\``;
}

export function repairHintForQuietClaim(repo, finding) {
  return `held until its holder hands off; ${claimReleaseRoute(finding.number, finding.identity)} (add --repo ${repo}).`;
}

// Optional informational claim fields: flag first, then TRACK_WORK_<NAME>. Returns null after a usage error.
export function readClaimFields(flags, deps) {
  const env = deps.env || process.env;
  const fields = {};
  for (const name of CLAIM_FIELD_NAMES) {
    const fromFlag = flags[name];
    const envName = `TRACK_WORK_${name.toUpperCase()}`;
    const raw = fromFlag !== undefined ? fromFlag : env[envName];
    if (raw === undefined || raw === '') continue;
    const label = fromFlag !== undefined ? `--${name}` : envName;
    if (typeof raw !== 'string' || CLAIM_IDENTITY_FORBIDDEN.test(raw) || raw.trim() === '' || raw.length > 200) {
      printUsage(deps, `${label} must be one line of at most 200 characters without control characters`,
        'claim fields are written into line-oriented comments, so a line break could forge a claim line',
        `pass a short single-line ${name} value`);
      return null;
    }
    fields[name] = raw.trim();
  }
  return fields;
}

export function cmdClaim(args, flags, deps) {
  const n = parseIssueNumber(args[0]);
  if (n === null) {
    printUsage(deps, `'${args[0] ?? ''}' is not a valid issue number`, 'claim needs a specific issue',
      'run `issue.mjs claim <number>`');
    return EXIT_CODES.USAGE_ERROR;
  }

  const ownerRead = readClaimOwnerFile(flags, deps);
  if (!ownerRead.ok) return EXIT_CODES.USAGE_ERROR;
  const owner = ownerRead.owner;
  if (flags['release-only'] && (!owner || flags['take-over'])) {
    printUsage(deps, 'release-only claims require a structured owner and cannot request takeover',
      'writer custody requires a recorded executor and exact predecessor release',
      'pass --owner-file and acquire after the incumbent releases');
    return EXIT_CODES.USAGE_ERROR;
  }
  const claimFields = readClaimFields(flags, deps);
  if (!claimFields) return EXIT_CODES.USAGE_ERROR;

  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;
  const settings = loadSettingsForRepo(flags, repo, deps);
  if (settings.invalid) return EXIT_CODES.INCOMPLETE;
  const admission = loadClaimEligibility(deps, repo, n);
  if (!admission.ok) {
    print(deps.stderr, msg(`eligibility for #${n} could not be established`, admission.reason,
      'repair/read the issue metadata and native dependencies, then retry the claim'));
    return EXIT_CODES.INCOMPLETE;
  }
  if (!admission.decision.eligible) {
    const due = admission.decision.reviewDue ? ' Its recorded review date is due; inspect the prerequisite, then update the issue body after resolution.' : '';
    print(deps.stderr, msg(`#${n} is not eligible for an execution claim`, admission.decision.reasons.join(', ') + due,
      'resolve the owner/dependency/wait condition and update the canonical issue state; read-only inspection remains available'));
    return EXIT_CODES.CLAIM_LOST;
  }
  const identity = computeIdentity(flags, deps);

  const parsedComments = readIssueComments(deps, repo, n, 'claim comments');
  if (!parsedComments.ok) return parsedComments.kind === 'gh' ? EXIT_CODES.GH_FAILURE : EXIT_CODES.INCOMPLETE;
  const current = resolveCurrentClaimComments(admission.issue, parsedComments.comments, deps, repo);
  if (!current.ok) return EXIT_CODES.INCOMPLETE;
  const leaseTtl = flags['lease-ttl'] === undefined ? null : Number(flags['lease-ttl']);
  const leaseEscalate = flags['lease-escalate'] === undefined ? null : Number(flags['lease-escalate']);
  if ((flags['lease-ttl'] !== undefined && (!/^\d+$/.test(flags['lease-ttl']) || !Number.isInteger(leaseTtl) || leaseTtl < 1 || leaseTtl > 1440))
      || (flags['lease-escalate'] !== undefined && (!/^\d+$/.test(flags['lease-escalate']) || !Number.isInteger(leaseEscalate) || leaseEscalate < 1))
      || (leaseEscalate !== null && (leaseTtl === null || leaseEscalate >= leaseTtl))) {
    printUsage(deps, 'lease minutes must be positive integers, ttl at most 1440, and escalate less than ttl',
      'a lease must have a safe finite duration', 'use --lease-ttl 30 [--lease-escalate 20]');
    return EXIT_CODES.USAGE_ERROR;
  }
  const issueLabels = (admission.issue.labels || []).map((label) => typeof label === 'string' ? label : label.name);
  let selectedLease = leaseTtl === null ? null : { ttlMinutes: leaseTtl, escalateMinutes: leaseEscalate };
  if (!selectedLease && settings.claimLeasePolicy) {
    const matching = issueLabels
      .map((label) => settings.claimLeasePolicy.labels?.[label])
      .filter(Boolean);
    if (matching.length) {
      matching.sort((a, b) => (a.ttlMinutes - b.ttlMinutes)
        || ((a.escalateMinutes ?? Infinity) - (b.escalateMinutes ?? Infinity)));
      selectedLease = { ttlMinutes: matching[0].ttlMinutes, escalateMinutes: matching[0].escalateMinutes ?? null };
    } else if (settings.claimLeasePolicy.default) {
      const def = settings.claimLeasePolicy.default;
      selectedLease = { ttlMinutes: def.ttlMinutes, escalateMinutes: def.escalateMinutes ?? null };
    }
  }
  // A wake fixer's claim stays short whichever route made it. An explicit --lease-ttl wins; otherwise the wake lease
  // applies unless the label policy already gives a shorter one, so it never lengthens a lease.
  if (leaseTtl === null && !flags['release-only']) {
    const wake = wakeClaimLease(deps.env ?? process.env);
    if (wake && (!selectedLease || wake.ttlMinutes < selectedLease.ttlMinutes)) selectedLease = wake;
  }
  const availability = evaluateClaimAvailability({ identity, owner, comments: current.comments, nowMs: deps.now() });
  const active = availability.active;
  if (flags['take-over'] && !active) {
    print(deps.stderr, msg(`there is no active claim to take over on #${n}`, 'takeover requires a stale or expired leased claim', 're-read lease state and retry only when takeover is eligible'));
    return EXIT_CODES.CLAIM_LOST;
  }

  const claimToken = randomUUID();
  let body = `Log · claimed: ${identity}\nClaim token: ${claimToken}\n${FIRST_HOLDS_CLAIM_LINE}`;
  const releaseOnly = flags['release-only'];
  if (releaseOnly) body += `\n${RELEASE_ONLY_CLAIM_LINE}`;
  if (selectedLease) {
    const field = releaseOnly ? 'activity' : 'lease';
    body += `\nClaim ${field}: ttl=${selectedLease.ttlMinutes}m${selectedLease.escalateMinutes === null ? '' : ` escalate=${selectedLease.escalateMinutes}m`}`;
  }

  if (active) {
    if (releaseOnly && (availability.status !== 'already-owned' || !active.releaseOnly)) {
      print(deps.stderr, msg(`#${n} already has an active claim`,
        'release-only custody cannot replace an active holder based on its activity deadline',
        'confirm exact incumbent release and retry with a fresh claim'));
      return EXIT_CODES.CLAIM_LOST;
    }
    if (availability.status === 'invalid-activity') {
      print(deps.stderr, msg(`the active claim on #${n} has an invalid activity timestamp`, 'ownership age cannot be established safely', 'repair the claim log using the documented legacy migration route, then retry'));
      return EXIT_CODES.INCOMPLETE;
    }
    if (availability.status === 'already-owned') {
      if (flags['take-over']) return EXIT_CODES.CLAIM_LOST;
      print(deps.stdout, `#${n} is already claimed by you — carrying on.`);
      return EXIT_CODES.OK;
    }
    if (flags['take-over'] && !['lease-stale', 'lease-expired'].includes(availability.status)) {
      print(deps.stderr, msg(`the active claim on #${n} is not eligible for takeover`, 'only a stale or expired leased claim can be taken over', 'wait until the escalation or expiry boundary and re-read lease state'));
      return EXIT_CODES.CLAIM_LOST;
    }
    if (!flags['take-over'] && availability.status === 'lease-stale') {
      print(deps.stderr, msg(`the active claim on #${n} is stale but has not expired`, 'takeover requires naming the active token', `run claim ${n} --take-over after verifying lease ${n} --json`));
      return EXIT_CODES.CLAIM_LOST;
    }
    const mayReplace = availability.status === 'lease-expired'
      || (flags['take-over'] && availability.status === 'lease-stale');
    if (mayReplace) {
      if (flags['take-over']) body += `\nClaim takeover: ${active.token}`;
    } else {
      // A label match helps find the holder. Authority still comes from evaluateClaimAvailability.
      if (claimFields.session && claimFields.session === active.fields.session) {
        const target = `--repo ${shQuote(repo)}`;
        print(deps.stderr, `The claim records the same session label. Inspect lease ${n} --json ${target}. If independent checkout evidence confirms you are the holder, hand off from the original checkout with the inspected --claim-token, then run claim ${n} ${target} here.`);
      }
      // Quiet age alone does not release an unleased claim or satisfy a leased escalation.
      print(deps.stderr, msg(
        `#${n} was already claimed by ${active.identity} at ${active.earliest.created_at} (last claim activity ${new Date(active.lastActivityAt).toISOString()})`,
        'two agents working the same issue waste effort and can conflict, and a quiet claim may belong to a session that is still working',
        `pick another issue, ask the claimant to hand off, or ${claimReleaseRoute(n, active.identity)}`
      ));
      return EXIT_CODES.CLAIM_LOST;
    }
  }

  if (owner) {
    const { model: fileModel, ...ownerTuple } = owner;
    const selectedModel = deps.env?.TRACK_WORK_CLAIM_MODEL;
    let model = fileModel;
    if (selectedModel !== undefined) model = validClaimModel(selectedModel) ? selectedModel : 'unknown';
    body += `\nClaim owner: ${JSON.stringify(ownerTuple)}`;
    if (model !== undefined) body += `\nClaim model: ${model}`;
  }
  for (const [name, value] of Object.entries(claimFields)) body += `\nClaim ${name}: ${value}`;

  const commentArgs = ['issue', 'comment', String(n), '--repo', repo, '--body', body];
  if (flags['dry-run']) {
    printDryRun(deps, [commentArgs]);
    return EXIT_CODES.OK;
  }

  const posted = execMutation(deps, commentArgs);
  if (!posted.ok) return posted.code;
  const confirmed = readIssueComments(deps, repo, n, 'claim confirmation comments', { reportParse: false });
  if (!confirmed.ok) {
    print(deps.stdout, 'Claim succeeded, but ownership confirmation is incomplete; do not retry the claim. Re-run claim after the issue is readable.');
    return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
  }
  const issueNow = loadClaimIssue(deps, repo, n);
  if (!issueNow.ok) {
    print(deps.stdout, 'Claim succeeded, but the issue state could not be confirmed; do not retry the claim. Re-read the issue before continuing.');
    return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
  }
  const winnerComments = resolveCurrentClaimComments(issueNow.issue, confirmed.comments, deps, repo);
  if (!winnerComments.ok) {
    print(deps.stdout, 'Claim succeeded, but the current reopen epoch could not be confirmed; do not retry the claim. Re-read the issue before continuing.');
    return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
  }
  const winner = activeClaimStatus(winnerComments.comments);
  const winnerActive = winner?.token ? winner : null;
  const ownClaim = winnerActive?.token === claimToken;
  if (!winnerActive) {
    print(deps.stdout, 'Claim succeeded, but the final read is not yet authoritative; do not retry the claim. Re-read the issue after GitHub consistency catches up.');
    return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
  }
  if (!isOwnClaim(winnerActive, identity, owner) || !ownClaim) {
    print(deps.stderr, msg(`claim for #${n} lost the final ownership check`, 'another claim holds the issue', 'continue only after re-reading the issue and confirming ownership'));
    return EXIT_CODES.CLAIM_LOST;
  }
  print(deps.stdout, `Claimed #${n}: ${posted.result.stdout.trim()}`);
  return EXIT_CODES.OK;
}

export function cmdRenew(args, flags, deps) {
  const n = parseIssueNumber(args[0]);
  const identity = flags.as;
  const token = flags['claim-token'];
  const note = flags.note ?? 'progress';
  if (n === null || typeof identity !== 'string' || !identity.trim() || typeof token !== 'string' || !token.trim()
      || typeof note !== 'string' || !note.trim() || /[\r\n\u0000-\u001f\u007f]/.test(identity + note)
      || /[\r\n\s]/.test(token)) {
    printUsage(deps, 'renew needs an issue, --as identity, --claim-token token and optional single-line --note',
      'renewal must name the current holder exactly', 'run `issue.mjs renew N --as "identity" --claim-token "token" [--note "progress"]`');
    return EXIT_CODES.USAGE_ERROR;
  }
  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;
  const readCurrent = () => {
    const issueRead = loadClaimIssue(deps, repo, n);
    if (!issueRead.ok || issueRead.issue.state !== 'open') return { ok: false };
    const parsed = readIssueComments(deps, repo, n, 'renew comments', { reportParse: false });
    if (!parsed.ok) return { ok: false };
    const current = resolveCurrentClaimComments(issueRead.issue, parsed.comments, deps, repo);
    return current.ok ? { ok: true, active: activeClaimStatus(current.comments) } : { ok: false };
  };
  const before = readCurrent();
  if (!before.ok) {
    print(deps.stderr, msg(`claim state for #${n} could not be confirmed`, 'renewal requires a complete current issue read', 'repair issue access and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  if (before.active?.token !== token || before.active?.identity !== identity) {
    print(deps.stderr, msg(`the active claim on #${n} does not match this identity and token`, 'only its current holder can renew', 're-read lease state and retry with the active holder values'));
    return EXIT_CODES.CLAIM_LOST;
  }
  const body = `Log · renewed: ${note}\nClaim token: ${token}\nClaim identity: ${identity}`;
  const commentArgs = ['issue', 'comment', String(n), '--repo', repo, '--body', body];
  if (flags['dry-run']) {
    printDryRun(deps, [commentArgs]);
    return EXIT_CODES.OK;
  }
  const posted = execMutation(deps, commentArgs);
  if (!posted.ok) return posted.code;
  const after = readCurrent();
  if (!after.ok) {
    print(deps.stdout, `Renewal on #${n} may have applied, but active ownership could not be confirmed; re-read before continuing.`);
    return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
  }
  if (after.active?.token !== token || after.active?.identity !== identity) {
    print(deps.stderr, msg(`renewal on #${n} did not land on the active claim`, 'a takeover or replacement won the replay order', 'stop work and re-read the active lease'));
    return EXIT_CODES.CLAIM_LOST;
  }
  print(deps.stdout, `Renewed claim on #${n}.`);
  return EXIT_CODES.OK;
}
