import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, symlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { evaluateIssueEligibility, evaluateLeaseAge, parseWaitRecord, requiredDependencyNumbers } from './eligibility.mjs';

const openIssue = (extra = {}) => ({ number: 7, state: 'open', labels: [], body: '', ...extra });

test('eligibility module preserves its lease-age exports for existing callers', () => {
  const lastActivityAt = Date.parse('2026-10-20T00:00:00Z');
  const result = evaluateLeaseAge({ lastActivityAt, nowMs: lastActivityAt, staleDays: 1 });
  assert.equal(result.valid, true);
  assert.equal(result.elapsedMs, 0);
});

test('the CLI runs through a symlink and reports a blocked issue instead of silently succeeding', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-eligibility-cli-'));
  try {
    const link = join(dir, 'eligibility.mjs');
    symlinkSync(fileURLToPath(new URL('./eligibility.mjs', import.meta.url)), link);
    const result = spawnSync(process.execPath, [link, '--stdin-json'], {
      input: JSON.stringify({ issue: openIssue({ labels: ['waiting'] }), dependencies: [] }), encoding: 'utf8',
    });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(JSON.parse(result.stdout).eligible, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('eligibility refuses waiting state and treats a due date as inspection only', () => {
  const issue = openIssue({
    labels: ['waiting'],
    body: '<!-- track-work:wait\nreason: Source artifact absent\nresolution: artifact:vid-7\nreview-by: 2026-10-20\n-->',
  });
  const result = evaluateIssueEligibility({ issue, dependencies: [], now: new Date('2026-10-20T12:00:00Z') });
  assert.equal(result.eligible, false);
  assert.deepEqual(result.reasons, ['waiting']);
  assert.equal(result.reviewDue, true);
});

test('unknown or open dependencies refuse; resolved dependency admits once', () => {
  const issue = openIssue();
  assert.deepEqual(evaluateIssueEligibility({ issue, dependencies: null }).reasons, ['unknown-dependency']);
  assert.deepEqual(evaluateIssueEligibility({ issue, dependencies: [{ number: 9, state: 'open' }] }).reasons, ['dependency-open:9']);
  assert.equal(evaluateIssueEligibility({ issue, dependencies: [{ number: 9, state: 'closed' }] }).eligible, true);
});

test('a dependency wait resolves only when its named prerequisite is closed', () => {
  const issue = openIssue({
    labels: ['waiting'],
    body: '<!-- track-work:wait\nreason: waiting on prerequisite\nresolution: verified result\ndependency: 9\n-->',
  });
  assert.equal(evaluateIssueEligibility({ issue, dependencies: [{ number: 9, state: 'open' }] }).eligible, false);
  assert.equal(evaluateIssueEligibility({ issue, dependencies: [{ number: 9, state: 'closed' }] }).eligible, true);
});

test('required dependency numbers include native and body-recorded prerequisites', () => {
  const issue = openIssue({
    blockedBy: [{ number: 4 }, { number: 8 }],
    body: '<!-- track-work:wait\nreason: waiting\nresolution: verify\ndependency: #11\n-->',
  });
  assert.deepEqual(requiredDependencyNumbers(issue), [4, 8, 11]);
  assert.equal(requiredDependencyNumbers({ ...issue, blockedBy: null }), null);
  assert.equal(requiredDependencyNumbers({ ...issue, body: '<!-- track-work:wait\nreason: x\n-->' }), null);
});

test('a review date alone never clears an unspecified waiting label', () => {
  const issue = openIssue({ labels: ['waiting'], body: 'Artifact still required.\nReview by: 2026-10-19' });
  const result = evaluateIssueEligibility({ issue, dependencies: [], now: new Date('2026-10-20T12:00:00Z') });
  assert.equal(result.reviewDue, true);
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes('waiting'));
  assert.equal(evaluateIssueEligibility({ issue: { ...issue, labels: [] }, dependencies: [], now: new Date('2026-10-20T12:00:00Z') }).eligible, true);
});

test('a time-only wait becomes runnable when its review date arrives', () => {
  const issue = openIssue({ labels: ['waiting'], body: '<!-- track-work:wait\nreason: scheduled review\nresolution: inspect the due criterion\ncondition: time\nreview-by: 2026-10-20\n-->' });
  const result = evaluateIssueEligibility({ issue, dependencies: [], now: new Date('2026-10-20T00:00:00Z') });
  assert.equal(result.eligible, true);
  assert.equal(result.reviewDue, true);
});

test('time waits compare full instants and reject invalid calendar dates', () => {
  const issue = openIssue({
    labels: ['waiting'],
    body: '<!-- track-work:wait\nreason: scheduled review\nresolution: inspect the due criterion\ncondition: time\nreview-by: 2026-10-20T12:30:00Z\n-->',
  });
  assert.equal(evaluateIssueEligibility({ issue, dependencies: [], now: new Date('2026-10-20T00:00:00Z') }).eligible, false);
  assert.equal(evaluateIssueEligibility({ issue, dependencies: [], now: new Date('2026-10-20T12:30:00Z') }).eligible, true);
  assert.ok(evaluateIssueEligibility({
    issue: { ...issue, body: issue.body.replace('2026-10-20T12:30:00Z', '2026-02-30') }, dependencies: [],
  }).reasons.includes('invalid-wait-record'));
});

test('incomplete issue and dependency metadata fail closed', () => {
  for (const issue of [
    { state: 'open', body: '', labels: [] },
    openIssue({ body: null }),
    openIssue({ labels: [{ name: 12 }] }),
  ]) assert.deepEqual(evaluateIssueEligibility({ issue, dependencies: [] }).reasons, ['unknown-metadata']);
  for (const dependency of [{ number: 0, state: 'closed' }, { number: 9, state: 'unknown' }]) {
    assert.ok(evaluateIssueEligibility({ issue: openIssue(), dependencies: [dependency] }).reasons.includes('unknown-dependency'));
  }
  assert.ok(evaluateIssueEligibility({ issue: openIssue(), dependencies: [{ number: 9, state: 'closed' }, { number: 9, state: 'open' }] }).reasons.includes('unknown-dependency'));
});

test('multiple canonical wait blocks and duplicate fields are invalid', () => {
  const wait = '<!-- track-work:wait\nreason: x\nresolution: y\n-->';
  assert.deepEqual(parseWaitRecord(`${wait}\n${wait}`), { invalid: true });
  assert.deepEqual(parseWaitRecord('<!-- track-work:wait\nreason: x\nreason: changed\nresolution: y\n-->'), { invalid: true });
});

test('legacy Waiting and Review by sections remain conservative and preserve timestamps', () => {
  const parsed = parseWaitRecord('Waiting: provider has not returned the artifact\nReview by: 2026-10-20T12:30:00Z');
  assert.equal(parsed.condition, 'external');
  assert.equal(parsed.reviewBy, '2026-10-20T12:30:00Z');
  const result = evaluateIssueEligibility({ issue: openIssue({ labels: ['waiting'], body: 'Waiting: provider has not returned the artifact\nReview by: 2026-10-20' }), dependencies: [], now: new Date('2026-10-20T12:00:00Z') });
  assert.equal(result.eligible, false);
  assert.equal(result.reviewDue, true);
});

test('closed issues and owner-needed labels are not claimable', () => {
  assert.ok(evaluateIssueEligibility({ issue: openIssue({ state: 'closed' }), dependencies: [] }).reasons.includes('issue-not-open'));
  assert.ok(evaluateIssueEligibility({ issue: openIssue({ labels: ['needs:owner'] }), dependencies: [] }).reasons.includes('owner-needed'));
  assert.ok(evaluateIssueEligibility({ issue: openIssue({ labels: ['type:epic'] }), dependencies: [] }).reasons.includes('umbrella-issue'));
});

test('malformed wait markers and records fail closed; valid records require reason and resolution', () => {
  assert.deepEqual(parseWaitRecord('<!-- track-work:wait\nreason: x\n-- >'), { invalid: true });
  assert.deepEqual(parseWaitRecord('<!-- track-work:wait\nreason: x\nresolution: artifact:123\n-- >'), { invalid: true });
  assert.deepEqual(parseWaitRecord('<!-- track-work:wait\nreason: x\n-->'), { invalid: true });
  assert.deepEqual(parseWaitRecord('<!-- track-work:wait\nreason: x\nresolution: artifact:123\nreview-by: 2026-10-20\n-->'), {
    reason: 'x', resolution: 'artifact:123', reviewBy: '2026-10-20', condition: 'external', dependency: null,
  });
});

test('batch CLI returns one deterministic result per issue', () => {
  const script = fileURLToPath(new URL('./eligibility.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, '--batch-json'], {
    input: JSON.stringify({ issues: [{ issue: openIssue({ number: 12 }), dependencies: [] }] }),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).results, [{ number: 12, eligible: true, reasons: [], reviewDue: false }]);
});

test('single issue CLI honors the supplied exact review instant', () => {
  const script = fileURLToPath(new URL('./eligibility.mjs', import.meta.url));
  const issue = openIssue({ body: '<!-- track-work:wait\nreason: scheduled observation\nresolution: review instant reached\ncondition: time\nreview-by: 2026-10-20T12:30:00Z\n-->' });
  for (const [now, eligible] of [['2026-10-20T12:29:59Z', false], ['2026-10-20T12:30:00Z', true]]) {
    const result = spawnSync(process.execPath, [script, '--stdin-json'], {
      input: JSON.stringify({ issue, dependencies: [], now }), encoding: 'utf8',
    });
    assert.equal(result.status, eligible ? 0 : 1, result.stderr);
    assert.equal(JSON.parse(result.stdout).eligible, eligible);
  }
});

test('dependency batch CLI parses named wait prerequisites once for selection callers', () => {
  const script = fileURLToPath(new URL('./eligibility.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, '--required-dependencies-json'], {
    input: JSON.stringify({ issues: [
      { issue: openIssue({ number: 12, blockedBy: [{ number: 4 }], body: '<!-- track-work:wait\nreason: x\nresolution: y\ndependency: 9\n-->' }) },
      { issue: openIssue({ number: 13, blockedBy: [] }) },
      { issue: openIssue({ number: 14, blockedBy: null }) },
    ] }),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).results, [
    { number: 12, dependencyNumbers: [4, 9] },
    { number: 13, dependencyNumbers: [] },
    { number: 14, dependencyNumbers: null },
  ]);
});

test('F003: multiple Waiting: lines do not fail closed when structured line exists in Review by or takes last', () => {
  const body = 'Prose before: we are Waiting: old mention in discussion\n\n## Review by\nWaiting: waiting for scheduled cadence\nReview by: 2026-10-25';
  const parsed = parseWaitRecord(body);
  assert.equal(parsed?.invalid, undefined);
  assert.equal(parsed?.reason, 'waiting for scheduled cadence');

  const proseBody = 'Earlier prose\nWaiting: initial wait reason\nLater prose\nWaiting: updated wait reason\nReview by: 2026-10-25';
  const parsedProse = parseWaitRecord(proseBody);
  assert.equal(parsedProse?.invalid, undefined);
  assert.equal(parsedProse?.reason, 'updated wait reason');
});

test('F003: review date arrival resolves wait even without explicit time keyword (including with waiting label)', () => {
  const issue = openIssue({
    body: 'Waiting: waiting for scheduled cadence\nReview by: 2026-10-25',
    labels: ['waiting'],
  });
  const beforeReview = evaluateIssueEligibility({ issue, dependencies: [], now: new Date('2026-10-24T00:00:00Z') });
  assert.equal(beforeReview.eligible, false);
  assert.ok(beforeReview.reasons.includes('waiting'));

  const afterReview = evaluateIssueEligibility({ issue, dependencies: [], now: new Date('2026-10-25T12:00:00Z') });
  assert.equal(afterReview.eligible, true);
  assert.equal(afterReview.reasons.length, 0);

  const sectionIssue = openIssue({
    body: '## Acceptance criteria\n- [ ] AC1: Check soak\n\n## Review by\nReview by: 2026-10-25',
    labels: ['waiting'],
  });
  assert.equal(evaluateIssueEligibility({ issue: sectionIssue, dependencies: [], now: new Date('2026-10-24T00:00:00Z') }).eligible, false);
  assert.equal(evaluateIssueEligibility({ issue: sectionIssue, dependencies: [], now: new Date('2026-10-25T12:00:00Z') }).eligible, true);

  const htmlScheduleIssue = openIssue({
    body: '<!-- track-work:wait\nreason: scheduled soak window\nresolution: review date reached\nreview-by: 2026-10-25\n-->',
    labels: ['waiting'],
  });
  assert.equal(evaluateIssueEligibility({ issue: htmlScheduleIssue, dependencies: [], now: new Date('2026-10-24T00:00:00Z') }).eligible, false);
  assert.equal(evaluateIssueEligibility({ issue: htmlScheduleIssue, dependencies: [], now: new Date('2026-10-25T12:00:00Z') }).eligible, true);
});

test('F003: review date arrival does NOT resolve if Waiting: explicitly names unresolved Needs: #N or owner', () => {
  const depIssue = openIssue({
    body: 'Waiting: Needs: #42 prerequisite\nReview by: 2026-10-25',
    labels: ['waiting'],
  });
  const depResult = evaluateIssueEligibility({
    issue: depIssue,
    dependencies: [{ number: 42, state: 'open' }],
    now: new Date('2026-10-26T00:00:00Z'),
  });
  assert.equal(depResult.eligible, false);
  assert.ok(depResult.reasons.includes('waiting'));

  const ownerIssue = openIssue({
    body: 'Waiting: owner approval required\nReview by: 2026-10-25',
    labels: ['waiting'],
  });
  const ownerResult = evaluateIssueEligibility({
    issue: ownerIssue,
    dependencies: [],
    now: new Date('2026-10-26T00:00:00Z'),
  });
  assert.equal(ownerResult.eligible, false);
  assert.ok(ownerResult.reasons.includes('waiting'));

  const arbitraryProseIssue = openIssue({
    body: 'Waiting: partner reply on legal terms\nReview by: 2026-10-25',
    labels: ['waiting'],
  });
  const arbitraryResult = evaluateIssueEligibility({
    issue: arbitraryProseIssue,
    dependencies: [],
    now: new Date('2026-10-26T00:00:00Z'),
  });
  assert.equal(arbitraryResult.eligible, false);
  assert.ok(arbitraryResult.reasons.includes('waiting'));
  assert.equal(arbitraryResult.reviewDue, true);
});

test('Verify: Check when leading date gates eligibility until due date even without Review by:', () => {
  const verifyIssue = openIssue({
    title: 'Verify: extended CWV check',
    body: '## What to confirm\nx\n\n## Check when\n2026-12-29 (30 days after epic landing)\n',
  });
  const before = evaluateIssueEligibility({
    issue: verifyIssue,
    dependencies: [],
    now: new Date('2026-12-05T12:00:00Z'),
  });
  assert.equal(before.eligible, false);
  assert.ok(before.reasons.includes('waiting'));
  assert.equal(before.reviewDue, false);

  const onDue = evaluateIssueEligibility({
    issue: verifyIssue,
    dependencies: [],
    now: new Date('2026-12-29T00:00:00Z'),
  });
  assert.equal(onDue.eligible, true);
  assert.deepEqual(onDue.reasons, []);
  assert.equal(onDue.reviewDue, true);
});
