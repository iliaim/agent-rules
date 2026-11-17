import support from './issue-test-support.mjs';

const { REPO, rawJsonDocuments } = support;

function rawSearch(pages) {
  return rawJsonDocuments(pages);
}

// Raw response helper for malformed or hand-authored GitHub search fixtures.

function searchEnvelope(pages) {
  return rawSearch(pages);
}

function completeSearchIssue(item, closed = false) {
  return {
    state: closed ? 'closed' : 'open',
    body: '',
    labels: [],
    created_at: '2026-09-01T00:00:00Z',
    updated_at: '2026-09-01T00:00:00Z',
    html_url: `https://github.com/${REPO}/issues/${item.number}`,
    url: `https://api.github.com/repos/${REPO}/issues/${item.number}`,
    ...(closed ? {
      state_reason: 'completed',
      closed_at: '2026-09-24T00:00:00Z',
      timeline_url: `https://api.github.com/repos/${REPO}/issues/${item.number}/timeline`,
    } : {}),
    ...item,
  };
}

// Explicitly build the GitHub search envelope used by a complete report fixture. The router and
// this helper never repair issue items; malformed-envelope tests use searchEnvelope directly.

function validSearchEnvelope(itemsOrPages) {
  const pages = itemsOrPages.length > 0 && itemsOrPages.every(Array.isArray)
    ? itemsOrPages
    : [itemsOrPages];
  const totalCount = pages.reduce((total, items) => total + items.length, 0);
  return rawSearch(pages.map((items) => ({
    incomplete_results: false,
    total_count: totalCount,
    items,
  })));
}

// Closed population fixture for the closed-as-done audit. not_planned rows are valid closures
// that the completed-work filter drops, so they add no per-issue evidence calls.

export default { rawSearch, searchEnvelope, completeSearchIssue, validSearchEnvelope };
