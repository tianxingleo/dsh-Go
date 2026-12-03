import { constants, createReadStream, existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isMainThread } from 'node:worker_threads';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNativePythonBridge } from './python-native-bridge.mjs';
import { createNativeToolApproval, exposeNativeToolApproval } from '../net/native-tool-approval.mjs';
import { processWorkspaceGrant } from './files/process-authority.mjs';
import { workspaceEditScope } from './files/workspace-edit.mjs';
import { createNativePackageStore } from './native-package-store.mjs';

const require = createRequire(import.meta.url);
const assets = new URL('../native-tools/builtin/assets.dshws', import.meta.url);
const certificates = new URL('./cacert.pem', assets);
const cache = '/data/storage/el2/base/cache';
let configured, unavailable, createNetworkGrant;

async function publishWorkspaceOutputs(files, policy, signal) {
  const applied = [];
  const scope = file => workspaceEditScope({ targetKey: policy.workspaceRoot + '/' + file.path }, policy, signal);
  try {
    // Check every replaced or removed path before starting any publication.
    for (const file of files) {
      if (file.before) await scope(file)(async io => io.requireOriginal(file.before));
    }
    for (const file of files) {
      signal.throwIfAborted();
      await scope(file)(async io => {
        if (file.kind === undefined) await io.remove(file.before);
        else if (file.before) {
          const { mode } = io.requireOriginal(file.before);
          const nextMode = file.kind === file.before.kind ? mode : file.kind === 3 ? mode | 0o100 : mode & ~0o111;
          await io.write(file.data, nextMode, file.before);
        } else if (file.kind === 1) await io.mkdir();
        else await io.writeWhole(file.data, file.kind === 3 ? 0o700 : 0o600, { createIfAbsent: true });
      });
      applied.push(file.path);
    }
  } catch (cause) {
    if (!applied.length) throw cause;
    throw Object.assign(new Error(`原生作业已写回 ${applied.length} 项，剩余变更未完成（${cause.message}）`, { cause }),
      { code: 'ERR_OHOS_NATIVE_OUTPUT_PARTIAL', nativeWorkspacePublished: applied });
  }
}

// The signed profile installs this once before any engine plugin can run.
export async function installNativePythonOwner() {
  if (!isMainThread || process.platform !== 'openharmony' || !existsSync(certificates)) return;
  try {
    const { ApprovalService } = await import('@deepseek-ai/dsh-user-approval');
    const approval = createNativeToolApproval({ ca: readFileSync(certificates),
      readScope: processWorkspaceGrant, isApproval: service => service instanceof ApprovalService });
    exposeNativeToolApproval(approval);
    createNetworkGrant = approval.createGrant;

    if (!existsSync(assets)) return;
    const { binding } = require('@dsh-go/ohos-native').load('native-process');
    const trusted = Object.freeze(Object.fromEntries(
      ['supported', 'startPython', 'exited', 'forceKill'].map(name => [name, binding[name].bind(binding)])));
    if (!trusted.supported()) return;
    const inherited = new Set(Object.keys(process.env));
    const packages = createNativePackageStore({
      directory: resolve(process.env.DSH_HOME, '../../../..', 'dsh-native-packages'),
      builtinAssets: fileURLToPath(assets), readScope: processWorkspaceGrant,
    });
    configured = shellCommands => {
      const bridge = createNativePythonBridge({
        binding: trusted, pythonHome: '/dsh-package', modulePaths: ['/dsh-package'], scratch: cache,
        assets: shellCommands ? undefined
          : signal => createReadStream(assets, { flags: constants.O_RDONLY | constants.O_NOFOLLOW, signal }),
        publish: publishWorkspaceOutputs,
        shellCommands,
        packageJob: shellCommands ? undefined : packages.prepare,
        jobAssets: shellCommands ? undefined : packages.assets,
      });
      if (!bridge) return;
      return { ...bridge, createNetworkGrant, start(spec) {
        if (spec.policy.mode === 'workspace-write' && !processWorkspaceGrant(spec.policy.workspaceRoot).writable) {
          throw Object.assign(new Error('原生作业写入需要可写的会话工作区授权'), { code: 'ERR_OHOS_BACKEND_CONFINEMENT' });
        }
        const env = Object.fromEntries(Object.entries(spec.env ?? {}).filter(([name]) =>
          !inherited.has(name) || name === 'LANG' || name === 'TZ' || name.startsWith('LC_')));
        return bridge.start({ ...spec, env });
      } };
    };
  } catch (error) { unavailable = error; }
}

export function openNativeNetworkGrant() { return createNetworkGrant; }

export function openNativePythonOwner(logger, shellCommands) {
  if (unavailable) logger.error('签名运行时中的原生 Python 宿主绑定无法加载', unavailable);
  return configured?.(shellCommands);
}
