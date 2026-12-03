import { workspaceCommandPolicy } from '../process/sandbox.mjs';
import { createNativeToolBroker, nativeToolOrigins } from './native-tool-broker.mjs';

const failure = (code, message) => Object.assign(new Error(message), { code });
const scope = root => typeof root === 'string'
  && /^\/workspaces\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(root);
const symbol = Symbol.for('dsh.go.ohos.native-network-approval');

export function createNativeToolApproval({ ca, readScope, isApproval }) {
  const grants = new WeakMap();
  return {
    async request({ origins, policy: requestedPolicy, approval, agent, callId, signal }) {
      signal?.throwIfAborted();
      const policy = requestedPolicy && workspaceCommandPolicy(requestedPolicy);
      if (!['read-only', 'workspace-write'].includes(policy?.mode) || !scope(policy.workspaceRoot)) {
        throw failure('ERR_OHOS_NATIVE_NETWORK_SCOPE', '原生联网审批要求本次作业使用当前会话授权的工作区');
      }
      if (!Array.isArray(origins) || origins.length < 1 || origins.length > 8) {
        throw failure('ERR_OHOS_NATIVE_NETWORK_ARGUMENT', '请提供一至八个本次作业需要访问的 HTTPS 或 SSH 来源');
      }
      if (!agent || !isApproval(approval)) throw failure('ERR_OHOS_NATIVE_NETWORK_APPROVAL', '原生工具联网需要可用的审批通道');
      const grant = readScope(policy.workspaceRoot);
      if (policy.mode === 'workspace-write' && !grant.writable) {
        throw failure('ERR_OHOS_NATIVE_NETWORK_SCOPE', '本次作业需要可写的工作区授权');
      }
      const requested = nativeToolOrigins(origins);
      const displayReason = `允许本次原生工具作业连接以下地址？\n${requested.join('\n')}`;
      const decision = await approval.request({
        agent, callId, toolName: 'bash', reason: `native tool endpoints ${requested.join(', ')}`, displayReason, signal,
      });
      signal?.throwIfAborted();
      if (decision !== 'allowed-once') throw failure('ERR_OHOS_NATIVE_NETWORK_APPROVAL', '本次原生工具联网未获批准');
      const ticket = Object.freeze({});
      grants.set(ticket, { origins: requested, root: policy.workspaceRoot, mode: policy.mode, grant, signal });
      return ticket;
    },
    createGrant(policy) {
      if (policy?.nativeNetworkApproval === undefined) return;
      const authority = grants.get(policy.nativeNetworkApproval);
      const job = policy.nativeWorkspaceGrant;
      if (!authority || authority.root !== policy.workspaceRoot || policy.mode !== authority.mode
          || !job || job.id !== authority.grant.id || job.generation !== authority.grant.generation) {
        throw failure('ERR_OHOS_NATIVE_NETWORK_APPROVAL', '原生联网审批凭据不属于本次执行范围');
      }
      authority.signal?.throwIfAborted();
      return createNativeToolBroker({ origins: authority.origins, signal: authority.signal, ca });
    },
  };
}

export function exposeNativeToolApproval(owner) {
  Object.defineProperty(globalThis, symbol, { value: owner.request, configurable: false, writable: false });
}
