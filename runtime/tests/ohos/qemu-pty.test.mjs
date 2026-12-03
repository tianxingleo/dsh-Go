import test from 'node:test';
import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { LinuxRuntimeBackend } from '../../ohos/linux/backend.mjs';

const epoch = '2e'.repeat(32);

async function fixture(t, { pty = true, maintenance = false } = {}) {
  const messages = [];
  let input = '', seq = 0;
  const socket = new Duplex({
    read() {},
    write(bytes, _encoding, done) {
      input += bytes.toString('utf8');
      for (let split; (split = input.indexOf('\n')) >= 0;) {
        messages.push(JSON.parse(input.slice(0, split)));
        input = input.slice(split + 1);
      }
      done();
    },
  });
  const backend = new LinuxRuntimeBackend({ epoch, temporaryRoot: tmpdir(), maintenance }, {
    createSession: () => ({ socket }),
    retireSession: async () => ({ qemu: { code: 0 } }),
  });
  const send = (kind, fields = {}) => {
    socket.push(Buffer.from(`DSHG1 ${JSON.stringify({ v: 1, epoch, seq: ++seq, kind, job: null, ...fields })}\n`));
  };
  async function next(op) {
    for (let attempt = 0; attempt < 200; attempt++) {
      const index = messages.findIndex(message => message.op === op);
      if (index >= 0) return messages.splice(index, 1)[0];
      await sleep(5);
    }
    assert.fail(`expected ${op}`);
  }
  t.after(() => socket.destroy());
  send('opened', { capabilities: { streamingStdin: true, pidNamespace: true, workspaceLease: false,
    ...(pty ? { pty } : {}), ...(maintenance ? { maintenance } : {}) } });
  await backend.opened;
  return { backend, next, send };
}

test('an older guest does not advertise terminal admission', async t => {
  const { backend } = await fixture(t, { pty: false });
  assert.equal(backend.capabilities.pty, false);
  await assert.rejects(backend.spawnTerminal({}), { code: 'ERR_OHOS_PTY_UNAVAILABLE' });
  assert.throws(() => backend.spawnPackageUpdate(), { code: 'ERR_OHOS_QEMU_MAINTENANCE_MODE' });
});

test('package maintenance has one fixed root operation and passes only trusted proxy options', async t => {
  const { backend, next, send } = await fixture(t, { pty: false, maintenance: true });
  assert.equal(backend.maintenanceAvailable, true);
  assert.throws(() => backend.spawn({ argv: ['id'] }), { code: 'ERR_OHOS_QEMU_MAINTENANCE_MODE' });
  const update = backend.spawnPackageUpdate({ env: { PATH: '/unexpected/bin', HOME: '/other', http_proxy: 'http://10.0.2.2:9000' } });
  assert.throws(() => backend.spawnPackageUpdate(), { code: 'ERR_OHOS_QEMU_MAINTENANCE_USED' });
  const start = await next('start');
  assert.deepEqual(start.argv, ['/usr/local/lib/dsh/package-update.sh']);
  assert.equal(start.cwd, '/');
  assert.equal(start.maintenance, true);
  assert.deepEqual(start.env, { http_proxy: 'http://10.0.2.2:9000' });
  assert.ok(!start.mounts && !start.terminal);
  send('started', { job: start.job });
  send('admitted', { job: start.job });
  for (const stream of ['stdout', 'stderr']) send('eof', { job: start.job, stream, through: '0' });
  send('complete', { job: start.job, exitCode: 0, signal: null, cancelled: false, produced: { stdout: '0', stderr: '0' } });
  assert.equal((await update.done).exitCode, 0);
});

test('terminal admission, input credit, resize and foreground signalling share the managed guest job', async t => {
  const { backend, next, send } = await fixture(t);
  assert.equal(backend.terminalAvailable, true);
  const allocation = backend.spawnTerminal({ argv: ['sh', '-i'], cwd: '/workspace', rows: 24, cols: 80,
    env: { TERM: 'ignored' }, terminalType: 'xterm-256color', graceMs: 1000 });
  const start = await next('start');
  const job = start.job;
  assert.deepEqual(start.terminal, { rows: 24, cols: 80 });
  assert.equal(start.env.TERM, 'xterm-256color');
  send('started', { job });
  send('eof', { job, stream: 'stderr', through: '0' });
  send('admitted', { job, pid: 613 });
  const terminal = await allocation;
  const output = buffer(terminal.output);
  assert.equal(terminal.pid, 613);
  const writing = terminal.write('abc');
  assert.equal(Buffer.from((await next('stdin')).data, 'base64').toString(), 'abc');
  send('stdin-ack', { job, through: '3' });
  await writing;
  const resizing = terminal.resize(100, 37);
  const resize = await next('terminal-resize');
  assert.equal(resize.cols, 100);
  assert.equal(resize.rows, 37);
  send('terminal-reply', { job, request: resize.request, value: null });
  await resizing;
  const inspect = terminal.inspectForeground();
  send('terminal-reply', { job, request: (await next('terminal-inspect')).request, value: 720 });
  assert.deepEqual(await inspect, { processGroupId: 720, inputWaiting: false });
  const signalling = terminal.signalForeground('SIGINT');
  const signal = await next('terminal-signal');
  assert.equal(signal.signal, 'SIGINT');
  send('terminal-reply', { job, request: signal.request, value: 720 });
  assert.equal(await signalling, 720);
  assert.equal((await terminal.inspectActivity()).state, 'unknown');
  const interrupted = assert.rejects(terminal.inspectForeground(), { code: 'ERR_OHOS_GUEST_PTY_CLOSED' });
  await next('terminal-inspect');
  const terminated = terminal.terminate();
  await next('cancel');
  send('cancel-requested', { job });
  send('data', { job, stream: 'stdout', offset: '0', data: Buffer.from('tail').toString('base64') });
  assert.equal((await next('ack')).through, '4');
  send('eof', { job, stream: 'stdout', through: '4' });
  send('complete', { job, exitCode: null, signal: 'SIGKILL', cancelled: true, produced: { stdout: '4', stderr: '0' } });
  await terminated;
  assert.equal((await output).toString(), 'tail');
  assert.equal((await terminal.done).signal, 'SIGKILL');
  await interrupted;
  const closing = backend.dispose();
  await next('close');
  send('closed', { rootfsSync: true, syncMethod: 'syncfs', syncScope: 'rootfs' });
  assert.equal((await closing).closed, true);
});
