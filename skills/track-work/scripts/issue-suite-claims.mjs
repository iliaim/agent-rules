import test from 'node:test';
import searchFixtures from './issue-test-search-fixtures.mjs';
import reportFixtures from './issue-test-report-fixtures.mjs';
import coreFixtures from './issue-test-support.mjs';
import claimFixtures from './issue-test-claim-fixtures.mjs';

const support = { ...coreFixtures, ...claimFixtures, ...searchFixtures, ...reportFixtures };

const {
  assert,
  fs,
  join,
  basename,
  createHash,
  spawnSync,
  run,
  readNextState,
  EXIT_CODES,
  activeClaimStatus,
  parseDeliveryOwner,
  REPO,
  isCmd,
  routerGh,
  makeDeps,
  okJson,
  rawArrayPages,
  emptyComments,
  writeFixture,
  a_bodyIndex,
  claimGitMock,
  claimDeps,
  runClaimRace,
  idleClaimDeps,
  IDLE_TOKEN,
  NOT_FOUND,
  idleAttempt,
  NATIVE_OWNER,
  ownerBody,
  ownerArgs,
  postedClaims,
  claimsCommentsCalls,
  FIELD_COMMENT,
  handoffHarness,
  HOSTILE_PROSE,
  STATE_VALUES,
  stateHarness,
  HELD_BY_SOMEONE,
  racingStateHarness,
  quietClaimComment,
  quietClaimIssue,
  claimsOnlyDeps,
  claimsScenario
} = support;

test('claim --release-only serializes advisory timing and requires exact-token release', async () => {
  const ctx = claimDeps({ comments: [] });
  const argv = ownerArgs(ctx);
  assert.equal(await run([...argv, '--release-only', '--lease-ttl', '30', '--lease-escalate', '20'], ctx.deps), EXIT_CODES.OK);
  const body = ctx.deps.gh.calls.find((args) => isCmd(args, 'issue', 'comment'))[a_bodyIndex(ctx)];
  assert.match(body, /^Claim rule: first-holds$/m);
  assert.match(body, /^Claim custody: release-only$/m);
  assert.match(body, /^Claim activity: ttl=30m escalate=20m$/m);
  assert.doesNotMatch(body, /^Claim lease:/m);
  const token = body.match(/^Claim token: (.+)$/m)[1];
  const handoff = ['log', '5', 'handoff', 'Stopped here; next is claim; no uncommitted work.', '--repo', REPO, '--as', 'shared display'];
  assert.equal(await run(handoff, ctx.deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(await run([...handoff, '--claim-token', token], ctx.deps), EXIT_CODES.OK);
});

test('claim --release-only refuses an expired predecessor instead of taking it over', async () => {
  const ctx = claimDeps({ comments: [{
    body: 'Log · claimed: old\nClaim token: old-token\nClaim rule: first-holds\nClaim lease: ttl=1m',
    created_at: '2026-09-25T10:00:00Z',
  }] });
  assert.equal(await run([...ownerArgs(ctx), '--release-only'], ctx.deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(ctx.deps.gh.calls.some((args) => isCmd(args, 'issue', 'comment')), false);
  assert.match(ctx.stderr.text(), /exact incumbent release/);
});

test('claim --release-only loses when an expired predecessor appears only at readback', async () => {
  const ctx = claimDeps();
  const gh = ctx.deps.gh;
  let postedBody;
  ctx.deps.gh = (args) => {
    if (isCmd(args, 'issue', 'comment')) postedBody = args[args.indexOf('--body') + 1];
    if (postedBody && isCmd(args, 'api') && args[1].includes('/comments')) return okJson([
      {
        body: 'Log · claimed: old\nClaim token: old-token\nClaim rule: first-holds\nClaim lease: ttl=1m',
        created_at: '2026-09-25T10:00:00Z',
      },
      { body: postedBody, created_at: '2026-09-25T12:00:01Z' },
    ]);
    return gh(args);
  };
  assert.equal(await run([...ownerArgs(ctx), '--release-only'], ctx.deps), EXIT_CODES.CLAIM_LOST);
  assert.match(postedBody, /^Claim custody: release-only$/m);
});

test('release-only handoff and its retry reconcile when the claim epoch changes mid-write', async () => {
  let reopened = false;
  const ctx = claimDeps({
    comments: [{
      body: 'Log · claimed: holder\nClaim token: protected-token\nClaim rule: first-holds\nClaim custody: release-only',
      created_at: '2026-09-25T10:00:00Z',
    }],
    timelineResult: () => okJson(reopened ? [{ event: 'reopened', created_at: '2026-09-25T12:00:00Z' }] : []),
  });
  const gh = ctx.deps.gh;
  let postCount = 0;
  ctx.deps.gh = (args) => {
    if (isCmd(args, 'issue', 'comment')) {
      reopened = true;
      postCount += 1;
    }
    return gh(args);
  };
  const argv = ['log', '5', 'handoff', 'Stopped; next is claim; no uncommitted work.', '--repo', REPO,
    '--as', 'holder', '--claim-token', 'protected-token'];
  assert.equal(await run(argv, ctx.deps), EXIT_CODES.MUTATION_RECONCILE_REQUIRED);
  assert.equal(await run(argv, ctx.deps), EXIT_CODES.MUTATION_RECONCILE_REQUIRED);
  assert.equal(postCount, 1);
  assert.doesNotMatch(ctx.stdout.text(), /Your claim on #5 is released/);
});

test('release-only handoff and its retry reconcile when replay keeps the earlier incumbent', async () => {
  const ctx = claimDeps({ comments: [{
    body: 'Log · claimed: holder\nClaim token: protected-token\nClaim rule: first-holds\nClaim custody: release-only',
    created_at: '2026-09-25T11:00:00Z',
  }] });
  const gh = ctx.deps.gh;
  let postedBody;
  let postCount = 0;
  ctx.deps.gh = (args) => {
    if (isCmd(args, 'issue', 'comment')) {
      postedBody = args[args.indexOf('--body') + 1];
      postCount += 1;
    }
    if (postedBody && isCmd(args, 'api') && args[1].includes('/comments')) {
      return okJson([
        { body: 'Log · claimed: incumbent\nClaim token: incumbent-token', created_at: '2026-09-25T10:00:00Z' },
        { body: 'Log · claimed: holder\nClaim token: protected-token\nClaim rule: first-holds\nClaim custody: release-only', created_at: '2026-09-25T11:00:00Z' },
        { body: postedBody, created_at: '2026-09-25T12:00:01Z' },
      ]);
    }
    return gh(args);
  };
  const argv = ['log', '5', 'handoff', 'Stopped; next is claim; no uncommitted work.', '--repo', REPO,
    '--as', 'holder', '--claim-token', 'protected-token'];
  const outcomes = [await run(argv, ctx.deps), await run(argv, ctx.deps)];
  assert.deepEqual(outcomes, [EXIT_CODES.MUTATION_RECONCILE_REQUIRED, EXIT_CODES.MUTATION_RECONCILE_REQUIRED]);
  assert.equal(postCount, 1);
  assert.doesNotMatch(ctx.stdout.text(), /Your claim on #5 is released/);
});

test('claim: posts a fresh claim when there is no active claim', async () => {
  const { deps, stdout } = claimDeps({ comments: [] });
  const code = await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /Claimed #5/);
});

test('claim writes explicit and label-policy lease lines; unconfigured claims keep their body', async () => {
  const explicit = claimDeps({ comments: [] });
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'maker', '--lease-ttl', '30', '--lease-escalate', '20'], explicit.deps), EXIT_CODES.OK);
  assert.match(explicit.deps.gh.calls.find((args) => isCmd(args, 'issue', 'comment')).at(-1), /Claim lease: ttl=30m escalate=20m/);

  const configured = claimDeps({ comments: [], issueLabels: [{ name: 'priority:P0' }] });
  configured.deps.fs.mkdirSync(join(configured.repoDir, '.github'), { recursive: true });
  configured.deps.fs.writeFileSync(join(configured.repoDir, '.github', 'track-work.json'), JSON.stringify({ claimLeasePolicy: { labels: { 'priority:P0': { ttlMinutes: 30, escalateMinutes: 20 } } } }));
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'maker'], configured.deps), EXIT_CODES.OK);
  assert.match(configured.deps.gh.calls.find((args) => isCmd(args, 'issue', 'comment')).at(-1), /Claim lease: ttl=30m escalate=20m/);

  const unleased = claimDeps({ comments: [] });
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'maker'], unleased.deps), EXIT_CODES.OK);
  assert.doesNotMatch(unleased.deps.gh.calls.find((args) => isCmd(args, 'issue', 'comment')).at(-1), /Claim lease:/);

  const multi = claimDeps({ comments: [], issueLabels: [{ name: 'type:bug' }, { name: 'priority:P0' }] });
  multi.deps.fs.mkdirSync(join(multi.repoDir, '.github'), { recursive: true });
  multi.deps.fs.writeFileSync(join(multi.repoDir, '.github', 'track-work.json'), JSON.stringify({
    claimLeasePolicy: {
      labels: {
        'type:bug': { ttlMinutes: 120, escalateMinutes: 60 },
        'priority:P0': { ttlMinutes: 30, escalateMinutes: 20 },
      },
      default: { ttlMinutes: 720, escalateMinutes: 480 },
    },
  }));
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'maker'], multi.deps), EXIT_CODES.OK);
  assert.match(multi.deps.gh.calls.find((args) => isCmd(args, 'issue', 'comment')).at(-1), /Claim lease: ttl=30m escalate=20m/);

  const fallback = claimDeps({ comments: [], issueLabels: [{ name: 'type:task' }, { name: 'priority:P2' }] });
  fallback.deps.fs.mkdirSync(join(fallback.repoDir, '.github'), { recursive: true });
  fallback.deps.fs.writeFileSync(join(fallback.repoDir, '.github', 'track-work.json'), JSON.stringify({
    claimLeasePolicy: {
      labels: { 'priority:P0': { ttlMinutes: 30, escalateMinutes: 20 } },
      default: { ttlMinutes: 720, escalateMinutes: 480 },
    },
  }));
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'maker'], fallback.deps), EXIT_CODES.OK);
  assert.match(fallback.deps.gh.calls.find((args) => isCmd(args, 'issue', 'comment')).at(-1), /Claim lease: ttl=720m escalate=480m/);
});

test('renew refuses a non-holder without posting and revives an expired holder when uncontested', async () => {
  const token = 'lease-token';
  const comments = [{ id: 1, body: 'Log · claimed: maker\nClaim token: lease-token\nClaim rule: first-holds\nClaim lease: ttl=30m', created_at: '2026-09-25T11:00:00Z' }];
  const refused = claimDeps({ comments });
  assert.equal(await run(['renew', '5', '--repo', REPO, '--as', 'other', '--claim-token', token], refused.deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(refused.deps.gh.calls.filter((args) => isCmd(args, 'issue', 'comment')).length, 0);

  const revived = claimDeps({ comments });
  assert.equal(await run(['renew', '5', '--repo', REPO, '--as', 'maker', '--claim-token', token], revived.deps), EXIT_CODES.OK);
  const posted = revived.deps.gh.calls.find((args) => isCmd(args, 'issue', 'comment')).at(-1);
  assert.match(posted, /Log · renewed: progress/);
  assert.match(posted, /Claim identity: maker/);
  assert.match(posted, /Claim token: lease-token/);
  assert.equal(activeClaimStatus([...comments, { id: 2, body: posted, created_at: '2026-09-25T12:00:01Z' }]).lastActivityAt, Date.parse('2026-09-25T12:00:01Z'));
});

test('stale takeover requires exact token; plain claim works only after expiry', async () => {
  const stale = [{ id: 1, body: 'Log · claimed: maker\nClaim token: lease-token\nClaim rule: first-holds\nClaim lease: ttl=30m escalate=20m', created_at: '2026-09-25T11:35:00Z' }];
  const early = claimDeps({ comments: stale });
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'other'], early.deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(early.deps.gh.calls.filter((args) => isCmd(args, 'issue', 'comment')).length, 0);
  const takeover = claimDeps({ comments: stale });
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'other', '--take-over'], takeover.deps), EXIT_CODES.OK, takeover.deps.stderr.text());
  assert.match(takeover.deps.gh.calls.find((args) => isCmd(args, 'issue', 'comment')).at(-1), /Claim takeover: lease-token/);

  const expired = [{ ...stale[0], created_at: '2026-09-25T11:29:59Z' }];
  const ordinary = claimDeps({ comments: expired });
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'other'], ordinary.deps), EXIT_CODES.OK);
});

test('takeover confirmation exits 4 when an earlier concurrent takeover wins replay order', async () => {
  const old = { id: 1, body: 'Log · claimed: maker\nClaim token: lease-token\nClaim rule: first-holds\nClaim lease: ttl=30m escalate=20m', created_at: '2026-09-25T11:35:00Z' };
  const ctx = claimDeps({ comments: [old] });
  const gh = ctx.deps.gh;
  let commentReads = 0;
  const wrapped = (args, opts) => {
    const result = gh(args, opts);
    if (isCmd(args, 'api') && args[1].includes('/comments') && result.status === 0 && ++commentReads === 2) {
      const comments = JSON.parse(result.stdout);
      comments.push({ id: 1000, body: 'Log · claimed: other-taker\nClaim token: other-token\nClaim rule: first-holds\nClaim takeover: lease-token', created_at: '2026-09-25T12:00:01Z' });
      return okJson(comments);
    }
    return result;
  };
  wrapped.calls = gh.calls;
  ctx.deps.gh = wrapped;
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'my-taker', '--take-over'], ctx.deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(ctx.deps.gh.calls.filter((args) => isCmd(args, 'issue', 'comment')).length, 1);
});

test('eligible is a read-only view of the same claim admission gate', async () => {
  const { deps, stdout } = claimDeps({ comments: [] });
  let writes = 0;
  const base = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'issue', 'comment') || isCmd(args, 'issue', 'edit')) writes++;
    return base(args, opts);
  };
  assert.equal(await run(['eligible', '5', '--json', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.deepEqual(JSON.parse(stdout.text()), { number: 5, eligible: true, issueEligible: true, claimable: true, claimStatus: 'unclaimed', reasons: [], reviewDue: false });
  assert.equal(writes, 0);
});

test('eligible reports a fresh foreign lease as not claimable', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const { deps, stdout } = claimDeps({ comments: [
    { body: `Log · claimed: other-worker · widgets\nClaim token: ${token}`, created_at: '2026-09-25T11:30:00Z' },
  ] });
  assert.equal(await run(['eligible', '5', '--json', '--repo', REPO, '--as', 'feature-x · widgets'], deps), EXIT_CODES.CLAIM_LOST);
  const result = JSON.parse(stdout.text());
  assert.equal(result.issueEligible, true);
  assert.equal(result.claimable, false);
  assert.equal(result.claimStatus, 'active-claim');
  assert.equal(result.eligible, false);
});

test('eligible treats the same claimant identity as admissible', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const { deps, stdout } = claimDeps({ comments: [
    { body: `Log · claimed: feature-x · widgets\nClaim token: ${token}`, created_at: '2026-09-25T11:30:00Z' },
  ] });
  assert.equal(await run(['eligible', '5', '--json', '--repo', REPO, '--as', 'feature-x · widgets'], deps), EXIT_CODES.OK);
  assert.equal(JSON.parse(stdout.text()).claimStatus, 'already-owned');
});

