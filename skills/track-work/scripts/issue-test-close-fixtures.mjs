import support from './issue-test-support.mjs';

const { REPO, run, isCmd, makeDeps, routerGh, okJson, zeroBacklog, fs } = support;

function closeDeps({ repo = REPO, issueNumber = 7, issueBody, comments, deferredIssue, issueState = 'open', issueTitle = 'Bug: test issue', issueLabels = [], events, timelineResult, commentsResult, commentResult, closeResult, noDeferredMetadata = false, nullDeferredMetadata = false, nativeParentResult } = {}) {
  const verify = {
    ...(deferredIssue || {
    number: 99,
    state: 'open',
    title: 'Verify: post-deploy check',
    body: '## What to confirm\nAC1 and AC2 for #' + issueNumber + '\n\n## Check when\n2026-10-01\n\n## How to check\nCheck revision `3e584da` and record pass, fail or inconclusive.\n\n## Who checks\nThe release operator.\n',
    parent: { number: issueNumber, html_url: `https://github.com/${REPO}/issues/${issueNumber}`, url: `https://api.github.com/repos/${REPO}/issues/${issueNumber}` },
    }),
    parent: deferredIssue?.parent || { number: issueNumber, html_url: `https://github.com/${REPO}/issues/${issueNumber}`, url: `https://api.github.com/repos/${REPO}/issues/${issueNumber}` },
    labels: deferredIssue?.labels || [],
  };
  if (noDeferredMetadata || nullDeferredMetadata) {
    delete verify.parent;
    delete verify.parent_issue;
    delete verify.parent_issue_url;
  }
  if (nullDeferredMetadata) {
    verify.parent = null;
    verify.parent_issue = null;
    verify.parent_issue_url = null;
  }
  comments = (comments || []).map((comment, index) => ({
    created_at: '2026-09-25T12:00:00Z',
    ...comment,
    ...(comment.body?.startsWith('Log · verified') && !comment.html_url
      ? { html_url: `https://x/c/${index + 1}` }
      : {}),
  }));
  let currentBody = issueBody;
  return makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${repo}/issues/${issueNumber}`, () => okJson({ number: issueNumber, state: issueState, title: issueTitle, labels: issueLabels, body: currentBody, html_url: `https://github.com/${repo}/issues/${issueNumber}`, url: `https://api.github.com/repos/${repo}/issues/${issueNumber}`, ...(issueState === 'closed' ? { closed_at: '2026-09-25T12:00:00Z' } : {}), events_url: `https://api.github.com/repos/${repo}/issues/${issueNumber}/events`, timeline_url: `https://api.github.com/repos/${repo}/issues/${issueNumber}/timeline` })],
      [(a) => isCmd(a, 'api') && a[1].includes(`/issues/${issueNumber}/timeline`), timelineResult || okJson(events || [])],
      ...(nativeParentResult !== undefined ? [[(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/99/parent`, nativeParentResult]] : []),
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/99`, okJson(verify)],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), commentsResult || okJson(comments)],
      [(a) => isCmd(a, 'issue', 'edit'), (a) => {
        currentBody = fs.readFileSync(a[a.indexOf('--body-file') + 1], 'utf8');
        return { status: 0, stdout: '', stderr: '' };
      }],
      [(a) => isCmd(a, 'issue', 'comment'), commentResult || { status: 0, stdout: 'https://x/c\n', stderr: '' }],
      [(a) => isCmd(a, 'issue', 'close'), closeResult || { status: 0, stdout: '', stderr: '' }],
      zeroBacklog,
    ]),
  });
}

function ownerDecisionComment(issueNumber, commentId, { repo = REPO, login = 'decision-owner', authorAssociation = 'OWNER' } = {}) {
  return {
    id: commentId,
    body: 'Owner decision',
    created_at: '2026-09-25T11:00:00Z',
    issue_url: 'https://api.github.com/repos/' + repo + '/issues/' + issueNumber,
    html_url: 'https://github.com/' + repo + '/issues/' + issueNumber + '#issuecomment-' + commentId,
    url: 'https://api.github.com/repos/' + repo + '/issues/comments/' + commentId,
    user: { login },
    author_association: authorAssociation,
  };
}

const CLOSE_BODY = '## Acceptance criteria\n- [ ] AC1: fixed\n- [ ] AC2: covered by a test\n';

