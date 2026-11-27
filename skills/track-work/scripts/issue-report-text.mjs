export function formatReportText(data, { budgetBasis, closedWindowLabel, staleClaimDays }) {
  const list = (numbers) => (numbers.length ? ' — ' + numbers.map((number) => '#' + number).join(' ') : '');
  const fmt = (value, unit) => (value === null ? 'n/a' : `${value}${unit}`);
  const { backlog, flow, coverage } = data;
  const lines = [
    `Backlog: ${backlog.open} open · budget ${backlog.budget} (${backlog.status})`,
    `Budget counts: ${budgetBasis}`,
    `Waiting on you (needs:owner): ${data.waitingOnYou.length}${list(data.waitingOnYou)}`,
    `P0 open more than 24h: ${data.p0OpenOver24h.length}${list(data.p0OpenOver24h)}`,
    `Oldest open work: ${data.oldestOpen.length ? data.oldestOpen.map((item) => `#${item.number} ${item.title} (${item.ageDays}d)`).join('; ') : 'none'}`,
    `Quietest open work: ${data.quietestOpen.length ? data.quietestOpen.map((item) => `#${item.number} ${item.title} (${item.quietDays}d)`).join('; ') : 'none'}`,
    `No activity for 30+ days: ${data.noActivity30dCount}`,
    `Untyped (no type: label): ${data.untypedCount}`,
    `Verify checks overdue: ${data.verifyOverdue.length}${list(data.verifyOverdue)}`,
    `Possible duplicates flagged at filing: ${data.possibleDuplicatesFlagged.length}${list(data.possibleDuplicatesFlagged)}`,
    `Open parents whose children are all closed: ${data.doneParents.length}${list(data.doneParents)}`
      + (data.doneParents.length ? "\n  (check each parent's own criteria before closing — closed children don't mean it is done)" : ''),
    `Flow (${closedWindowLabel}${flow.partial ? ', PARTIAL: the closed-issue list could not be read' : ''}): ${flow.finished} finished (${flow.finishedPerDay}/day${flow.unread ? `, ${flow.unread} unread so left out of the other figures` : ''}); claim to close median ${fmt(flow.claimToCloseHoursMedian, 'h')} (${flow.claimToCloseSamples} claimed); reopened ${flow.reworkReopened}; open age median ${fmt(flow.openAgeDaysMedian, 'd')}, p90 ${fmt(flow.openAgeDaysP90, 'd')}; waiting on owner median ${fmt(flow.ownerWaitDaysMedian, 'd')} (${flow.ownerWaitCount})`,
    `Closed as done (${closedWindowLabel}) with missing or incomplete acceptance evidence: ${data.closedWithMissingEvidence.length}${list(data.closedWithMissingEvidence.map((finding) => finding.number))}`,
    `Closed-as-done review coverage: ${coverage.closedAsDone.examined}/${coverage.closedAsDone.eligible} examined (${coverage.closedAsDone.callsUsed} gh invocations${coverage.closedAsDone.complete ? ', complete' : ', incomplete'})`,
    `Evidence that doesn't belong: ${data.evidenceThatDoesNotBelong.length}${data.evidenceThatDoesNotBelong.length ? ' — ' + data.evidenceThatDoesNotBelong.map((item) => `#${item.issue}(PR #${item.pr}: ${item.reason})`).join(' ') : ''}`,
    `Claimed but quiet ${staleClaimDays}+ days: ${data.claimedButQuiet.length}${data.claimedButQuiet.length ? ' — ' + data.claimedButQuiet.map((claim) => `#${claim.number}(${claim.ageDays}d)`).join(' ') : ''}`,
    `Quiet-claims review coverage: ${coverage.quietClaims.examined}/${coverage.quietClaims.eligible} examined (${coverage.quietClaims.callsUsed} gh invocations${coverage.quietClaims.complete ? ', complete' : ', incomplete'})`,
    ...data.repairableFindings.map((finding) => `Repair #${finding.number}: ${finding.repair}`),
    `Legacy trackers present: ${data.legacyTrackers.length ? data.legacyTrackers.join(', ') + ' — migrate or retire' : 'none'}`,
    `Touch-surface write collisions (advisory): ${(data.touchSurfaceCollisions || []).length}${(data.touchSurfaceCollisions || []).length ? ' — ' + data.touchSurfaceCollisions.map((c) => `\`${c.path}\` (${c.issues.map((n) => '#' + n).join(', ')}; link --blocked-by)`).join('; ') : ''}`,
    `Unlinked prose dependencies (advisory): ${(data.proseDependencies || []).length}${(data.proseDependencies || []).length ? ' — ' + data.proseDependencies.map((p) => `#${p.number} (${p.dependencies.map((d) => `issue.mjs link ${p.number} --${d.kind} ${d.target}`).join(', ')})`).join('; ') : ''}`,
  ];
  if (data.truncatedSections.length) {
    lines.push(`Note: some sections were incomplete or truncated: ${data.truncatedSections.join('; ')}`);
    if (data.truncatedSections.includes('closed-as-done review')) {
      lines.push('Next: rerun with a narrower --since date until the closed-as-done coverage is complete.');
    }
    if (data.truncatedSections.includes('quiet-claims review')) {
      lines.push('Next: repair the quiet-claim candidate search or rerun after GitHub search is complete; no partial quiet-claim result is actionable.');
    }
  }
  return lines;
}