test('eligible holds a quiet foreign claim even when its branch has recent work, and never looks the branch up', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const { deps, stdout } = claimDeps({ comments: [
    { body: `Log · claimed: old-worker · widgets · checkout-1a2b3c4d\nClaim token: ${token}`, created_at: '2026-09-25T04:00:00Z' },
  ] });
  assert.equal(await run(['eligible', '5', '--json', '--repo', REPO, '--as', 'feature-x · widgets'], deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(JSON.parse(stdout.text()).claimStatus, 'active-claim');
  assert.equal(deps.gh.calls.some((args) => isCmd(args, 'api') && String(args[1]).includes('/commits?')), false);
});

test('eligible fails closed when claim comments are unknown', async () => {
  const { deps, stdout } = claimDeps({ comments: [] });
  const base = deps.gh;
  deps.gh = (args, opts) => isCmd(args, 'api') && args[1].includes('/comments')
    ? { status: 1, stdout: '', stderr: 'temporary failure' }
    : base(args, opts);
  assert.equal(await run(['eligible', '5', '--json', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  const result = JSON.parse(stdout.text());
  assert.equal(result.eligible, false);
  assert.equal(result.claimable, null);
  assert.equal(result.claimStatus, 'claim-comments-unknown');
});

test('eligible reports a foreign claim as a confirmed conflict without any branch lookup that could fail', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const { deps, stdout } = claimDeps({ comments: [
    { body: `Log · claimed: old-worker · widgets · checkout-1a2b3c4d\nClaim token: ${token}`, created_at: '2026-09-25T04:00:00Z' },
  ] });
  const base = deps.gh;
  deps.gh = (args, opts) => isCmd(args, 'api') && args[1].startsWith(`repos/${REPO}/commits?`)
    ? { status: 1, stdout: '', stderr: 'temporary failure' }
    : base(args, opts);
  assert.equal(await run(['eligible', '5', '--json', '--repo', REPO, '--as', 'feature-x · widgets'], deps), EXIT_CODES.CLAIM_LOST);
  const result = JSON.parse(stdout.text());
  assert.equal(result.claimable, false);
  assert.equal(result.claimStatus, 'active-claim');
  assert.equal(result.eligible, false);
});

test('eligible reports malformed issue metadata as unknown without writing', async () => {
  const { deps, stdout } = claimDeps({ comments: [] });
  const base = deps.gh;
  deps.gh = (args, opts) => isCmd(args, 'api') && args[1] === `repos/${REPO}/issues/5`
    ? okJson({ number: 5, state: 'open', title: 'missing body', labels: [], html_url: `https://github.com/${REPO}/issues/5`, url: `https://api.github.com/repos/${REPO}/issues/5` })
    : base(args, opts);
  assert.equal(await run(['eligible', '5', '--json', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.deepEqual(JSON.parse(stdout.text()), { number: 5, eligible: false, issueEligible: false, claimable: null, claimStatus: 'issue-state-unknown', reasons: ['unknown-metadata'], detail: 'issue metadata was incomplete', reviewDue: false });
});

test('lease is a read-only current identity and token lookup', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const { deps, stdout } = claimDeps({ comments: [
    { body: `Log · claimed: current-worker · widgets\nClaim token: ${token}`, created_at: '2026-09-25T11:00:00Z' },
    { body: `Log · verified: AC1 ✔ observed pass https://example.com\nClaim token: ${token}\nClaim identity: current-worker · widgets`, created_at: '2026-09-25T11:30:00Z' },
  ] });
  let writes = 0;
  const base = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'issue', 'comment') || isCmd(args, 'issue', 'edit')) writes++;
    return base(args, opts);
  };
  assert.equal(await run(['lease', '5', '--json', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.deepEqual(JSON.parse(stdout.text()), {
    number: 5,
    active: { identity: 'current-worker · widgets', token, lastActivityAt: '2026-09-25T11:30:00.000Z', owner: null, ownerStatus: 'legacy', lease: null },
  });
  assert.equal(writes, 0);
});

test('lease --json exposes lease progress and the injected fresh, stale, and expired states', async () => {
  const claim = { id: 1, body: 'Log · claimed: maker\nClaim token: lease-token\nClaim rule: first-holds\nClaim lease: ttl=30m escalate=20m', created_at: '2026-09-25T11:30:00Z' };
  const ctx = claimDeps({ comments: [claim] });
  assert.equal(await run(['lease', '5', '--json', '--repo', REPO], ctx.deps), EXIT_CODES.OK);
  const active = JSON.parse(ctx.stdout.text()).active;
  assert.deepEqual(active.lease, {
    ttlMinutes: 30, escalateMinutes: 20,
    lastProgressAt: '2026-09-25T11:30:00.000Z',
    escalateAt: '2026-09-25T11:50:00.000Z', expiresAt: '2026-09-25T12:00:00.000Z', state: 'expired',
  });
});

test('renew that loses replay order to a takeover exits 4 after posting', async () => {
  const initial = { id: 1, body: 'Log · claimed: maker\nClaim token: lease-token\nClaim rule: first-holds\nClaim lease: ttl=30m escalate=20m', created_at: '2026-09-25T11:35:00Z' };
  const ctx = claimDeps({ comments: [initial] });
  const gh = ctx.deps.gh;
  let renewalPosted = false;
  const wrapped = (args, opts) => {
    const result = gh(args, opts);
    if (isCmd(args, 'issue', 'comment')) renewalPosted = true;
    if (renewalPosted && isCmd(args, 'api') && args[1].includes('/comments') && result.status === 0) {
      const comments = JSON.parse(result.stdout);
      comments.push({ id: 9, body: 'Log · claimed: successor\nClaim token: successor-token\nClaim rule: first-holds\nClaim takeover: lease-token', created_at: '2026-09-25T11:56:00Z' });
      return okJson(comments);
    }
    return result;
  };
  wrapped.calls = gh.calls;
  ctx.deps.gh = wrapped;
  assert.equal(await run(['renew', '5', '--repo', REPO, '--as', 'maker', '--claim-token', 'lease-token'], ctx.deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(ctx.deps.gh.calls.filter((args) => isCmd(args, 'issue', 'comment')).length, 1);
});

test('lease --metadata keeps routine reads private and derives claim time from the winning current-period claim', async () => {
  const token = 'synthetic-private-token';
  const claimedAt = '2026-09-25T11:00:00Z';
  const { deps, stdout } = claimDeps({ comments: [
    { id: 1, body: `Log · claimed: current-worker · widgets\nClaim token: ${token}\nClaim owner: {"version":1,"provider":"codex","nativeId":"synthetic-native","host":"private-host","cwd":"/private/path","projectId":"synthetic-private-field"}\nClaim provider: codex\nClaim host: mini\nClaim session: synthetic-session\nClaim orchestrator: lead`, created_at: claimedAt },
    { id: 2, body: `Log · verified: AC ✔ synthetic pass\nClaim token: ${token}\nClaim identity: current-worker · widgets`, created_at: '2026-09-25T11:30:00Z' },
  ] });

  // This is the old-red proof: the unchanged full owner handoff read includes its private token/data.
  assert.equal(await run(['lease', '5', '--json', '--repo', REPO], deps), EXIT_CODES.OK);
  const fullHandoff = stdout.text();
  assert.match(fullHandoff, new RegExp(token));
  assert.match(fullHandoff, /synthetic-native/);
  assert.match(fullHandoff, /synthetic-private-field/);

  assert.equal(await run(['lease', '5', '--json', '--metadata', '--repo', REPO], deps), EXIT_CODES.OK);
  const safeOutput = stdout.text().trim().split('\n').at(-1);
  const safe = JSON.parse(safeOutput);
  assert.deepEqual(safe, {
    number: 5,
    state: 'open',
    claimStatus: 'active',
    active: {
      identity: 'current-worker · widgets',
      fields: { provider: 'codex', host: 'mini', session: 'synthetic-session', orchestrator: 'lead' },
      claimedAt: '2026-09-25T11:00:00.000Z',
      claimedAtStatus: 'known',
      lease: null,
    },
  });
  for (const secret of [token, 'synthetic-native', '/private/path', 'synthetic-private-field']) {
    assert.ok(!safeOutput.includes(secret), `metadata exposed ${secret}`);
  }
  assert.equal(safe.active.claimedAt, claimedAt.replace('Z', '.000Z'));
  assert.notEqual(safe.active.claimedAt, '2026-09-25T11:30:00.000Z', 'later activity is not claim time');
});

test('lease --metadata distinguishes inactive and closed and preserves incomplete disposition', async () => {
  const inactive = claimDeps({ comments: [
    { id: 1, body: 'Log · claimed: former-worker\nClaim token: ended-token', created_at: '2026-09-25T11:00:00Z' },
    { id: 2, body: 'Log · handoff: done\nClaim token: ended-token\nClaim identity: former-worker', created_at: '2026-09-25T11:10:00Z' },
  ] });
  assert.equal(await run(['lease', '5', '--json', '--metadata', '--repo', REPO], inactive.deps), EXIT_CODES.OK);
  assert.deepEqual(JSON.parse(inactive.stdout.text()), { number: 5, state: 'open', claimStatus: 'inactive', active: null });

  const closed = claimDeps({ issueState: 'closed', comments: [] });
  assert.equal(await run(['lease', '5', '--json', '--metadata', '--repo', REPO], closed.deps), EXIT_CODES.OK);
  assert.deepEqual(JSON.parse(closed.stdout.text()), { number: 5, state: 'closed', claimStatus: 'closed', active: null });

  const incomplete = claimDeps({ comments: [] });
  const base = incomplete.deps.gh;
  incomplete.deps.gh = (args, opts) => isCmd(args, 'api') && args[1].includes('/comments')
    ? { status: 1, stdout: '', stderr: 'synthetic read failure' }
    : base(args, opts);
  assert.equal(await run(['lease', '5', '--json', '--metadata', '--repo', REPO], incomplete.deps), EXIT_CODES.INCOMPLETE);
  assert.equal(incomplete.stdout.text(), '');
  assert.match(incomplete.deps.stderr.text(), /could not be read/);
});

test('lease --metadata reports unknown claim time and excludes claims from before reopen', async () => {
  const reopenAt = '2026-09-25T11:30:00Z';
  const reopened = claimDeps({
    comments: [
      { id: 1, body: 'Log · claimed: old-worker\nClaim token: old-token', created_at: '2026-09-25T11:00:00Z' },
      { id: 3, body: 'Log · claimed: new-worker\nClaim token: new-token', created_at: '2026-09-25T11:31:00Z' },
    ],
    timelines: [{ event: 'reopened', id: 2, created_at: reopenAt }],
  });
  assert.equal(await run(['lease', '5', '--json', '--metadata', '--repo', REPO], reopened.deps), EXIT_CODES.OK);
  assert.deepEqual(JSON.parse(reopened.stdout.text()).active, {
    identity: 'new-worker', fields: {}, claimedAt: '2026-09-25T11:31:00.000Z', claimedAtStatus: 'known', lease: null,
  });
});

test('lease returns no active claim for a closed issue', async () => {
  const { deps, stdout } = claimDeps({
    issueState: 'closed',
    issueBody: null,
    issueLabels: null,
    comments: [{ body: 'Log · claimed: previous-worker · widgets\nClaim token: 11111111-1111-4111-8111-111111111111', created_at: '2026-09-25T11:00:00Z' }],
  });
  assert.equal(await run(['lease', '5', '--json', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.deepEqual(JSON.parse(stdout.text()), { number: 5, active: null });
  assert.equal(deps.gh.calls.some((args) => isCmd(args, 'api') && args[1].endsWith('/comments')), false);
});

test('lease excludes a same-second claim timeline event that precedes reopen', async () => {
  const at = '2026-09-25T11:30:00Z';
  const { deps, stdout } = claimDeps({
    comments: [{ id: 50, body: 'Log · claimed: previous-worker · widgets\nClaim token: 11111111-1111-4111-8111-111111111111', created_at: at, html_url: `https://github.com/${REPO}/issues/5#issuecomment-50` }],
    timelines: [
      { event: 'commented', id: 50, created_at: at },
      { event: 'reopened', id: 51, created_at: at },
    ],
  });
  assert.equal(await run(['lease', '5', '--json', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.deepEqual(JSON.parse(stdout.text()), { number: 5, active: null });
});

test('claim and eligible ignore an old lease after reopen, while a new lease remains active', async () => {
  const oldToken = '11111111-1111-4111-8111-111111111111';
  // GitHub timestamps have one-second precision; the timeline's commented event orders a fresh
  // claim posted in the same second as reopen.
  const timeline = [{ event: 'reopened', created_at: '2026-09-25T12:00:01Z' }];
  const { deps, stdout } = claimDeps({
    comments: [{ body: `Log · claimed: previous-worker · widgets\nClaim token: ${oldToken}`, created_at: '2026-09-25T11:00:00Z' }],
    timelines: timeline,
  });
  assert.equal(await run(['eligible', '5', '--json', '--repo', REPO, '--as', 'new-worker · widgets'], deps), EXIT_CODES.OK);
  assert.equal(JSON.parse(stdout.text()).claimStatus, 'unclaimed');
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'new-worker · widgets'], deps), EXIT_CODES.OK, stdout.text());
  assert.match(stdout.text(), /Claimed #5/);
  assert.equal(await run(['lease', '5', '--json', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(JSON.parse(stdout.text().trim().split('\n').at(-1)).active.identity, 'new-worker · widgets');
});

test('a delayed handoff from before reopen cannot release the current claim', async () => {
  const oldToken = '11111111-1111-4111-8111-111111111111';
  const currentToken = '22222222-2222-4222-8222-222222222222';
  const { deps, stdout } = claimDeps({
    comments: [
      { body: `Log · claimed: previous-worker\nClaim token: ${oldToken}\nClaim rule: first-holds`, created_at: '2026-09-25T11:00:00Z' },
      { body: `Log · claimed: current-worker\nClaim token: ${currentToken}\nClaim rule: first-holds`, created_at: '2026-09-25T11:30:02Z' },
      { body: `Log · handoff: old work\nClaim token: ${oldToken}\nClaim identity: previous-worker`, created_at: '2026-09-25T11:30:03Z' },
    ],
    timelines: [{ event: 'reopened', created_at: '2026-09-25T11:30:00Z' }],
  });
  assert.equal(await run(['lease', '5', '--json', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(JSON.parse(stdout.text()).active?.identity, 'current-worker');
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'third-worker'], deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(await run(['state', '5', 'ready', '--repo', REPO], deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(await run(['log', '5', 'finding', 'Validated the current result', '--repo', REPO,
    '--as', 'current-worker', '--claim-token', currentToken, '--dry-run'], deps), EXIT_CODES.OK);
  assert.match(stdout.text(), /Claim identity: current-worker/);
  assert.equal(deps.gh.calls.some((args) => isCmd(args, 'issue', 'comment')), false);
});

test('claim refuses to write when reopen history is unreadable', async () => {
  const { deps } = claimDeps({
    comments: [{ body: 'Log · claimed: previous-worker · widgets\nClaim token: 11111111-1111-4111-8111-111111111111', created_at: '2026-09-25T11:00:00Z' }],
    timelineResult: { status: 1, stdout: '', stderr: 'temporary timeline failure' },
  });
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'new-worker · widgets'], deps), EXIT_CODES.INCOMPLETE);
  assert.equal(deps.gh.calls.some((args) => isCmd(args, 'issue', 'comment')), false);
});

test('claim: a recorded wait blocks every execution write even after its review date', async () => {
  const { deps, stderr } = claimDeps({ comments: [] });
  const baseGh = deps.gh;
  const writes = [];
  deps.gh = (args, opts) => {
    if (isCmd(args, 'api') && args[1] === `repos/${REPO}/issues/5`) {
      return okJson({ number: 5, state: 'open', title: 'waiting task', labels: [], body: 'Waiting: source artifact from provider\nReview by: 2026-09-20' });
    }
    if (isCmd(args, 'issue', 'comment') || isCmd(args, 'issue', 'edit')) writes.push(args);
    return baseGh(args, opts);
  };
  assert.equal(await run(['claim', '5', '--repo', REPO], deps), EXIT_CODES.CLAIM_LOST);
  assert.match(stderr.text(), /recorded review date is due/);
  assert.equal(writes.length, 0);
});

test('claim: unknown native dependencies refuse without writing', async () => {
  const { deps } = claimDeps({ comments: [] });
  const baseGh = deps.gh;
  let writes = 0;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'api') && args[1] === `repos/${REPO}/issues/5/dependencies/blocked_by`) return { status: 1, stdout: '', stderr: 'forbidden' };
    if (isCmd(args, 'issue', 'comment') || isCmd(args, 'issue', 'edit')) writes++;
    return baseGh(args, opts);
  };
  assert.equal(await run(['claim', '5', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.equal(writes, 0);
});

test('claim: a due review cannot clear a waiting label without explicit time-only metadata', async () => {
  const { deps } = claimDeps({ comments: [] });
  const base = deps.gh;
  let writes = 0;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'api') && args[1] === `repos/${REPO}/issues/5`) return okJson({
      number: 5, state: 'open', body: 'Artifact still required.\nReview by: 2026-09-20', labels: [{ name: 'waiting' }],
    });
    if (isCmd(args, 'issue', 'comment') || isCmd(args, 'issue', 'edit')) writes += 1;
    return base(args, opts);
  };
  assert.equal(await run(['claim', '5', '--repo', REPO], deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(writes, 0);
});

test('claim fetches the named wait dependency even after it leaves the native blocker list', async () => {
  const comments = [];
  const { deps } = makeDeps({ git: claimGitMock(), gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({ number: 5, state: 'open', title: 'task', labels: ['waiting'], body: '<!-- track-work:wait\nreason: prerequisite\nresolution: prerequisite result\ndependency: 9\n-->', html_url: `https://github.com/${REPO}/issues/5`, url: `https://api.github.com/repos/${REPO}/issues/5` })],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5/dependencies/blocked_by`, okJson([])],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/9`, okJson({ number: 9, state: 'closed', title: 'resolved prerequisite', body: '', labels: [] })],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      comments.push({ body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:00:01Z' });
      return { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' };
    }],
  ]) });
  assert.equal(await run(['claim', '5', '--repo', REPO], deps), EXIT_CODES.OK);
});

test('claim: unrelated comments do not renew claimant activity', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const { deps, stdout } = claimDeps({ comments: [
    { body: `Log · claimed: feature-y · widgets · checkout-1a2b3c4d\nClaim token: ${token}`, created_at: '2026-09-25T05:00:00Z' },
    { body: 'An unrelated person commented', created_at: '2026-09-25T11:55:00Z' },
  ] });
  assert.equal(await run(['lease', '5', '--json', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(JSON.parse(stdout.text()).active.lastActivityAt, '2026-09-25T05:00:00.000Z');
});

test('owner command replaces only its body field and requires an acknowledgement receipt', async () => {
  const existingBody = '## Acceptance criteria\n- [ ] AC1: remain pending\n\n<!-- track-work:delivery-owner\nowner: Old owner\nnext: old action\nacknowledged: https://github.com/acme/widgets/issues/5#issuecomment-1\n-->';
  let currentBody = existingBody;
  const { deps } = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, () => okJson({ number: 5, state: 'open', title: 'task', labels: [], body: currentBody })],
    [(a) => isCmd(a, 'issue', 'edit'), (a) => {
      const bodyPath = a[a.indexOf('--body-file') + 1];
      const body = fs.readFileSync(bodyPath, 'utf8');
      assert.match(body, /owner: New owner/);
      assert.match(body, /acknowledged: https:\/\/github\.com\/acme\/widgets\/issues\/5#issuecomment-2/);
      assert.match(body, /AC1: remain pending/);
      currentBody = body;
      return { status: 0, stdout: '', stderr: '' };
    }],
  ]) });
  assert.equal(parseDeliveryOwner(existingBody).owner, 'Old owner');
  assert.equal(await run(['owner', '5', '--owner', 'New owner', '--next', 'resume AC1', '--acknowledged', 'https://github.com/acme/widgets/issues/5#issuecomment-2', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(await run(['owner', '5', '--owner', 'New owner', '--repo', REPO], deps), EXIT_CODES.USAGE_ERROR);
});

test('claim: an active claim with the same identity is treated as ours and posts no new comment', async () => {
  const { deps, stdout } = claimDeps({
    comments: [{ body: 'Log · claimed: feature-x · widgets', created_at: '2026-09-25T11:59:00Z', html_url: 'https://x/1' }],
  });
  let commentPosted = false;
  const baseGh = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'issue', 'comment')) commentPosted = true;
    return baseGh(args, opts);
  };
  const code = await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /already claimed by you — carrying on/);
  assert.equal(commentPosted, false, 'must not post a duplicate claim comment');
});

test('claim: a token-bearing claim still parses as the active identity', async () => {
  const { deps, stdout } = claimDeps({
    comments: [{ body: 'Log · claimed: feature-x · widgets\nClaim token: 11111111-1111-4111-8111-111111111111', created_at: '2026-09-25T11:59:00Z', html_url: 'https://x/1' }],
  });
  const code = await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /already claimed by you — carrying on/);
});

test('claim: a late handoff from a prior claim cannot release the newer claimant', async () => {
  const oldToken = '11111111-1111-4111-8111-111111111111';
  const currentToken = '22222222-2222-4222-8222-222222222222';
  const comments = [
    { body: `Log · claimed: old-worker · widgets\nClaim token: ${oldToken}`, created_at: '2026-09-25T10:00:00Z' },
    { body: `Log · claimed: current-worker · widgets\nClaim token: ${currentToken}`, created_at: '2026-09-25T11:00:00Z' },
    { body: `Log · handoff: old worker stopped\nClaim token: ${oldToken}\nClaim identity: old-worker · widgets`, created_at: '2026-09-25T11:30:00Z' },
  ];
  const { deps } = claimDeps({ comments });
  let writes = 0;
  const base = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'issue', 'comment')) writes++;
    return base(args, opts);
  };
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'third-worker · widgets'], deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(writes, 0);
});

test('claim race: B read before A posted, A posts and confirms, then B posts and confirms; only A is told it holds the claim', async () => {
  const { codeA, codeB, final } = await runClaimRace(['B.read', 'A.read', 'A.post', 'A.confirm', 'B.post', 'B.confirm']);
  assert.equal(codeA, EXIT_CODES.OK);
  assert.equal(codeB, EXIT_CODES.CLAIM_LOST);
  assert.equal(final.identity, 'worker-a · widgets', 'every later reader still sees A as the holder');
});

test('claim race: whatever order two sessions read and write in, at most one is told it holds the claim, and it is the one every reader sees', async () => {
  const steps = { A: ['A.read', 'A.post', 'A.confirm'], B: ['B.read', 'B.post', 'B.confirm'] };
  const orders = [];
  const weave = (a, b, acc) => {
    if (!a.length && !b.length) { orders.push(acc); return; }
    if (a.length) weave(a.slice(1), b, [...acc, a[0]]);
    if (b.length) weave(a, b.slice(1), [...acc, b[0]]);
  };
  weave(steps.A, steps.B, []);
  assert.equal(orders.length, 20);
  const written = [];
  for (const order of orders) {
    const { codeA, codeB, final, postedBodies } = await runClaimRace(order);
    const label = order.join(' ');
    const winners = [['A', codeA], ['B', codeB]].filter(([, code]) => code === EXIT_CODES.OK).map(([name]) => name);
    assert.ok(winners.length <= 1, `both told they hold the claim: ${label}`);
    assert.equal(winners.length, 1, `nobody holds the claim: ${label}`);
    assert.equal(final.identity, `worker-${winners[0].toLowerCase()} · widgets`, `the holder is not the active claim: ${label}`);
    for (const code of [codeA, codeB]) assert.ok([EXIT_CODES.OK, EXIT_CODES.CLAIM_LOST].includes(code), `unexpected exit ${code}: ${label}`);
    written.push(...postedBodies);
  }
  for (const body of written) assert.match(body, /^Claim rule: first-holds$/m, 'claim writes the first-holds line');
});

test('claim: distinct checkouts with the same branch and basename do not collide', async () => {
  const { deps, stderr } = claimDeps({
    git: claimGitMock({ toplevel: '/other/widgets' }),
    comments: [{ body: 'Log · claimed: feature-x · widgets · checkout-legacy', created_at: '2026-09-25T11:59:00Z', html_url: 'https://x/1' }],
  });
  const code = await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps);
  assert.equal(code, EXIT_CODES.CLAIM_LOST);
  assert.match(stderr.text(), /was already claimed by feature-x · widgets · checkout-legacy/);
});

test('claim: exits 4 when another session holds the claim, naming the handoff routes, without telling the owner to arbitrate', async () => {
  const { deps, stderr } = claimDeps({
    comments: [{ body: 'Log · claimed: other-branch · other-repo', created_at: '2026-09-25T11:59:00Z', html_url: 'https://x/1' }],
  });
  const code = await run(['claim', '5', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.CLAIM_LOST);
  const text = stderr.text();
  assert.match(text, /was already claimed by other-branch · other-repo at 2026-09-25T11:59:00Z/);
  assert.match(text, /ask the claimant to hand off/);
  assert.match(text, /session gone/);
  assert.doesNotMatch(text, /re-run claim|idle 6 hours|days quiet/);
  assert.doesNotMatch(text, /arbitrate/);
});

test('claim: a foreign claim on a later array page blocks the write', async () => {
  const foreign = { body: 'Log · claimed: other-branch · other-repo', created_at: '2026-09-25T11:59:00Z' };
  const { deps, stderr } = makeDeps({
    git: claimGitMock(),
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({ number: 5, state: 'open', title: 'task', body: '', labels: [], html_url: `https://github.com/${REPO}/issues/5`, url: `https://api.github.com/repos/${REPO}/issues/5` })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5/dependencies/blocked_by`, okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), rawArrayPages([[], [foreign]])],
      [(a) => isCmd(a, 'issue', 'comment'), () => { throw new Error('must not write after a foreign claim'); }],
    ]),
  });
  assert.equal(await run(['claim', '5', '--repo', REPO], deps), EXIT_CODES.CLAIM_LOST);
  assert.match(stderr.text(), /was already claimed by other-branch · other-repo/);
  assert.equal(deps.gh.calls.filter((args) => isCmd(args, 'issue', 'comment')).length, 0);
});

test('claim: a malformed later comments page cannot authorize a write', async () => {
  const { deps } = makeDeps({
    git: claimGitMock(),
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({ number: 5, state: 'open', title: 'task', body: '', labels: [] })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5/dependencies/blocked_by`, okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), { status: 0, stdout: '[][', stderr: '' }],
      [(a) => isCmd(a, 'issue', 'comment'), () => { throw new Error('must not write after a malformed page'); }],
    ]),
  });
  assert.equal(await run(['claim', '5', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  assert.equal(deps.gh.calls.filter((args) => isCmd(args, 'issue', 'comment')).length, 0);
});

test('claim: partial stdout from a failed page request cannot authorize a write', async () => {
  const foreign = { body: 'Log · claimed: other-branch · other-repo', created_at: '2026-09-25T11:59:00Z' };
  const partial = rawArrayPages([[], [foreign]], { status: 1, stderr: 'pagination request failed' });
  const { deps } = makeDeps({
    git: claimGitMock(),
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({ number: 5, state: 'open', title: 'task', body: '', labels: [] })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5/dependencies/blocked_by`, okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), partial],
      [(a) => isCmd(a, 'issue', 'comment'), () => { throw new Error('must not write after a failed read'); }],
    ]),
  });
  assert.equal(await run(['claim', '5', '--repo', REPO], deps), EXIT_CODES.GH_FAILURE);
  assert.equal(deps.gh.calls.filter((args) => isCmd(args, 'issue', 'comment')).length, 0);
});

test('claim: a claim quiet for staleClaimDays or more is held, not taken over', async () => {
  const oldTs = '2026-09-20T12:00:00Z'; // 5 days before the fixed `now` of 2026-09-25T12:00:00Z
  const { deps, stderr } = claimDeps({
    comments: [{ body: 'Log · claimed: other-branch · other-repo', created_at: oldTs, html_url: 'https://x/1' }],
  });
  const code = await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps);
  assert.equal(code, EXIT_CODES.CLAIM_LOST);
  assert.match(stderr.text(), /already claimed by other-branch · other-repo/);
  assert.equal(deps.gh.calls.some((args) => isCmd(args, 'issue', 'comment')), false);
});

test('claim: the 6-hour mark changes nothing: 5h59m59s and 6h are both held, with no branch lookup', async () => {
  for (const claimedAt of ['2026-09-25T06:00:01Z', '2026-09-25T06:00:00Z']) {
    const r = idleClaimDeps({ claimedAt, commits: () => okJson([]) });
    assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], r.deps), EXIT_CODES.CLAIM_LOST, claimedAt);
    assert.equal(r.posted(), undefined, claimedAt);
    assert.equal(r.deps.gh.calls.some((args) => args[1]?.includes('/commits?')), false, claimedAt);
  }
});

test('claim: an unpushed claimant branch (commits lookup 404/422) is not proven idle, so the claim holds', async () => {
  const { deps, posted } = idleClaimDeps({ claimedAt: '2026-09-25T05:00:00Z', commits: () => ({ status: 1, stdout: '', stderr: 'gh: No commit found for the provided \'sha\' (HTTP 422)' }) });
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(posted(), undefined);
});

test('claim: an unidentifiable claimant branch (e.g. no branch) holds through the idle window', async () => {
  const { deps } = claimDeps({ comments: [
    { body: 'Log · claimed: no branch · widgets', created_at: '2026-09-25T05:00:00Z' },
  ] });
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(deps.gh.calls.some((args) => isCmd(args, 'issue', 'comment')), false);
});

test('claim: a claimant without genuine checkout-branch metadata keeps its claim through the idle window and is never looked up as a branch', async () => {
  for (const claimant of [
    'example-a-worker-b',
    'feature-y · widgets',
    'no branch · widgets',
    'feature-y · widgets · checkout-1',
    'main · widgets · checkout-1a2b3c4d',
    'master · widgets · checkout-1a2b3c4d',
    'HEAD · widgets · checkout-1a2b3c4d',
    'no branch · widgets · checkout-1a2b3c4d',
  ]) {
    const r = await idleAttempt({ claimant, commits: () => NOT_FOUND });
    assert.equal(r.code, EXIT_CODES.CLAIM_LOST, claimant);
    assert.equal(r.posted, undefined, claimant);
    assert.deepEqual(r.lookups, [], `${claimant} must not be looked up as a branch`);
    assert.match(r.stderr, /already claimed by/, claimant);
  }
});

test('claim: no branch-activity answer, missing or unusable, is ever asked for or enables a takeover', async () => {
  const unusable = [
    ['branch missing (404)', () => NOT_FOUND],
    ['no commit for the ref (422)', () => ({ status: 1, stdout: '', stderr: 'gh: No commit found for the provided \'sha\' (HTTP 422)' })],
    ['empty success body', () => ({ status: 0, stdout: '', stderr: '' })],
    ['not an array', () => okJson({})],
    ['commit without a date', () => okJson([{ sha: 'x', commit: {} }])],
    ['only a commit older than the window', () => okJson([{ sha: 'x', commit: { committer: { date: '2026-09-24T00:00:00Z' } } }])],
    ['server error', () => ({ status: 1, stdout: '', stderr: 'HTTP 500' })],
  ];
  for (const [why, commits] of unusable) {
    const r = await idleAttempt({ claimant: 'feature-y · widgets · checkout-1a2b3c4d', commits });
    assert.equal(r.code, EXIT_CODES.CLAIM_LOST, why);
    assert.equal(r.posted, undefined, why);
    assert.equal(r.lookups.length, 0, why);
  }
});

test('claim: a claimant on genuine checkout metadata with no recent commits is no longer taken over at the idle mark', async () => {
  const r = await idleAttempt({ claimant: 'feature-y · widgets · checkout-1a2b3c4d' });
  assert.equal(r.code, EXIT_CODES.CLAIM_LOST, r.stderr);
  assert.equal(r.posted, undefined);
  assert.equal(r.lookups.length, 0);
});

test('claim: a quiet-stale claim is held for a --as label, a reserved branch and a missing branch', async () => {
  for (const claimant of ['example-a-worker-b', 'no branch · widgets', 'main · widgets · checkout-1a2b3c4d', 'feature-y · widgets · checkout-1a2b3c4d']) {
    const r = await idleAttempt({ claimant, claimedAt: '2026-09-20T12:00:00Z', commits: () => NOT_FOUND });
    assert.equal(r.code, EXIT_CODES.CLAIM_LOST, claimant);
    assert.equal(r.posted, undefined, claimant);
    assert.deepEqual(r.lookups, [], claimant);
  }
});

test('claim: holds name the evidence handoff route, and a third party releases the claim only with its identity and token', async () => {
  for (const [claimant, quoted, commits] of [
    ['example-a-worker-b', 'example-a-worker-b', () => NOT_FOUND],
    ['feature-y · widgets · checkout-1a2b3c4d', `'feature-y · widgets · checkout-1a2b3c4d'`, () => NOT_FOUND],
  ]) {
    const held = await idleAttempt({ claimant, commits });
    assert.equal(held.code, EXIT_CODES.CLAIM_LOST, claimant);
    assert.ok(held.stderr.includes('`lease 5 --json`'), held.stderr);
    assert.ok(held.stderr.includes(`\`log 5 handoff 'stopped (session gone): <session, state, source, time>; next: ...; uncommitted: ...' --as ${quoted} --claim-token '<token>'\``), held.stderr);
    assert.match(held.stderr, /session gone/);
    assert.doesNotMatch(held.stderr, /quiet 3 days/);
  }

  const claimant = 'example-a-worker-b';
  const { deps, stdout } = claimDeps({
    comments: [{ body: `Log · claimed: ${claimant}\nClaim token: ${IDLE_TOKEN}`, created_at: '2026-09-25T05:00:00Z' }],
  });
  const text = 'stopped; next: continue review; uncommitted: none';
  const takeOver = () => run(['claim', '5', '--repo', REPO, '--as', 'third · widgets'], deps);
  assert.equal(await takeOver(), EXIT_CODES.CLAIM_LOST, 'the label claim is held');

  // Without the claimant's identity (the third party's own checkout identity) or with the wrong token: refused.
  assert.equal(await run(['log', '5', 'handoff', text, '--repo', REPO], deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(await run(['log', '5', 'handoff', text, '--as', claimant, '--claim-token', '22222222-2222-4222-8222-222222222222', '--repo', REPO], deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(await takeOver(), EXIT_CODES.CLAIM_LOST, 'still held after the refused handoffs');

  assert.equal(await run(['lease', '5', '--json', '--repo', REPO], deps), EXIT_CODES.OK);
  const lease = JSON.parse(stdout.text().trim().split('\n').at(-1));
  assert.deepEqual([lease.active.identity, lease.active.token], [claimant, IDLE_TOKEN]);
  assert.equal(await run(['log', '5', 'handoff', text, '--as', claimant, '--claim-token', lease.active.token, '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(await takeOver(), EXIT_CODES.OK, 'the released claim can be claimed');
});

test('claim: the printed handoff command quotes a hostile claimant identity so a shell runs nothing from it', async () => {
  const hostile = 'evil" $(echo PWNED) `echo PWNED` \\ it\'s';
  const held = await idleAttempt({ claimant: hostile });
  assert.equal(held.code, EXIT_CODES.CLAIM_LOST);
  const printed = held.stderr.match(/run `(log 5 handoff .*?)`(?:\.|$)/m)?.[1];
  assert.ok(printed, held.stderr);
  const shell = spawnSync('/bin/sh', ['-c', `printf '%s\\n' ${printed}`], { encoding: 'utf8' });
  assert.equal(shell.status, 0, shell.stderr);
  assert.deepEqual(shell.stdout.split('\n').slice(0, -1), ['log', '5', 'handoff', 'stopped (session gone): <session, state, source, time>; next: ...; uncommitted: ...', '--as', hostile, '--claim-token', '<token>']);
});

test('claim: a past-stale claim is held whatever a branch lookup would say, and keeps the handoff route', async () => {
  const claimant = 'feature-y · widgets · checkout-1a2b3c4d';
  const stale = await idleAttempt({ claimant, claimedAt: '2026-09-20T12:00:00Z', commits: () => ({ status: 1, stdout: '', stderr: 'HTTP 500' }) });
  assert.equal(stale.code, EXIT_CODES.CLAIM_LOST);
  assert.doesNotMatch(stale.stderr, /retry when GitHub answers|quiet 3 days/);
  assert.ok(stale.stderr.includes(`--as 'feature-y · widgets · checkout-1a2b3c4d' --claim-token '<token>'`), stale.stderr);
  assert.deepEqual(stale.lookups, []);
  assert.equal(stale.posted, undefined);
});

test('eligible gives the same answer as claim for idle and quiet claims: a confirmed conflict, with no branch lookup', async () => {
  const argv = ['eligible', '5', '--json', '--repo', REPO, '--as', 'feature-x · widgets'];
  for (const [claimant, commits] of [
    ['example-a-worker-b', () => NOT_FOUND],
    ['feature-y · widgets · checkout-1a2b3c4d', () => NOT_FOUND],
    ['feature-y · widgets · checkout-1a2b3c4d', () => okJson([])],
  ]) {
    const r = await idleAttempt({ argv, claimant, commits });
    assert.equal(r.code, EXIT_CODES.CLAIM_LOST, claimant);
    assert.deepEqual([JSON.parse(r.stdout).claimable, JSON.parse(r.stdout).claimStatus], [false, 'active-claim'], claimant);
    assert.deepEqual(r.lookups, [], claimant);
  }
});

test('claim: a claim posted before the last handoff does not count against us', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const { deps, stdout } = claimDeps({
    comments: [
      { body: `Log · claimed: stale-branch · stale-repo\nClaim token: ${token}`, created_at: '2026-09-25T09:00:00Z', html_url: 'https://x/50' },
      { body: `Log · handoff: stopped here, next step is X, no uncommitted work\nClaim token: ${token}\nClaim identity: stale-branch · stale-repo`, created_at: '2026-09-25T10:00:00Z', html_url: 'https://x/60' },
    ],
  });
  const code = await run(['claim', '5', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /Claimed #5/);
});

test('claim: --as sets a custom identity instead of the git branch', async () => {
  const { deps } = claimDeps({ comments: [] });
  let postedBody;
  const baseGh = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'issue', 'comment')) postedBody = args[args.indexOf('--body') + 1];
    return baseGh(args, opts);
  };
  const code = await run(['claim', '5', '--as', 'agent-42', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  // A bare label is kept verbatim so later log/handoff/eligible calls match from any checkout.
  assert.match(postedBody, /^Log · claimed: agent-42\nClaim token: [0-9a-f-]{36}\nClaim rule: first-holds$/);
});

test('claim: --as is kept verbatim, with or without a " · " separator and with or without git', async () => {
  const explicit = claimDeps({ comments: [] });
  assert.equal(await run(['claim', '5', '--as', 'feature-z · session-9', '--repo', REPO], explicit.deps), EXIT_CODES.OK);
  assert.match(explicit.deps.gh.calls.find((a) => isCmd(a, 'issue', 'comment'))[a_bodyIndex(explicit)], /^Log · claimed: feature-z · session-9\n/);
  const noGit = claimDeps({ comments: [], git: claimGitMock({ fail: true }) });
  assert.equal(await run(['claim', '5', '--as', 'agent-42', '--repo', REPO], noGit.deps), EXIT_CODES.OK);
  assert.match(noGit.deps.gh.calls.find((a) => isCmd(a, 'issue', 'comment'))[a_bodyIndex(noGit)], /^Log · claimed: agent-42\n/);
});

test('claim: an older claim made with a bare --as label is never looked up as a git branch', async () => {
  // Before the fix the text before " · " (here the whole label) was queried as a branch name.
  const { deps } = claimDeps({ comments: [{ body: 'Log · claimed: agent-42\nClaim token: tok-bare', created_at: '2026-09-25T05:00:00Z', html_url: 'https://x/1' }] });
  const calls = [];
  const baseGh = deps.gh;
  deps.gh = (args, opts) => { calls.push(args); return baseGh(args, opts); };
  deps.gh.calls = calls;
  // Idle for 7h but a label claim: it holds (no idle takeover) and the label is never queried as a branch.
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(calls.some((a) => a[1]?.includes('sha=agent-42')), false);
});

test('claim: falls back to "no branch · <cwd>" when not in a git repo', async () => {
  const { deps, repoDir } = claimDeps({ comments: [], git: claimGitMock({ fail: true }) });
  let postedBody;
  const baseGh = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'issue', 'comment')) postedBody = args[args.indexOf('--body') + 1];
    return baseGh(args, opts);
  };
  const code = await run(['claim', '5', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(postedBody, new RegExp(`^Log · claimed: no branch · ${basename(repoDir)}\\nClaim token: [0-9a-f-]{36}\\nClaim rule: first-holds$`));
});

test('claim --dry-run: prints the would-be comment and never posts it', async () => {
  const { deps, stdout } = claimDeps({ comments: [] });
  let called = false;
  const baseGh = deps.gh;
  deps.gh = (args, opts) => {
    if (isCmd(args, 'issue', 'comment')) called = true;
    return baseGh(args, opts);
  };
  const code = await run(['claim', '5', '--repo', REPO, '--dry-run'], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /gh issue comment/);
  assert.equal(called, false);
});

test('log: a handoff missing "uncommitted" warns for that word only', async () => {
  const identity = 'feature-x · widgets';
  const token = '11111111-1111-4111-8111-111111111111';
  const comments = [{ body: `Log · claimed: ${identity}\nClaim token: ${token}`, created_at: '2026-09-25T11:00:00Z' }];
  const { deps, stdout, stderr } = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({ number: 5, state: 'open', title: 'task', body: '', labels: [], html_url: `https://github.com/${REPO}/issues/5`, url: `https://api.github.com/repos/${REPO}/issues/5` })],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      comments.push({ body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:00:00Z' });
      return { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' };
    }],
  ]) });
  const code = await run(['log', '5', 'handoff', 'I stopped after the fix; next agent should verify it', '--as', identity, '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.ok(stdout.text().startsWith('Your claim on #5 is released.'), stdout.text());
  assert.match(stderr.text(), /doesn't mention "uncommitted"/);
  assert.doesNotMatch(stderr.text(), /doesn't mention "stopped"/);
  assert.doesNotMatch(stderr.text(), /doesn't mention "next"/);
});

test('log: stable blocker key deduplicates reworded comments across workers', async () => {
  const comments = [];
  let writes = 0;
  const { deps } = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      writes++;
      comments.push({ body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:00:00Z' });
      return { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' };
    }],
  ]) });
  assert.equal(await run(['log', '5', 'blocked', 'provider has not returned artifact', '--blocker-key', 'provider:video-7', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(await run(['log', '5', 'blocked', 'still waiting on provider', '--blocker-key', 'provider:video-7', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(writes, 1);
  assert.match(comments[0].body, /Blocker key: provider:video-7/);
});

test('handoff comment cannot release another claimant and owner handoff carries the current token', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const comments = [{ body: `Log · claimed: other-branch · other-repo\nClaim token: ${token}`, created_at: '2026-09-25T11:00:00Z' }];
  const { deps, stdout } = makeDeps({ git: claimGitMock(), gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({ number: 5, state: 'open', title: 'task', body: '', labels: [], html_url: `https://github.com/${REPO}/issues/5`, url: `https://api.github.com/repos/${REPO}/issues/5` })],
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5/dependencies/blocked_by`, okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      comments.push({ body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:00:00Z' });
      return { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' };
    }],
  ]) });
  assert.equal(await run(['log', '5', 'handoff', 'stopped; next step is review; no uncommitted work', '--as', 'feature-x · widgets', '--repo', REPO], deps), EXIT_CODES.CLAIM_LOST);
  comments[0] = { body: `Log · claimed: feature-x · widgets\nClaim token: ${token}`, created_at: '2026-09-25T11:00:00Z' };
  assert.equal(await run(['log', '5', 'handoff', 'stopped; next step is review; no uncommitted work', '--as', 'feature-x · widgets', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(comments.at(-1).body, new RegExp(`Claim token: ${token}`));
  assert.ok(stdout.text().startsWith('Your claim on #5 is released.'));
});

test('handoff already recorded leads with the released claim state', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const nextToken = '22222222-2222-4222-8222-222222222222';
  const identity = 'feature-x · widgets';
  const text = 'stopped; next step is review; no uncommitted work';
  const key = createHash('sha256').update(`${REPO}\0${5}\0handoff\0${text}`).digest('hex').slice(0, 16);
  const comments = [
    { body: `Log · claimed: ${identity}\nClaim token: ${token}`, created_at: '2026-09-25T11:00:00Z' },
    { body: `Log · handoff: ${text}\nLog key: ${key}\nClaim token: ${token}\nClaim identity: ${identity}`, created_at: '2026-09-25T11:30:00Z' },
    { body: `Log · claimed: next-worker · widgets\nClaim token: ${nextToken}`, created_at: '2026-09-25T11:45:00Z' },
  ];
  const { deps, stdout } = makeDeps({ git: claimGitMock(), gh: routerGh([
    [(args) => isCmd(args, 'api') && args[1] === `repos/${REPO}/issues/5`, okJson({ number: 5, state: 'open', title: 'task', body: '', labels: [], html_url: `https://github.com/${REPO}/issues/5`, url: `https://api.github.com/repos/${REPO}/issues/5` })],
    [(args) => isCmd(args, 'api') && args[1].includes('/timeline'), okJson([])],
    [(args) => isCmd(args, 'api') && args[1].includes('/comments'), () => okJson(comments)],
  ]) });
  assert.equal(await run(['log', '5', 'handoff', text, '--as', identity, '--repo', REPO], deps), EXIT_CODES.OK);
  assert.ok(stdout.text().startsWith('Your claim on #5 is released.'), stdout.text());
  assert.match(stdout.text(), /Current claim: next-worker · widgets/);
  assert.equal(deps.gh.calls.filter((args) => isCmd(args, 'issue', 'comment')).length, 0);
});

test('log progress/status are refused with routing guidance and no GitHub calls', async (t) => {
  for (const event of ['progress', 'status']) {
    await t.test(event, async () => {
      const { deps, stderr } = makeDeps({ gh: routerGh([]) });
      assert.equal(await run(['log', '5', event, 'I am making progress', '--repo', REPO], deps), EXIT_CODES.USAGE_ERROR);
      assert.match(stderr.text(), /progress belongs in the issue body/);
      assert.match(stderr.text(), /`finding` for changed understanding/);
      assert.match(stderr.text(), /`handoff` releases your claim/);
      assert.equal(deps.gh.calls.length, 0);
    });
  }
});

test('handoff retries an unbound same-key comment and confirms the bound token is released', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const text = 'stopped; next step is review; no uncommitted work';
  const key = createHash('sha256').update(`${REPO}\0${5}\0handoff\0${text}`).digest('hex').slice(0, 16);
  const comments = [
    { body: `Log · claimed: feature-x · widgets\nClaim token: ${token}`, created_at: '2026-09-25T11:00:00Z' },
    { body: `Log · handoff: ${text}\nLog key: ${key}`, created_at: '2026-09-25T11:30:00Z' },
  ];
  const { deps, stdout } = makeDeps({ git: claimGitMock(), gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({ number: 5, state: 'open', title: 'task', body: '', labels: [], html_url: `https://github.com/${REPO}/issues/5`, url: `https://api.github.com/repos/${REPO}/issues/5` })],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      comments.push({ body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:00:00Z' });
      return { status: 0, stdout: 'https://x/2\n', stderr: '' };
    }],
  ]) });
  assert.equal(await run(['log', '5', 'handoff', text, '--as', 'feature-x · widgets', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(comments.at(-1).body, new RegExp(`Claim token: ${token}`));
  assert.ok(stdout.text().startsWith('Your claim on #5 is released.'));
  assert.equal(activeClaimStatus(comments)?.token, undefined);
});

test('handoff write without a confirming readback does not report success', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const comments = [{ body: `Log · claimed: feature-x · widgets\nClaim token: ${token}`, created_at: '2026-09-25T11:00:00Z' }];
  const { deps } = makeDeps({ git: claimGitMock(), gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({ number: 5, state: 'open', title: 'task', body: '', labels: [], html_url: `https://github.com/${REPO}/issues/5`, url: `https://api.github.com/repos/${REPO}/issues/5` })],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), () => ({ status: 0, stdout: 'https://x/2\n', stderr: '' })],
  ]) });
  assert.equal(await run(['log', '5', 'handoff', 'stopped; next step is review; no uncommitted work', '--as', 'feature-x · widgets', '--repo', REPO], deps), EXIT_CODES.MUTATION_RECONCILE_REQUIRED);
});

