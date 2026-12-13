// issue-create.mjs — issue creation (`new`), linking (`link`), and repository setup (`setup`).

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  canonicalCreatedIssueUrl,
  hasCanonicalIssueIdentity,
  isDuplicateSearch,
  isRecord,
  processSucceeded,
  readIssueFor,
  readObject,
  readPaginated,
} from './github-response.mjs';
import { readNativeBlockers } from './issue-claims.mjs';
import { duplicateQuery, parseSearchWords } from './issue-search.mjs';
import {
  EXIT_CODES,
  KINDS,
  LABELS,
  hasExactSubmissionMarker,
  isNumeric,
  isNumericList,
  msg,
  parseIssueNumber,
  print,
  printDryRun,
  printUsage,
  reconstructFlags,
  shJoin,
} from './issue-shared.mjs';
import {
  execMutation,
  findRepoRoot,
  loadSettingsForRepo,
  printLegacyLine,
  repoOrFail,
  reportGhFailure,
  safeGh,
} from './issue-gh.mjs';
import {
  SKILL_TEMPLATES_DIR,
  formatGapsReport,
  inspectParentEpicAncestry,
  lintBody,
  printSearchWordMatches,
  reportParentOutcomeAdvisory,
  requiredHeadingsFor,
  resolveTemplatePath,
  stripFrontMatter,
} from './issue-lint.mjs';

