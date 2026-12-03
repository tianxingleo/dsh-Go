import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeToolApproval } from '../../ohos/net/native-tool-approval.mjs';

const workspaceRoot = '/workspaces/457ea654-ce18-44a4-b157-edbaab3c6b94';
const mode = 'read-only', grant = { id: 'accepted', generation: 2 };

for (const requestedMode of ['read-only', 'danger-full-access']) {
  test(`an approved HTTPS grant for ${requestedMode} uses the authorized workspace version and call signal`, async () => {
    const mode = requestedMode === 'danger-full-access' ? 'workspace-write' : requestedMode;
    const abort = new AbortController();
    const approval = { async request(message) {
      assert.equal(message.toolName, 'bash');
      assert.equal(message.callId, 'call-7');
      assert.equal(message.signal, abort.signal);
      assert.match(message.displayReason, /https:\/\/registry\.npmjs\.org/);
      return 'allowed-once';
    } };
    const authority = createNativeToolApproval({ readScope: root => { assert.equal(root, workspaceRoot); return { ...grant, writable: true }; },
      isApproval: service => service === approval });
    const token = await authority.request({ origins: ['https://registry.npmjs.org'], policy: { mode: requestedMode, workspaceRoot },
      approval, agent: {}, callId: 'call-7', signal: abort.signal });
    assert.throws(() => authority.createGrant({ mode, workspaceRoot, nativeNetworkApproval: {} }),
      { code: 'ERR_OHOS_NATIVE_NETWORK_APPROVAL' });
    assert.throws(() => authority.createGrant({ mode, workspaceRoot, nativeNetworkApproval: token,
      nativeWorkspaceGrant: { ...grant, generation: 3 } }), { code: 'ERR_OHOS_NATIVE_NETWORK_APPROVAL' });
    const policy = { mode, workspaceRoot, nativeNetworkApproval: token, nativeWorkspaceGrant: grant };
    const broker = authority.createGrant(policy);
    await assert.rejects(broker.request({ url: 'https://pypi.org/' }), { code: 'ERR_OHOS_NATIVE_NETWORK_DENIED' });
    abort.abort();
    await assert.rejects(broker.request({ url: 'https://registry.npmjs.org/' }), { name: 'AbortError' });
    assert.throws(() => authority.createGrant(policy), { name: 'AbortError' });
    broker.close();
  });
}

test('an unavailable or rejected approval grants no native access', async () => {
  const approval = { request: async () => 'rejected' };
  const authority = createNativeToolApproval({ readScope: () => grant, isApproval: service => service === approval });
  const args = { origins: ['https://registry.npmjs.org'], policy: { mode, workspaceRoot }, approval, agent: {} };
  await assert.rejects(authority.request({ ...args, approval: { request: async () => 'allowed-once' } }),
    { code: 'ERR_OHOS_NATIVE_NETWORK_APPROVAL' });
  await assert.rejects(authority.request({ ...args, policy: { ...args.policy, mode: 'danger-full-access' } }),
    { code: 'ERR_OHOS_NATIVE_NETWORK_SCOPE' });
  await assert.rejects(authority.request({ ...args, policy: { ...args.policy, mode: 'workspace-write' } }),
    { code: 'ERR_OHOS_NATIVE_NETWORK_SCOPE' });
  await assert.rejects(authority.request(args), { code: 'ERR_OHOS_NATIVE_NETWORK_APPROVAL' });
  assert.equal(authority.createGrant({ mode, workspaceRoot }), undefined);
});