test('old claim tokens cannot append activity after the issue reopens', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const { deps } = claimDeps({
    comments: [{ body: `Log · claimed: previous-worker · widgets\nClaim token: ${token}`, created_at: '2026-09-25T11:00:00Z' }],
    timelines: [{ event: 'reopened', created_at: '2026-09-25T11:30:00Z' }],
  });
  assert.equal(await run(['log', '5', 'finding', 'old session activity', '--as', 'previous-worker · widgets', '--claim-token', token, '--repo', REPO], deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(deps.gh.calls.some((args) => isCmd(args, 'issue', 'comment')), false);
});

test('state may be recorded when the only claim predates the latest reopen', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const harness = stateHarness(
    [{ body: `Log · claimed: previous-worker · widgets\nClaim token: ${token}`, created_at: '2026-09-25T11:00:00Z' }],
    'open',
    [{ event: 'reopened', created_at: '2026-09-25T11:30:00Z' }],
  );
  assert.equal(await harness.state('ready'), EXIT_CODES.OK, harness.stdout.text());
  assert.equal(harness.posted.length, 1);
  assert.match(harness.posted[0], /Next state: ready/);
});

test('log: a verified line naming an AC with no URL warns', async () => {
  const { deps, stdout } = makeDeps({ gh: routerGh([emptyComments, [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]) });
  const text = 'AC1: confirmed working\nAC2: confirmed at https://example.com/proof';
  const code = await run(['log', '5', 'verified', text, '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  const out = stdout.text();
  assert.match(out, /"AC1: confirmed working" names an AC but has no URL/);
  assert.doesNotMatch(out, /"AC2:.*has no URL/);
  assert.match(out, /"AC2: confirmed at https:\/\/example\.com\/proof" names an AC without a pass marker/);
});

test('log: a verified line with two criteria warns that only the first counts', async () => {
  const { deps, stdout } = makeDeps({ gh: routerGh([emptyComments, [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]) });
  const text = 'AC1 ✔ and AC2 ✔ refresh test passed https://github.com/acme/widgets/actions/runs/1';
  assert.equal(await run(['log', '5', 'verified', text, '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(stdout.text(), /names 2 criteria on one line; only AC1 counts as proof/);
  assert.match(stdout.text(), /one `ACn ✔ [^`]*` per line/);
});

test('log: a line naming several criteria with one marker warns which one counts', async () => {
  for (const [text, counted] of [
    ['AC1, AC2 ✔ refresh and page checked https://github.com/acme/widgets/actions/runs/1', '2'],
    ['AC1 ✔ refresh checked, same run covers AC2 https://github.com/acme/widgets/actions/runs/1', '1'],
  ]) {
    const { deps, stdout } = makeDeps({ gh: routerGh([emptyComments, [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]) });
    assert.equal(await run(['log', '5', 'verified', text, '--repo', REPO], deps), EXIT_CODES.OK);
    assert.match(stdout.text(), new RegExp(`names 2 criteria on one line; only AC${counted} counts as proof`));
  }
});

test('log: lowercase criteria on one line are posted without crashing', async () => {
  let posted = null;
  const { deps } = makeDeps({ gh: routerGh([emptyComments, [(a) => isCmd(a, 'issue', 'comment'), (a) => {
    posted = a[a.indexOf('--body') + 1];
    return { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' };
  }]]) });
  const text = 'ac1 ✔ page checked https://x.example/1 ac2 ✔ page checked https://x.example/2';
  assert.equal(await run(['log', '5', 'verified', text, '--repo', REPO], deps), EXIT_CODES.OK);
  assert.ok(posted, 'the comment is still posted');
});

test('log: a commit link whose SHA contains ac and digits is not a second criterion', async () => {
  const { deps, stdout } = makeDeps({ gh: routerGh([emptyComments, [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]) });
  const text = 'AC1 ✔ refresh page checked https://github.com/acme/widgets/commit/9fac12d';
  assert.equal(await run(['log', '5', 'verified', text, '--repo', REPO], deps), EXIT_CODES.OK);
  assert.doesNotMatch(stdout.text(), /criteria on one line/);
});

test('log: one criterion per line gets no two-criteria warning', async () => {
  const { deps, stdout } = makeDeps({ gh: routerGh([emptyComments, [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]) });
  const text = 'AC1 ✔ refresh test passed https://github.com/acme/widgets/actions/runs/1\nAC2 ✔ page check observed https://github.com/acme/widgets/actions/runs/2';
  assert.equal(await run(['log', '5', 'verified', text, '--repo', REPO], deps), EXIT_CODES.OK);
  assert.doesNotMatch(stdout.text(), /criteria on one line/);
});

test('log: a passing AC with only a URL warns about missing observation context', async () => {
  const { deps, stdout } = makeDeps({ gh: routerGh([emptyComments, [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/1\n', stderr: '' }]]) });
  const code = await run(['log', '5', 'verified', 'AC1 ✔ https://example.com/proof', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.match(stdout.text(), /has no observation context/);
});

test('log: a pre-write comments read failure remains retryable', async () => {
  const { deps } = makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), { status: 1, stdout: '', stderr: 'network unavailable' }],
      [(a) => isCmd(a, 'issue', 'comment'), () => { throw new Error('must not write after a failed read'); }],
    ]),
  });
  const code = await run(['log', '5', 'finding', 'the read should be retried', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.GH_FAILURE);
});

test('log: retry after an accepted ambiguous write does not duplicate the log entry', async () => {
  const comments = [];
  let attempts = 0;
  const { deps } = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments)],
    [(a) => isCmd(a, 'issue', 'comment'), (a) => {
      attempts++;
      comments.push({ body: a[a.indexOf('--body') + 1], created_at: '2026-09-25T12:00:00Z', html_url: 'https://x/log' });
      return attempts === 1 ? { status: 1, stdout: '', stderr: 'connection reset' } : { status: 0, stdout: 'https://x/log\n', stderr: '' };
    }],
  ]) });
  assert.equal(await run(['log', '5', 'finding', 'the retry path is covered', '--repo', REPO], deps), EXIT_CODES.MUTATION_RECONCILE_REQUIRED);
  assert.equal(await run(['log', '5', 'finding', 'the retry path is covered', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.equal(attempts, 1);
});

test('log: supports reading comment text from --text-file', async () => {
  const { deps, repoDir } = makeDeps();
  const textFilePath = join(repoDir, 'comment.md');
  fs.writeFileSync(textFilePath, 'Read from file with `backticks` and details');
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/42/comments`, okJson([])],
    [(a) => isCmd(a, 'issue') && a[1] === 'comment' && a[2] === '42', okJson({ id: 101 })],
  ]);
  const code = await run(['log', '42', 'finding', '--text-file', textFilePath, '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.ok(deps.gh.calls.some((args) => args.includes('--body') && args.some((a) => String(a).includes('Read from file with `backticks` and details'))));
});

test('log: supports reading comment text from stdin via --text-file -', async () => {
  const { deps } = makeDeps();
  deps.readStdin = () => 'Read from stdin with `backticks`';
  deps.gh = routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/42/comments`, okJson([])],
    [(a) => isCmd(a, 'issue') && a[1] === 'comment' && a[2] === '42', okJson({ id: 102 })],
  ]);
  const code = await run(['log', '42', 'finding', '--text-file', '-', '--repo', REPO], deps);
  assert.equal(code, EXIT_CODES.OK);
  assert.ok(deps.gh.calls.some((args) => args.includes('--body') && args.some((a) => String(a).includes('Read from stdin with `backticks`'))));
});

test('claim owner: writes exact versioned tuple, restart resumes and each distinct field conflicts', async (t) => {
  const ctx = claimDeps();
  const argv = ownerArgs(ctx);
  assert.equal(await run(argv, ctx.deps), EXIT_CODES.OK);
  const body = postedClaims(ctx)[0].at(-1);
  const recordedOwner = JSON.parse(body.split('\n').find((line) => line.startsWith('Claim owner: ')).slice(13));
  assert.deepEqual(recordedOwner, { version: 1, ...NATIVE_OWNER });
  fs.writeFileSync(argv.at(-1), JSON.stringify(recordedOwner));
  assert.equal(await run(argv.map((arg) => arg === 'shared display' ? 'renamed display' : arg), ctx.deps), EXIT_CODES.OK);
  assert.equal(postedClaims(ctx).length, 1);
  for (const [field, different] of Object.entries({ provider: 'claude', nativeId: 'chat-two', host: 'host-two', cwd: '/another/widgets', projectId: 'project-two' })) {
    await t.test(field, async () => {
      const fresh = claimDeps({ comments: [{ body: ownerBody(), created_at: '2026-09-25T11:00:00Z' }] });
      assert.equal(await run(ownerArgs(fresh, { ...NATIVE_OWNER, [field]: different }), fresh.deps), EXIT_CODES.CLAIM_LOST);
      assert.equal(postedClaims(fresh).length, 0);
    });
  }
});

test('claim owner: optional configured model round-trips without changing the stable tuple', async () => {
  const ctx = claimDeps();
  const argv = ownerArgs(ctx, { ...NATIVE_OWNER, model: 'gpt-6.2-sol' });
  assert.equal(await run(argv, ctx.deps), EXIT_CODES.OK);
  const body = postedClaims(ctx)[0].at(-1);
  assert.deepEqual(JSON.parse(body.split('\n').find((line) => line.startsWith('Claim owner: ')).slice(13)),
    { version: 1, ...NATIVE_OWNER });
  assert.match(body, /^Claim model: gpt-6\.2-sol$/m);

  const lease = await run(['lease', '5', '--json', '--repo', REPO], ctx.deps);
  assert.equal(lease, EXIT_CODES.OK);
  const active = JSON.parse(ctx.stdout.text().split('\n').find((line) => line.startsWith('{'))).active;
  assert.equal(active.owner.model, 'gpt-6.2-sol');
  assert.equal(await run(ownerArgs(ctx, { ...NATIVE_OWNER, model: 'unknown' }), ctx.deps), EXIT_CODES.OK);
  assert.equal(postedClaims(ctx).length, 1);
});

test('claim owner: the successful launch selection wins and is preserved on resume', async () => {
  const held = claimDeps({ comments: [{
    body: ownerBody({ ...NATIVE_OWNER, nativeId: 'other-chat' }),
    created_at: '2026-09-25T11:00:00Z',
  }] });
  held.deps.env = { TRACK_WORK_CLAIM_MODEL: 'first-selection' };
  assert.equal(await run(ownerArgs(held, { ...NATIVE_OWNER, model: 'file-selection' }), held.deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(postedClaims(held).length, 0);

  const fresh = claimDeps();
  fresh.deps.env = { TRACK_WORK_CLAIM_MODEL: 'second-selection' };
  const argv = ownerArgs(fresh, { ...NATIVE_OWNER, model: 'file-selection' });
  assert.equal(await run(argv, fresh.deps), EXIT_CODES.OK);
  const body = postedClaims(fresh)[0].at(-1);
  assert.match(body, /^Claim model: second-selection$/m);
  assert.doesNotMatch(body, /file-selection|first-selection/);
  fresh.deps.env.TRACK_WORK_CLAIM_MODEL = 'third-selection';
  assert.equal(await run(argv, fresh.deps), EXIT_CODES.OK);
  assert.equal(postedClaims(fresh).length, 1);
});

test('claim owner: malformed launch metadata is unknown and cannot inject claim text', async () => {
  const ctx = claimDeps();
  ctx.deps.env = { TRACK_WORK_CLAIM_MODEL: 'configured-model\nClaim model: injection' };
  assert.equal(await run(ownerArgs(ctx, { ...NATIVE_OWNER, model: 'file-selection' }), ctx.deps), EXIT_CODES.OK);
  const body = postedClaims(ctx)[0].at(-1);
  assert.match(body, /^Claim model: unknown$/m);
  assert.doesNotMatch(body, /injection|file-selection/);
});

test('claim owner: input rejects missing, malformed, extra and relative fields before any GitHub access', async (t) => {
  for (const value of [null, {}, { ...NATIVE_OWNER, cwd: 'relative' }, { ...NATIVE_OWNER, nativeId: '' }, { ...NATIVE_OWNER, host: 'host\nother' }, { ...NATIVE_OWNER, model: 'model\nother' }, { ...NATIVE_OWNER, model: 'model\n' }, { ...NATIVE_OWNER, extra: 'value' }, { ...NATIVE_OWNER, version: 2 }]) {
    await t.test(JSON.stringify(value), async () => {
      const ctx = claimDeps();
      assert.equal(await run(ownerArgs(ctx, value), ctx.deps), EXIT_CODES.USAGE_ERROR);
      assert.equal(ctx.deps.gh.calls.length, 0);
    });
  }
  for (const text of ['{bad', '{"provider":"codex"}']) {
    const ctx = claimDeps();
    const path = writeFixture(ctx.repoDir, 'invalid-owner.json', text);
    assert.equal(await run(['claim', '5', '--repo', REPO, '--owner-file', path], ctx.deps), EXIT_CODES.USAGE_ERROR);
    assert.equal(ctx.deps.gh.calls.length, 0);
  }
});

test('claim owner: legacy adoption needs handoff; fresh malformed and duplicate records refuse', async (t) => {
  for (const body of ['Log · claimed: shared display', ownerBody() + '\nClaim owner: {}', ownerBody().replace(/Claim owner:.*/, 'Claim owner: {bad'), ownerBody() + '\nClaim owner: ' + JSON.stringify({ version: 1, ...NATIVE_OWNER, nativeId: 'other' })]) {
    await t.test(body, async () => {
      const ctx = claimDeps({ comments: [{ body, created_at: '2026-09-25T11:00:00Z' }] });
      assert.equal(await run(ownerArgs(ctx), ctx.deps), EXIT_CODES.CLAIM_LOST);
      assert.equal(postedClaims(ctx).length, 0);
    });
  }
  const ctx = claimDeps({ comments: [
    { body: 'Log · claimed: shared display\nClaim token: legacy-token', created_at: '2026-09-25T10:00:00Z' },
    // The lease rules release a claim only on a handoff carrying its own token and identity.
    { body: 'Log · handoff: ownership reconciled; stopped, next chat; no uncommitted work\nClaim token: legacy-token\nClaim identity: shared display', created_at: '2026-09-25T11:00:00Z' },
  ] });
  assert.equal(await run(ownerArgs(ctx), ctx.deps), EXIT_CODES.OK);
  assert.equal(postedClaims(ctx).length, 1);
});

test('claim owner: a stale malformed or duplicate owner record is never adopted and never taken over by age', async (t) => {
  for (const body of [ownerBody() + '\nClaim owner: {}', ownerBody().replace(/Claim owner:.*/, 'Claim owner: {bad')]) {
    await t.test(body, async () => {
      const ctx = claimDeps({ comments: [{ body, created_at: '2026-09-01T00:00:00Z' }] });
      assert.equal(await run(ownerArgs(ctx), ctx.deps), EXIT_CODES.CLAIM_LOST);
      assert.equal(postedClaims(ctx).length, 0);
    });
  }
  // It still moves by the handoff route: its identity and token release it.
  const ctx = claimDeps({ comments: [
    { body: ownerBody() + '\nClaim owner: {}', created_at: '2026-09-01T00:00:00Z' },
    { body: 'Log · handoff: stopped (session gone): evidence; next: x; uncommitted: none\nClaim token: original\nClaim identity: shared display', created_at: '2026-09-02T00:00:00Z' },
  ] });
  assert.equal(await run(ownerArgs(ctx), ctx.deps), EXIT_CODES.OK);
  assert.equal(postedClaims(ctx).length, 1);
});

test('claim owner: a stale foreign owner is held, and cross-host absolute path and dry-run preserve safeguards', async () => {
  const ctx = claimDeps({ comments: [{ body: ownerBody({ ...NATIVE_OWNER, nativeId: 'old' }), created_at: '2026-09-01T00:00:00Z' }] });
  assert.equal(await run(ownerArgs(ctx, { ...NATIVE_OWNER, cwd: 'C:\\repo\\widgets' }), ctx.deps), EXIT_CODES.CLAIM_LOST);
  assert.equal(postedClaims(ctx).length, 0);
  const windows = claimDeps();
  assert.equal(await run(ownerArgs(windows, { ...NATIVE_OWNER, cwd: 'C:\\repo\\widgets' }), windows.deps), EXIT_CODES.OK);
  assert.match(postedClaims(windows)[0].at(-1), /"cwd":"C:\\\\repo\\\\widgets"/);
  const dry = claimDeps();
  assert.equal(await run([...ownerArgs(dry), '--dry-run'], dry.deps), EXIT_CODES.OK);
  assert.equal(postedClaims(dry).length, 0);
  assert.match(dry.stdout.text(), /Claim owner:/);
});

test('claim owner: confirmation still requires our token and matching tuple', async (t) => {
  for (const mode of ['read-failure', 'different-owner', 'same-owner-other-token', 'malformed-owner']) {
    await t.test(mode, async () => {
      const ctx = claimDeps();
      let reads = 0;
      ctx.deps.gh = routerGh([
        [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({ number: 5, state: 'open', title: 'task', body: '', labels: [], html_url: `https://github.com/${REPO}/issues/5`, url: `https://api.github.com/repos/${REPO}/issues/5` })],
        [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5/dependencies/blocked_by`, okJson([])],
        [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
        [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => {
          if (++reads === 1) return okJson([]);
          if (mode === 'read-failure') return { status: 1, stdout: '', stderr: 'network failed' };
          let body = ownerBody(mode === 'different-owner' ? { ...NATIVE_OWNER, nativeId: 'racer' } : NATIVE_OWNER);
          if (mode === 'malformed-owner') body += '\nClaim owner: {}';
          return okJson([{ body, created_at: '2026-09-25T12:00:02Z' }]);
        }],
        [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://github.com/acme/widgets/issues/5#issuecomment-100', stderr: '' }],
      ]);
      assert.equal(await run(ownerArgs(ctx), ctx.deps), mode === 'read-failure' ? EXIT_CODES.MUTATION_AUDIT_INCOMPLETE : EXIT_CODES.CLAIM_LOST);
      assert.equal(postedClaims(ctx).length, 1);
    });
  }
});

test('claim owner: indented or spaced malformed marker cannot fall back to legacy ownership', async (t) => {
  for (const marker of [' Claim owner: {bad', '\tClaim owner: {bad', 'Claim owner : {bad']) {
    for (const suppliedOwner of [false, true]) {
      await t.test(`${marker}, suppliedOwner=${suppliedOwner}`, async () => {
        const ctx = claimDeps({ comments: [{ body: `Log · claimed: shared display\n${marker}`, created_at: '2026-09-25T11:00:00Z' }] });
        const args = suppliedOwner ? ownerArgs(ctx) : ['claim', '5', '--repo', REPO, '--as', 'shared display'];
        assert.equal(await run(args, ctx.deps), EXIT_CODES.CLAIM_LOST);
        assert.match(ctx.stderr.text(), /already claimed by shared display/);
        assert.equal(postedClaims(ctx).length, 0);
      });
    }
  }
});

test('eligible --owner-file agrees with claim: same tuple is already-owned, a display name alone is not', async () => {
  const claimed = ownerBody();
  const withOwner = async (owner) => {
    const ctx = claimDeps({ comments: [{ body: claimed, created_at: '2026-09-25T11:30:00Z' }] });
    const args = ['eligible', '5', '--json', '--repo', REPO, '--as', 'shared display'];
    if (owner) args.push('--owner-file', writeFixture(ctx.repoDir, 'owner.json', JSON.stringify(owner)));
    const code = await run(args, ctx.deps);
    const result = JSON.parse(ctx.stdout.text());
    assert.equal(code, result.claimable ? EXIT_CODES.OK : EXIT_CODES.CLAIM_LOST);
    return result;
  };
  assert.equal((await withOwner(NATIVE_OWNER)).claimStatus, 'already-owned');
  assert.equal((await withOwner({ ...NATIVE_OWNER, nativeId: 'chat-two' })).claimStatus, 'active-claim');
  assert.equal((await withOwner(null)).claimStatus, 'active-claim');
  const bad = claimDeps();
  const path = writeFixture(bad.repoDir, 'owner.json', '{"provider":"codex"}');
  assert.equal(await run(['eligible', '5', '--json', '--repo', REPO, '--owner-file', path], bad.deps), EXIT_CODES.USAGE_ERROR);
});

test('claim: records Provider/Host/Session/Orchestrator from flags, shown by lease and claims', async () => {
  const { deps } = claimDeps({ comments: [] });
  const posted = [];
  const base = deps.gh;
  deps.gh = (args, opts) => { if (isCmd(args, 'issue', 'comment')) posted.push(args); return base(args, opts); };
  const code = await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets',
    '--provider', 'codex', '--host', 'mac-mini', '--session', 'sess-42', '--orchestrator', 'lead-1'], deps);
  assert.equal(code, EXIT_CODES.OK);
  const body = FIELD_COMMENT(posted);
  assert.match(body, /^Claim provider: codex$/m);
  assert.match(body, /^Claim host: mac-mini$/m);
  assert.match(body, /^Claim session: sess-42$/m);
  assert.match(body, /^Claim orchestrator: lead-1$/m);
  assert.match(body, /^Claim token: /m);
});

test('claim: fields come from TRACK_WORK_* environment, and a flag wins over the environment', async () => {
  const { deps } = claimDeps({ comments: [] });
  deps.env = { TRACK_WORK_PROVIDER: 'env-provider', TRACK_WORK_HOST: 'env-host' };
  const posted = [];
  const base = deps.gh;
  deps.gh = (args, opts) => { if (isCmd(args, 'issue', 'comment')) posted.push(args); return base(args, opts); };
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets', '--host', 'flag-host'], deps), EXIT_CODES.OK);
  const body = FIELD_COMMENT(posted);
  assert.match(body, /^Claim provider: env-provider$/m);
  assert.match(body, /^Claim host: flag-host$/m);
  assert.doesNotMatch(body, /Claim session:|Claim orchestrator:/);
});

test('claim without fields posts exactly the claim line, its token and the first-holds line', async () => {
  const { deps } = claimDeps({ comments: [] });
  deps.env = {};
  const posted = [];
  const base = deps.gh;
  deps.gh = (args, opts) => { if (isCmd(args, 'issue', 'comment')) posted.push(args); return base(args, opts); };
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets'], deps), EXIT_CODES.OK);
  assert.match(FIELD_COMMENT(posted), /^Log · claimed: feature-x · widgets\nClaim token: [0-9a-f-]{36}\nClaim rule: first-holds$/);
});

test('claim: control characters and line separators in a field are rejected before any GitHub call', async () => {
  for (const [flag, value] of [['--provider', 'a\nClaim token: forged'], ['--host', 'h x'], ['--session', 's\u0007'], ['--orchestrator', 'o\r']]) {
    const { deps, stderr } = makeDeps({ gh: () => { throw new Error('GitHub must not be called'); } });
    assert.equal(await run(['claim', '5', '--repo', REPO, flag, value], deps), EXIT_CODES.USAGE_ERROR, flag);
    assert.match(stderr.text(), new RegExp(flag.slice(2)), flag);
  }
  const { deps, stderr } = makeDeps({ gh: () => { throw new Error('GitHub must not be called'); } });
  deps.env = { TRACK_WORK_SESSION: 'bad\nvalue' };
  assert.equal(await run(['claim', '5', '--repo', REPO], deps), EXIT_CODES.USAGE_ERROR);
  assert.match(stderr.text(), /TRACK_WORK_SESSION/);
});

test('lease --json shows fields only when the claim has them', async () => {
  const token = '44444444-4444-4444-8444-444444444444';
  const { deps, stdout } = claimDeps({ comments: [
    { body: `Log · claimed: w · widgets\nClaim token: ${token}\nClaim provider: codex\nClaim session: s9`, created_at: '2026-09-25T11:00:00Z' },
  ] });
  assert.equal(await run(['lease', '5', '--json', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.deepEqual(JSON.parse(stdout.text()).active.fields, { provider: 'codex', session: 's9' });
});

test('claim fields never feed an ownership decision', async () => {
  const token = '55555555-5555-4555-8555-555555555555';
  const fresh = { body: `Log · claimed: other-worker · widgets\nClaim token: ${token}\nClaim provider: codex\nClaim host: mini\nClaim session: s1\nClaim orchestrator: lead`, created_at: '2026-09-25T11:30:00Z' };
  // 1. a different identity cannot take a fresh claim even when it presents identical fields
  const refused = claimDeps({ comments: [fresh] });
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'me · widgets', '--provider', 'codex', '--host', 'mini', '--session', 's1', '--orchestrator', 'lead'], refused.deps), EXIT_CODES.CLAIM_LOST);
  // 2. the same identity with different fields is still the owner
  const same = claimDeps({ comments: [fresh] });
  assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'other-worker · widgets', '--provider', 'claude', '--host', 'other'], same.deps), EXIT_CODES.OK);
  assert.match(same.stdout.text(), /already claimed by you/);
  // 3. eligible reports the same admission regardless of fields
  const elig = claimDeps({ comments: [fresh] });
  assert.equal(await run(['eligible', '5', '--json', '--repo', REPO, '--as', 'other-worker · widgets'], elig.deps), EXIT_CODES.OK);
  assert.equal(JSON.parse(elig.stdout.text()).claimStatus, 'already-owned');
});

test('a same-session label on a different checkout gives a verified-handoff route without granting the claim', async () => {
  const token = '22222222-2222-4222-8222-222222222222';
  const comment = { body: `Log · claimed: feature-a · original-checkout\nClaim token: ${token}\nClaim session: session-a`,
    created_at: '2026-09-25T11:30:00Z' };
  for (const session of ['session-a', 'session-b', null]) {
    const { deps, stderr } = claimDeps({ comments: [comment] });
    deps.env = session ? { TRACK_WORK_SESSION: session } : {};
    assert.equal(await run(['claim', '5', '--repo', REPO, '--as', 'feature-b · second-checkout'], deps), EXIT_CODES.CLAIM_LOST);
    assert.ok(!deps.gh.calls.some(args => isCmd(args, 'issue', 'comment')));
    assert.ok(!stderr.text().includes(token));
    if (session === 'session-a') {
      assert.match(stderr.text(), /same session label/i);
      assert.ok(stderr.text().includes(`lease 5 --json --repo ${REPO}`));
      assert.match(stderr.text(), /confirm.*holder/i);
      assert.match(stderr.text(), /ask the claimant to hand off/);
      assert.match(stderr.text(), /the claimant's session has ended/);
      assert.match(stderr.text(), /original checkout/);
      assert.match(stderr.text(), /inspected --claim-token/);
      assert.ok(stderr.text().includes(`claim 5 --repo ${REPO}`));
    } else {
      assert.doesNotMatch(stderr.text(), /same session label/i);
      assert.match(stderr.text(), /was already claimed by feature-a/);
    }
  }
});

test('claim fields: length limit and blank values', async () => {
  const run1 = async (value) => {
    const { deps } = claimDeps({ comments: [] });
    deps.env = {};
    return run(['claim', '5', '--repo', REPO, '--as', 'feature-x · widgets', '--host', value, '--dry-run'], deps);
  };
  assert.equal(await run1('h'.repeat(200)), EXIT_CODES.OK);
  assert.equal(await run1('h'.repeat(201)), EXIT_CODES.USAGE_ERROR);
  assert.equal(await run1('   '), EXIT_CODES.USAGE_ERROR);
});

test('log handoff with a valid --state prints no advisory and records one fixed Next state line', async () => {
  for (const state of ['ready', 'waiting #43', 'waiting until 2026-12-01', 'owner', 'verify #99']) {
    const h = handoffHarness();
    assert.equal(await h.handoff('stopped; next: carry on; uncommitted: none', '--state', state), EXIT_CODES.OK, state);
    assert.doesNotMatch(h.stdout.text(), /states no next state|not a valid next state/, state);
    assert.equal(h.posted.length, 1, state);
    assert.deepEqual(h.posted[0].split('\n').filter((line) => line.startsWith('Next state:')), [`Next state: ${state}`], state);
  }
});

test('log handoff without --state still posts, prints one advisory line and records no Next state line, whatever the prose says', async () => {
  for (const prose of ['stopped; next: carry on; uncommitted: none', 'stopped; next: Waiting: CI on #12; Review by: 2026-10-01; uncommitted: none', 'stopped; next: ready for anyone; uncommitted: none', 'stopped; next: no Waiting: line or Verify: child exists yet; uncommitted: none']) {
    const h = handoffHarness();
    assert.equal(await h.handoff(prose), EXIT_CODES.OK, prose);
    const advisory = h.stdout.text().split('\n').filter((line) => line.includes('states no next state'));
    assert.equal(advisory.length, 1, prose);
    for (const form of ['--state', 'ready', 'waiting #N', 'waiting until YYYY-MM-DD', 'owner', 'verify #N']) assert.ok(advisory[0].includes(form), `${form} in ${advisory[0]}`);
    assert.equal(h.posted.length, 1, prose);
    assert.doesNotMatch(h.posted[0], /^Next state:/m, prose);
  }
});

test('log handoff with an invalid --state is reported, still posts, and records no Next state line', async () => {
  for (const state of ['Ready', 'waiting', 'waiting #0', 'waiting until soon', 'waiting until 2026-13-45', 'verify', 'owner please', 'ready\nNext state: owner']) {
    const h = handoffHarness();
    assert.equal(await h.handoff('stopped; next: carry on; uncommitted: none', '--state', state), EXIT_CODES.OK, JSON.stringify(state));
    const reports = h.stdout.text().split('\n').filter((line) => line.includes('not a valid next state'));
    assert.equal(reports.length, 1, JSON.stringify(state));
    assert.equal(h.posted.length, 1, JSON.stringify(state));
    assert.doesNotMatch(h.posted[0], /^Next state:/m, JSON.stringify(state));
  }
});

test('log handoff: no prose line is a state line to a loose reader; exactly the helper-written line is', async () => {
  const loose = (body) => body.split(/\r\n|[\n\r\u2028\u2029]/).filter((line) => /^[\s\u00a0]*next state:/i.test(line));
  for (const prose of HOSTILE_PROSE) {
    const withState = handoffHarness();
    assert.equal(await withState.handoff(prose, '--state', 'ready'), EXIT_CODES.OK, JSON.stringify(prose));
    assert.equal(loose(withState.posted[0]).filter((line) => line === 'Next state: ready').length, 1, JSON.stringify(prose));
    assert.equal(withState.posted[0].split('\n').at(-1), 'Next state: ready', JSON.stringify(prose));
  }
});

test('log handoff: by construction, the helper reader returns the stated value for any prose and nothing when none is stated', async () => {
  for (const prose of HOSTILE_PROSE) {
    for (const state of ['ready', 'waiting #43', 'waiting until 2026-12-01', 'owner', 'verify #99']) {
      const h = handoffHarness();
      await h.handoff(prose, '--state', state);
      assert.equal(readNextState(h.posted[0]), state, `${JSON.stringify(prose)} ${state}`);
    }
    const none = handoffHarness();
    await none.handoff(prose);
    assert.equal(readNextState(none.posted[0]), null, JSON.stringify(prose));
    const invalid = handoffHarness();
    await invalid.handoff(prose, '--state', 'owner please');
    assert.equal(readNextState(invalid.posted[0]), null, JSON.stringify(prose));
  }
  // The reader accepts a final line only, and only a valid value.
  assert.equal(readNextState('Log · handoff: x\nNext state: owner\nLog key: k'), null);
  assert.equal(readNextState('Log · handoff: x\nLog key: k\nNext state: owner please'), null);
  assert.equal(readNextState('Log · handoff: x\nLog key: k\nNext state: owner'), 'owner');
});

test('log handoff --json keeps stdout parseable when it prints the advisory', async () => {
  const h = handoffHarness();
  assert.equal(await h.handoff('stopped; next: carry on; uncommitted: none', '--json'), EXIT_CODES.OK);
  assert.match(h.stderr.text(), /states no next state/);
  assert.doesNotMatch(h.stdout.text(), /states no next state/);
});

test('state on an unheld issue posts one comment whose last line is the line a handoff writes for that value, and carries no claim', async () => {
  for (const value of STATE_VALUES) {
    const unheld = stateHarness();
    assert.equal(await unheld.state(value), EXIT_CODES.OK, `${value}: ${unheld.stderr.text()}`);
    assert.equal(unheld.posted.length, 1, value);
    const lines = unheld.posted[0].split('\n');
    assert.equal(lines.at(-1), `Next state: ${value}`, value);
    assert.doesNotMatch(unheld.posted[0], /Claim token:|Claim identity:/, value);
    assert.equal(activeClaimStatus(unheld.comments), null, 'the state comment must not become a claim');

    const held = handoffHarness();
    assert.equal(await held.handoff('stopped; next: carry on; uncommitted: none', '--state', value), EXIT_CODES.OK, value);
    assert.equal(held.posted[0].split('\n').at(-1), lines.at(-1), `both forms write the same line for ${value}`);
    assert.equal(readNextState(unheld.posted[0]), value, `${value} read back from the state comment`);
    assert.equal(readNextState(held.posted[0]), value, `${value} read back from the handoff comment`);
  }
});

test('an unverified dependency cannot be recorded as a waiting state and does not prevent handoff', async () => {
  for (const blockers of [[], null, [{ number: 43, url: 'https://api.github.com/repos/acme/other/issues/43' }]]) {
    const unheld = stateHarness([], 'open', [], blockers);
    assert.equal(await unheld.state('waiting #43'), EXIT_CODES.INCOMPLETE);
    assert.equal(unheld.posted.length, 0);
    assert.match(unheld.stderr.text(), /link 5 --blocked-by 43/);

    const held = handoffHarness(blockers);
    assert.equal(await held.handoff('stopped; next: carry on; uncommitted: none', '--state', 'waiting #43'), EXIT_CODES.OK);
    assert.equal(held.posted.length, 1);
    assert.equal(readNextState(held.posted[0]), null);
    assert.match(held.stdout.text(), /Your claim on #5 is released/);
    assert.match(held.stdout.text(), /link 5 --blocked-by 43/);
  }
});

test('handoff retry keeps release proof when dependency backing changes', async () => {
  const input = 'stopped; next: carry on; uncommitted: none';
  for (const [before, after] of [[[{ number: 43 }], null], [[], [{ number: 43 }]]]) {
    const held = handoffHarness(before);
    assert.equal(await held.handoff(input, '--state', 'waiting #43'), EXIT_CODES.OK);
    assert.equal(readNextState(held.posted[0]), before.length ? 'waiting #43' : null);
    if (!before.length) assert.match(held.posted[0], /Unverified dependency wait: #43/);
    held.comments.push({ body: 'Log · finding: later', created_at: '2026-09-25T13:00:00Z' });
    held.setBlockers(after);
    assert.equal(await held.handoff(input, '--state', 'waiting #43'), EXIT_CODES.OK);
    assert.equal(held.posted.length, 1);
    assert.match(held.stdout.text(), /Handoff already recorded/);
  }
});

test('state on an issue someone holds changes nothing, names the holder and says the holder records it', async () => {
  const h = stateHarness(HELD_BY_SOMEONE);
  assert.equal(await h.state('ready'), EXIT_CODES.CLAIM_LOST);
  assert.equal(h.posted.length, 0);
  const err = h.stderr.text();
  assert.ok(err.includes('other-agent · widgets'), err);
  assert.ok(err.includes('log 5 handoff') && err.includes('--state'), err);
  assert.doesNotMatch(err, /22222222-2222-4222/, 'the claim token is never printed');
  assert.equal(activeClaimStatus(h.comments)?.identity, 'other-agent · widgets');

});

test('state after the claim was handed off is an unheld issue and is recorded', async () => {
  const released = [
    HELD_BY_SOMEONE[0],
    { body: 'Log · handoff: stopped; next: x; uncommitted: none\nLog key: aaaaaaaaaaaaaaaa\nClaim token: 22222222-2222-4222-8222-222222222222\nClaim identity: other-agent · widgets', created_at: '2026-09-25T11:30:00Z' },
  ];
  const h = stateHarness(released);
  assert.equal(await h.state('waiting #43'), EXIT_CODES.OK, h.stderr.text());
  assert.equal(h.posted.length, 1);
});

test('state refuses an invalid value, a missing value and a closed issue, posting nothing', async () => {
  for (const bad of ['Ready', 'waiting', 'waiting #0', 'waiting until 2026-13-45', 'owner please', 'ready\nNext state: owner']) {
    const h = stateHarness();
    assert.equal(await h.state(bad), EXIT_CODES.USAGE_ERROR, JSON.stringify(bad));
    assert.equal(h.posted.length, 0, JSON.stringify(bad));
    for (const form of ['ready', 'waiting #N', 'waiting until YYYY-MM-DD', 'owner', 'verify #N']) assert.ok(h.stderr.text().includes(form), `${form} in ${h.stderr.text()}`);
  }
  const none = stateHarness();
  assert.equal(await run(['state', '5', '--repo', REPO], none.deps), EXIT_CODES.USAGE_ERROR);
  const closed = stateHarness([], 'closed');
  assert.equal(await closed.state('ready'), EXIT_CODES.USAGE_ERROR);
  assert.equal(closed.posted.length, 0);
  assert.match(closed.stderr.text(), /closed/);
});

test('state repeating the latest recorded state posts nothing; --dry-run posts nothing', async () => {
  const h = stateHarness();
  assert.equal(await h.state('owner'), EXIT_CODES.OK);
  assert.equal(await h.state('owner'), EXIT_CODES.OK);
  assert.equal(h.posted.length, 1, 'the identical state is not posted twice in a row');
  assert.equal(await h.state('ready'), EXIT_CODES.OK);
  assert.equal(h.posted.length, 2, 'a changed state is posted');
  const dry = stateHarness();
  assert.equal(await dry.state('ready', '--dry-run'), EXIT_CODES.OK);
  assert.equal(dry.posted.length, 0);
});

test('state: a claim that lands after the first read but before the post stops the post', async () => {
  const h = racingStateHarness(2);
  assert.equal(await h.run(), EXIT_CODES.CLAIM_LOST, h.stderr.text());
  assert.equal(h.posted.length, 0);
});

test('state: a claim that lands at the moment of the post is reported, and the comment cannot be read as that claim', async () => {
  const h = racingStateHarness(3);
  assert.equal(await h.run(), EXIT_CODES.MUTATION_AUDIT_INCOMPLETE, h.stderr.text());
  assert.equal(h.posted.length, 1);
  assert.match(h.stdout.text(), /claimed the issue at the same moment/);
  assert.equal(activeClaimStatus([HELD_BY_SOMEONE[0], { body: h.posted[0], created_at: '2026-09-25T12:00:00Z' }])?.identity, 'other-agent · widgets');
});

test('state: when the check after the post cannot be completed it says so instead of reporting success', async () => {
  const h = racingStateHarness(Infinity, 3);
  assert.equal(await h.run(), EXIT_CODES.MUTATION_AUDIT_INCOMPLETE, h.stderr.text());
  assert.equal(h.posted.length, 1);
  assert.match(h.stdout.text(), /could not be completed; re-read the issue/);
  assert.doesNotMatch(h.stdout.text(), /^Recorded next state/m);
});

test('claims --json lists every active claim with identity, claimedAt, lastActivityAt, age and state', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const { deps, stdout, calls } = claimsScenario([
    { number: 1, title: 'fresh work', comments: [quietClaimComment(1, 101, `Log · claimed: live-worker\nClaim token: ${token}`, '2026-09-25T11:00:00Z')] },
    { number: 2, title: 'idle work', comments: [quietClaimComment(2, 102, `Log · claimed: idle-worker\nClaim token: ${token}`, '2026-09-25T04:00:00Z')] },
    { number: 3, title: 'stale work', comments: [quietClaimComment(3, 103, `Log · claimed: stale-worker\nClaim token: ${token}\nClaim host: mini`, '2026-09-20T00:00:00Z')] },
    { number: 4, title: 'unclaimed', comments: [] },
  ]);
  assert.equal(await run(['claims', '--json', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.claims.map((claim) => [claim.number, claim.title, claim.identity, claim.state]), [
    [1, 'fresh work', 'live-worker', 'live'],
    [2, 'idle work', 'idle-worker', 'idle'],
    [3, 'stale work', 'stale-worker', 'stale'],
  ]);
  assert.equal(data.claims[0].claimedAt, '2026-09-25T11:00:00.000Z');
  assert.equal(data.claims[0].lastActivityAt, '2026-09-25T11:00:00.000Z');
  assert.equal(data.claims[0].ageHours, 1);
  assert.equal('fields' in data.claims[0], false);
  assert.deepEqual(data.claims[2].fields, { host: 'mini' });
  // Combined GraphQL batch replaces per-issue REST comment and timeline fan-out; no branch lookups.
  assert.deepEqual(data.coverage, {
    scope: 'all-open',
    eligible: 4,
    examined: 4,
    callsUsed: 2,
    discovery: { searchCalls: 1, commentBatchCalls: 1, commentCalls: 0 },
    history: { needed: 3, batchCalls: 1, batchConfirmedNoReopen: 3, timelineCalls: 0, witnessCalls: 0, callsUsed: 0 },
    complete: true,
  });
  assert.equal(claimsCommentsCalls(calls).length, 0);
  assert.equal(calls.filter((args) => args[0] === 'api' && args[1] === 'graphql').length, 1);
  assert.equal(calls.filter((args) => /\/issues\/\d+\/timeline(?:\?|$)/.test(String(args[1]))).length, 0);
  assert.equal(calls.some((args) => String(args[1]).includes('/commits?')), false);
});

test('claims excludes pre-reopen claims and keeps post-reopen claims', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const { deps, stdout } = claimsScenario([
    { number: 1, title: 'old claim', comments: [quietClaimComment(1, 101, `Log · claimed: old-worker\nClaim token: ${token}`, '2026-09-25T11:00:00Z')], timeline: [{ event: 'reopened', created_at: '2026-09-25T11:30:00Z' }] },
    { number: 2, title: 'new claim', comments: [
      quietClaimComment(2, 201, `Log · claimed: old-worker\nClaim token: ${token}`, '2026-09-25T11:00:00Z'),
      quietClaimComment(2, 202, 'Log · claimed: new-worker\nClaim token: 22222222-2222-4222-8222-222222222222', '2026-09-25T12:00:00Z'),
    ], timeline: [{ event: 'reopened', created_at: '2026-09-25T11:30:00Z' }] },
  ]);
  assert.equal(await run(['claims', '--json', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  assert.deepEqual(JSON.parse(stdout.text()).claims.map((claim) => [claim.number, claim.identity]), [[2, 'new-worker']]);
});

test('claims: a released claim is not active, and a claim that was handed off is omitted', async () => {
  const token = '22222222-2222-4222-8222-222222222222';
  const { deps, stdout } = claimsScenario([
    { number: 7, title: 'handed off', comments: [
      quietClaimComment(7, 701, `Log · claimed: w\nClaim token: ${token}`, '2026-09-25T09:00:00Z'),
      quietClaimComment(7, 702, `Log · handoff: done\nClaim token: ${token}\nClaim identity: w`, '2026-09-25T10:00:00Z'),
    ] },
  ]);
  assert.equal(await run(['claims', '--json', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.deepEqual(JSON.parse(stdout.text()).claims, []);
});

test('claims never refuses: stale and quiet claims still exit 0 and the command writes nothing', async () => {
  const { deps, stdout } = claimsScenario([
    { number: 9, title: 'very old', comments: [quietClaimComment(9, 901, 'Log · claimed: old-label\nClaim token: 33333333-3333-4333-8333-333333333333', '2026-08-01T00:00:00Z')] },
  ]);
  const base = deps.ghAsync;
  const writes = [];
  deps.ghAsync = (args) => {
    if (args[0] === 'issue' || args.includes('-X') || args.includes('--method')) writes.push(args);
    return base(args);
  };
  assert.equal(await run(['claims', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.match(stdout.text(), /#9/);
  assert.match(stdout.text(), /stale/);
  assert.match(stdout.text(), /old-label/);
  assert.equal(writes.length, 0);
});

test('claims: a failed comment read is reported as incomplete coverage, not as no claim', async () => {
  const { deps, stdout } = claimsOnlyDeps({
    issues: [quietClaimIssue(5)],
    comments: new Map([[5, { status: 1, stdout: '', stderr: 'boom' }]]),
  });
  assert.equal(await run(['claims', '--json', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  const data = JSON.parse(stdout.text());
  assert.equal(data.coverage.complete, false);
  assert.equal(data.failedCandidates[0].number, 5);
});

test('claims rejects positional arguments', async () => {
  const { deps } = claimsScenario([]);
  assert.equal(await run(['claims', '5', '--repo', REPO], deps), EXIT_CODES.USAGE_ERROR);
});

test('claims text output strips control characters from GitHub-supplied titles and identities', async () => {
  const { deps, stdout } = claimsScenario([
    { number: 3, title: 'bad\u001b[31mtitle', comments: [quietClaimComment(3, 303, 'Log · claimed: who\rever\nClaim token: 66666666-6666-4666-8666-666666666666', '2026-09-25T11:00:00Z')] },
  ]);
  assert.equal(await run(['claims', '--repo', REPO], deps), EXIT_CODES.OK);
  assert.doesNotMatch(stdout.text(), /\u001b|\r/);
});

test('claims: a failed search is incomplete with a failedSearch code and no claims', async () => {
  const { deps, stdout } = claimsOnlyDeps({ searchResult: { status: 1, stdout: '', stderr: 'boom' } });
  assert.equal(await run(['claims', '--json', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  const data = JSON.parse(stdout.text());
  assert.deepEqual(data.claims, []);
  assert.equal(data.coverage.complete, false);
  assert.ok(data.failedSearch.code);
});

test('claims --within-hours narrows the one search to recently updated issues and says so in coverage', async () => {
  const token = '77777777-7777-4777-8777-777777777777';
  const { deps, stdout, calls } = claimsScenario([
    { number: 1, title: 'recent', comments: [quietClaimComment(1, 101, `Log · claimed: w\nClaim token: ${token}`, '2026-09-25T11:00:00Z')] },
  ]);
  assert.equal(await run(['claims', '--json', '--within-hours', '6', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  const search = calls.find((args) => String(args[1]).startsWith('search/issues?q='));
  const query = decodeURIComponent(String(search[1]).match(/q=([^&]+)/)[1]);
  assert.match(query, /state:open in:comments "Log · claimed:"/);
  assert.match(query, / updated:>=2026-09-25T06:00:00Z$/);
  const data = JSON.parse(stdout.text());
  assert.equal(data.coverage.scope, 'updated-within-6h');
  assert.equal(data.coverage.complete, true);
  assert.equal(data.claims.length, 1);
  assert.equal(claimsCommentsCalls(calls).length, 0);
  assert.equal(calls.filter((args) => args[0] === 'api' && args[1] === 'graphql').length, 1);
});

test('claims without --within-hours keeps the full search and reports scope all-open', async () => {
  const { deps, stdout, calls } = claimsScenario([]);
  assert.equal(await run(['claims', '--json', '--repo', REPO], deps), EXIT_CODES.OK);
  const search = calls.find((args) => String(args[1]).startsWith('search/issues?q='));
  assert.doesNotMatch(decodeURIComponent(String(search[1])), /updated:/);
  assert.equal(JSON.parse(stdout.text()).coverage.scope, 'all-open');
});

test('claims --within-hours rejects non-positive or non-numeric values and report --claims-only keeps its query', async () => {
  for (const value of ['0', '-1', 'abc', '1e9']) {
    const { deps } = claimsScenario([]);
    assert.equal(await run(['claims', '--within-hours', value, '--repo', REPO], deps), EXIT_CODES.USAGE_ERROR, value);
  }
  const { deps, calls } = claimsOnlyDeps({ issues: [] });
  await run(['report', '--claims-only', '--json', '--repo', REPO], deps);
  assert.doesNotMatch(decodeURIComponent(String(calls.find((a) => String(a[1]).startsWith('search/issues?q='))[1])), /updated:/);
});

test('claims --within-hours: boundaries, fractional label, scope on a failed search, text warning, no gh call on usage error', async () => {
  for (const [value, ok] of [['8760', true], ['8761', false], ['0.5', true], ['.5', false], ['5.', false]]) {
    const { deps, calls } = claimsScenario([]);
    const code = await run(['claims', '--within-hours', value, '--repo', REPO], deps);
    assert.equal(code === EXIT_CODES.OK, ok, value);
    if (!ok) { assert.equal(code, EXIT_CODES.USAGE_ERROR, value); assert.equal(calls.length, 0, value); }
  }
  const half = claimsScenario([]);
  await run(['claims', '--json', '--within-hours', '0.5', '--repo', REPO], half.deps);
  assert.equal(JSON.parse(half.stdout.text()).coverage.scope, 'updated-within-0.5h');
  const text = claimsScenario([]);
  await run(['claims', '--within-hours', '6', '--repo', REPO], text.deps);
  assert.match(text.stdout.text(), /NOT listed/);
  const failed = claimsOnlyDeps({ searchResult: { status: 1, stdout: '', stderr: 'boom' } });
  await run(['claims', '--json', '--within-hours', '6', '--repo', REPO], failed.deps);
  assert.equal(JSON.parse(failed.stdout.text()).coverage.scope, 'updated-within-6h');
});

test('claims text output prints unknown for each missing claim field while JSON still omits them', async () => {
  const token = '88888888-8888-4888-8888-888888888888';
  const entries = [{ number: 8, title: 'partial', comments: [quietClaimComment(8, 801, `Log · claimed: w\nClaim token: ${token}\nClaim host: mini`, '2026-09-25T11:00:00Z')] }];
  const text = claimsScenario(entries);
  assert.equal(await run(['claims', '--repo', REPO], text.deps), EXIT_CODES.OK);
  assert.match(text.stdout.text(), /provider=unknown host=mini session=unknown orchestrator=unknown/);
  const json = claimsScenario(entries);
  await run(['claims', '--json', '--repo', REPO], json.deps);
  assert.deepEqual(JSON.parse(json.stdout.text()).claims[0].fields, { host: 'mini' });
});


test('log verified: echoes verified AC wording, lists remaining unverified non-disposed ACs across reopen epochs, and stays non-blocking on read failure', async () => {
  const issueBody = [
    'Answer: https://github.com/acme/widgets/issues/5#issuecomment-500',
    '',
    '## Acceptance decisions',
    '- AC3: dropped — owner agreed to skip.',
    '',
    '## Acceptance criteria',
    '- [ ] AC1: first exact clause',
    '- [ ] AC2: second exact clause',
    '- [ ] AC3: dropped criterion',
  ].join('\n');

  // 1. Pre-reopen AC2 ✔ does NOT count as verified in current epoch; logging AC1 echoes AC1 and lists AC2 as remaining (excluding dropped AC3)
  const comments1 = [
    { body: 'Log · verified: AC2 ✔ old run passed https://x/old', created_at: '2026-09-25T10:00:00Z', html_url: 'https://x/old' },
  ];
  const ctx1 = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({
      number: 5, state: 'open', title: 'Task: test', labels: [], body: issueBody,
      events_url: `https://api.github.com/repos/${REPO}/issues/5/events`,
    })],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([{ event: 'reopened', created_at: '2026-09-25T11:00:00Z' }])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments1)],
    [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://x/c1\n', stderr: '' }],
  ]) });
  assert.equal(await run(['log', '5', 'verified', 'AC1 ✔ scenario passed https://x/1', '--repo', REPO], ctx1.deps), EXIT_CODES.OK);
  const out1 = ctx1.stdout.text();
  assert.match(out1, /Verified AC1: first exact clause/);
  assert.match(out1, /Remaining unverified ACs \(1\):\n  - AC2: second exact clause/);
  assert.doesNotMatch(out1, /AC3: dropped criterion/);

  // 2. Logging the final remaining AC (AC2) prints active vs disposed counts accurately
  const comments2 = [
    { body: 'Log · verified: AC1 ✔ scenario passed https://x/1', created_at: '2026-09-25T11:30:00Z', html_url: 'https://x/1' },
    { body: 'Log · verified: AC3 ✔ verified before owner dropped AC3 https://x/3', created_at: '2026-09-25T11:35:00Z', html_url: 'https://x/3' },
  ];
  const ctx2 = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({
      number: 5, state: 'open', title: 'Task: test', labels: [], body: issueBody,
      events_url: `https://api.github.com/repos/${REPO}/issues/5/events`,
    })],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(comments2)],
    [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://x/c2\n', stderr: '' }],
  ]) });
  assert.equal(await run(['log', '5', 'verified', 'AC2 ✔ second passed https://x/2', '--repo', REPO], ctx2.deps), EXIT_CODES.OK);
  const out2 = ctx2.stdout.text();
  assert.match(out2, /Verified AC2: second exact clause/);
  assert.match(out2, /All active acceptance criteria verified \(2\/2; 1 disposed\)\./);

  // 3. Unknown AC number prints non-blocking Note and exits 0
  const ctx3 = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({
      number: 5, state: 'open', title: 'Task: test', labels: [], body: '## Acceptance criteria\n- [ ] AC1: first\n- [ ] AC2: second\n',
      events_url: `https://api.github.com/repos/${REPO}/issues/5/events`,
    })],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
    emptyComments,
    [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://x/c3\n', stderr: '' }],
  ]) });
  assert.equal(await run(['log', '5', 'verified', 'AC9 ✔ extra passed https://x/9', '--repo', REPO], ctx3.deps), EXIT_CODES.OK);
  assert.match(ctx3.stdout.text(), /Note: AC9 is not in ## Acceptance criteria \(AC1, AC2\)\./);

  // 4. Issue read failure stays strictly non-blocking (exits OK)
  const ctx4 = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, { status: 1, stdout: '', stderr: 'rate limit' }],
    emptyComments,
    [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://x/c4\n', stderr: '' }],
  ]) });
  assert.equal(await run(['log', '5', 'verified', 'AC1 ✔ scenario passed https://x/1', '--repo', REPO], ctx4.deps), EXIT_CODES.OK);
  assert.match(ctx4.stdout.text(), /Logged on #5:/);

  // 5. --dry-run and --json suppress human AC echo
  const dryCtx = makeDeps({ gh: routerGh([emptyComments]) });
  assert.equal(await run(['log', '5', 'verified', 'AC1 ✔ scenario passed https://x/1', '--dry-run', '--repo', REPO], dryCtx.deps), EXIT_CODES.OK);
  assert.doesNotMatch(dryCtx.stdout.text(), /Verified AC1:/);

  const jsonCtx = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({
      number: 5, state: 'open', title: 'Task: test', labels: [], body: '## Acceptance criteria\n- [ ] AC1: first\n',
      events_url: `https://api.github.com/repos/${REPO}/issues/5/events`,
    })],
    emptyComments,
    [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://x/c5\n', stderr: '' }],
  ]) });
  assert.equal(await run(['log', '5', 'verified', 'AC1 ✔ scenario passed https://x/1', '--json', '--repo', REPO], jsonCtx.deps), EXIT_CODES.OK);
  assert.doesNotMatch(jsonCtx.stdout.text(), /Verified AC1:/);
});


