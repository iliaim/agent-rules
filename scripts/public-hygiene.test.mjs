import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const RULES = [
  [
    'private_brand_or_host_token',
    /\b(?:fightcard|fightcardai|fightcardiq|macssd|fcauto|fcdrain|fcworkers|hermes|lane-receipt-sweep|editorial-backlog|c4b48384)\b/i,
  ],
  [
    'private_host_path',
    /(?:\/Volumes\/[A-Za-z0-9._-]+|\/Users\/(?!example\b)[A-Za-z0-9._-]+(?:["'/\s]|$)|\/home\/(?!example\b)[A-Za-z0-9._-]+(?:["'/\s]|$))/,
  ],
  [
    'github_token',
    /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  ],
  [
    'api_secret_key',
    /\bsk-(?:(?:proj|svcacct|admin|ant-[a-z0-9]+)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{20,})\b/,
  ],
  [
    'cloud_or_pem_credential',
    /(?:\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}\b|\bya29\.[0-9A-Za-z_.-]{16,}\b|-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----)/,
  ],
];

function isRelativeTo(target, base) {
  const rel = relative(base, target);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !rel.startsWith('/'));
}

function repoCandidateFiles() {
  const cached = spawnSync('git', ['-C', REPO_ROOT, 'ls-files', '-z', '--cached', '--recurse-submodules'], {
    encoding: 'buffer',
  });
  assert.equal(cached.status, 0, cached.stderr?.toString('utf8'));
  const others = spawnSync('git', ['-C', REPO_ROOT, 'ls-files', '-z', '--others', '--exclude-standard'], {
    encoding: 'buffer',
  });
  assert.equal(others.status, 0, others.stderr?.toString('utf8'));

  const seen = new Set();
  const paths = [];
  for (const buf of [cached.stdout, others.stdout]) {
    for (const part of buf.toString('utf8').split('\0')) {
      if (!part || seen.has(part) || part === 'scripts/public-hygiene.test.mjs') {
        continue;
      }
      seen.add(part);
      paths.push(join(REPO_ROOT, part));
    }
  }
  return paths;
}

test('zero private brands, host paths, escaping symlinks, or secrets across repo files', () => {
  const violations = [];
  const rootResolved = realpathSync(REPO_ROOT);

  for (const filePath of repoCandidateFiles()) {
    let stats;
    try {
      stats = lstatSync(filePath);
    } catch {
      continue;
    }
    const relPath = relative(REPO_ROOT, filePath);
    if (stats.isSymbolicLink()) {
      const target = realpathSync(filePath);
      if (!isRelativeTo(target, rootResolved)) {
        violations.push(`${relPath}: symlink_escapes_repo`);
      }
      continue;
    }
    if (!stats.isFile()) {
      continue;
    }
    const text = readFileSync(filePath, 'utf8');
    const lines = text.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      for (const [ruleName, pattern] of RULES) {
        if (pattern.test(line)) {
          // Never echo matched line content so accidentally staged secrets never print to CI logs.
          violations.push(`${relPath}:${idx + 1}: matched ${ruleName}`);
        }
      }
    }
  }

  assert.equal(violations.length, 0, `Public hygiene violations:\n${violations.join('\n')}`);
});

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const INLINE_CODE_RE = /(`+)(?:(?!\1)[^`]|(?!\1)`)*?\1/g;
const MARKDOWN_LINK_RE = /!?\[[^\]]*\]\(\s*<?([^)>\s]+)>?(?:\s+["'][^"']*["'])?\s*\)/g;
const EXTERNAL_SCHEMES = ['http://', 'https://', 'mailto:', '#', 'codex://', 'conversation://', 'file://'];

function stripFencedAndInlineCode(markdownText) {
  const keptLines = [];
  let activeFence = null;
  for (const line of markdownText.split(/\r?\n/)) {
    if (activeFence === null) {
      const match = line.match(FENCE_OPEN_RE);
      if (match) {
        activeFence = match[1];
        keptLines.push('');
        continue;
      }
      keptLines.push(line);
    } else {
      const fenceChar = activeFence[0];
      const escaped = fenceChar.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const closeRe = new RegExp(`^[ \\t]{0,3}${escaped}{${activeFence.length},}[ \\t]*$`);
      if (closeRe.test(line)) {
        activeFence = null;
      }
      keptLines.push('');
    }
  }
  const joined = keptLines.join('\n');
  return joined.replace(INLINE_CODE_RE, (m) => ' '.repeat(m.length));
}

function walkMarkdownFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkMarkdownFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
}

function collectBrokenMarkdownLinks(root) {
  const rootResolved = realpathSync(root);
  const mdFiles = [];
  for (const topFile of ['README.md', 'engineering.md']) {
    const p = join(root, topFile);
    if (existsSync(p)) mdFiles.push(p);
  }
  for (const folder of ['.github', 'docs', 'evals', 'scripts', 'skills']) {
    walkMarkdownFiles(join(root, folder), mdFiles);
  }

  const broken = [];
  for (const mdPath of mdFiles) {
    const text = readFileSync(mdPath, 'utf8');
    const scrubbed = stripFencedAndInlineCode(text);
    for (const match of scrubbed.matchAll(MARKDOWN_LINK_RE)) {
      const rawTarget = match[1].trim();
      if (!rawTarget || EXTERNAL_SCHEMES.some((scheme) => rawTarget.startsWith(scheme))) {
        continue;
      }
      const relPart = rawTarget.split('#', 1)[0].split('?', 1)[0];
      if (!relPart) {
        continue;
      }
      const lineno = scrubbed.slice(0, match.index).split('\n').length;
      const candidate = resolve(dirname(mdPath), relPart);
      if (!isRelativeTo(candidate, rootResolved)) {
        broken.push(`${relative(root, mdPath)}:${lineno}: link escapes repo (${rawTarget})`);
      } else if (!existsSync(candidate)) {
        broken.push(`${relative(root, mdPath)}:${lineno}: missing link target (${rawTarget})`);
      }
    }
  }
  return broken;
}

test('all relative markdown links resolve on disk', (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'public-hygiene-links-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }));
  const sampleDoc = join(tempRoot, 'docs', 'note.md');
  mkdirSync(dirname(sampleDoc), { recursive: true });
  writeFileSync(
    sampleDoc,
    '```markdown\n[ignored](missing-in-fence.md)\n```\n'
      + 'Inline `[ignored](missing-inline.md)` and [multiline\nlabel](../missing-real.md#sec).\n',
    'utf8',
  );
  const sampleFailures = collectBrokenMarkdownLinks(tempRoot);
  assert.equal(sampleFailures.length, 1);
  assert.match(sampleFailures[0], /\.\.\/missing-real\.md#sec/);

  const broken = collectBrokenMarkdownLinks(REPO_ROOT);
  assert.equal(broken.length, 0, `Broken relative markdown links:\n${broken.join('\n')}`);
});
