// Shared issue-body parsing and acceptance-criteria rules used by authoring, closure, and reports.

export function parseSections(body) {
  const lines = (body || '').split('\n');
  const sections = {};
  let current = null;
  for (const line of lines) {
    const match = line.match(/^##\s+(.+?)\s*$/);
    if (match) {
      current = match[1].trim();
      sections[current] = [];
    } else if (current !== null) {
      sections[current].push(line);
    }
  }
  for (const key of Object.keys(sections)) sections[key] = sections[key].join('\n').trim();
  return sections;
}

const SUBMISSION_KEY_COMMENT = /^<!-- track-work submission-key: [A-Za-z0-9-]{16,128} -->$/;

// A section is unfilled when empty or when any prose line still contains a template placeholder.
// Angle brackets inside inline or fenced code remain valid content.
export function isEmptyOrPlaceholder(content) {
  const text = (content || '').split(/\r?\n/)
    .filter((line) => !SUBMISSION_KEY_COMMENT.test(line.trim()))
    .join('\n')
    .trim();
  if (!text) return true;
  const prose = text.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
  return prose.split('\n').some((line) => /<[^<>\n]{3,}>/.test(line));
}

export function isVerifyTitle(title) {
  return /^Verify:\s+\S/i.test(title || '');
}

export function isUnspecifiedVerifyField(content) {
  return isEmptyOrPlaceholder(content)
    || /^(?:[-*+]\s+)?[*_`]*(?:TBD|TODO|later|unassigned|unknown|pending)[.!]?[*_`]*[.!]?$/i.test(content.trim());
}

const LEADING_DATE = /^(\d{4}-\d{2}-\d{2})(?=$|[\s,.;:]|T\d)/;

export function isUnspecifiedVerifyTrigger(content) {
  return isUnspecifiedVerifyField(content) || (LEADING_DATE.test(content) && !verifyDueDate(content));
}

export function verifyDueDate(checkWhen) {
  const date = checkWhen?.match(LEADING_DATE)?.[1];
  if (!date) return null;
  const parsed = new Date(date);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : null;
}

// Whether `close --done` holds an issue to numbered acceptance criteria. `new` uses the same rule
// to warn about a body that closure will later require.
export function expectsAcceptanceCriteria(title, labelNames, sections) {
  return !/^(?:Verify|Decide|Investigate):\s+/i.test(title || '')
    && (sections['Acceptance criteria'] !== undefined
      || ['type:bug', 'type:change', 'type:task'].some((label) => labelNames.includes(label)));
}

// Tick verified `- [ ] ACn:` checkboxes in the last `## Acceptance criteria` section, preserving line endings and prose/fences.
export function tickAcceptanceCriteria(body, acNumbers) {
  const source = String(body || "");
  const acSet = acNumbers instanceof Set ? acNumbers : new Set(acNumbers || []);
  if (!acSet.size) return { body: source, changed: false, ticked: [] };
  const parts = source.split(/(\r?\n)/);
  const lines = [];
  for (let i = 0; i < parts.length; i += 2) {
    lines.push({ text: parts[i], eol: parts[i + 1] ?? "" });
  }
  let fence = null;
  let inComment = false;
  let acHeadingIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i].text;
    if (fence) {
      const close = rawLine.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null;
      continue;
    }
    let visible = rawLine;
    if (inComment) {
      const end = visible.indexOf("-->");
      if (end < 0) continue;
      visible = visible.slice(end + 3);
      inComment = false;
    }
    visible = visible.replace(/<!--[\s\S]*?-->/g, "");
    if (/^ {0,3}<!--/.test(visible)) {
      inComment = true;
      continue;
    }
    const open = visible.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      fence = { char: open[1][0], length: open[1].length };
      continue;
    }
    const heading = visible.match(/^##\s+(.+?)\s*$/);
    if (heading && heading[1].trim() === "Acceptance criteria") acHeadingIndex = i;
  }
  if (acHeadingIndex < 0) return { body: source, changed: false, ticked: [] };
  const ticked = [];
  for (let i = acHeadingIndex + 1; i < lines.length; i++) {
    const rawLine = lines[i].text;
    if (/^##\s+/.test(rawLine)) break;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (!/^(?:[-*+]|\d+[.)])\s*\[/.test(trimmed)) break;
    const match = rawLine.match(/^(\s*- )\[ \]( AC(\d+):\s*)(.+)$/);
    if (match && acSet.has(match[3]) && match[4].trim()) {
      lines[i].text = `${match[1]}[x]${match[2]}${match[4]}`;
      ticked.push(match[3]);
    }
  }
  if (!ticked.length) return { body: source, changed: false, ticked: [] };
  return {
    body: lines.map((entry) => entry.text + entry.eol).join(""),
    changed: true,
    ticked,
  };
}

