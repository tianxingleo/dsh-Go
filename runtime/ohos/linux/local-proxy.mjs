import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { createServer, request } from 'node:http';
import { connect, isIPv4 } from 'node:net';

const hosts = new Set([
  'pypi.org', 'files.pythonhosted.org', 'github.com', 'api.github.com',
  'codeload.github.com', 'raw.githubusercontent.com', 'github-releases.githubusercontent.com',
  'release-assets.githubusercontent.com', 'objects.githubusercontent.com',
  'dl-cdn.alpinelinux.org', 'repo.huaweicloud.com',
]);
const hopHeaders = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

function headersFor(headers) {
  const hop = new Set([...hopHeaders, ...String(headers.connection ?? '').toLowerCase().split(/\s*,\s*/)]);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !hop.has(name)));
}

function publicIPv4(address) {
  if (!isIPv4(address)) return false;
  const [first, second, third] = address.split('.').map(Number);
  return first > 0 && first < 224 && !(
    first === 10 || first === 127 ||
    first === 100 && second >= 64 && second <= 127 ||
    first === 169 && second === 254 || first === 172 && second >= 16 && second <= 31 ||
    first === 192 && [0, 168].includes(second) || first === 192 && second === 88 && third === 99 ||
    first === 198 && [18, 19].includes(second)
  );
}

export async function openLinuxLocalProxy() {
  const secret = randomBytes(24).toString('hex');
  const credential = Buffer.from('Basic ' + Buffer.from('dsh:' + secret).toString('base64'));
  const sockets = new Set();
  let closed = false;
  function authorized(req) {
    const supplied = Buffer.from(req.headers['proxy-authorization'] ?? '');
    return supplied.length === credential.length && timingSafeEqual(supplied, credential);
  }
  async function address(host) {
    if (!hosts.has(host)) throw new Error('Destination is not allowed');
    const result = (await lookup(host, { family: 4, all: true })).find(item => publicIPv4(item.address));
    if (!result || closed) throw new Error('No public address');
    return result.address;
  }
  const server = createServer({ requestTimeout: 30000, headersTimeout: 10000, maxHeaderSize: 8192 },
    async (req, res) => {
      if (!authorized(req)) {
        res.writeHead(407, { 'proxy-authenticate': 'Basic realm="DSH Linux"' }).end();
        return;
      }
      try {
        const url = new URL(req.url);
        if (url.protocol !== 'http:' || url.username || url.password || url.port || url.hash ||
            !['GET', 'HEAD'].includes(req.method) || req.headers['content-length'] || req.headers['transfer-encoding']) {
          res.writeHead(403).end();
          return;
        }
        const ip = await address(url.hostname);
        if (res.destroyed) return;
        const upstream = request({ host: ip, port: 80, method: req.method, path: url.pathname + url.search,
          headers: { ...headersFor(req.headers), host: url.hostname }, agent: false, timeout: 15000 }, response => {
          res.writeHead(response.statusCode, headersFor(response.headers));
          response.on('error', () => res.destroy());
          response.pipe(res);
        });
        upstream.on('timeout', () => upstream.destroy());
        upstream.on('error', () => res.headersSent ? res.destroy() : res.writeHead(502).end());
        res.on('close', () => upstream.destroy());
        upstream.end();
      } catch {
        if (!res.destroyed) res.writeHead(502).end();
      }
    });
  server.maxConnections = 24;
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  });
  server.on('connect', async (req, client, head) => {
    if (!authorized(req)) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="DSH Linux"\r\nConnection: close\r\n\r\n');
      return;
    }
    const target = /^([a-z0-9.-]+):443$/i.exec(req.url);
    if (!target || !hosts.has(target[1].toLowerCase())) {
      client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    client.pause();
    client.setTimeout(30000, () => client.destroy());
    try {
      const ip = await address(target[1].toLowerCase());
      if (client.destroyed) return;
      const upstream = connect(443, ip);
      let connected = false;
      client.on('close', () => upstream.destroy());
      upstream.setTimeout(15000, () => upstream.destroy(new Error('Proxy timeout')));
      upstream.on('error', () => {
        if (!client.destroyed) {
          if (connected) client.destroy();
          else client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        }
      });
      upstream.on('connect', () => {
        connected = true;
        upstream.setTimeout(0);
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
    } catch {
      client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    }
  });
  await new Promise((ready, failed) => {
    server.once('error', failed);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', failed);
      ready();
    });
  });
  server.on('error', () => close());
  server.unref();
  function close() {
    if (closed) return;
    closed = true;
    for (const socket of sockets) socket.destroy();
    server.close();
  }
  return { url: `http://dsh:${secret}@127.0.0.1:${server.address().port}`, close };
}
