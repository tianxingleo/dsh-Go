import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createNativePackageStore } from '../../ohos/process/native-package-store.mjs';
import { receiveWorkspaceOutputs } from '../../ohos/process/files/native-workspace-snapshot.mjs';

test('software package data persists independently, and a concurrent update cannot replace it', {
  skip: process.platform === 'win32',
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-packages-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const builtinAssets = join(dir, 'builtin');
  const empty = Buffer.concat([Buffer.from('DSHWS1\n'), Buffer.alloc(7)]);
  await writeFile(builtinAssets, empty);
  let grant = { id: 'scope', generation: 1 };
  const policy = { nativeWorkspaceGrant: { ...grant }, mode: 'workspace-write',
    workspaceRoot: '/workspaces/00000000-1111-2222-3333-444444444444' };
  const open = () => createNativePackageStore({ directory: join(dir, 'store'), builtinAssets, readScope: () => grant });
  const store = open();
  const args = ['python3', '-m', 'dsh_package', 'npm', 'example', 'install', '1.0.0', 'a'.repeat(64)];
  const signal = new AbortController().signal;
  assert.throws(() => store.prepare(args, policy), { code: 'ERR_OHOS_NATIVE_NETWORK_APPROVAL' });
  const concurrent = store.prepare(args, policy, {});
  const install = store.prepare(args, policy, {});
  const entries = [{ path: '.dsh-packages', kind: 1, data: undefined },
    { path: '.dsh-packages/example', kind: 2, data: Buffer.from('one') }];
  await install.publish(entries, signal);
  await assert.rejects(concurrent.publish(entries, signal), { code: 'ERR_OHOS_PACKAGE_CHANGED' });
  const stream = open().assets(policy)(signal);
  assert.deepEqual(await receiveWorkspaceOutputs(stream, new Map(), { complete: true }), entries);
  const file = join(dir, 'store', policy.workspaceRoot.split('/').at(-1), 'packages-v1.dshws');
  const saved = await readFile(file);
  assert.deepEqual(await receiveWorkspaceOutputs(Readable.from([saved]), new Map(), { complete: true }), entries);
  assert.equal(open().assets({ ...policy,
    workspaceRoot: '/workspaces/00000000-1111-2222-3333-555555555555' }), undefined);
  grant = { id: 'scope', generation: 2 };
  assert.throws(() => open().assets(policy), { code: 'ERR_WORKSPACE_CHANGED' });
});