export function parseAcceptanceCriteria(body) {
  const numbers = new Set();
  const malformed = [];
  const criteria = new Map();
  const content = parseSections(body)['Acceptance criteria'];
  if (content === undefined) return { numbers, malformed, criteria };
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    // Stop at the first non-checklist line; template prose below the list isn't another criterion.
    if (!/^(?:[-*+]|\d+[.)])\s*\[/.test(line)) break;
    const match = line.match(/^- \[[ xX]\] AC(\d+):\s*(.+)$/);
    if (!match || !match[2].trim()) {
      malformed.push(line);
      continue;
    }
    if (numbers.has(match[1])) malformed.push(`duplicate AC${match[1]}`);
    numbers.add(match[1]);
    if (!criteria.has(match[1])) criteria.set(match[1], match[2].trim());
  }
  return { numbers, malformed, criteria };
}

const GATED_CHECKLIST_SECTIONS = new Set(['Acceptance criteria', 'Success criteria']);

// Iterate non-fenced, non-HTML-comment lines with their enclosing `## Heading` section.
// CommonMark fences close only on the same delimiter and at least the opener length.
// Only a line starting with <!-- opens a multi-line HTML comment; inline/unclosed markers remain visible.
function forEachVisibleLine(body, onLine) {
  let section = null;
  let fence = null;
  let inComment = false;
  for (const rawLine of String(body || '').split(/\r?\n/)) {
    if (fence) {
      const close = rawLine.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null;
      continue;
    }
    let line = rawLine;
    if (inComment) {
      const end = line.indexOf('-->');
      if (end < 0) continue;
      line = line.slice(end + 3);
      inComment = false;
    }
    line = line.replace(/<!--[\s\S]*?-->/g, '');
    if (/^ {0,3}<!--/.test(line)) {
      inComment = true;
      continue;
    }
    const open = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = { char: open[1][0], length: open[1].length };
      continue;
    }
    const heading = line.match(/^##\s+(.+?)\s*$/);
    if (heading) {
      section = heading[1].trim();
      continue;
    }
    onLine(line, section);
  }
}

// Unticked task-list items in sections other than Acceptance/Success criteria. Untouched template
// placeholders (- [ ] 1. <...>) aren't work. An epic's unchecked build-order item still is.
export function uncheckedTaskItems(body) {
  const items = [];
  forEachVisibleLine(body, (line, section) => {
    if (GATED_CHECKLIST_SECTIONS.has(section)) return;
    const item = line.match(/^\s*(?:[-*+]|\d+[.)])\s+\[ \]\s+(\S.*)$/);
    if (!item) return;
    const text = item[1].replace(/\p{Cc}/gu, ' ').trim();
    if (/^(?:\d+[.)]\s*)?<[^<>]{3,}>\.?$/.test(text)) return;
    items.push(text);
  });
  return items;
}

export const TOUCH_SURFACE_OPS = new Set(['create', 'modify', 'delete', 'migrate', 'config', 'docs', 'read-only', 'none']);
export const WRITE_TOUCH_OPS = new Set(['create', 'modify', 'delete', 'migrate', 'config', 'docs']);

const BROAD_GLOBS = new Set(['*', '**', '**/*', '.', '/', './']);

