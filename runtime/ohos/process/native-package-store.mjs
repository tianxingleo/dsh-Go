import { constants, createReadStream, fstatSync, lstatSync, renameSync } from 'node:fs';
import { mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { encodeWorkspaceEntries } from './files/native-workspace-snapshot.mjs';

const scope = /^\/workspaces\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW;
const rootName = '.dsh-packages';
const magic = Buffer.from('DSHWS1\n');
const end = Buffer.alloc(7);
const maxSize = 272 * 1024 * 1024;
const fail = (code, message) => Object.assign(new Error(message), { code });

function identity(filename) {
  try {
    const st = lstatSync(filename, { bigint: true });
    if (!st.isFile() || st.size < 14n || st.size > BigInt(maxSize)) {
      throw fail('ERR_OHOS_PACKAGE_STORE', '用户工具存档无效');
    }
    return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function* streamFile(path, signal, prefix, suffix) {
  const file = await open(path, fileFlags);
  try {
    const st = fstatSync(file.fd);
    if (!st.isFile() || st.size < 14 || st.size > maxSize) throw fail('ERR_OHOS_PACKAGE_STORE', '运行时工具存档无效');
    yield* file.createReadStream({ autoClose: false, start: prefix, end: st.size - suffix - 1, signal });
  } finally { await file.close(); }
}

export function createNativePackageStore({ directory, builtinAssets, readScope }) {
  function assertScope(policy) {
    const grant = readScope(policy.workspaceRoot);
    const expected = policy.nativeWorkspaceGrant;
    if (!expected || grant.id !== expected.id || grant.generation !== expected.generation) {
      throw fail('ERR_WORKSPACE_CHANGED', '用户工具安装对应的会话授权已更换');
    }
  }

  function slot(policy) {
    const id = scope.exec(policy.workspaceRoot)?.[1];
    return id && join(directory, id);
  }

  return {
    assets(policy) {
      const home = slot(policy);
      if (!home) return;
      const filename = join(home, 'packages-v1.dshws');
      if (!identity(filename)) return;
      assertScope(policy);
      // Move the package tree under the isolated asset root, which is read-only
      // during a normal job. The persistent App directory never enters the child.
      return signal => Readable.from((async function* () {
        yield* streamFile(builtinAssets, signal, 0, end.length);
        yield* streamFile(filename, signal, magic.length, 0);
      })());
    },

    prepare(argv, policy, broker) {
      if (argv[1] !== '-m' || argv[2] !== 'dsh_package') return;
      const [kind, name, action, ...args] = argv.slice(3);
      const home = slot(policy);
      const validName = /^(?:@[a-z0-9][a-z0-9_.-]*\/)?[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
      const install = action === 'install' && /^[a-zA-Z0-9][a-zA-Z0-9.!+_-]{0,127}$/.test(args[0] ?? '')
        && /^[a-f0-9]{64}$/.test(args[1] ?? '') && (kind === 'npm' ? args.length === 2
          : args.length === 4 && args[2] === '--wheel' && /^[a-zA-Z0-9._+-]+\.whl$/.test(args[3]));
      if (!home || policy.mode !== 'workspace-write' || !['python', 'npm'].includes(kind) ||
          typeof name !== 'string' || !validName.test(name) || !(install || (action === 'rollback' && !args.length))) {
        throw fail('ERR_OHOS_PACKAGE_ARGUMENT', '请提供包类型、包名、操作，安装时还需要固定版本和 SHA-256');
      }
      if (install && !broker) throw fail('ERR_OHOS_NATIVE_NETWORK_APPROVAL', '在线安装需要批准对应软件包仓库的 HTTPS 来源');
      assertScope(policy);
      const filename = join(home, 'packages-v1.dshws');
      const before = identity(filename);
      return {
        argv: ['python3', '-I', '-m', 'install_pure', '--root', rootName, kind, name, action, ...args],
        snapshot: signal => before ? createReadStream(filename, { flags: fileFlags, signal }) : [magic, end],
        async publish(entries, signal) {
          if (!entries.length || entries[0].path !== rootName || entries[0].kind !== 1 ||
              entries.some(entry => entry.path !== rootName && !entry.path.startsWith(rootName + '/'))) {
            throw fail('ERR_OHOS_PACKAGE_STORE', '安装作业返回了无效的软件包树');
          }
          await mkdir(home, { recursive: true, mode: 0o700 });
          const temporary = await mkdtemp(join(home, '.install-'));
          try {
            const pending = join(temporary, 'packages.dshws');
            const target = await open(pending, 'wx', 0o600);
            try {
              for await (const bytes of encodeWorkspaceEntries(entries, signal)) await target.writeFile(bytes, { signal });
              await target.sync();
            } finally { await target.close(); }
            signal.throwIfAborted();
            assertScope(policy);
            if (identity(filename) !== before) {
              throw fail('ERR_OHOS_PACKAGE_CHANGED', '同一工作区的软件包已更新，请重试');
            }
            renameSync(pending, filename);
            const parent = await open(home, constants.O_RDONLY | constants.O_DIRECTORY);
            try { await parent.sync(); } finally { await parent.close(); }
          } finally { await rm(temporary, { recursive: true }); }
        },
      };
    },
  };
}
