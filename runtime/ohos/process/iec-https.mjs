import { Readable, Writable } from 'node:stream';
import { STATUS_CODES } from 'node:http';

const failure = message => Object.assign(new Error(message), { code: 'ERR_OHOS_IEC_HTTPS_ARGUMENT' });

function parse(raw) {
  const args = [...raw];
  let url, method = 'GET', body, follow = false, fail = false, include = false;
  const headers = Object.create(null);
  function value(i) {
    if (i >= args.length) throw failure('curl 选项缺少参数');
    return args[i];
  }
  for (let i = 0; i < args.length; i++) {
    let arg = args[i];
    if (/^-[fIsSLi]{2,}$/.test(arg)) {
      args.splice(i, 1, ...[...arg.slice(1)].map(flag => '-' + flag));
      arg = args[i];
    }
    if (arg === '-I' || arg === '--head') { method = 'HEAD'; include = true; }
    else if (arg === '-i' || arg === '--include') include = true;
    else if (arg === '-L' || arg === '--location') follow = true;
    else if (arg === '-f' || arg === '--fail') fail = true;
    else if (['-s', '-S', '--silent', '--show-error'].includes(arg)) continue;
    else if (arg === '-X' || arg === '--request') method = value(++i);
    else if (arg === '-H' || arg === '--header') {
      const header = value(++i), separator = header.indexOf(':');
      if (separator < 1) throw failure('curl 请求头缺少名称或值');
      const name = header.slice(0, separator).toLowerCase();
      if (name in headers) throw failure('curl 请求头不能重复');
      headers[name] = header.slice(separator + 1).trim();
    } else if (arg === '--data-raw' || arg === '--data-binary' || arg === '-d' || arg === '--data') {
      const data = value(++i);
      if (body || (arg !== '--data-raw' && data.startsWith('@'))) throw failure('受控 curl 只接受一段直接请求正文');
      body = Buffer.from(data);
    } else if (arg === '--url' || !arg.startsWith('-')) {
      if (url) throw failure('受控 curl 一次只接受一个 HTTPS URL');
      url = arg === '--url' ? value(++i) : arg;
    } else throw failure(`受控 curl 不支持此选项（${arg}）`);
  }
  if (!url) throw failure('curl 需要 HTTPS URL');
  if (body) {
    if (method === 'GET') method = 'POST';
    headers['content-type'] ??= 'application/x-www-form-urlencoded';
  }
  return { url, method, body, follow, fail, include, headers };
}

function startResponse(signal, generate) {
  const cancelled = new AbortController();
  const active = AbortSignal.any([signal, cancelled.signal]);
  const result = Promise.withResolvers();
  const stdin = new Writable({ write(_data, _encoding, callback) { callback(); } });
  const stderr = Readable.from([]);
  const stdout = Readable.from((async function* () {
    try {
      const exitCode = yield* generate(active);
      result.resolve({ exitCode, signal: null });
    } catch (error) {
      if (active.aborted) result.resolve({ exitCode: null, signal: 15 });
      else result.reject(error);
    }
  })());
  stdout.once('close', () => {
    cancelled.abort();
    result.resolve({ exitCode: null, signal: 15 });
  });
  return { stdin, stdout, stderr, started: Promise.resolve(), done: result.promise,
    terminate: () => cancelled.abort() };
}

