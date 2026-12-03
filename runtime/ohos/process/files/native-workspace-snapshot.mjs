import { posix } from 'node:path';
import { createHash } from 'node:crypto';
import { NativeGrantFs, grantFileObservation } from './grant-fs.mjs';
import { borrowProcessGrantAuthority, processWorkspaceGrant, quarantineProcessGrantRetirement } from './process-authority.mjs';

const maxBytes = 64 * 1024 * 1024;
const maxEntries = 8192;
const fail = (code, message) => Object.assign(new Error(message), { code });
const validName = name => typeof name === 'string' && name.length > 0 && name !== '.' && name !== '..'
  && !/[\/\\\u0000-\u001f\u007f]/.test(name)
  && Buffer.byteLength(name) <= 255 && Buffer.from(name).toString('utf8') === name;
const header = (type, path = '', size = 0) => {
  const name = Buffer.from(path);
  const bytes = Buffer.alloc(7 + name.length);
  bytes.writeUInt8(type, 0);
  bytes.writeUInt16BE(name.length, 1);
  bytes.writeUInt32BE(size, 3);
  name.copy(bytes, 7);
  return bytes;
};

// The transport receives bytes only. A root FD, lease ticket or host path
// would give the isolated process a capability beyond the serialized files.
export async function* encodeWorkspaceSnapshot(fs, grant, { signal, inventory } = {}) {
  let remaining = maxBytes, entries = 0;
  const observation = st => grantFileObservation(st, grant).version;
  async function* directory(dir, before, depth) {
    if (depth > 64) throw fail('ERR_WORKSPACE_LIMIT', '授权工作区目录层级超出导入上限');
    for (const name of (await fs.readdir(dir)).sort()) {
      signal?.throwIfAborted();
      if (++entries > maxEntries) throw fail('ERR_WORKSPACE_LIMIT', '授权工作区文件数超出导入上限');
      if (!validName(name)) throw fail('ERR_WORKSPACE_PATH', '授权工作区包含无法安全导入的文件名');
      const path = posix.join(dir, name);
      if (Buffer.byteLength(path) > 4095) throw fail('ERR_WORKSPACE_LIMIT', '授权工作区路径超出导入上限');
      const info = await fs.lstatExact(path);
      if (info.isDirectory) {
        inventory?.set(path.slice(1), { kind: 1, identity: `${info.dev}:${info.ino}`,
          version: observation(info) });
        yield header(1, path.slice(1));
        yield* directory(path, info, depth + 1);
        continue;
      }
      if (!info.isFile || info.isSymbolicLink) throw fail('ERR_WORKSPACE_SCOPE_UNSUPPORTED', '原生作业仅可导入普通文件和文件夹');
      const size = Number(info.size);
      if (!Number.isSafeInteger(size) || size < 0 || size > remaining) {
        throw fail('ERR_WORKSPACE_LIMIT', '授权工作区数据超出导入上限');
      }
      remaining -= size;
      const kind = info.mode & 0o111 ? 3 : 2;
      yield header(kind, path.slice(1), size);
      let received = 0;
      const digest = inventory && createHash('sha256');
      for await (const chunk of fs.readFileChunks(path, signal)) {
        received += chunk.length;
        if (received > size) throw fail('ERR_WORKSPACE_CHANGED', '导入时授权文件发生变更');
        digest?.update(chunk);
        yield chunk;
      }
      if (received !== size || observation(info) !== observation(await fs.lstatExact(path))) {
        throw fail('ERR_WORKSPACE_CHANGED', '导入时授权文件发生变更');
      }
      if (inventory) inventory.set(path.slice(1), { kind, version: observation(info), sha256: digest.digest('hex') });
    }
    if (observation(before) !== observation(await fs.lstatExact(dir))) {
      throw fail('ERR_WORKSPACE_CHANGED', '导入时授权文件夹发生变更');
    }
  }
  signal?.throwIfAborted();
  const root = await fs.lstatExact('/');
  if (!root.isDirectory) throw fail('ERR_WORKSPACE_SCOPE_UNSUPPORTED', '工作区授权必须指向文件夹');
  yield Buffer.from('DSHWS1\n');
  yield* directory('/', root, 0);
  signal?.throwIfAborted();
  yield header(0);
}

