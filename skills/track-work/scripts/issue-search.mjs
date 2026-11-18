import { ISSUE_SEARCH_FAILURE_CODES, processSucceeded, readIssueSearch } from './github-response.mjs';

// GitHub issue search queries and complete closed-population reads.

const DAY = 24 * 60 * 60 * 1000;
const DUPLICATE_STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'is', 'are',
  'with', 'this', 'that', 'it', 'be', 'as', 'at', 'by', 'from',
]);

function significantWords(title) {
  const cleaned = title.toLowerCase().replace(/^(verify|decide|investigate):\s*/i, '');
  const words = cleaned.split(/[^a-z0-9]+/i).filter(Boolean);
  const significant = words.filter((word) => word.length > 2 && !DUPLICATE_STOPWORDS.has(word));
  return (significant.length ? significant : words).slice(0, 6);
}

export function duplicateQuery(repo, title) {
  const words = significantWords(title);
  return `repo:${repo} is:issue in:title ${words.length ? words.join(' ') : title}`;
}

// A body's `Search words:` line (comma-separated words or phrases, synonyms welcome) feeds one extra advisory
// search over titles, bodies and comments, open and closed. Every term is searched as a quoted literal, so a word
// cannot add a qualifier or an operator (`repo:x`, `OR`, a leading `-`). Template placeholders (`<...>`, even a
// part-edited one) are removed first; an empty or placeholder-only line means no search.
export function parseSearchWords(body) {
  const line = String(body ?? '').match(/^Search words:[ \t]*(.*)$/m)?.[1] ?? '';
  return line.replace(/<[^>]*>/g, ' ').split(/[,;]/)
    .filter((term) => !/[<>]/.test(term))
    .map((term) => term.replace(/[:"`]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60))
    .filter(Boolean)
    .slice(0, 5);
}

export function searchWordsQuery(repo, terms) {
  return `repo:${repo} is:issue ${terms.map((term) => `"${term}"`).join(' OR ')}`;
}

export function issueSearchArgs(repo, state, since = null) {
  const filters = [`repo:${repo}`, 'is:issue', `state:${state}`];
  if (since) filters.push(`closed:>=${since.slice(0, 10)}`);
  const query = encodeURIComponent(filters.join(' '));
  return ['api', `search/issues?q=${query}&per_page=100`, '--paginate'];
}

export function quietClaimSearchArgs(repo, updatedSince = null) {
  const since = updatedSince ? ` updated:>=${updatedSince}` : '';
  const query = encodeURIComponent(`repo:${repo} is:issue state:open in:comments "Log · claimed:"${since}`);
  return ['api', `search/issues?q=${query}&per_page=100`, '--paginate'];
}

function closedWindowSearchArgs(repo, fromDay, toDay) {
  const query = encodeURIComponent(`repo:${repo} is:issue state:closed closed:${fromDay}..${toDay}`);
  return ['api', `search/issues?q=${query}&per_page=100`, '--paginate'];
}

// GitHub search stops at 1000 results. Preserve the original search first; recursively split only
// over-ceiling ranges into disjoint UTC-day windows, and refuse the whole result if any window is
// incomplete. Revisit this strategy if GitHub's ceiling or the closed-search qualifiers change.
export function readClosedPopulation(callGh, repo, sinceDate, todayDay) {
  const label = 'recently closed issue list';
  const readQuery = (args) => {
    const result = callGh(args);
    if (!processSucceeded(result)) return { ok: false, reason: `${label}: gh search did not complete` };
    return readIssueSearch(result, label, { closed: true, repo });
  };
  const sinceDay = sinceDate.slice(0, 10);
  const first = readQuery(issueSearchArgs(repo, 'closed', sinceDate));
  if (first.ok || first.code !== ISSUE_SEARCH_FAILURE_CODES.OVER_CEILING || sinceDay === todayDay) return first;

  const readRange = (fromDay, toDay) => {
    const parsed = readQuery(closedWindowSearchArgs(repo, fromDay, toDay));
    if (parsed.ok || parsed.code !== ISSUE_SEARCH_FAILURE_CODES.OVER_CEILING || fromDay === toDay) return parsed;
    return splitRange(fromDay, toDay);
  };
  const splitRange = (fromDay, toDay) => {
    const fromMs = Date.parse(`${fromDay}T00:00:00Z`);
    const spanDays = (Date.parse(`${toDay}T00:00:00Z`) - fromMs) / DAY;
    const midDay = new Date(fromMs + Math.floor(spanDays / 2) * DAY).toISOString().slice(0, 10);
    const nextDay = new Date(Date.parse(`${midDay}T00:00:00Z`) + DAY).toISOString().slice(0, 10);
    const left = readRange(fromDay, midDay);
    if (!left.ok) return left;
    const right = readRange(nextDay, toDay);
    if (!right.ok) return right;
    const items = [...left.value, ...right.value];
    if (new Set(items.map((item) => item.number)).size !== items.length) {
      return { ok: false, reason: `${label}: duplicate issue number across day windows` };
    }
    return { ok: true, value: items };
  };
  return splitRange(sinceDay, todayDay);
}