export function startIecHttps(args, broker, signal) {
  let { url, method, body, follow, fail, include, headers } = parse(args);
  return startResponse(signal, async function* (active) {
    for (let i = 0; i <= 5; i++) {
      const response = await broker.request({ url, method, headers, body, signal: active });
      const { status, headers: received } = response;
      if (fail && status >= 400) return 22;
      if (include) yield Buffer.from(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ''}\r\n${Object.entries(received)
        .map(([name, value]) => `${name}: ${value}\r\n`).join('')}\r\n`);
      if (!follow || ![301, 302, 303, 307, 308].includes(status) || !received.location) {
        if (method !== 'HEAD' && response.body.length) yield response.body;
        return 0;
      }
      url = new URL(received.location, url).href;
      if ((status === 303 && method !== 'HEAD') || ([301, 302].includes(status) && method === 'POST')) {
        method = 'GET';
        body = undefined;
        delete headers['content-type'];
      }
    }
    return 47;
  });
}

function gitUrl(argument) {
  let remote;
  try { remote = new URL(argument); } catch { throw failure('Git 远端地址必须使用 HTTPS'); }
  if (remote.protocol !== 'https:' || remote.port || remote.username || remote.password || remote.hash || remote.search) {
    throw failure('Git 远端地址必须使用无凭据的 HTTPS');
  }
  return remote;
}

async function gitRequest(request, broker, signal) {
  let { url, method, headers, body } = request;
  for (let hop = 0; hop <= 5; hop++) {
    const response = await broker.request({ url, method, headers, body, signal });
    if (![301, 302, 303, 307, 308].includes(response.status) || !response.headers.location) return { url, ...response };
    url = new URL(response.headers.location, url).href;
  }
  throw failure('Git HTTPS 重定向次数超过限制');
}

async function gitRefs(remote, broker, signal) {
  const git = await import('isomorphic-git');
  const info = await git.getRemoteInfo2({ url: remote.href, protocolVersion: 1, http: { async request(request) {
    const { status, url, headers, body } = await gitRequest(request, broker, signal);
    return { url, method: request.method, statusCode: status, statusMessage: STATUS_CODES[status], headers, body: [body] };
  } } });
  for (const { oid, ref } of info.refs ?? []) {
    if (!/^[a-f0-9]{40}$/.test(oid) || /[\u0000-\u0020\u007f]/.test(ref)) throw failure('Git 返回了无效的引用');
  }
  return info;
}

export function startIecGitRefs(args, broker, signal) {
  if (args.length !== 2 || args[0] !== 'ls-remote') throw failure('受控 Git HTTPS 支持 ls-remote <https://…>');
  const remote = gitUrl(args[1]);
  return startResponse(signal, async function* (active) {
    const info = await gitRefs(remote, broker, active);
    for (const { oid, ref } of info.refs ?? []) {
      yield Buffer.from(`${oid}\t${ref}\n`);
    }
    return 0;
  });
}

function pkt(line) {
  const bytes = Buffer.from(line);
  return Buffer.concat([Buffer.from((bytes.length + 4).toString(16).padStart(4, '0')), bytes]);
}

function parsePack(body) {
  const data = [], shallow = new Set();
  for (let offset = 0; offset < body.length;) {
    const prefix = body.toString('ascii', offset, offset + 4);
    if (!/^[a-f0-9]{4}$/.test(prefix)) throw failure('Git 包响应头无效');
    const size = Number.parseInt(prefix, 16);
    if (!size) { offset += 4; continue; }
    if (size < 5 || offset + size > body.length) throw failure('Git 包响应不完整');
    const packet = body.subarray(offset + 4, offset + size);
    offset += size;
    if (packet[0] === 1) data.push(packet.subarray(1));
    else if (packet[0] !== 2) {
      const text = packet.toString('ascii');
      const match = /^shallow ([a-f0-9]{40})\n?$/.exec(text);
      if (match) shallow.add(match[1]);
      else if (text !== 'NAK\n') throw failure('Git 远端拒绝了对象读取');
    }
  }
  const pack = Buffer.concat(data);
  if (pack.subarray(0, 4).toString('ascii') !== 'PACK') throw failure('Git 远端未返回对象包');
  return { pack, shallow };
}

export async function prepareIecGitClone(args, broker, signal) {
  const positional = [];
  let branch, depth;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '-b' || args[i] === '--branch') {
      branch = args[++i];
      if (!branch || !/^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,127}$/.test(branch)) throw failure('Git 分支名称无效');
    } else if (args[i] === '--depth') {
      depth = Number(args[++i]);
      if (depth !== 1) throw failure('受控 Git 支持 --depth 1 或完整历史');
    } else if (args[i] === '--single-branch') continue;
    else if (args[i].startsWith('-')) throw failure('受控 Git clone 不支持此选项');
    else positional.push(args[i]);
  }
  if (positional.length < 1 || positional.length > 2) throw failure('Git clone 需要远端地址和可选的目标目录名');
  const remote = gitUrl(positional[0]);
  const name = positional[1] ?? remote.pathname.split('/').filter(Boolean).at(-1)?.replace(/\.git$/, '');
  if (!name || !/^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,127}$/u.test(name)) throw failure('Git clone 目标必须是当前目录中的新文件夹');
  const info = await gitRefs(remote, broker, signal);
  const head = info.refs?.find(ref => ref.ref === 'HEAD');
  const ref = branch ? 'refs/heads/' + branch : head?.target ?? info.capabilities?.symref?.split('HEAD:')[1];
  const selected = info.refs?.find(entry => entry.ref === ref);
  if (!selected || !ref?.startsWith('refs/heads/') || !info.capabilities?.['side-band-64k'] ||
      depth && !info.capabilities?.shallow) throw failure('Git 远端缺少目标分支或所需的对象传输能力');
  const endpoint = new URL(remote.href);
  endpoint.pathname = endpoint.pathname.replace(/\/$/, '') + '/git-upload-pack';
  const body = Buffer.concat([pkt(`want ${selected.oid} side-band-64k ofs-delta no-progress\n`),
    ...(depth ? [pkt('deepen 1\n')] : []), Buffer.from('0000'), pkt('done\n')]);
  const response = await gitRequest({ url: endpoint.href, method: 'POST', body,
    headers: { 'content-type': 'application/x-git-upload-pack-request', accept: 'application/x-git-upload-pack-result' } },
  broker, signal);
  if (response.status !== 200) throw failure(`Git 远端对象请求返回 HTTP ${response.status}`);
  const { pack, shallow } = parsePack(response.body);
  if ([...shallow].some(oid => oid !== selected.oid) || (!depth && shallow.size)) {
    throw failure('Git 远端返回了无法验证的浅克隆边界');
  }
  return { name, ref, oid: selected.oid, remote: remote.href, pack, shallow: shallow.size > 0 };
}