export async function* exportGrantedWorkspace(workspaceRoot, signal, expectedGrant, inventory) {
  signal?.throwIfAborted();
  const grant = processWorkspaceGrant(workspaceRoot);
  if (!expectedGrant || expectedGrant.id !== grant.id || expectedGrant.generation !== grant.generation) {
    throw fail('ERR_WORKSPACE_CHANGED', '原生作业对应的工作区授权已更换，请重新发起作业');
  }
  const authority = borrowProcessGrantAuthority();
  const binding = authority.borrowSnapshotReader();
  const job = authority.issue([grant], { readOnly: true, workspaceRoot });
  let fs;
  try {
    fs = new NativeGrantFs(binding, job.mounts[0].ticket);
    yield* encodeWorkspaceSnapshot(fs, grant, { signal, inventory });
  } finally {
    let failure;
    try { fs?.close(); } catch (cause) { failure = cause; }
    try {
      if (!job.retire()) failure ??= fail('ERR_WORKSPACE_DRAIN', '授权目录租约尚未回收');
    } catch (cause) { failure ??= cause; }
    if (failure) {
      quarantineProcessGrantRetirement();
      throw Object.assign(fail('ERR_WORKSPACE_DRAIN', '授权目录租约未能回收'), { cause: failure });
    }
  }
}

/** Decode the full snapshot before any writes. Publish new paths and edits
 * before retiring missing paths, so a move cannot discard its only copy. */
export async function receiveWorkspaceOutputs(stream, original, { complete = false } = {}) {
  const iterator = stream[Symbol.asyncIterator]();
  let available = Buffer.alloc(0), remaining = maxBytes, entries = 0;
  const seen = new Set(), directories = new Set(), outputs = [];
  const malformed = () => fail('ERR_OHOS_NATIVE_OUTPUT', '原生作业返回了无效或不完整的工作区结果');
  async function exact(size, optional = false) {
    const bytes = Buffer.allocUnsafe(size);
    for (let offset = 0; offset < size;) {
      if (!available.length) {
        const entry = await iterator.next();
        if (entry.done) {
          if (!offset && optional) return null;
          throw malformed();
        }
        available = entry.value;
      }
      const count = Math.min(size - offset, available.length);
      available.copy(bytes, offset, 0, count);
      offset += count;
      available = available.subarray(count);
    }
    return bytes;
  }
  try {
    const signature = await exact(7, true);
    if (!signature) return;
    if (signature.toString('utf8') !== 'DSHWS1\n') throw malformed();
    for (;;) {
      const header = await exact(7);
      const kind = header.readUInt8(0), length = header.readUInt16BE(1), size = header.readUInt32BE(3);
      if (!kind && !length && !size) {
        if (await exact(1, true)) throw malformed();
        for (const [path, before] of [...original].reverse()) {
          if (!seen.has(path)) outputs.push({ path, before });
        }
        return outputs;
      }
      if (kind < 1 || kind > 3 || !length || length > 4094 || size > remaining
          || (kind === 1 && size) || ++entries > maxEntries) throw malformed();
      const name = await exact(length);
      const path = name.toString('utf8'), pieces = path.split('/');
      if (!Buffer.from(path).equals(name) || pieces.length > 65 || !pieces.every(validName) || seen.has(path)) throw malformed();
      if (pieces.length > 1 && !directories.has(pieces.slice(0, -1).join('/'))) throw malformed();
      seen.add(path);
      if (kind === 1) directories.add(path);
      remaining -= size;
      const data = kind === 1 ? undefined : await exact(size);
      if (complete) {
        outputs.push({ path, kind, data });
        continue;
      }
      const before = original.get(path);
      if (before) {
        if ((kind === 1) !== (before.kind === 1)) {
          throw fail('ERR_OHOS_NATIVE_OUTPUT_REPLACE', '原生作业无法在同一路径交换文件和目录');
        }
        if (data && (kind !== before.kind || createHash('sha256').update(data).digest('hex') !== before.sha256)) {
          outputs.push({ path, kind, data, before });
        }
      } else outputs.push({ path, kind, data });
    }
  } finally { await iterator.return?.(); }
}

export async function* encodeWorkspaceEntries(entries, signal) {
  yield Buffer.from('DSHWS1\n');
  for (const { path, kind, data } of entries) {
    signal?.throwIfAborted();
    yield header(kind, path, data?.length);
    if (data?.length) yield data;
  }
  yield header(0);
}
