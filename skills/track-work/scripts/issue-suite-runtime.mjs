import test from 'node:test';
import coreFixtures from './issue-test-support.mjs';

const support = { ...coreFixtures };
const {
  assert,
  fs,
  os,
  join
} = support;

test('claims-only async process runner isolates files and strictly cleans up', async (t) => {
  const { runProcessAsync } = await import('./issue-runtime.mjs');
  assert.equal(typeof runProcessAsync, 'function');
  const root = fs.mkdtempSync(join(os.tmpdir(), 'claims-process-test-'));
  const directories = [];
  const chmodModes = [];
  const openModes = [];
  const isolatedFs = new Proxy(fs, {
    get(target, key) {
      if (key === 'mkdtempSync') return (prefix) => {
        const value = fs.mkdtempSync(prefix);
        directories.push(value);
        return value;
      };
      if (key === 'chmodSync') return (path, mode) => { chmodModes.push(mode); return fs.chmodSync(path, mode); };
      if (key === 'openSync') return (path, flags, mode) => { openModes.push(mode); return fs.openSync(path, flags, mode); };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  try {
    const result = await runProcessAsync(process.execPath, ['-e', 'process.stdout.write("safe-out"); process.stderr.write("private-detail");'], {
      fs: isolatedFs,
      tmpdir: () => root,
    });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, 'safe-out');
    assert.equal(result.stderr, 'private-detail');
    assert.deepEqual(chmodModes, [0o700]);
    assert.deepEqual(openModes, [0o600, 0o600]);
    assert.equal(fs.existsSync(directories[0]), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('issue.mjs export keeps the legacy fourth-argument async IO injection', async () => {
  const { runProcessAsync } = await import('./issue.mjs');
  const root = fs.mkdtempSync(join(os.tmpdir(), 'claims-process-legacy-test-'));
  const directories = [];
  const isolatedFs = new Proxy(fs, {
    get(target, key) {
      if (key === 'mkdtempSync') return (prefix) => {
        const value = fs.mkdtempSync(prefix);
        directories.push(value);
        return value;
      };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  try {
    const result = await runProcessAsync(
      process.execPath,
      ['-e', 'process.stdout.write("legacy-io")'],
      {},
      { fs: isolatedFs, tmpdir: () => root },
    );
    assert.equal(result.status, 0);
    assert.equal(result.stdout, 'legacy-io');
    assert.equal(directories.length, 1);
    assert.equal(fs.existsSync(directories[0]), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('claims-only async process runner fails closed on read, spawn and cleanup errors', async (t) => {
  const { runProcessAsync } = await import('./issue-runtime.mjs');
  assert.equal(typeof runProcessAsync, 'function');
  const root = fs.mkdtempSync(join(os.tmpdir(), 'claims-process-failure-test-'));
  const directories = [];
  const instrument = (overrides = {}) => new Proxy(fs, {
    get(target, key) {
      if (Object.prototype.hasOwnProperty.call(overrides, key)) return overrides[key];
      if (key === 'mkdtempSync') return (prefix) => {
        const value = fs.mkdtempSync(prefix);
        directories.push(value);
        return value;
      };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  try {
    await t.test('read failure still removes private scratch', async () => {
      let reads = 0;
      const result = await runProcessAsync(process.execPath, ['-e', 'process.stdout.write("x")'], {
        fs: instrument({ readFileSync: () => { reads++; throw new Error('PRIVATE-READ-DETAIL'); } }),
        tmpdir: () => root,
      });
      assert.equal(result.error?.code, 'capture-failed');
      assert.equal(reads, 1);
      assert.equal(fs.existsSync(directories.at(-1)), false);
    });
    await t.test('spawn failure still removes private scratch', async () => {
      const result = await runProcessAsync('/no/such/claims-only-executable', [], {
        fs: instrument(),
        tmpdir: () => root,
      });
      assert.equal(result.error?.code, 'spawn-failed');
      assert.equal(fs.existsSync(directories.at(-1)), false);
    });
    await t.test('cleanup failure is an explicit safe refusal', async () => {
      const result = await runProcessAsync(process.execPath, ['-e', 'process.stdout.write("x")'], {
        fs: instrument({ rmSync: () => { throw new Error('PRIVATE-CLEANUP-DETAIL'); } }),
        tmpdir: () => root,
      });
      assert.equal(result.error?.code, 'cleanup-failed');
      assert.equal(fs.existsSync(directories.at(-1)), true);
      fs.rmSync(directories.at(-1), { recursive: true, force: true });
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