export function cmdNew(args, flags, deps) {
  const [kind, title] = args;
  if (!kind || !KINDS[kind]) {
    printUsage(deps, `'${kind ?? ''}' is not a known issue kind`, 'each issue must use one of the defined templates',
      `use one of: ${Object.keys(KINDS).join(', ')}`);
    return EXIT_CODES.USAGE_ERROR;
  }
  if (!title || !title.trim()) {
    printUsage(deps, 'no title was given', 'GitHub issues need a title', `run \`issue.mjs new ${kind} "<title>"\``);
    return EXIT_CODES.USAGE_ERROR;
  }
  if (flags.priority && !['P0', 'P1'].includes(flags.priority)) {
    printUsage(deps, `--priority '${flags.priority}' is not valid`, 'only P0 and P1 are defined priorities',
      'pass --priority P0 or --priority P1');
    return EXIT_CODES.USAGE_ERROR;
  }
  if (flags['reconcile-key'] !== undefined && !/^[A-Za-z0-9-]{16,128}$/.test(flags['reconcile-key'])) {
    printUsage(deps, `--reconcile-key '${flags['reconcile-key']}' is not a valid submission key`,
      'an ambiguous create can only be reconciled with the exact key printed by the failed run',
      'copy the full Reconciliation key and pass it as --reconcile-key');
    return EXIT_CODES.USAGE_ERROR;
  }
  if (flags.parent !== undefined && !isNumeric(flags.parent)) {
    printUsage(deps, `--parent '${flags.parent}' is not a valid issue number`, 'a parent link needs a numeric issue number',
      'pass --parent <N>');
    return EXIT_CODES.USAGE_ERROR;
  }
  if (flags['blocked-by'] !== undefined && !isNumericList(flags['blocked-by'])) {
    printUsage(deps, `--blocked-by '${flags['blocked-by']}' is not a valid issue list`, 'each blocker needs a numeric issue number',
      'pass --blocked-by <N> or --blocked-by <N,M>');
    return EXIT_CODES.USAGE_ERROR;
  }

  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;
  const repoRoot = findRepoRoot(deps);
  const settings = loadSettingsForRepo(flags, repo, deps);
  if (settings.invalid) return EXIT_CODES.INCOMPLETE;
  let requestedDomain = null;
  if (flags.domain !== undefined) {
    const rawDomain = String(flags.domain || '').trim();
    const candidate = rawDomain.startsWith('domain:') ? rawDomain : `domain:${rawDomain}`;
    if (!settings.domainLabels.length) {
      printUsage(deps, '--domain cannot be used here because .github/track-work.json defines no domainLabels',
        'domain labels are repository-configured', 'configure domainLabels in .github/track-work.json or omit --domain');
      return EXIT_CODES.USAGE_ERROR;
    }
    if (!settings.domainLabels.includes(candidate)) {
      printUsage(deps, `--domain '${flags.domain}' is not a configured domainLabel`,
        `allowed domains: ${settings.domainLabels.join(', ')}`,
        `pass one of ${settings.domainLabels.map((l) => l.slice('domain:'.length)).join(', ')}`);
      return EXIT_CODES.USAGE_ERROR;
    }
    requestedDomain = candidate;
  }
  const kindDef = KINDS[kind];

  let finalTitle = title.trim();
  if (kindDef.titlePrefix) {
    const already = finalTitle.slice(0, kindDef.titlePrefix.length).toLowerCase() === kindDef.titlePrefix.toLowerCase();
    if (!already) finalTitle = kindDef.titlePrefix + finalTitle;
  }

  const submissionKey = flags['reconcile-key'] || randomUUID();
  if (flags['reconcile-key']) {
    const reconcileArgs = ['api', '-X', 'GET', 'search/issues', '-f', `q=repo:${repo} is:issue in:body "track-work submission-key: ${submissionKey}"`, '-f', 'per_page=5'];
    const reconciled = deps.gh(reconcileArgs);
    if (!processSucceeded(reconciled)) {
      reportGhFailure(deps, reconcileArgs, reconciled);
      print(deps.stdout, 'Reconciliation search failed; no new issue was filed. Repair the GitHub read and retry the reconciliation key.');
      return EXIT_CODES.INCOMPLETE;
    }
    const parsedReconciliation = readObject(reconciled, 'submission-key reconciliation', (value) => isRecord(value)
      && value.incomplete_results === false
      && Number.isInteger(value.total_count) && value.total_count === value.items?.length
      && Array.isArray(value.items) && value.items.every((item) => isDuplicateSearch(item)
        && hasCanonicalIssueIdentity(item, repo, item.number)));
    if (!parsedReconciliation.ok) {
      print(deps.stderr, msg('submission-key reconciliation returned incomplete data', parsedReconciliation.reason, 'repair the GitHub response before retrying'));
      return EXIT_CODES.INCOMPLETE;
    }
    const matching = [];
    const candidateNumbers = [...new Set(parsedReconciliation.value.items.map((candidate) => candidate.number))];
    for (const candidateNumber of candidateNumbers) {
      const existingArgs = ['api', `repos/${repo}/issues/${candidateNumber}`];
      const existingResult = deps.gh(existingArgs);
      if (!processSucceeded(existingResult)) {
        reportGhFailure(deps, existingArgs, existingResult);
        print(deps.stdout, 'Reconciliation could not verify the candidate issue; no new issue was filed. Repair the GitHub read and retry the reconciliation key.');
        return EXIT_CODES.INCOMPLETE;
      }
      const existingParsed = readIssueFor(repo, candidateNumber, existingResult, `reconciled issue #${candidateNumber}`);
      if (!existingParsed.ok || !hasExactSubmissionMarker(existingParsed.value.body, submissionKey)) {
        print(deps.stderr, msg('submission-key reconciliation found an unverified candidate', 'the exact submission marker or issue identity was not present in the canonical issue response', 'repair the GitHub response before retrying the reconciliation key'));
        return EXIT_CODES.INCOMPLETE;
      }
      matching.push(existingParsed.value);
    }
    if (matching.length > 1) {
      print(deps.stderr, msg('submission-key reconciliation is ambiguous', 'more than one canonical issue carries this exact submission marker', 'inspect the matching issues and retry with an explicit decision; no issue was treated as authoritative'));
      return EXIT_CODES.INCOMPLETE;
    }
    if (matching.length) {
      const existing = matching[0];
      print(deps.stdout, `Reconciled existing issue #${existing.number}: ${existing.title}`);
      return EXIT_CODES.OK;
    }
    print(deps.stdout, 'No issue matches this reconciliation key; no new issue was filed. Confirm the original issue was not created, then start a fresh new command without --reconcile-key.');
    return EXIT_CODES.INCOMPLETE;
  }

  const dupArgs = ['api', '-X', 'GET', 'search/issues', '-f', `q=${duplicateQuery(repo, finalTitle)}`, '-f', 'per_page=5'];
  const dupRaw = deps.gh(dupArgs);
  let duplicates = [];
  if (processSucceeded(dupRaw)) {
    const parsed = readObject(dupRaw, 'duplicate search', (value) => isRecord(value)
      && Array.isArray(value.items) && value.items.every((item) => isDuplicateSearch(item)
        && hasCanonicalIssueIdentity(item, repo, item.number)));
    if (!parsed.ok) {
      print(deps.stderr, msg('duplicate search returned incomplete data', parsed.reason, 'continuing without duplicate candidates; retry the search before filing if this matters'));
    } else {
      const data = parsed.value;
      duplicates = (data.items || []).map((it) => ({ number: it.number, state: it.state, title: it.title }));
    }
    if (duplicates.length) {
      print(deps.stdout, 'Possible duplicates found (not blocking):');
      for (const d of duplicates) print(deps.stdout, `  #${d.number} [${d.state}] ${d.title}`);
    }
  } else {
    print(deps.stdout, msg('the duplicate search failed', 'it only checks for existing issues, so filing continues without it',
      'run `gh issue list --search "<title words>"` manually if duplicates matter here'));
  }

  if (!flags['body-file']) {
    const templatePath = resolveTemplatePath(kind, repoRoot, deps);
    const stripped = stripFrontMatter(deps.fs.readFileSync(templatePath, 'utf8'));
    const draftPath = join(deps.tmpdir(), `track-work-${kind}-${randomUUID()}.md`);
    deps.fs.writeFileSync(draftPath, stripped);
    print(deps.stdout, msg('draft written, nothing filed yet', 'fill in the template before it becomes a real issue',
      `re-run with --body-file ${draftPath}`));
    print(deps.stdout, `Draft: ${draftPath}`);
    const reRunArgs = [deps.scriptPath(), 'new', kind, finalTitle, ...reconstructFlags(flags, new Set(['body-file'])), '--body-file', draftPath];
    print(deps.stdout, `Re-run: node ${shJoin(reRunArgs)}`);
    return EXIT_CODES.DRAFT_WRITTEN;
  }

  let bodyText;
  try {
    // A body started from a copied template keeps its front matter; it is config, not issue text.
    bodyText = stripFrontMatter(deps.fs.readFileSync(flags['body-file'], 'utf8'));
  } catch {
    printUsage(deps, `--body-file '${flags['body-file']}' could not be read`, 'the issue body has to come from somewhere',
      'check the path and try again');
    return EXIT_CODES.USAGE_ERROR;
  }

  const required = requiredHeadingsFor(kind, repoRoot, deps);
  const gaps = lintBody(kind, required, bodyText, flags);
  const gapsReport = formatGapsReport(flags['body-file'], gaps);
  if (gapsReport) print(deps.stdout, gapsReport);

  const searchTerms = parseSearchWords(bodyText);
  if (searchTerms.length) printSearchWordMatches(deps, repo, searchTerms, duplicates);

  let finalBody = bodyText;
  if (duplicates.length) {
    finalBody = finalBody.replace(/\s*$/, '') + `\n\nPossible duplicates: ${duplicates.map((d) => '#' + d.number).join(' ')}\n`;
  }
  finalBody = finalBody.replace(/\s*$/, '') + `\n\n<!-- track-work submission-key: ${submissionKey} -->\n`;
  const createBodyPath = join(deps.tmpdir(), `track-work-${kind}-create-${randomUUID()}.md`);
  deps.fs.writeFileSync(createBodyPath, finalBody);

  const labels = [...kindDef.labels];
  let parentNumber = null;
  let parentLabels = null;
  let preloadedParentResult = null;
  const needsParentLabels = Boolean(flags.parent && (!flags.priority || (settings.domainLabels.length && !requestedDomain)));
  if (flags.parent) {
    parentNumber = parseIssueNumber(flags.parent);
    if (parentNumber !== null) {
      preloadedParentResult = safeGh(deps, ['api', `repos/${repo}/issues/${parentNumber}`]);
      if (needsParentLabels && processSucceeded(preloadedParentResult)) {
        const parsedParent = readIssueFor(repo, parentNumber, preloadedParentResult, 'parent issue');
        if (parsedParent.ok && Array.isArray(parsedParent.value.labels)) {
          parentLabels = parsedParent.value.labels.map((l) => (typeof l === 'string' ? l : l.name));
        }
      }
    }
  }
  if (parentNumber !== null) {
    const ancestry = inspectParentEpicAncestry(repo, parentNumber, deps, { preloadedParentResult });
    reportParentOutcomeAdvisory(deps, { repo, parentNumber, kind, bodyText, ancestry });
  }
  if (flags.priority) {
    labels.push(`priority:${flags.priority}`);
  } else if (parentLabels) {
    const prioLabel = parentLabels.find((name) => /^priority:P[0-3]$/i.test(name));
    if (prioLabel) {
      const inherited = prioLabel.slice('priority:'.length).toUpperCase();
      labels.push(`priority:${inherited}`);
      print(deps.stdout, `Inherited priority:${inherited} from parent #${parentNumber}`);
    }
  }
  let selectedDomain = requestedDomain;
  if (!selectedDomain && parentLabels && settings.domainLabels.length) {
    const parentDomains = parentLabels.filter((name) => settings.domainLabels.includes(name)).sort();
    if (parentDomains.length) {
      selectedDomain = parentDomains[0];
      print(deps.stdout, `Inherited ${selectedDomain} from parent #${parentNumber}`);
    }
  }
  if (selectedDomain) {
    labels.push(selectedDomain);
  } else if (settings.domainLabels.length && ['task', 'bug', 'change', 'epic'].includes(kind)) {
    print(deps.stdout, msg('no domain label set',
      `this repository configures domainLabels (${settings.domainLabels.join(', ')})`,
      'pass --domain <name> or inherit from --parent <N>'));
  }

  const createArgs = ['issue', 'create', '--repo', repo, '--title', finalTitle, '--body-file', createBodyPath, '--label', labels.join(',')];
  if (flags.parent) createArgs.push('--parent', flags.parent);
  if (flags['blocked-by']) createArgs.push('--blocked-by', flags['blocked-by']);

  if (flags['dry-run']) {
    printDryRun(deps, [createArgs]);
    print(deps.stdout, `Body file kept: ${createBodyPath}`);
    return EXIT_CODES.OK;
  }

  const created = execMutation(deps, createArgs);
  const reconcileNote = `Reconciliation key: ${submissionKey} (retry only with --reconcile-key ${submissionKey}; it will search before creating)`;
  if (!created.ok) {
    print(deps.stdout, reconcileNote);
    return created.code;
  }
  const createdIssue = canonicalCreatedIssueUrl(created.result.stdout, repo);
  if (!createdIssue) {
    print(deps.stdout, 'The mutation outcome is ambiguous; do not retry until the issue is re-read and reconciled.');
    print(deps.stdout, reconcileNote);
    return EXIT_CODES.MUTATION_RECONCILE_REQUIRED;
  }
  try { deps.fs.unlinkSync(createBodyPath); } catch { /* best effort cleanup */ }
  print(deps.stdout, createdIssue.url);
  return EXIT_CODES.OK;
}