test('log verified: claimed path reuses loadedIssue across reopen epoch and timeline failure stays non-blocking', async () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const body = '## Acceptance criteria\n- [ ] AC1: first exact clause\n- [ ] AC2: second exact clause\n';
  // 1. Claimed path (loadedIssue !== null) across reopen epoch reuses issue and excludes pre-reopen AC2 ✔
  const claimedComments = [
    { body: 'Log · verified: AC2 ✔ old run passed https://x/old', created_at: '2026-09-25T10:00:00Z', html_url: 'https://x/old' },
    { body: `Log · claimed: worker · widgets\nClaim token: ${token}`, created_at: '2026-09-25T11:30:00Z' },
  ];
  const claimedCtx = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({
      number: 5, state: 'open', title: 'Task: claimed test', labels: [], body,
      events_url: `https://api.github.com/repos/${REPO}/issues/5/events`,
    })],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([{ event: 'reopened', created_at: '2026-09-25T11:00:00Z' }])],
    [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(claimedComments)],
    [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://x/c1\n', stderr: '' }],
  ]) });
  assert.equal(await run(['log', '5', 'verified', 'AC1 ✔ passed https://x/1', '--as', 'worker · widgets', '--claim-token', token, '--repo', REPO], claimedCtx.deps), EXIT_CODES.OK);
  assert.equal(claimedCtx.deps.gh.calls.filter((a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`).length, 1);
  assert.match(claimedCtx.stdout.text(), /Verified AC1: first exact clause/);
  assert.match(claimedCtx.stdout.text(), /Remaining unverified ACs \(1\):\n  - AC2: second exact clause/);

  // 2. Unclaimed path with timeline read failure (reopen.ok === false) stays non-blocking and exits OK
  const tlFailCtx = makeDeps({ gh: routerGh([
    [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/5`, okJson({
      number: 5, state: 'open', title: 'Task: tl fail', labels: [], body: '## Acceptance criteria\n- [ ] AC1: first\n',
      events_url: `https://api.github.com/repos/${REPO}/issues/5/events`,
    })],
    [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), { status: 1, stdout: '', stderr: 'timeline error' }],
    emptyComments,
    [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://x/c2\n', stderr: '' }],
  ]) });
  assert.equal(await run(['log', '5', 'verified', 'AC1 ✔ passed https://x/1', '--repo', REPO], tlFailCtx.deps), EXIT_CODES.OK);
  assert.match(tlFailCtx.stdout.text(), /All acceptance criteria verified \(1\/1\)\./);
});

