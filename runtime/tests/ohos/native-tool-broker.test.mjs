import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { duplexPair, Readable } from 'node:stream';
import { test } from 'node:test';
import { createNativeToolBroker, serveNativeToolBroker } from '../../ohos/net/native-tool-broker.mjs';

const publicAddress = { address: '1.1.1.1', family: 4 };
const origin = 'https://registry.example.com';
const denied = { code: 'ERR_OHOS_NATIVE_NETWORK_DENIED' };
const makeBroker = (overrides, internals = {}) => createNativeToolBroker({ origins: [origin], ...overrides }, internals);

function respond(callback, status, headers, parts) {
  return (url, options, handle) => {
    callback(url, options);
    return Object.assign(new EventEmitter(), { end() {
      handle(Object.assign(Readable.from(parts), { statusCode: status, headers }));
    } });
  };
}

test('exact origins, headers and approved methods gate requests before lookup', async () => {
  const broker = makeBroker({}, { lookup() { assert.fail('unapproved request reached DNS'); } });
  for (const url of ['http://registry.example.com', 'https://registry.example.com.invalid',
    'https://registry.example.com:444', 'https://user:pass@registry.example.com', 'https://127.0.0.1', 'https://[::1]']) {
    await assert.rejects(broker.request({ url }), denied);
  }
  for (const headers of [{ Authorization: 'secret' }, { Cookie: 'user=x' }, { Host: 'elsewhere' },
    { 'Proxy-Authorization': 'secret' }, { 'Accept': 'a', 'accept': 'b' }, { 'User-Agent': 'line\r\ninjection' }]) {
    await assert.rejects(broker.request({ url: origin, headers }), denied);
  }
  await assert.rejects(broker.request({ url: origin, method: 'CONNECT' }), denied);
});

test('DNS results cannot carry loopback, private, mapped or non-public addresses', async () => {
  for (const address of [{ address: '10.0.1.1', family: 4 }, { address: '169.254.169.254', family: 4 },
    { address: '192.168.0.1', family: 4 }, { address: '::ffff:8.8.8.8', family: 6 },
    { address: 'fd00::1', family: 6 }, { address: '2001:db8::1', family: 6 }]) {
    const broker = makeBroker({}, { lookup: async () => [publicAddress, address], request() { assert.fail('untrusted address'); } });
    await assert.rejects(broker.request({ url: origin }), denied);
  }
});

test('SSH authority is restricted to the approved host and port and closes the joined socket', async () => {
  let options;
  const [socket, peer] = duplexPair();
  const broker = makeBroker({ origins: ['ssh://code.example.com:2222'] }, {
    lookup: async host => {
      assert.equal(host, 'code.example.com');
      return [publicAddress];
    },
    connect(request) {
      options = request;
      request.signal.addEventListener('abort', () => socket.destroy(), { once: true });
      queueMicrotask(() => socket.emit('connect'));
      return socket;
    },
  });
  await assert.rejects(broker.openSsh('ssh://code.example.com:22'), denied);
  await assert.rejects(broker.openSsh('ssh://127.0.0.1:2222'), denied);
  await assert.rejects(broker.request({ url: 'https://code.example.com' }), denied);
  assert.equal(await broker.openSsh('ssh://code.example.com:2222'), socket);
  assert.equal(options.port, 2222);
  options.lookup('code.example.com', { all: true }, (cause, results) => {
    assert.ifError(cause);
    assert.deepEqual(results, [publicAddress]);
  });
  const closed = once(socket, 'close');
  broker.close();
  await closed;
  peer.destroy();
});

test('the approved destination retains TLS hostname and gets pinned DNS, filtered response and no auto redirect', async () => {
  const broker = makeBroker({}, { lookup: async () => [publicAddress], request: respond((url, options) => {
    assert.equal(url.hostname, 'registry.example.com');
    assert.equal(options.rejectUnauthorized, true);
    assert.deepEqual(options.agent.options.proxyEnv, {});
    options.agent.options.lookup(url.hostname, { all: true }, (cause, results) => {
      assert.ifError(cause);
      assert.deepEqual(results, [publicAddress]);
    });
    assert.equal(options.headers.accept, 'application/octet-stream');
  }, 302, { location: 'https://private.example.com', 'set-cookie': 'no=forward' }, [Buffer.from('reply')]) });
  const result = await broker.request({ url: origin + '/package', headers: { Accept: 'application/octet-stream' } });
  assert.deepEqual(result, { status: 302, headers: { location: 'https://private.example.com' }, body: Buffer.from('reply') });
  await assert.rejects(broker.request({ url: result.headers.location }), denied);
});

test('revocation cancels an in-flight DNS request and a job cannot exceed its request limit', async () => {
  const held = Promise.withResolvers();
  const broker = makeBroker({ concurrency: 1 }, { lookup: () => held.promise });
  const pending = broker.request({ url: origin });
  await assert.rejects(broker.request({ url: origin }), { code: 'ERR_OHOS_NATIVE_NETWORK_LIMIT' });
  broker.close();
  await assert.rejects(pending, denied);
  await assert.rejects(broker.request({ url: origin }), denied);
  held.resolve([publicAddress]);
});

test('request and response bodies are both limited and byte-preserving', async () => {
  const broker = makeBroker({ maxBytes: 3 }, { lookup: async () => [publicAddress],
    request: respond((_url, options) => assert.equal(options.headers['content-length'], 1),
      200, {}, [Buffer.from([0, 255]), Buffer.from([1, 2])]) });
  const tooLarge = { code: 'ERR_OHOS_NATIVE_NETWORK_LIMIT' };
  await assert.rejects(broker.request({ url: origin, method: 'POST', body: Buffer.alloc(4) }), tooLarge);
  await assert.rejects(broker.request({ url: origin, method: 'POST', body: Buffer.from([255]) }), tooLarge);
});

test('the private descriptor protocol handles split frames and revokes the grant on closure', async () => {
  const broker = makeBroker({}, { lookup: async () => [publicAddress],
    request: respond(() => {}, 200, { 'content-type': 'application/octet-stream' }, [Buffer.from([0, 255])]) });
  const [host, child] = duplexPair();
  const served = serveNativeToolBroker(host, broker);
  const data = Buffer.from(JSON.stringify({ url: origin + '/fixture' }));
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(data.length);
  const replying = once(child, 'data');
  child.write(prefix.subarray(0, 2));
  child.write(prefix.subarray(2));
  child.write(data);
  const [reply] = await replying;
  assert.equal(reply.readUInt32BE(0), reply.length - 4);
  assert.deepEqual(JSON.parse(reply.subarray(4)), { status: 200,
    headers: { 'content-type': 'application/octet-stream' }, body: 'AP8=' });
  child.end();
  await served;
  await assert.rejects(broker.request({ url: origin }), denied);
});

test('the private descriptor protocol rejects oversized input', async () => {
  const broker = makeBroker({}, { lookup() { assert.fail('invalid frame reached DNS'); } });
  const [host, child] = duplexPair();
  const pending = assert.rejects(serveNativeToolBroker(host, broker), { code: 'ERR_OHOS_NATIVE_NETWORK_LIMIT' });
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(0xffffffff);
  child.end(prefix);
  await pending;
  await assert.rejects(broker.request({ url: origin }), denied);
});
