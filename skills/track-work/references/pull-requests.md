# Pull requests and issues

Read when preparing/updating a PR's tracking information, reconciling its issue coverage, or handing
off delivery. Use repository templates and delivery tools. The issue helper has no PR commands;
use `gh pr` or the repository's existing tooling within the user's authorized scope. Reading this
reference does not authorize publishing, requesting reviews, merging or deploying.

Proposed commands must use base/head values established for the target repository. Keep unknown
values as placeholders or use the tool's documented default.

## Choose the work record

An issue holds the current objective, acceptance criteria, ownership and unresolved work. Its PRs
hold implementation scope, review discussion, check results and merge history. Deployment and runtime
records hold production facts. Link these records instead of copying the entire specification.

Apply the [entrypoint's announce-then-proceed rule](../SKILL.md#choose-the-record). An existing PR
can be the complete record for bounded work, including across sessions: record the objective, scope,
executor, approach, progress, next action and verification without duplicating a linked issue or claim.
Announce ownership with a compact PR comment/body update, then proceed; there is no helper PR-claim
command and no extra approval or clock wait. Fresh work without a shared record starts with a short
issue, not a placeholder commit or PR. Keep independently owned follow-up work in an issue.
A PR announcement coordinates work; it neither releases another writer nor proves they stopped.
Continuation still follows the repository's existing handoff and checkout-ownership procedure.

One issue may take several PRs; one focused PR may address several closely related issues. Identify
which criteria or slice each PR covers and what remains. Split by independently reviewable purpose,
keeping the system usable after each merge; avoid a fixed line-count limit or mandatory issue-per-PR
ratio. This follows [Google's guidance on small changes](https://google.github.io/eng-practices/review/developer/small-cls.html).

| Relationship | Record in the PR | Issue disposition |
|---|---|---|
| One PR covers the whole implementation | Issue link and covered criteria | Close only on the issue's full contract |
| Several PRs cover one issue | Slice/criteria, other PR links when useful, remaining work | Keep open until required coverage and proof are complete |
| One PR addresses several issues | Scope and closing condition for each issue | Evaluate each issue separately |
| Stacked/dependent PRs | Base branch, prerequisite PR and merge order | An intermediate merge alone does not establish final integration |
| Existing PR covers bounded work | Standalone objective, executor, scope, progress and evidence | Reuse the PR; a new session alone needs no issue |

## Describe the PR

Scale the record to the change and reuse the repository's template. Give a cold reviewer:

- The concrete problem and resulting behavior, including why the change is needed.
- The issue reference and implemented criteria/slice, or enough context to stand alone without an issue.
- Material exclusions and remaining work, with links and an owner/next action where needed.
- Verification: name the check or scenario, its observed result, the tested revision and environment
  when they affect interpretation, and a direct link to retained evidence when available. For
  each material pending check, name the checker or responsible role, the check to perform, the
  trigger when it determines when the check can run, and the expected result. Link the existing
  verification record if it carries those details. If a detail is unknown, name the gap and how
  to resolve it. Keep planned, candidate and deployed checks distinct.
- Material risks and rollout/recovery considerations when they affect this change.

Before opening or updating the PR, read the description without the issue thread or author chat.
A reviewer should be able to identify the change, why it matters, what the evidence covers and what
is still open. When pending proof resolves, replace the stale status in the body with the result and
link the evidence. Keep the title and description aligned with the final scope. New requirements
belong in the issue criteria or the standalone PR body. Give independently owned work a linked issue.
Keep small changes brief and link logs from retained check artifacts.
See [Google's change description guidance](https://google.github.io/eng-practices/review/developer/cl-descriptions.html).

For example, a partial delivery can say:

```text
Show the source beside market odds, so readers can identify where prices came from.

Refs #42
Covers AC1 (source display). AC2 (retry recovery) remains for PR #85.
Verification: source-display.test.mjs passed at <revision>, <run link>.
Production verification pending. At <deployment/event>, <owner> opens the odds page and
compares the displayed source with <canonical feed>. Pass when they match.
```

Replace example placeholders with observed facts before publishing; no passing claim without a check.

## Reference versus automatic closure

**Default for helper-managed issues: `Refs #N`, verified evidence, then helper `close`.** `Refs` is
our non-closing convention, not a GitHub closing keyword. Use it for partial implementation and for
deployment, event, traffic or business proof that remains outstanding.

GitHub closing keywords such as `Closes #42` operate from PR descriptions targeting the default
branch. Repeat the keyword for each issue; use `Closes owner/repo#42` across repositories. Commit
messages can also close issues when integrated into the default branch. A Development-panel link
can automatically close an issue too; it is not a neutral substitute for `Refs`. Do not rely on a
PR title, comment or non-default-branch merge to establish automatic closure. See
[GitHub's linking semantics](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue).

Automatic closure is an option only when the repository explicitly provides a closure process that
preserves the required evidence and reconciles its audit. The current helper cannot append its
structured closure record to an externally closed issue, so closing keywords alone are incompatible
with its normal path. Even with a supported integration, every issue's contract must actually be met;
a PR that closes an implementation task must not also close a parent awaiting outcome verification.

If an issue was already automatically closed, read the issue timeline and current evidence, record
the mismatch and follow the repository's reconciliation route. Do not claim the audit is clean or
retry helper closure blindly. Do not reopen solely to manufacture a closure record: reopening starts
a fresh evidence epoch. Reopen when the original contract remains unmet, then obtain current proof.

Use `#42` only in its repository context. Outside that context use `owner/repo#42` or a canonical
issue URL; numbers alone do not identify work. Ordinary references differ from closing relationships;
see [GitHub's autolinks](https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/autolinked-references-and-urls).

## Evidence and lifecycle

An open/draft PR is proposed work. Ready for review means review can proceed. A merged PR establishes
integration into its recorded base branch; it does not establish deployment or satisfaction of every
criterion. Repository delivery rules decide required checks, reviewers and merge gates; these are
configurable, as [GitHub's branch protection documentation](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)
explains. Do not invent universal reviewer counts or branch policies here.

Before claiming readiness or verification, match the evidence to the relevant current revision. After
code changes or rebasing, previous checks remain historical evidence; rerun affected checks according
to the delivery workflow and carry unresolved review feedback forward. Do not present an old approval
or green run as proof of the new code.

At merge, log the delivered slice and its durable proof against the applicable issue criteria. Keep
implementation, deployment and observation results distinct. Read [evidence and closure](evidence-and-closure.md) for `Verify:` transfer
and closure rules when later proof remains; a named owner and recognizable check trigger must carry
that work. No traffic/no data remains inconclusive when observation is required.

For a handoff, link the PR, record the revision and completed slice, pending checks/reviews/criteria,
any local changes, and the next owner/action. Use `log ... handoff` for an issue-backed claim; for
issue-free work use the PR's record. Log milestones, not repeated status chatter.

If a PR closes unmerged, is superseded or is reverted, record its disposition and replacement or
remaining work. Closing an unmerged PR does not complete its issue. A revert or failed deployment
requires checking the original issue contract: reopen for an unmet original contract, or file a
linked bug for a distinct subsequent regression. Do not infer present success from an old merged PR.

## Helper evidence limits

The helper validates each cited PR's identity, merge state and positive textual reference to the
issue. Those are linkage checks, not a semantic proof of criteria, final-revision CI, approval,
default-branch integration, deployment or production behavior. The observation alongside the pointer
must establish the criterion; delivery supplies the relevant checks and retained artifacts.

PR evidence currently supports only `github.com` PRs in the issue's own repository. Record coordinated
cross-repository/Enterprise work with canonical links in context or finding/handoff records, but do
not put unsupported PR URLs into verified/closure evidence and expect helper acceptance. Obtain
supported evidence for the criterion, or leave it open/transfer it through the existing `Verify:`
[proof rules](evidence-and-closure.md). Broader PR-host/repository support requires a separately implemented and tested helper change.

A change to this skill or its helper is tracked by an issue in the skill's source repository (today
`iliaim/agent-rules`, `skills/track-work/`) and closed there with its merged PR; a repository that keeps
a copy of the skill tracks only refreshing that copy, closed with its own refresh PR.
