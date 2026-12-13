import assert from 'node:assert/strict';
import test from 'node:test';
import { run } from './issue.mjs';
import { evaluateDoneClosePlan } from './issue-close-plan.mjs';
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
