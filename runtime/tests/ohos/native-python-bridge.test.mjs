import assert from 'node:assert/strict';
import { Duplex, PassThrough, Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import test from 'node:test';
import { createNativePythonBridge } from '../../ohos/process/python-native-bridge.mjs';

const root = '/workspaces/457ea654-ce18-44a4-b157-edbaab3c6b94';
const frame = (event, value) => {
  const bytes = Buffer.alloc(8);
  bytes.writeInt32LE(event);
  bytes.writeInt32LE(value, 4);
  return bytes;
};

function setup(publish) {
  const config = [], workspace = [], actions = [], closed = [];
  const sink = chunks => new Writable({ write(bytes, _encoding, callback) { chunks.push(bytes); callback(); } });
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  let exited = false;
  const control = new Duplex({ read() {},
    write(bytes, _encoding, callback) {
      actions.push(bytes.toString());
      callback();
    },
  });
  const sockets = { config: sink(config), workspace: sink(workspace), stdin, stdout, stderr, control, result: new PassThrough() };
  const calls = [];
  const bridge = createNativePythonBridge({
    pythonHome: '/built/python', modulePaths: ['/built/python/python312.zip'], scratch: '/isolated/cache',
    publish,
    snapshot: async function* (workspaceRoot, signal) {
      assert.equal(workspaceRoot, root);
      signal.throwIfAborted();
      yield Buffer.from('snapshot');
    },
    binding: { supported: () => true,
      startPython(network, assets, writable) { calls.push({ network, assets, writable }); return { pidfd: 25 }; },
      exited: () => exited,
      forceKill() { throw new Error('cooperative shutdown expected'); },
    },
  }, { connect: () => sockets, closeProcess: fd => closed.push(fd) });
  return { bridge, config, workspace, actions, calls, closed, sockets,
    reply(event, value) {
      const bytes = frame(event, value);
      control.push(bytes.subarray(0, 3));
      control.push(bytes.subarray(3));
    },
    exit() {
      exited = true;
      control.push(null);
      stdout.end();
      stderr.end();
    },
  };
}

const request = signal => ({
  argv: ['python3', '-c', 'print("中文")'],
  cwd: root + '/nested', env: { LANG: 'C.UTF-8', USER_FLAG: 'explicit' },
  policy: { workspaceRoot: root, mode: 'read-only' }, signal,
});

test('admission transmits snapshot and exact Python arguments and waits for PID retirement', async () => {
  const host = setup();
  const start = host.bridge.start(request(new AbortController().signal));
  assert.deepEqual(host.actions, ['S']);
  await Promise.all([finished(host.sockets.config), finished(host.sockets.workspace)]);
  assert.deepEqual(Buffer.concat(host.config).toString().split('\0'), [
    'dsh-python-job-2', '/built/python', '/isolated/cache', 'nested', 'read-only',
    '1', '/built/python/python312.zip', '3', 'python3', '-c', 'print("中文")',
    '2', 'LANG=C.UTF-8', 'USER_FLAG=explicit', '',
  ]);
  assert.equal(Buffer.concat(host.workspace).toString(), 'snapshot');
  host.reply(1, 0);
  const session = await start;
  host.reply(2, 17);
  assert.deepEqual(host.closed, []);
  host.exit();
  assert.deepEqual(await session.done, { exitCode: 17, signal: null });
  assert.deepEqual(host.closed, [25]);
});

test('cancellation before readiness keeps the native owner until both protocol and PID close', async () => {
  const host = setup();
  const abort = new AbortController();
  const start = host.bridge.start(request(abort.signal));
  abort.abort();
  assert.deepEqual(host.actions, ['S', 'K']);
  host.reply(2, -9);
  assert.deepEqual(host.closed, []);
  host.exit();
  await assert.rejects(start, { name: 'AbortError' });
  assert.deepEqual(host.closed, [25]);
});

test('unauthorized path, writeback mode and protected environment are rejected before launch', async () => {
  const host = setup();
  const spec = request(new AbortController().signal);
  await assert.rejects(host.bridge.start({ ...spec, cwd: root + '/../another' }), { code: 'ERR_OHOS_BACKEND_CONFINEMENT' });
  await assert.rejects(host.bridge.start({ ...spec, policy: { ...spec.policy, mode: 'workspace-write' } }),
    { code: 'ERR_OHOS_BACKEND_CONFINEMENT' });
  await assert.rejects(host.bridge.start({ ...spec, env: { LD_PRELOAD: '/private' } }), { code: 'ERR_OHOS_PYTHON_ARGUMENT' });
  assert.deepEqual(host.calls, []);
});

test('new workspace files are published only after the child and its result channel finish', async () => {
  const published = [];
  const host = setup(async (files, policy) => {
    assert.equal(policy.workspaceRoot, root);
    published.push(...files);
  });
  const spec = request(new AbortController().signal);
  const start = host.bridge.start({ ...spec, policy: { ...spec.policy, mode: 'workspace-write' } });
  await finished(host.sockets.workspace);
  assert.deepEqual(host.calls, [{ network: false, assets: false, writable: true }]);
  host.reply(1, 0);
  const session = await start;
  const bytes = Buffer.from([0, 255]);
  host.sockets.result.end(Buffer.concat([Buffer.from('DSHWS1\n'), Buffer.from([2, 0, 6, 0, 0, 0, 2]),
    Buffer.from('结果'), bytes, Buffer.alloc(7)]));
  host.reply(2, 0);
  assert.deepEqual(published, []);
  host.exit();
  assert.deepEqual(await session.done, { exitCode: 0, signal: null });
  assert.deepEqual(published, [{ path: '结果', kind: 2, data: bytes }]);
});
