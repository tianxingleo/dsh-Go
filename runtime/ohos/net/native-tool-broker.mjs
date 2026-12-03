import { lookup as systemLookup } from 'node:dns/promises';
import { Agent, request as httpsRequest } from 'node:https';
import { BlockList, createConnection, isIP } from 'node:net';
import { once } from 'node:events';

const excluded = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) excluded.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  excluded.addSubnet(address, prefix, 'ipv6');
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

function routable({ address, family }) {
  if (family === 4) return isIP(address) === 4 && !excluded.check(address, 'ipv4');
  return family === 6 && isIP(address) === 6 && globalV6.check(address, 'ipv6') && !excluded.check(address, 'ipv6');
}

const inputHeaders = new Set(['accept', 'accept-language', 'content-type', 'if-none-match', 'if-modified-since', 'range', 'user-agent']);
const outputHeaders = new Set(['content-type', 'content-encoding', 'content-length', 'etag', 'last-modified', 'location', 'content-range', 'retry-after']);
const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const error = (code, message) => Object.assign(new Error(message), { code });
const denied = () => error('ERR_OHOS_NATIVE_NETWORK_DENIED', '原生作业的联网授权不包含该目标或请求');
const limit = () => error('ERR_OHOS_NATIVE_NETWORK_LIMIT', '原生作业网络请求超出限制');

function destination(input, protocol = 'https:') {
  if (typeof input !== 'string' || input.length > 8192) throw denied();
  let url;
  try { url = new URL(input); } catch { throw denied(); }
  if (url.protocol !== protocol || (protocol === 'https:' && url.port) || url.username || url.password || url.hash
      || isIP(url.hostname) || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(url.hostname)) throw denied();
  return url;
}

function sshDestination(input) {
  const url = destination(input, 'ssh:');
  const port = Number(url.port || 22);
  if (url.pathname && url.pathname !== '/' || url.search || port < 1 || port > 65535) throw denied();
  return { hostname: url.hostname, port, origin: `ssh://${url.hostname}:${port}` };
}

async function withAbort(promise, signal) {
  signal.throwIfAborted();
  const abort = Promise.withResolvers();
  const cancel = () => abort.reject(signal.reason);
  signal.addEventListener('abort', cancel, { once: true });
  try { return await Promise.race([promise, abort.promise]); }
  finally { signal.removeEventListener('abort', cancel); }
}

export function nativeToolOrigins(origins) {
  return [...new Set(origins.map(origin => {
    if (typeof origin === 'string' && origin.startsWith('ssh://')) return sshDestination(origin).origin;
    const url = destination(origin);
    if (url.pathname !== '/' || url.search) throw denied();
    return url.origin;
  }))];
}

