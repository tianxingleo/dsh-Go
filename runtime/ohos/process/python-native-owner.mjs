import { constants, createReadStream, existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isMainThread } from 'node:worker_threads';
import { createNativePythonBridge } from './python-native-bridge.mjs';
import { createNativeToolApproval, exposeNativeToolApproval } from '../net/native-tool-approval.mjs';
import { processWorkspaceGrant } from './files/process-authority.mjs';
import { workspaceEditScope } from './files/workspace-edit.mjs';

const require = createRequire(import.meta.url);
const assets = new URL('../native-tools/builtin/assets.dshws', import.meta.url);
const cache = '/data/storage/el2/base/cache';
let configured, unavailable;

async function publishWorkspaceOutputs(files, policy, signal) {
  const added = [];
  try {
    for (const file of files) {
      signal.throwIfAborted();
      const target = { targetKey: policy.workspaceRoot + '/' + file.path };
      const edit = workspaceEditScope(target, policy, signal);
      await edit(async io => {
        if (file.kind === 1) await io.mkdir();
        else await io.writeWhole(file.data, file.kind === 3 ? 0o700 : 0o600, { createIfAbsent: true });
      });
      added.push(file.path);
    }
  } catch (cause) {
    if (!added.length) throw cause;
    throw Object.assign(new Error(`已发布 ${added.length} 项新路径，其余结果未发布：${cause.message}`, { cause }),
      { code: 'ERR_OHOS_NATIVE_OUTPUT_PARTIAL', nativeWorkspacePublished: added });
  }
}

// The signed profile installs this once before any engine plugin can run.
export async function installNativePythonOwner() {
  if (!isMainThread || process.platform !== 'openharmony' || !existsSync(assets)) return;
  try {
    const { binding } = require('@dsh-go/ohos-native').load('native-process');
    const trusted = Object.freeze(Object.fromEntries(
      ['supported', 'startPython', 'exited', 'forceKill'].map(name => [name, binding[name].bind(binding)])));
    if (!trusted.supported()) return;
    const { ApprovalService } = await import('@deepseek-ai/dsh-user-approval');
    const approval = createNativeToolApproval({ ca: readFileSync(new URL('./cacert.pem', assets)),
      readScope: processWorkspaceGrant, isApproval: service => service instanceof ApprovalService });
    exposeNativeToolApproval(approval);
    const inherited = new Set(Object.keys(process.env));
    configured = () => {
      const bridge = createNativePythonBridge({
        binding: trusted, pythonHome: '/dsh-package', modulePaths: ['/dsh-package'], scratch: cache,
        assets: signal => createReadStream(assets, { flags: constants.O_RDONLY | constants.O_NOFOLLOW, signal }),
        publish: publishWorkspaceOutputs,
      });
      if (!bridge) return;
      return { ...bridge, createNetworkGrant: approval.createGrant, start(spec) {
        if (spec.policy.mode === 'workspace-write' && !processWorkspaceGrant(spec.policy.workspaceRoot).writable) {
          throw Object.assign(new Error('原生 Python 写入需要可写的会话工作区授权'), { code: 'ERR_OHOS_BACKEND_CONFINEMENT' });
        }
        const env = Object.fromEntries(Object.entries(spec.env ?? {}).filter(([name]) =>
          !inherited.has(name) || name === 'LANG' || name === 'TZ' || name.startsWith('LC_')));
        return bridge.start({ ...spec, env });
      } };
    };
  } catch (error) { unavailable = error; }
}

export function openNativePythonOwner(logger) {
  if (unavailable) logger.error('签名运行时中的原生 Python 宿主绑定无法加载', unavailable);
  return configured?.();
}