function verifyCloseDeps() {
  return makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/99`, okJson({
        state: 'open', title: 'Verify: post-deploy check', labels: [], body: '## What to confirm\nSuccess criteria for #7\n## Check when\n2026-10-01\n## How to check\nRecord pass, fail or inconclusive.\n', events_url: `https://api.github.com/repos/${REPO}/issues/99/timeline`,
      })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, okJson({ state: 'open', title: 'duplicate candidate', labels: [], body: '', events_url: `https://api.github.com/repos/${REPO}/issues/7/timeline` })],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([])],
      [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://x/c\n', stderr: '' }],
      [(a) => isCmd(a, 'issue', 'close'), { status: 0, stdout: '', stderr: '' }],
      zeroBacklog,
    ]),
  });
}

function parentLinkedVerifyDeps({ pr = { merged_at: '2026-10-22T10:00:00Z', title: 'Harden the pass wording check', body: 'Refs #7' } } = {}) {
  return makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/99`, okJson({
        number: 99, state: 'open', title: 'Verify: post-deploy check', labels: [], body: '## What to confirm\nSuccess criteria for #7\n## Check when\n2026-10-01\n## How to check\nRecord pass, fail or inconclusive.\n',
        html_url: `https://github.com/${REPO}/issues/99`, events_url: `https://api.github.com/repos/${REPO}/issues/99/timeline`,
        parent_issue_url: `https://api.github.com/repos/${REPO}/issues/7`,
      })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, okJson({ number: 7, state: 'open', title: 'Parent work', labels: [], body: '', html_url: `https://github.com/${REPO}/issues/7`, events_url: `https://api.github.com/repos/${REPO}/issues/7/timeline` })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/pulls/57`, okJson({ number: 57, html_url: `https://github.com/${REPO}/pull/57`, ...pr })],
      [(a) => isCmd(a, 'api') && a[1].includes('/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([])],
      [(a) => isCmd(a, 'issue', 'comment'), { status: 0, stdout: 'https://x/c\n', stderr: '' }],
      [(a) => isCmd(a, 'issue', 'close'), { status: 0, stdout: '', stderr: '' }],
      zeroBacklog,
    ]),
  });
}

// A well-formed --dry-run must print the plan and make no write call, for every close mode and for log.

const WRITE_CALL = (a) => isCmd(a, 'issue', 'comment') || isCmd(a, 'issue', 'close') || isCmd(a, 'issue', 'edit');

// link

// report

function answerDeps({ title = 'Decide: choose a path', body = '## Decision\nPick one.\n\nAnswer: <filled when decided>\n', state = 'open', closeResults = [] } = {}) {
  const issueUrl = `https://github.com/${REPO}/issues/7`;
  const current = { body, comments: [], state };
  const issue = () => okJson({ number: 7, state: current.state, title, labels: [{ name: 'needs:owner' }], body: current.body, html_url: issueUrl, url: `https://api.github.com/repos/${REPO}/issues/7`, events_url: `https://api.github.com/repos/${REPO}/issues/7/events`, timeline_url: `https://api.github.com/repos/${REPO}/issues/7/timeline` });
  return makeDeps({
    gh: routerGh([
      [(a) => isCmd(a, 'api') && a[1] === 'user', okJson({ login: 'iliaim', type: 'User' })],
      [(a) => isCmd(a, 'api') && a[1] === `repos/${REPO}/issues/7`, () => issue()],
      [(a) => isCmd(a, 'api') && a[1].includes('/issues/7/timeline'), okJson([])],
      [(a) => isCmd(a, 'api') && a[1].includes('/comments'), () => okJson(current.comments)],
      [(a) => isCmd(a, 'issue', 'comment'), (a) => {
        const id = 500 + current.comments.length;
        current.comments.push({ ...ownerDecisionComment(7, id), body: a[a.indexOf('--body') + 1] });
        return { status: 0, stdout: `${issueUrl}#issuecomment-${id}\n`, stderr: '' };
      }],
      [(a) => isCmd(a, 'issue', 'edit'), (a) => {
        current.body = fs.readFileSync(a[a.indexOf('--body-file') + 1], 'utf8');
        return { status: 0, stdout: '', stderr: '' };
      }],
      [(a) => isCmd(a, 'issue', 'close'), () => {
        const result = closeResults.shift() || { status: 0, stdout: '', stderr: '' };
        if (result.status === 0) current.state = 'closed';
        return result;
      }],
      zeroBacklog,
    ]),
  });
}

// --- Ported from the global track-work copy (owner tuple, typed PR evidence, evidence diagnostics, URL hardening) ---

export default { closeDeps, ownerDecisionComment, CLOSE_BODY, verifyCloseDeps, parentLinkedVerifyDeps, WRITE_CALL, answerDeps };
