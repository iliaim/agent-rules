// Parsing and normalization for the issue comment log format.

const TIMESTAMP_PATTERN = /(?:\s*[\(\[]?\s*(?:at|since|until|re-?check(?:\s+at)?|review\s+by)\s*:?\s*\b\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?\s*[\)\]]?)|(?:\b\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?\b)/gi;

export function extractLogEvent(body) {
  const match = String(body || '').match(/^\s*Log · ([a-z]+):/im);
  return match ? match[1].toLowerCase() : null;
}

export function extractWaitingSummary(text) {
  if (typeof text !== 'string') return null;
  const match = text.match(/\bWaiting:\s*([^\r\n]+)/i);
  if (!match) return null;
  return match[1]
    .replace(TIMESTAMP_PATTERN, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function extractBlockerKey(text) {
  if (typeof text !== 'string') return null;
  const match = text.match(/\bBlocker key:\s*([^\r\n]+)/i);
  return match ? match[1].trim() : null;
}

export function normalizeLogContent(raw) {
  if (typeof raw !== 'string') return '';
  let str = raw.replace(/^\s*Log · [a-z]+:\s*/im, '');
  return str
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => !/^(?:Log key|Blocker key|Claim token|Claim identity):/i.test(line))
    .join('\n')
    .replace(/https?:\/\/[^\s)\]]+/gi, (url) => {
      try {
        const u = new URL(url);
        for (const key of [...u.searchParams.keys()]) {
          if (/^utm_/i.test(key)) u.searchParams.delete(key);
        }
        u.searchParams.sort();
        const search = u.searchParams.toString();
        return `${u.origin.toLowerCase()}${u.pathname.replace(/\/+$/, '')}${search ? `?${search}` : ''}${u.hash}`;
      } catch {
        return url.toLowerCase();
      }
    })
    .replace(TIMESTAMP_PATTERN, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// A handoff that stops with work left states the issue's next state in one exact form, `--state <value>`,
// each value naming a record that already exists (a `Needs: #N` dependency, `Review by:` for a dated event, the
// `needs:owner` label, a `Verify:` child). The helper accepts only that value; the one prose it reads is the owner-decision hold warning below. The stated value
// lands in the comment as one `Next state:` line. A missing or invalid value never refuses the handoff.
export const NEXT_STATE_FORMS = 'ready | waiting #N | waiting until YYYY-MM-DD | owner | verify #N';
export const NO_NEXT_STATE_ADVICE = `Note: this handoff states no next state. Add \`--state\` with one of: ${NEXT_STATE_FORMS}. A wait on another issue names that issue; a date belongs only to a wait on a dated event.`;

// The one reader of a hand-off's state: the final line of the comment body, and only when it is exactly
// `Next state: <valid value>`. The writer appends that line last (after all prose and metadata) and only with a
// value parseNextState accepted, so nothing typed into the prose can occupy the position the reader reads.
export function readNextState(body) {
  const last = String(body).replace(/\n+$/, '').split('\n').at(-1);
  const match = last.match(/^Next state: (.+)$/);
  return match ? parseNextState(match[1]) : null;
}

// The one writer of the line, shared by `log handoff --state` and `state`; readNextState is its reader.
export function nextStateLine(value) {
  return `Next state: ${value}`;
}

export function parseNextState(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(/^(?:ready|owner|waiting #[1-9]\d{0,8}|verify #[1-9]\d{0,8}|waiting until (\d{4})-(\d{2})-(\d{2}))$/);
  if (!match) return null;
  if (match[1]) {
    const day = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
    if (day.getUTCFullYear() !== Number(match[1]) || day.getUTCMonth() !== Number(match[2]) - 1 || day.getUTCDate() !== Number(match[3])) return null;
  }
  return value;
}

// A hold that cites an "owner decision" must link the owner's own words, or it is an agent hold that can be removed.
// Report-only: callers print the warning and never change an exit code. The owner's words are a comment link
// (`#issuecomment-`), a quoted line (`> ...`), a quoted sentence of three or more words, or a `Decide: #N` /
// `Decide #N` reference to the question the owner answered, all within the paragraph that cites the decision.
const OWNER_DECISION_CITATION = /\bowner(?:['\u2019]s)?[\s-]+(?:decisions?|decided|chose|choices?|approved|approval|calls?|rulings?)\b|\b(?:decisions?|decided|chosen|approved|ruled|called)\s+by\s+(?:the\s+)?owner\b/i;
const OWNER_WORDS_LINK = /#issuecomment-\d+|^\s*>\s*\S|["\u201c][^"\u201d\n]*\S+\s+\S+\s+\S+[^"\u201d\n]*["\u201d]|\bDecide:?\s+#\d+/im;

export function citesOwnerDecisionWithoutWords(text) {
  // Owner words count only in the paragraph that cites the decision, so a link elsewhere cannot vouch for it.
  return String(text ?? '').split(/\n\s*\n/)
    .some((paragraph) => OWNER_DECISION_CITATION.test(paragraph) && !OWNER_WORDS_LINK.test(paragraph));
}

export function ownerDecisionHoldWarning(where) {
  return `issue.mjs: WARNING: ${where} cites an owner decision but links none of the owner's words. `
    + 'Without them this is an agent hold, and it can be removed (no artificial clock windows or named-agent waits). '
    + "Fix: link the owner's words (a Decide: issue answer, an `issue.mjs answer` record, or a quoted chat line), or remove the hold. Nothing was blocked.";
}
