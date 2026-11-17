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
// `needs:owner` label, a `Verify:` child). The helper checks only that value; it reads no prose. The stated value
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