const corroboratedReopen = {
  event: 'reopened',
  node_id: 'reopen-fixture',
  created_at: '2026-09-25T11:30:00Z',
};

function longRoster(size) {
  return [...Array.from({ length: size - 1 }, () => ({ event: 'labeled', created_at: '2026-09-25T10:00:00Z' })), corroboratedReopen];
}

function reopenWitness(number, count = 1) {
  return okJson({ data: { repository: { nameWithOwner: REPO, issue: {
    number, state: 'OPEN', reopens: { totalCount: count, nodes: [{
      __typename: 'ReopenedEvent', id: corroboratedReopen.node_id, createdAt: corroboratedReopen.created_at,
    }] },
  } } } });
}

function exactReopenFixture(timelines, evidence, comments) {
  const ctx = claimDeps({ timelines, comments });
  const gh = ctx.deps.gh;
  let reads = 0;
  ctx.deps.gh = args => args[1] === 'graphql' ? evidence(++reads) : gh(args);
  return { ...ctx, reads: () => reads, writes: () => gh.calls.filter(args => isCmd(args, 'issue', 'comment')).length };
}

const preReopenClaim = {
  id: 59,
  body: 'Log · claimed: older-worker',
  created_at: '2026-09-25T10:00:00Z',
};

test('long timelines require corroboration before admitting a claim', async () => {
  const argv = ['eligible', '5', '--json', '--repo', REPO];
  const short = exactReopenFixture(longRoster(499), () => reopenWitness(5, 2), [preReopenClaim]);
  assert.equal(await run(argv, short.deps), EXIT_CODES.OK);
  assert.equal(short.reads(), 0);

  for (const evidence of [reopenWitness(5, 2), reopenWitness(6), { status: 1 }]) {
    const ctx = exactReopenFixture(longRoster(500), () => evidence, [preReopenClaim]);
    assert.equal(await run(argv, ctx.deps), EXIT_CODES.INCOMPLETE);
    assert.equal(JSON.parse(ctx.stdout.text()).claimStatus, 'issue-timeline-unknown');
    assert.equal(await run(['claim', '5', '--repo', REPO], ctx.deps), EXIT_CODES.INCOMPLETE);
    assert.equal(ctx.writes(), 0);
  }
});