export function cmdLink(args, flags, deps) {
  const n = parseIssueNumber(args[0]);
  if (n === null) {
    printUsage(deps, `'${args[0] ?? ''}' is not a valid issue number`, 'link needs a specific issue',
      'run `issue.mjs link <number> --parent M` or `--blocked-by M,K`');
    return EXIT_CODES.USAGE_ERROR;
  }
  if (flags.parent === undefined && flags['blocked-by'] === undefined) {
    printUsage(deps, 'no relation was given', 'link needs at least one of --parent or --blocked-by',
      'pass --parent <N> and/or --blocked-by <N,M>');
    return EXIT_CODES.USAGE_ERROR;
  }
  if (flags.parent !== undefined && !isNumeric(flags.parent)) {
    printUsage(deps, `--parent '${flags.parent}' is not a valid issue number`, 'a parent link needs a numeric issue number',
      'pass --parent <N>');
    return EXIT_CODES.USAGE_ERROR;
  }
  if (flags['blocked-by'] !== undefined && !isNumericList(flags['blocked-by'])) {
    printUsage(deps, `--blocked-by '${flags['blocked-by']}' is not a valid issue list`, 'each blocker needs a numeric issue number',
      'pass --blocked-by <N> or --blocked-by <N,M>');
    return EXIT_CODES.USAGE_ERROR;
  }

  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;

  const editArgs = ['issue', 'edit', String(n), '--repo', repo];
  if (flags.parent) editArgs.push('--parent', flags.parent);
  if (flags['blocked-by']) editArgs.push('--add-blocked-by', flags['blocked-by']);

  if (flags['dry-run']) {
    printDryRun(deps, [editArgs]);
    return EXIT_CODES.OK;
  }

  if (flags.parent) {
    const parentNumber = parseIssueNumber(flags.parent);
    if (parentNumber !== null) {
      const ancestry = inspectParentEpicAncestry(repo, parentNumber, deps, { childNumber: n });
      reportParentOutcomeAdvisory(deps, { repo, parentNumber, childNumber: n, ancestry });
    }
  }

  const edited = execMutation(deps, editArgs);
  if (!edited.ok) return edited.code;
  if (flags['blocked-by']) {
    const blockers = readNativeBlockers(deps, repo, n);
    const requested = flags['blocked-by'].split(',').map(Number);
    if (!blockers.ok || requested.some(number =>
      !blockers.value.some(item => hasCanonicalIssueIdentity(item, repo, number)))) {
      print(deps.stderr, 'The edit was accepted, but the requested native dependency could not be confirmed. Re-read the blocked-by list before retrying.');
      return EXIT_CODES.MUTATION_AUDIT_INCOMPLETE;
    }
  }
  print(deps.stdout, `Linked #${n}.`);
  return EXIT_CODES.OK;
}