export function parseTouchSurface(body) {
  const rawSection = parseSections(body)['Touch surface'];
  if (rawSection === undefined) return { present: false, entries: [], malformed: [], hasNone: false };

  const entries = [];
  const malformed = [];
  let hasNone = false;

  forEachVisibleLine(rawSection, (line) => {
    const trimmed = line.trim();
    if (!trimmed || /<[^<>\n]{3,}>/.test(trimmed)) return;

    const noneMatch = trimmed.match(/^(?:[-*+])\s+`?none`?\s*[—–-]\s*(.*)$/i);
    if (noneMatch) {
      entries.push({ path: null, op: 'none', description: noneMatch[1].trim(), isGlob: false, isWrite: false });
      hasNone = true;
      return;
    }

    const entryMatch = trimmed.match(/^(?:[-*+])\s+`?([^`\s()]+)`?\s+\(`?([a-zA-Z-]+)`?\)(?:\s*[—–-]\s*(.*))?$/);
    if (!entryMatch) {
      malformed.push(trimmed);
      return;
    }

    if (/^https?:\/\//i.test(entryMatch[1])) {
      malformed.push(trimmed);
      return;
    }
    const rawPath = entryMatch[1].replace(/^\.\//, '').replace(/\/{2,}/g, '/');
    const op = entryMatch[2].toLowerCase();
    const description = (entryMatch[3] || '').trim();

    if (!rawPath || BROAD_GLOBS.has(rawPath)) {
      malformed.push(trimmed);
      return;
    }
    if (!TOUCH_SURFACE_OPS.has(op) || op === 'none') {
      malformed.push(trimmed);
      return;
    }

    entries.push({
      path: rawPath,
      op,
      description,
      isGlob: /[*?[\]]/.test(rawPath),
      isWrite: WRITE_TOUCH_OPS.has(op),
    });
  });

  return { present: true, entries, malformed, hasNone };
}

const PROSE_IGNORED_SECTIONS = new Set(['Verification', 'Acceptance decisions']);
const BLOCKED_BY_PHRASE = /\b(depends\s+on|blocked\s+by|waits?\s+(?:on|for)|requires|after|follows|builds\s+on)\s+(#\d+(?:\s*(?:,|and)\s*#\d+)*)\b/gi;
const PARENT_PHRASE = /\b(part\s+of|child\s+of|sub-?issue\s+of|under\s+epic)\s+#([1-9]\d*)\b/gi;

export function findProseDependencies(body) {
  const results = [];
  const seen = new Set();

  forEachVisibleLine(body, (line, section) => {
    if (PROSE_IGNORED_SECTIONS.has(section)) return;
    const trimmed = line.trim();
    if (!trimmed || /^(?:Related:|Refs\s|Waiting:)/i.test(trimmed)) return;

    for (const match of trimmed.matchAll(BLOCKED_BY_PHRASE)) {
      const phrase = match[1].replace(/\s+/g, ' ').trim();
      for (const numMatch of match[2].matchAll(/#([1-9]\d*)\b/g)) {
        const number = Number(numMatch[1]);
        const key = `blocked-by:${number}`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push({ number, kind: 'blocked-by', phrase, line: trimmed });
      }
    }

    for (const match of trimmed.matchAll(PARENT_PHRASE)) {
      const phrase = match[1].replace(/\s+/g, ' ').trim();
      const number = Number(match[2]);
      const key = `parent:${number}`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({ number, kind: 'parent', phrase, line: trimmed });
    }
  });

  return results;
}

export function uncheckedTaskItemsSummary(items) {
  const shown = items.slice(0, 3).map((item) => `"${item.length > 80 ? `${item.slice(0, 77)}...` : item}"`).join('; ');
  return `${items.length} unticked task-list item(s): ${shown}${items.length > 3 ? ` (+${items.length - 3} more)` : ''}`;
}

export function parseAcceptanceDecisions(body, requiredCriteria) {
  const content = parseSections(body)['Acceptance decisions'];
  const decisions = new Map();
  const malformed = [];
  if (content === undefined) return { decisions, malformed };
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^- AC(\d+):\s*(changed|dropped)\s*[—–-]\s*(.+)$/i);
    if (!match) {
      malformed.push(line);
      continue;
    }
    const [, criterion, disposition, decision] = match;
    if (!requiredCriteria.has(criterion)) {
      malformed.push(`unknown AC${criterion}`);
      continue;
    }
    if (decisions.has(criterion)) {
      malformed.push(`duplicate AC${criterion}`);
      continue;
    }
    if (isEmptyOrPlaceholder(decision)) {
      malformed.push(`AC${criterion} has no owner decision`);
      continue;
    }
    decisions.set(criterion, { disposition: disposition.toLowerCase(), decision: decision.trim() });
  }
  return { decisions, malformed };
}