test('same-second claims on long timelines require one exact position', async () => {
  const comment = { ...preReopenClaim, created_at: corroboratedReopen.created_at };
  for (const positions of [[], [comment, comment], [comment]]) {
    const events = positions.map(item => ({ ...item, event: 'commented' }));
    const ctx = exactReopenFixture([...longRoster(500), ...events], () => reopenWitness(5), [comment]);
    const code = await run(['eligible', '5', '--json', '--repo', REPO], ctx.deps);
    assert.equal(code, positions.length === 1 ? EXIT_CODES.CLAIM_LOST : EXIT_CODES.INCOMPLETE);
    assert.equal(JSON.parse(ctx.stdout.text()).claimStatus, positions.length === 1 ? 'active-claim' : 'issue-timeline-unknown');
  }
});

test('long timeline disagreement after posting keeps the claim outcome unconfirmed', async () => {
  const ctx = exactReopenFixture(longRoster(500), count => reopenWitness(5, count), [preReopenClaim]);
  const code = await run(['claim', '5', '--repo', REPO], ctx.deps);
  assert.equal(code, EXIT_CODES.MUTATION_AUDIT_INCOMPLETE);
  assert.equal(ctx.writes(), 1);
  assert.equal(ctx.reads(), 2);
  assert.match(ctx.stdout.text(), /do not retry/i);
});

