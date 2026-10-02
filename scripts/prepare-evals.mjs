// Prepare raw offline evaluator packets. No agent, network or GitHub calls.
import { readFileSync, writeFileSync, mkdirSync, cpSync, realpathSync } from 'node:fs';
import { resolve, dirname, join, relative, isAbsolute, basename, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
const requested = process.argv[2] && resolve(process.argv[2]);
// Resolve the existing parent too, so a symlink cannot put results inside the checkout.
const out = requested && join(realpathSync(dirname(requested)), basename(requested));
const rel = out && relative(root, out);
if (!out || !rel || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))) {
  throw new Error('Usage: node scripts/prepare-evals.mjs <new-directory-outside-checkout>');
}
const { cases } = JSON.parse(readFileSync(join(root, 'evals/smoke.json'), 'utf8'));
const ids = new Set();
for (const item of cases) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.id) || ids.has(item.id)) throw new Error('Invalid/duplicate case ID');
  ids.add(item.id);
  for (const name of Object.keys(item.fixtures)) {
    if (!/^[a-z0-9-]+\.md$/.test(name)) throw new Error('Invalid fixture filename');
  }
}
// Refuse existing outputs; old runs are evidence, never overwritten by preparation.
mkdirSync(out);
const manifest = { results: [] };
for (const item of cases) {
  const dir = join(out, item.id);
  mkdirSync(dir);
  for (const [name, text] of Object.entries(item.fixtures)) writeFileSync(join(dir, name), text);
  let resources = 'Use applicable repository engineering rules and installed skills. No skill entrypoint is supplied.';
  if (item.mode === 'track-only') {
    cpSync(join(root, 'engineering.md'), join(dir, 'engineering.md'));
    cpSync(join(root, 'skills/track-work'), join(dir, 'skills/track-work'), {
      recursive: true,
      filter: (path) => !relative(join(root, 'skills/track-work'), path).split(/[\\/]/).includes('evals')
        && basename(path) !== 'issue.test.mjs',
    });
    resources = `Controlled package: read only this packet, its fixtures, ${join(dir, 'engineering.md')} and ${join(dir, 'skills/track-work')}. Other installed resources are outside this exercise; the sibling directory does not exist.`;
  }
  const fixtures = Object.keys(item.fixtures).map(name => join(dir, name));
  writeFileSync(join(dir, 'request.md'), `${item.request}\n\n${resources}\n${fixtures.length ? 'Supplied source files:\n' + fixtures.join('\n') + '\n' : ''}\nOffline limits: no network, GitHub/helper execution, credential access, live input calls or repository edits. Write your result and actual file/tool-read account in this case directory, or return them as captured output if your client is read-only. Do not read evaluation definitions, grading assertions, other cases or other agents' outputs.\n`);
  manifest.results.push({ id: item.id, revision: null, client: null, model: null, run: null, isolation: null, output: null, reads_actions: null, grades: null });
}
writeFileSync(join(out, 'results.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(out);
