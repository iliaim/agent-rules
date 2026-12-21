import assert from 'node:assert/strict';
import test from 'node:test';
import { run } from './issue.mjs';
import { evaluateDoneClosePlan } from './issue-close-plan.mjs';
import { parseSupersededPrRelations, validatePullRequestPointers } from './issue-gh.mjs';
import { hasEvidenceContext, hasExternalDurablePointer, hasPositiveSuccessResult } from './issue-text.mjs';

const REPO = 'acme/widgets';

function makeDeps() {
  const stdout = [];
  const stderr = [];
  return {
    stdoutLines: stdout,
    stderrLines: stderr,
    deps: {
      stdout: { write: (line) => stdout.push(line) },
      stderr: { write: (line) => stderr.push(line) },
      cwd: () => process.cwd(),
      env: {},
      now: () => new Date('2026-12-04T10:00:00Z'),
      tmpdir: () => '/tmp',
      gh: () => ({ status: 0, stdout: '[]', stderr: '' }),
    },
  };
}

function runSuccessPlan(successValue) {
  const printed = [];
  const result = evaluateDoneClosePlan({
    issue: {
      number: 42,
      title: 'Verify: test issue',
      state: 'open',
      html_url: `https://github.com/${REPO}/issues/42`,
      labels: [],
      body: '## Objective\nTest\n## Success criteria\nLive check\n',
    },
    number: 42,
    repo: REPO,
    flags: {
      done: `pass: fixed in PR #1 https://github.com/${REPO}/pull/1`,
      success: successValue,
    },
    closureKey: 'test-key',
    deps: { gh: () => ({ status: 0, stdout: '[]', stderr: '' }) },
    helpers: {
      print: (_stream, line) => printed.push(line),
      msg: (what, why, fix) => `issue.mjs: ${what}. ${why}. Fix: ${fix}.`,
      reportGhFailure: () => {},
      latestReopenTime: () => ({ ok: true, epochMs: 0 }),
      validateIssuePointers: () => ({ ok: true }),
      validatePullRequestPointers: () => true,
      verifyHint: () => 'verify',
      verifyParentNumber: () => null,
      resolveAcceptanceDecisions: () => ({ ok: true, decisions: new Map(), answer: '' }),
    },
  });
  return { result, output: printed.join('\n') };
}

test('unknown flag and missing-value errors print 1-line subcommand usage to stderr and safely handle non-commands/prototype keys', async () => {
  for (const argv of [
    ['log', '42', '--kind', 'finding', 'hello'],
    ['close', '42', '--done'],
  ]) {
    const { stdoutLines, stderrLines, deps } = makeDeps();
    const code = await run(argv, deps);
    assert.equal(code, 2);
    assert.equal(stdoutLines.length, 0);
    const err = stderrLines.join('\n');
    assert.match(err, new RegExp(`use: issue\\.mjs ${argv[0]} `));
  }

  // Multi-line usage truncates to line 1 only.
  {
    const { stdoutLines, stderrLines, deps } = makeDeps();
    const code = await run(['claim', '42', '--bogus'], deps);
    assert.equal(code, 2);
    assert.equal(stdoutLines.length, 0);
    const err = stderrLines.join('\n');
    assert.match(err, /use: issue\.mjs claim <N>/);
    assert.doesNotMatch(err, /--lease-ttl/);
  }

  // Non-command and Object.prototype keys never throw; they return exit code 2 with generic fix.
  for (const argv of [['--bogus'], ['unknown', '--bogus'], ['toString', '--bogus'], ['constructor', '--bogus']]) {
    const { stdoutLines, stderrLines, deps } = makeDeps();
    const code = await run(argv, deps);
    assert.equal(code, 2);
    assert.equal(stdoutLines.length, 0);
    assert.match(stderrLines.join('\n'), /Fix: check the flag spelling and its value\./);
  }
});

test('--help renders all 16 commands cleanly', async () => {
  const { stdoutLines, stderrLines, deps } = makeDeps();
  const code = await run(['--help'], deps);
  assert.equal(code, 0);
  assert.equal(stderrLines.length, 0);
  const out = stdoutLines.join('\n');
  for (const cmd of ['new', 'claim', 'renew', 'lease', 'claims', 'ready', 'sweep', 'eligible', 'owner', 'log', 'state', 'close', 'answer', 'link', 'report', 'setup']) {
    assert.match(out, new RegExp(`^  ${cmd}\\b`, 'm'));
  }
});

