import { spawn, spawnSync } from 'node:child_process';
import * as nodeFs from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';

export function runProcess(cmd, args, opts = {}) {
  const dir = nodeFs.mkdtempSync(join(os.tmpdir(), 'track-work-gh-'));
  const stdoutPath = join(dir, 'stdout');
  const stderrPath = join(dir, 'stderr');
  let stdoutFd = null;
  let stderrFd = null;
  let result;
  let stdout;
  let stderr;
  try {
    stdoutFd = nodeFs.openSync(stdoutPath, 'w');
    stderrFd = nodeFs.openSync(stderrPath, 'w');
    // `timeoutMs` is optional; without it a call waits as long as it always did. A call that outlives it is killed
    // and comes back with error.code ETIMEDOUT, so callers treat it like any other failed process.
    try {
      result = spawnSync(cmd, args, {
        input: opts.input,
        stdio: ['pipe', stdoutFd, stderrFd],
        ...(opts.timeoutMs ? { timeout: opts.timeoutMs, killSignal: 'SIGKILL' } : {}),
      });
    } finally {
      if (stdoutFd !== null) { nodeFs.closeSync(stdoutFd); stdoutFd = null; }
      if (stderrFd !== null) { nodeFs.closeSync(stderrFd); stderrFd = null; }
    }
    stdout = nodeFs.readFileSync(stdoutPath, 'utf8');
    stderr = nodeFs.readFileSync(stderrPath, 'utf8');
  } finally {
    if (stdoutFd !== null) try { nodeFs.closeSync(stdoutFd); } catch { /* ignore */ }
    if (stderrFd !== null) try { nodeFs.closeSync(stderrFd); } catch { /* ignore */ }
    try { nodeFs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort cleanup */ }
  }
  return {
    status: result.status,
    signal: result.signal || null,
    error: result.error || null,
    stdout,
    stderr,
  };
}

// Claims-only reads are the sole async GitHub path. Keep each response in a private temporary
// directory, capture both streams before cleanup, and let callers parse only after this resolves.
export async function runProcessAsync(cmd, args, optsOrIo = {}, legacyIo = {}) {
  // Keep the former (cmd, args, opts, io) call shape working while allowing the
  // simpler (cmd, args, io) form for current callers. `opts` was intentionally unused.
  const io = arguments.length >= 4 ? legacyIo : optsOrIo;
  const fs = io.fs || nodeFs;
  const tmpdir = io.tmpdir || os.tmpdir;
  const spawnChild = io.spawn || spawn;
  let dir = null;
  let stdoutFd = null;
  let stderrFd = null;
  let stdout = '';
  let stderr = '';
  let status = null;
  let signal = null;
  let errorCode = null;
  let stage = 'scratch';

  const close = (key) => {
    const fd = key === 'stdout' ? stdoutFd : stderrFd;
    if (fd === null) return;
    try {
      fs.closeSync(fd);
      if (key === 'stdout') stdoutFd = null;
      else stderrFd = null;
    } catch {
      errorCode ||= 'capture-failed';
    }
  };

  try {
    dir = fs.mkdtempSync(join(tmpdir(), 'track-work-gh-'));
    fs.chmodSync(dir, 0o700);
    stdoutFd = fs.openSync(join(dir, 'stdout'), 'w', 0o600);
    stderrFd = fs.openSync(join(dir, 'stderr'), 'w', 0o600);
    stage = 'spawn';

    let child;
    try {
      child = spawnChild(cmd, args, { stdio: ['ignore', stdoutFd, stderrFd], windowsHide: true });
    } catch {
      errorCode = 'spawn-failed';
    }
    if (child) {
      const outcome = await new Promise((resolve) => {
        let spawnError = false;
        child.once('error', () => { spawnError = true; });
        child.once('close', (code, childSignal) => resolve({ code, signal: childSignal || null, spawnError }));
      });
      status = outcome.code;
      signal = outcome.signal;
      if (outcome.spawnError) errorCode = 'spawn-failed';
    }

    if (!errorCode) {
      stage = 'capture';
      close('stdout');
      close('stderr');
      if (!errorCode) {
        stdout = fs.readFileSync(join(dir, 'stdout'), 'utf8');
        stderr = fs.readFileSync(join(dir, 'stderr'), 'utf8');
      }
    }
  } catch {
    errorCode ||= stage === 'spawn' ? 'spawn-failed' : stage === 'capture' ? 'capture-failed' : 'temp-failed';
  } finally {
    close('stdout');
    close('stderr');
    if (dir !== null) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        errorCode = 'cleanup-failed';
      }
    }
  }

  return {
    status,
    signal,
    error: errorCode ? { code: errorCode } : null,
    stdout,
    stderr,
  };
}

// Hosts that need an authenticated gh wrapper set TRACK_WORK_GH.
export function resolveGhBin(env = process.env, exists = nodeFs.existsSync) {
  // Commissioned hosts may use an authenticated wrapper; never fall back after its failure.
  const configured = env.TRACK_WORK_GH;
  if (configured) return configured;
  const userLocal = env.HOME ? `${env.HOME}/.local/bin/gh` : null;
  for (const candidate of [userLocal, '/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh']) {
    if (candidate && exists(candidate)) return candidate;
  }
  return 'gh';
}
