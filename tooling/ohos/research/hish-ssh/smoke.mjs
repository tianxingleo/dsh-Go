import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { createSshGuestBackend } from './backend.mjs';
import { createQemuGuestBackend } from './qemu-backend.mjs';

const [mode, ...parameters] = process.argv.slice(2);
const temporaryRoot = await mkdtemp(join(tmpdir(), 'dsh-hish-ssh-'));
let backend;
let startQemu;

function spawn(argv, stdin = 'ignore', signal = AbortSignal.timeout(15_000)) {
  return backend.spawn({ argv, cwd: '/workspace', graceMs: 5000, signal,
    stdio: { stdin, stdout: 'pipe', stderr: 'pipe' } });
}

async function run(argv) {
  const job = spawn(argv);
  const [stdout, stderr, result] = await Promise.all([buffer(job.stdout), buffer(job.stderr), job.done]);
  assert.equal(result.exitCode, 0, stderr.toString());
  assert.equal(stderr.length, 0);
  return stdout;
}

try {
  if (mode === 'ssh') {
    const [destination, rawPort] = parameters;
    backend = createSshGuestBackend({ destination, port: rawPort === undefined ? undefined : Number(rawPort), temporaryRoot });
  } else {
    const config = JSON.parse(parameters[0]);
    startQemu = () => createQemuGuestBackend({ ...config, temporaryRoot });
    backend = startQemu();
  }
  await backend.opened;
  assert.throws(() => backend.prepare(['true'], { mode: 'read-only' }), { code: 'ERR_OHOS_BACKEND_CONFINEMENT' });
  assert.throws(() => backend.spawn({ argv: ['true'], cwd: '/unshared' }), { code: 'ERR_OHOS_LINUX_WORKSPACE_UNAVAILABLE' });

  const machine = await run(['uname', '-m']);
  assert.equal(machine.toString().trim(), 'aarch64');

  const ioDeadline = AbortSignal.timeout(15_000);
  const job = spawn(['python3', '-c', 'import hashlib, sys; print("ready", flush=True); '
    + 'data = sys.stdin.buffer.read(); print(hashlib.sha256(data).hexdigest()); '
    + 'sys.stderr.buffer.write(bytes([0, 255])); sys.exit(7)'], 'pipe', ioDeadline);
  const stderr = buffer(job.stderr);
  stderr.catch(() => {});
  const [early] = await once(job.stdout, 'data', { signal: ioDeadline });
  assert.equal(early.toString(), 'ready\n');
  const stdout = buffer(job.stdout);
  const binary = Buffer.alloc(150_000, 0xff);
  job.stdin.end(binary);
  const [digest, diagnostic, outcome] = await Promise.all([stdout, stderr, job.done]);
  assert.equal(digest.toString().trim(), createHash('sha256').update(binary).digest('hex'));
  assert.deepEqual(diagnostic, Buffer.from([0, 255]));
  assert.equal(outcome.exitCode, 7);

  const deadline = AbortSignal.timeout(2000);
  const slow = spawn(['sleep', '60'], 'ignore', deadline);
  slow.stdout.resume();
  slow.stderr.resume();
  await slow.started;
  const cancelled = await slow.done;
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.signal, 'SIGKILL');
  assert.equal(await slow.waitForExit(), true);

  const marker = `.dsh-qemu-smoke-${randomBytes(12).toString('hex')}`;
  if (startQemu) {
    await run(['python3', '-c', 'import os, sys; '
      + 'assert os.stat("/workspace").st_dev != os.stat("/").st_dev, "workspace must use the user disk"; '
      + 'f = open(sys.argv[1], "xb"); f.write(b"dsh-qemu-smoke"); f.close()', marker]);
  }
  const closed = await backend.dispose();
  assert.equal(closed.guestClose.rootfsSync, true);
  assert.deepEqual(closed[mode], { code: 0, signal: null });
  console.log(`ARM64 guest (${mode}): binary I/O, exit status, timeout cancellation and synced close passed`);
  if (startQemu) {
    backend = startQemu();
    await backend.opened;
    const persisted = await run(['python3', '-c', 'import pathlib, sys; '
      + 'p = pathlib.Path(sys.argv[1]); sys.stdout.buffer.write(p.read_bytes()); p.unlink()', marker]);
    assert.equal(persisted.toString(), 'dsh-qemu-smoke');
    const restarted = await backend.dispose();
    assert.equal(restarted.guestClose.rootfsSync, true);
    assert.deepEqual(restarted.qemu, { code: 0, signal: null });
    console.log('ARM64 guest (qemu): separate user disk persisted across VM restart');
  }
} finally {
  try { await backend?.dispose(); }
  finally { await rm(temporaryRoot, { recursive: true }); }
}