test('claims inventory counts the extra read and withholds inconsistent custody', async () => {
  const { deps, stdout } = claimsScenario([{
    number: 5, title: 'long issue',
    comments: [quietClaimComment(5, 59, 'Log · claimed: older-worker', preReopenClaim.created_at)],
    timeline: longRoster(500),
  }]);
  const readAsync = deps.ghAsync;
  let corroborations = 0;
  deps.ghAsync = args => {
    if (args[1] !== 'graphql') return readAsync(args);
    const query = args.find((arg) => typeof arg === 'string' && arg.startsWith('query=')) || '';
    if (query.includes('timelineItems(itemTypes:[REOPENED_EVENT], first:1)')) return readAsync(args);
    corroborations++;
    return reopenWitness(5, 2);
  };
  assert.equal(await run(['claims', '--json', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
  const data = JSON.parse(stdout.text());
  assert.equal(corroborations, 1);
  assert.equal(data.coverage.callsUsed, 4);
  assert.deepEqual(data.coverage.discovery, { searchCalls: 1, commentBatchCalls: 1, commentCalls: 0 });
  assert.deepEqual(data.coverage.history, {
    needed: 1,
    batchCalls: 1,
    batchConfirmedNoReopen: 0,
    timelineCalls: 1,
    witnessCalls: 1,
    callsUsed: 2,
  });
  assert.equal(data.coverage.complete, false);
  assert.deepEqual(data.claims, []);
});

test('claims combines GraphQL comment and reopen batching across a 60-issue cohort while falling back for >100-comment and reopened issues', async () => {
  const entries = [];
  // 39 non-reopened active claims (mix of live, idle, stale; #1 has a deleted author)
  for (let n = 1; n <= 39; n++) {
    const createdAt = n <= 15 ? '2026-09-25T11:00:00Z' : n <= 30 ? '2026-09-25T04:00:00Z' : '2026-09-20T00:00:00Z';
    const comment = quietClaimComment(n, n * 10 + 1, `Log · claimed: worker-${n}\nClaim token: tok-${n}`, createdAt);
    if (n === 1) comment.user = null;
    entries.push({ number: n, title: `active ${n}`, comments: [comment] });
  }
  // #40: non-reopened active claim beyond 100 comments -> must fall back to paginated REST /comments + /timeline
  const manyComments = Array.from({ length: 101 }, (_, idx) => quietClaimComment(
    40,
    4000 + idx + 1,
    idx === 100 ? 'Log · claimed: worker-40\nClaim token: tok-40' : `Ordinary note ${idx + 1}`,
    idx === 100 ? '2026-09-25T11:20:00Z' : '2026-09-20T00:00:00Z',
  ));
  entries.push({ number: 40, title: 'active 40 over 100 comments', comments: manyComments });
  // 17 non-reopened inactive historical claims (claimed then handed off)
  for (let n = 41; n <= 57; n++) {
    entries.push({
      number: n,
      title: `historical ${n}`,
      comments: [
        quietClaimComment(n, n * 10 + 1, `Log · claimed: old-${n}\nClaim token: tok-${n}`, '2026-09-20T09:00:00Z'),
        quietClaimComment(n, n * 10 + 2, `Log · handoff: done\nClaim token: tok-${n}\nClaim identity: old-${n}`, '2026-09-20T10:00:00Z'),
      ],
    });
  }
  // 3 reopened issues requiring ordered REST timeline fallback (comments still served from GraphQL batch):
  // #58: pre-reopen claim only -> must be excluded
  entries.push({
    number: 58,
    title: 'reopened pre-only',
    comments: [quietClaimComment(58, 581, 'Log · claimed: pre-58\nClaim token: tok-58', '2026-09-25T10:00:00Z')],
    timeline: [{ event: 'reopened', created_at: '2026-09-25T11:00:00Z' }],
  });
  // #59: pre-reopen claim + post-reopen claim -> must report post-reopen claim
  entries.push({
    number: 59,
    title: 'reopened replaced',
    comments: [
      quietClaimComment(59, 591, 'Log · claimed: pre-59\nClaim token: tok-59a', '2026-09-25T10:00:00Z'),
      quietClaimComment(59, 592, 'Log · claimed: post-59\nClaim token: tok-59b', '2026-09-25T11:15:00Z'),
    ],
    timeline: [{ event: 'reopened', created_at: '2026-09-25T11:00:00Z' }],
  });
  // #60: same-second reopen + pre-reopen comment + post-reopen comment -> exact timeline order decides
  const sameSecond = '2026-09-25T11:30:00Z';
  const preTie = quietClaimComment(60, 601, 'Log · claimed: pre-tie-60\nClaim token: tok-60a', sameSecond);
  const postTie = quietClaimComment(60, 602, 'Log · claimed: post-tie-60\nClaim token: tok-60b', sameSecond);
  entries.push({
    number: 60,
    title: 'reopened same-second',
    comments: [preTie, postTie],
    timeline: [
      { ...preTie, event: 'commented' },
      { event: 'reopened', created_at: sameSecond },
      { ...postTie, event: 'commented' },
    ],
  });

  const { deps, stdout, calls } = claimsScenario(entries);
  assert.equal(await run(['claims', '--json', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
  const data = JSON.parse(stdout.text());

  assert.equal(data.coverage.complete, true);
  assert.equal(data.coverage.eligible, 60);
  assert.equal(data.coverage.examined, 60);
  assert.deepEqual(data.coverage.discovery, { searchCalls: 1, commentBatchCalls: 3, commentCalls: 1 });
  assert.deepEqual(data.coverage.history, {
    needed: 60,
    batchCalls: 3,
    batchConfirmedNoReopen: 57,
    timelineCalls: 3,
    witnessCalls: 0,
    callsUsed: 3,
  });
  assert.equal(data.coverage.callsUsed, 8);

  const graphqlCalls = calls.filter((args) => args[0] === 'api' && args[1] === 'graphql');
  const commentCalls = claimsCommentsCalls(calls);
  const timelineCalls = calls.filter((args) => args[0] === 'api' && /\/issues\/\d+\/timeline(?:\?|$)/.test(String(args[1])));
  assert.equal(graphqlCalls.length, 3);
  const batchSizes = graphqlCalls.map((args) => {
    const query = args.find((arg) => typeof arg === 'string' && arg.startsWith('query=')) || '';
    return [...query.matchAll(/n(\d+): issue\(number:\d+\)/g)].length;
  }).sort((a, b) => b - a);
  assert.deepEqual(batchSizes, [20, 20, 20]);
  assert.deepEqual(
    commentCalls.map((args) => Number(String(args[1]).match(/issues\/(\d+)\/comments(?:\?|$)/)[1])),
    [40],
  );
  assert.deepEqual(
    timelineCalls.map((args) => Number(String(args[1]).match(/issues\/(\d+)\/timeline(?:\?|$)/)[1])).sort((a, b) => a - b),
    [58, 59, 60],
  );

  // Exact lease outcomes: 39 non-reopened active + #40 (>100 comments REST fallback) + #59 post-reopen + #60 post-tie = 42 active claims.
  assert.equal(data.claims.length, 42);
  assert.equal(data.claims.find((claim) => claim.number === 1)?.identity, 'worker-1');
  assert.equal(data.claims.find((claim) => claim.number === 40)?.identity, 'worker-40');
  assert.equal(data.claims.some((claim) => claim.number === 58), false);
  assert.equal(data.claims.find((claim) => claim.number === 59)?.identity, 'post-59');
  assert.equal(data.claims.find((claim) => claim.number === 60)?.identity, 'post-tie-60');

  // Text mode also exposes discovery, history, and coverage counts.
  const textRun = claimsScenario(entries);
  assert.equal(await run(['claims', '--repo', REPO], textRun.deps), EXIT_CODES.OK);
  assert.match(textRun.stdout.text(), /Coverage: 60\/60 examined \(8 gh invocations, complete\) \[discovery: 1 search, 3 batch, 1 comments; history: 3 \(3 batch, 3 timeline; 57\/60 no-reopen confirmed\)\]/);
});

test('claims falls back to REST comments and ordered REST timeline on GraphQL errors, partial pagination, malformed nodes, and identity mismatches', async (t) => {
  const token = '11111111-1111-4111-8111-111111111111';
  const issue1 = quietClaimIssue(1);
  const issue2 = quietClaimIssue(2);
  const c1 = quietClaimComment(1, 101, `Log · claimed: w1\nClaim token: ${token}`, '2026-09-25T10:00:00Z');
  const c2 = quietClaimComment(2, 201, `Log · claimed: w2\nClaim token: ${token}`, '2026-09-25T11:00:00Z');
  const baseComments = () => new Map([
    [1, okJson([c1])],
    [2, okJson([c2])],
  ]);
  const baseTimelines = () => new Map([
    [1, [{ event: 'reopened', created_at: '2026-09-25T10:30:00Z' }]],
    [2, []],
  ]);
  const validNode = (comment, extra = {}) => ({
    databaseId: comment.id,
    body: comment.body,
    createdAt: comment.created_at,
    updatedAt: comment.created_at,
    url: comment.html_url,
    author: { login: 'worker' },
    ...extra,
  });
  const validIssue = (number, comment, extra = {}) => ({
    number,
    state: 'OPEN',
    url: `https://github.com/${REPO}/issues/${number}`,
    createdAt: '2026-09-01T00:00:00Z',
    updatedAt: '2026-09-25T11:00:00Z',
    comments: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [validNode(comment)] },
    reopens: { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] },
    ...extra,
  });

  const fullFallbackBatchResponses = [
    ['provider HTTP error', { status: 1, stdout: '', stderr: 'HTTP 503' }],
    ['rejected subprocess', () => Promise.reject(new Error('network reset'))],
    ['malformed JSON', { status: 0, stdout: '{bad', stderr: '' }],
    ['GraphQL errors array', okJson({ errors: [{ message: 'rate limit' }], data: { repository: { nameWithOwner: REPO, n1: validIssue(1, c1), n2: validIssue(2, c2) } } })],
    ['wrong repository identity', okJson({ data: { repository: { nameWithOwner: 'elsewhere/other', n1: validIssue(1, c1), n2: validIssue(2, c2) } } })],
    ['mismatched issue number and state', okJson({ data: { repository: { nameWithOwner: REPO, n1: validIssue(1, c1, { number: 99 }), n2: validIssue(2, c2, { state: 'CLOSED' }) } } })],
    ['mismatched issue url and invalid timestamps', okJson({ data: { repository: { nameWithOwner: REPO, n1: validIssue(1, c1, { url: 'https://github.com/elsewhere/other/issues/1' }), n2: validIssue(2, c2, { createdAt: 'not-a-date' }) } } })],
    ['comments hasNextPage true with unconfirmed reopen and totalCount mismatch', okJson({ data: { repository: { nameWithOwner: REPO, n1: validIssue(1, c1, { comments: { totalCount: 101, pageInfo: { hasNextPage: true }, nodes: [validNode(c1)] }, reopens: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{ __typename: 'ReopenedEvent' }] } }), n2: validIssue(2, c2, { comments: { totalCount: 2, pageInfo: { hasNextPage: false }, nodes: [validNode(c2)] } }) } } })],
    ['malformed comment url and invalid author object', okJson({ data: { repository: { nameWithOwner: REPO, n1: validIssue(1, c1, { comments: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [validNode(c1, { url: `https://github.com/${REPO}/issues/99#issuecomment-101` })] } }), n2: validIssue(2, c2, { comments: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [validNode(c2, { author: { login: '' } })] } }) } } })],
    ['duplicate comment databaseId and omitted issue', okJson({ data: { repository: { nameWithOwner: REPO, n1: validIssue(1, c1, { comments: { totalCount: 2, pageInfo: { hasNextPage: false }, nodes: [validNode(c1), validNode(c1)] } }), n2: null } } })],
  ];

  for (const [label, graphqlBatch] of fullFallbackBatchResponses) {
    await t.test(`${label} falls back to REST comments and REST timeline and preserves reopen ordering`, async () => {
      const { deps, stdout, calls } = claimsOnlyDeps({
        issues: [issue1, issue2],
        comments: baseComments(),
        timelines: baseTimelines(),
        graphqlBatch,
      });
      assert.equal(await run(['claims', '--json', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
      const data = JSON.parse(stdout.text());
      assert.equal(data.coverage.complete, true);
      assert.equal(data.coverage.discovery.commentBatchCalls, 1);
      assert.equal(data.coverage.discovery.commentCalls, 2);
      assert.equal(data.coverage.history.batchCalls, 1);
      assert.equal(data.coverage.history.batchConfirmedNoReopen, 0);
      assert.equal(data.coverage.history.timelineCalls, 2);
      assert.equal(claimsCommentsCalls(calls).length, 2);
      assert.equal(calls.filter((args) => /\/issues\/\d+\/timeline(?:\?|$)/.test(String(args[1]))).length, 2);
      assert.deepEqual(data.claims.map((claim) => claim.number), [2]);
    });
  }

  await t.test('partial reopen pagination or contradictory reopen nodes keep GraphQL comments while falling back to REST timeline', async () => {
    const graphqlBatch = okJson({
      data: {
        repository: {
          nameWithOwner: REPO,
          n1: validIssue(1, c1, { reopens: { totalCount: 0, pageInfo: { hasNextPage: true }, nodes: [] } }),
          n2: validIssue(2, c2, { reopens: { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [{ __typename: 'ReopenedEvent' }] } }),
        },
      },
    });
    const { deps, stdout, calls } = claimsOnlyDeps({
      issues: [issue1, issue2],
      comments: baseComments(),
      timelines: baseTimelines(),
      graphqlBatch,
    });
    assert.equal(await run(['claims', '--json', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
    const data = JSON.parse(stdout.text());
    assert.equal(data.coverage.complete, true);
    assert.equal(data.coverage.discovery.commentBatchCalls, 1);
    assert.equal(data.coverage.discovery.commentCalls, 0);
    assert.equal(data.coverage.history.batchConfirmedNoReopen, 0);
    assert.equal(data.coverage.history.timelineCalls, 2);
    assert.equal(claimsCommentsCalls(calls).length, 0);
    assert.deepEqual(data.claims.map((claim) => claim.number), [2]);
  });

  await t.test('partial batch with one omitted issue and one deleted-author issue falls back only for the omitted issue', async () => {
    const graphqlBatch = okJson({
      data: {
        repository: {
          nameWithOwner: REPO,
          n1: null,
          n2: validIssue(2, c2, {
            comments: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [validNode(c2, { author: null })] },
          }),
        },
      },
    });
    const { deps, stdout, calls } = claimsOnlyDeps({
      issues: [issue1, issue2],
      comments: baseComments(),
      timelines: baseTimelines(),
      graphqlBatch,
    });
    assert.equal(await run(['claims', '--json', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
    const data = JSON.parse(stdout.text());
    assert.equal(data.coverage.complete, true);
    assert.deepEqual(data.coverage.discovery, { searchCalls: 1, commentBatchCalls: 1, commentCalls: 1 });
    assert.deepEqual(data.coverage.history, {
      needed: 2,
      batchCalls: 1,
      batchConfirmedNoReopen: 1,
      timelineCalls: 1,
      witnessCalls: 0,
      callsUsed: 1,
    });
    assert.deepEqual(claimsCommentsCalls(calls).map((args) => args[1]), [`repos/${REPO}/issues/1/comments?per_page=100`]);
    assert.deepEqual(data.claims.map((claim) => claim.number), [2]);
  });

  await t.test('search-advertised >100-comment issue routes directly to REST comments plus reopen-only GraphQL batch', async () => {
    const overLimitIssue = { ...quietClaimIssue(10), comments: 150 };
    const overLimitComment = quietClaimComment(10, 1001, `Log · claimed: w10\nClaim token: ${token}`, '2026-09-25T11:00:00Z');
    const { deps, stdout, calls } = claimsOnlyDeps({
      issues: [overLimitIssue, issue2],
      comments: new Map([[10, okJson([overLimitComment])], [2, okJson([c2])]]),
      timelines: new Map([[10, []], [2, []]]),
    });
    assert.equal(await run(['claims', '--json', '--repo', REPO], deps), EXIT_CODES.OK, stdout.text());
    const data = JSON.parse(stdout.text());
    assert.equal(data.coverage.complete, true);
    assert.deepEqual(data.coverage.discovery, { searchCalls: 1, commentBatchCalls: 1, commentCalls: 1 });
    assert.deepEqual(data.coverage.history, {
      needed: 2,
      batchCalls: 2,
      batchConfirmedNoReopen: 2,
      timelineCalls: 0,
      witnessCalls: 0,
      callsUsed: 1,
    });
    assert.equal(data.coverage.callsUsed, 4);
    assert.deepEqual(claimsCommentsCalls(calls).map((args) => args[1]), [`repos/${REPO}/issues/10/comments?per_page=100`]);
    assert.deepEqual(data.claims.map((claim) => claim.number), [10, 2]);
  });

  await t.test('GraphQL failure combined with REST timeline failure stays incomplete', async () => {
    const { deps, stdout } = claimsOnlyDeps({
      issues: [issue1, issue2],
      comments: baseComments(),
      timelines: baseTimelines(),
      failTimeline: new Set([1]),
      graphqlBatch: { status: 1, stdout: '', stderr: 'HTTP 503' },
    });
    assert.equal(await run(['claims', '--json', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
    const data = JSON.parse(stdout.text());
    assert.equal(data.coverage.complete, false);
    assert.deepEqual(data.failedCandidates, [{ number: 1, code: 'request-failed' }]);
    assert.equal(data.coverage.discovery.commentBatchCalls, 1);
    assert.equal(data.coverage.discovery.commentCalls, 2);
    assert.equal(data.coverage.history.batchCalls, 1);
    assert.equal(data.coverage.history.batchConfirmedNoReopen, 0);
    assert.equal(data.coverage.history.timelineCalls, 2);
  });

  await t.test('foreign timeline_url fails closed with identity-mismatch without trusting GraphQL batch', async () => {
    const foreignTimelineIssue = { ...quietClaimIssue(3), timeline_url: 'https://api.github.com/repos/other/repo/issues/3/timeline' };
    const { deps, stdout, calls } = claimsOnlyDeps({
      issues: [foreignTimelineIssue],
      comments: new Map([[3, okJson([quietClaimComment(3, 301, `Log · claimed: w3\nClaim token: ${token}`, '2026-09-25T11:00:00Z')])]]),
    });
    assert.equal(await run(['claims', '--json', '--repo', REPO], deps), EXIT_CODES.INCOMPLETE);
    const data = JSON.parse(stdout.text());
    assert.equal(data.coverage.complete, false);
    assert.deepEqual(data.failedCandidates, [{ number: 3, code: 'identity-mismatch' }]);
    assert.equal(calls.filter((args) => args[0] === 'api' && args[1] === 'graphql').length, 0);
  });

  await t.test('exact-issue lease and eligible retain direct REST timeline checks without GraphQL batching', async () => {
    const ctx = claimDeps({
      comments: [{ id: 501, body: `Log · claimed: w5\nClaim token: ${token}`, created_at: '2026-09-25T11:00:00Z', html_url: `https://github.com/${REPO}/issues/5#issuecomment-501` }],
    });
    assert.equal(await run(['lease', '5', '--json', '--repo', REPO], ctx.deps), EXIT_CODES.OK);
    assert.equal(await run(['eligible', '5', '--json', '--repo', REPO], ctx.deps), EXIT_CODES.CLAIM_LOST);
    assert.equal(ctx.deps.gh.calls.filter((args) => args[0] === 'api' && args[1] === 'graphql').length, 0);
    assert.equal(ctx.deps.gh.calls.filter((args) => args[0] === 'api' && String(args[1]).includes('/timeline')).length, 2);
  });
});

test('a long discussion with no prior claim still corroborates the epoch before first pickup', async () => {
  const comments = Array.from({ length: 500 }, (_, index) => ({
    id: index + 1, body: 'Ordinary discussion', created_at: preReopenClaim.created_at,
  }));
  const ctx = exactReopenFixture(longRoster(499), () => reopenWitness(5, 2), comments);
  assert.equal(await run(['eligible', '5', '--json', '--repo', REPO], ctx.deps), EXIT_CODES.INCOMPLETE);
  assert.equal(JSON.parse(ctx.stdout.text()).claimStatus, 'issue-timeline-unknown');
  assert.equal(await run(['claim', '5', '--repo', REPO], ctx.deps), EXIT_CODES.INCOMPLETE);
  assert.equal(ctx.writes(), 0);
  assert.equal(ctx.reads(), 2);
});