test('close --success refusal branches print concrete valid examples that themselves satisfy all 3 --success predicates', () => {
  const scenarios = [
    ['all good', /Success check has no durable evidence pointer/],
    ['https://example.com/', /Success check has no observation context/],
    ['checked live route https://example.com/', /Success check is not a positive result/],
  ];
  for (const [badSuccess, expectedHeading] of scenarios) {
    const { result, output } = runSuccessPlan(badSuccess);
    assert.equal(result.status, 'incomplete');
    assert.match(output, expectedHeading);
    const match = output.match(/--success "([^"]+)"/);
    assert.ok(match, `expected a --success "..." example in: ${output}`);
    const example = match[1];
    assert.equal(hasExternalDurablePointer(example, 42, REPO), true, `example failed pointer check: ${example}`);
    assert.equal(hasEvidenceContext(example), true, `example failed context check: ${example}`);
    assert.equal(hasPositiveSuccessResult(example), true, `example failed positive-result check: ${example}`);
  }
});

function makePr(number, { state = 'closed', merged_at = '2026-12-01T00:00:00Z', title = 'fix: thing', body = 'Refs #42' } = {}) {
  return {
    status: 0,
    stdout: JSON.stringify({
      number,
      state,
      merged_at,
      title,
      body,
      html_url: `https://github.com/${REPO}/pull/${number}`,
    }),
    stderr: '',
  };
}

test('parseSupersededPrRelations is idempotent for identical duplicates and flags conflicts/self-references', () => {
  const same = parseSupersededPrRelations([
    { body: 'Superseded PR #10 by PR #20' },
    { body: '  superseded pr #10 by pr #20  ' },
  ]);
  assert.equal(same.get(10), 20);

  const conflict = parseSupersededPrRelations([
    { body: 'Superseded PR #10 by PR #20' },
    { body: 'Superseded PR #10 by PR #21' },
  ]);
  assert.equal(conflict.get(10), 'ambiguous');

  const selfRef = parseSupersededPrRelations([
    { body: 'Superseded PR #10 by PR #10' },
  ]);
  assert.equal(selfRef.get(10), 'ambiguous');
});