/** A host-owned HTTPS grant for one admitted job. No process environment, cookies or global agent take part. */
export function createNativeToolBroker({ origins, signal: jobSignal, ca, maxBytes = 8 * 1024 * 1024,
  timeoutMs = 30_000, concurrency = 4 }, { lookup = systemLookup, request = httpsRequest, connect = createConnection } = {}) {
  const allowed = new Set(nativeToolOrigins(origins));
  for (const value of [maxBytes, timeoutMs, concurrency]) {
    if (!Number.isInteger(value) || value < 1 || value > 2147483647) throw new TypeError('Invalid native network limit');
  }
  const lifetime = new AbortController();
  let active = 0;
  async function pinAddress(hostname, signal) {
    const addresses = await withAbort(lookup(hostname, { all: true }), signal);
    if (!addresses.length || addresses.length > 32 || !addresses.every(routable)) throw denied();
    return (_host, options, callback) => {
      const matching = options.family ? addresses.filter(({ family }) => options.family === family) : addresses;
      if (!matching.length) { callback(denied()); return; }
      if (options.all) callback(null, matching);
      else callback(null, matching[0].address, matching[0].family);
    };
  }
  return {
    close() { lifetime.abort(denied()); },

    async openSsh(input, signal) {
      const { hostname, port, origin } = sshDestination(input);
      if (!allowed.has(origin)) throw denied();
      if (active >= concurrency) throw limit();
      const activeSignal = AbortSignal.any([lifetime.signal, jobSignal, signal].filter(Boolean));
      const connectionSignal = AbortSignal.any([activeSignal, AbortSignal.timeout(timeoutMs)]);
      active++;
      let socket;
      try {
        const pinned = await pinAddress(hostname, connectionSignal);
        socket = connect({ host: hostname, port, lookup: pinned, autoSelectFamily: true, allowHalfOpen: true,
          signal: activeSignal });
        socket.on('error', () => {});
        await withAbort(once(socket, 'connect'), connectionSignal);
        socket.once('close', () => active--);
        return socket;
      } catch (error) { active--; socket?.destroy(); throw error; }
    },

    async request({ url: input, method = 'GET', headers = {}, body, signal }) {
      const url = destination(input);
      if (!allowed.has(url.origin) || !methods.has(method)) throw denied();
      if (active >= concurrency) throw limit();
      if (body !== undefined && (!Buffer.isBuffer(body) || method === 'GET' || method === 'HEAD')) throw denied();
      if (body?.length > maxBytes) throw limit();
      const forwarded = Object.create(null);
      for (const [name, value] of Object.entries(headers)) {
        const key = name.toLowerCase();
        if (!inputHeaders.has(key) || key in forwarded || typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) throw denied();
        if (value.length > 8192) throw limit();
        forwarded[key] = value;
      }
      if (body !== undefined) forwarded['content-length'] = body.length;
      const deadline = AbortSignal.timeout(timeoutMs);
      const requestSignal = AbortSignal.any([lifetime.signal, deadline, jobSignal, signal].filter(Boolean));
      requestSignal.throwIfAborted();
      active++;
      let agent;
      try {
        // Preserve the hostname for TLS/SNI. The connection only sees the checked DNS result.
        const pinned = await pinAddress(url.hostname, requestSignal);
        agent = new Agent({ ca, lookup: pinned, autoSelectFamily: true, proxyEnv: {} });
        const response = await new Promise((resolve, reject) => {
          const connection = request(url, { method, headers: forwarded, agent, signal: requestSignal,
            rejectUnauthorized: true, maxHeaderSize: 32 * 1024 }, resolve);
          connection.once('error', reject);
          connection.end(body);
        });
        const chunks = [];
        let received = 0;
        for await (const bytes of response) {
          received += bytes.length;
          if (received > maxBytes) throw limit();
          chunks.push(bytes);
        }
        // Redirects go back to the job. A subsequent request needs its own destination check.
        return { status: response.statusCode, headers: Object.fromEntries(Object.entries(response.headers)
          .filter(([name]) => outputHeaders.has(name))), body: Buffer.concat(chunks, received) };
      } finally {
        agent?.destroy();
        active--;
      }
    },
  };
}

/** Serve one inherited, private job channel. Each frame is a big-endian length and a UTF-8 JSON object. */
export async function serveNativeToolBroker(stream, broker) {
  const maxFrame = 12 * 1024 * 1024;
  const header = Buffer.alloc(4);
  let frame = header, offset = 0;
  const close = () => broker.close();
  stream.once('close', close);
  stream.once('end', close);
  try {
    for await (const chunk of stream) {
      let position = 0;
      while (position < chunk.length) {
        const copied = Math.min(frame.length - offset, chunk.length - position);
        chunk.copy(frame, offset, position, position + copied);
        offset += copied;
        position += copied;
        if (offset !== frame.length) continue;
        offset = 0;
        if (frame === header) {
          const length = header.readUInt32BE();
          if (!length || length > maxFrame) throw limit();
          frame = Buffer.alloc(length);
          continue;
        }
        const { url, method, headers, body } = JSON.parse(frame.toString('utf8'));
        frame = header;
        let result;
        try {
          if (body !== undefined && typeof body !== 'string') throw denied();
          const response = await broker.request({ url, method, headers, body: body === undefined ? undefined : Buffer.from(body, 'base64') });
          result = { ...response, body: response.body.toString('base64') };
        } catch (cause) {
          result = { error: ['ERR_OHOS_NATIVE_NETWORK_LIMIT', 'ERR_OHOS_NATIVE_NETWORK_DENIED'].includes(cause?.code)
            ? cause.code : cause?.name === 'TimeoutError' ? 'ERR_OHOS_NATIVE_NETWORK_TIMEOUT' : 'ERR_OHOS_NATIVE_NETWORK_REQUEST' };
        }
        const bytes = Buffer.from(JSON.stringify(result));
        if (bytes.length > maxFrame) throw limit();
        const prefix = Buffer.alloc(4);
        prefix.writeUInt32BE(bytes.length);
        await new Promise((resolve, reject) => stream.write(Buffer.concat([prefix, bytes]), error => error ? reject(error) : resolve()));
      }
    }
    if (frame !== header || offset !== 0) throw denied();
  } finally {
    close();
    stream.removeListener('close', close);
    stream.removeListener('end', close);
    stream.destroy();
  }
}