export function cmdSetup(args, flags, deps) {
  const repo = repoOrFail(flags, deps);
  if (!repo) return EXIT_CODES.GH_FAILURE;
  const repoRoot = findRepoRoot(deps);

  const labelsArgs = ['api', `repos/${repo}/labels?per_page=100`, '--paginate'];
  const existingResult = deps.gh(labelsArgs);
  if (!processSucceeded(existingResult)) {
    reportGhFailure(deps, labelsArgs, existingResult);
    return EXIT_CODES.GH_FAILURE;
  }
  const labelsParsed = readPaginated(existingResult, 'label list', (item) => isRecord(item) && typeof item.name === 'string');
  if (!labelsParsed.ok) {
    print(deps.stderr, msg('label list returned incomplete data', labelsParsed.reason, 'repair the GitHub response and retry'));
    return EXIT_CODES.INCOMPLETE;
  }
  const existingNames = new Set(labelsParsed.value.map((l) => l.name));
  const missingLabels = LABELS.filter((l) => !existingNames.has(l.name));
  const labelCommands = missingLabels.map((l) => ['label', 'create', l.name, '--repo', repo, '--color', l.color, '--description', l.description]);

  const templateDir = join(repoRoot, '.github', 'ISSUE_TEMPLATE');
  const toCopy = [];
  const skipped = [];
  for (const kind of Object.keys(KINDS)) {
    const file = KINDS[kind].template;
    const target = join(templateDir, file);
    if (deps.fs.existsSync(target)) skipped.push(file);
    else toCopy.push({ file, source: join(SKILL_TEMPLATES_DIR, file), target });
  }

  if (flags['dry-run']) {
    printDryRun(deps, labelCommands);
    for (const t of toCopy) print(deps.stdout, `  create ${t.target}`);
    if (skipped.length) print(deps.stdout, `Templates already present, left untouched: ${skipped.join(', ')}`);
    printLegacyLine(deps, repoRoot);
    return EXIT_CODES.OK;
  }

  for (const cmdArgs of labelCommands) {
    const outcome = execMutation(deps, cmdArgs);
    if (!outcome.ok) return outcome.code;
  }
  if (toCopy.length && deps.fs.mkdirSync) deps.fs.mkdirSync(templateDir, { recursive: true });
  for (const t of toCopy) deps.fs.writeFileSync(t.target, deps.fs.readFileSync(t.source, 'utf8'));

  print(deps.stdout, `Labels created: ${missingLabels.length} (already had ${LABELS.length - missingLabels.length}).`);
  print(deps.stdout, `Templates created: ${toCopy.map((t) => t.file).join(', ') || 'none'}.`);
  if (skipped.length) print(deps.stdout, `Templates already present, left untouched: ${skipped.join(', ')}.`);
  printLegacyLine(deps, repoRoot);
  return EXIT_CODES.OK;
}