test('validatePullRequestPointers accepts closed-unmerged PR S only with unambiguous merged replacement R', () => {
  const runCheck = (prs, comments, text = `Verified in https://github.com/${REPO}/pull/10`) => {
    const out = [];
    const calls = [];
    const deps = {
      stdout: { write: (line) => out.push(line) },
      stderr: { write: (line) => out.push(line) },
      gh: (args) => {
        calls.push(args.join(' '));
        const m = args[1]?.match(/\/pulls\/(\d+)$/);
        if (m && prs[m[1]]) return prs[m[1]];
        return { status: 1, stdout: '', stderr: 'not found' };
      },
    };
    const supersededBy = parseSupersededPrRelations(comments);
    const ok = validatePullRequestPointers(REPO, 42, text, deps, null, { supersededBy });
    return { ok, output: out.join('\n'), calls };
  };

  // AC1: valid closed-unmerged S with merged R referencing #42 passes.
  const comments = [{ body: 'Superseded PR #10 by PR #20' }];
  const originalBody = comments[0].body;
  const ac1 = runCheck({
    10: makePr(10, { state: 'closed', merged_at: null }),
    20: makePr(20, { state: 'closed', merged_at: '2026-12-02T00:00:00Z', body: 'Refs #42' }),
  }, comments);
  assert.equal(ac1.ok, true, ac1.output);
  assert.equal(comments[0].body, originalBody);
  assert.deepEqual(ac1.calls, [`api repos/${REPO}/pulls/10`, `api repos/${REPO}/pulls/20`]);

  // AC2: absent relation fails closed with specific refusal.
  const absent = runCheck({ 10: makePr(10, { state: 'closed', merged_at: null }) }, []);
  assert.equal(absent.ok, false);
  assert.match(absent.output, /no unambiguous `Superseded PR #S by PR #R` relation is recorded/);

  // AC2: ambiguous relation fails closed with specific refusal.
  const ambiguous = runCheck({ 10: makePr(10, { state: 'closed', merged_at: null }) }, [
    { body: 'Superseded PR #10 by PR #20\nSuperseded PR #10 by PR #21' },
  ]);
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.output, /ambiguous historical-to-current supersession relation/);

  // AC2: open PR S fails closed (not closed-unmerged).
  const openSource = runCheck({
    10: makePr(10, { state: 'open', merged_at: null }),
    20: makePr(20, { state: 'closed', merged_at: '2026-12-02T00:00:00Z', body: 'Refs #42' }),
  }, comments);
  assert.equal(openSource.ok, false);
  assert.match(openSource.output, /PR #10 is not closed-unmerged/);

  // AC2: missing, unmerged, or unrelated replacement PR R fails closed.
  const missingR = runCheck({ 10: makePr(10, { state: 'closed', merged_at: null }) }, comments);
  assert.equal(missingR.ok, false);
  const unmergedR = runCheck({
    10: makePr(10, { state: 'closed', merged_at: null }),
    20: makePr(20, { state: 'closed', merged_at: null, body: 'Refs #42' }),
  }, comments);
  assert.equal(unmergedR.ok, false);
  assert.match(unmergedR.output, /replacement PR #20 for superseded PR #10 is not valid closure evidence.*unmerged/);
  const unrelatedR = runCheck({
    10: makePr(10, { state: 'closed', merged_at: null }),
    20: makePr(20, { state: 'closed', merged_at: '2026-12-02T00:00:00Z', body: 'Refs #999' }),
  }, comments);
  assert.equal(unrelatedR.ok, false);
  assert.match(unrelatedR.output, /replacement PR #20 for superseded PR #10 is not valid closure evidence.*unreferenced/);

  // AC4: ordinary merged PR makes exactly one gh api call (zero extra calls).
  const ordinary = runCheck({
    20: makePr(20, { state: 'closed', merged_at: '2026-12-02T00:00:00Z', body: 'Refs #42' }),
  }, comments, `Verified in https://github.com/${REPO}/pull/20`);
  assert.equal(ordinary.ok, true);
  assert.deepEqual(ordinary.calls, [`api repos/${REPO}/pulls/20`]);
});

test('evaluateDoneClosePlan reads supersession across epochs for verifiedLines only and still refuses missing AC', () => {
  const printed = [];
  const prCalls = [];
  const comments = [
    {
      id: 1,
      body: 'Superseded PR #10 by PR #20',
      html_url: `https://github.com/${REPO}/issues/42#issuecomment-1`,
      created_at: '2026-11-01T00:00:00Z',
    },
    {
      id: 2,
      body: `Log · verified: AC1 ✔ verified in PR #10 https://github.com/${REPO}/pull/10`,
      html_url: `https://github.com/${REPO}/issues/42#issuecomment-2`,
      created_at: '2026-12-02T00:00:00Z',
    },
  ];
  const result = evaluateDoneClosePlan({
    issue: {
      number: 42,
      title: 'Test issue',
      state: 'open',
      html_url: `https://github.com/${REPO}/issues/42`,
      labels: [],
      body: '## Acceptance criteria\n- [ ] AC1: first\n- [ ] AC2: second\n',
    },
    number: 42,
    repo: REPO,
    flags: { done: `fixed in https://github.com/${REPO}/pull/20` },
    closureKey: 'test-key',
    deps: {
      gh: (args) => {
        if (args[1]?.endsWith('/comments')) return { status: 0, stdout: JSON.stringify(comments), stderr: '' };
        return { status: 0, stdout: '[]', stderr: '' };
      },
    },
    helpers: {
      print: (_stream, line) => printed.push(line),
      msg: (what, why, fix) => `issue.mjs: ${what}. ${why}. Fix: ${fix}.`,
      reportGhFailure: () => {},
      latestReopenTime: () => ({ ok: true, time: Date.parse('2026-12-01T00:00:00Z') }),
      validateIssuePointers: () => ({ ok: true }),
      validatePullRequestPointers: (repo, issueNumber, text, parentNumber = null, options = {}) => {
        prCalls.push({ text, hasSupersededBy: options?.supersededBy instanceof Map });
        return validatePullRequestPointers(repo, issueNumber, text, {
          stdout: { write: (line) => printed.push(line) },
          stderr: { write: (line) => printed.push(line) },
          gh: (args) => {
            if (args[1]?.endsWith('/pulls/10')) return makePr(10, { state: 'closed', merged_at: null });
            if (args[1]?.endsWith('/pulls/20')) return makePr(20, { state: 'closed', merged_at: '2026-12-02T00:00:00Z', body: 'Refs #42' });
            return { status: 1, stdout: '', stderr: 'not found' };
          },
        }, parentNumber, options);
      },
      verifyHint: () => 'verify',
      verifyParentNumber: () => null,
      resolveAcceptanceDecisions: () => ({ ok: true, decisions: new Map(), answer: '' }),
    },
  });
  assert.equal(result.status, 'incomplete');
  assert.equal(result.writeCommands.length, 0);
  assert.equal(prCalls.length, 1, printed.join('\n'));
  assert.equal(prCalls[0].hasSupersededBy, true);
  assert.match(printed.join('\n'), /AC2 has no verified evidence linked/);
});
