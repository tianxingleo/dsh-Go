import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFile } from 'node:child_process';
import { mkdtemp, open, realpath, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { normalizeQemuProfile } from '../../ohos/linux/qemu-profile.mjs';
import { openQemuStorage, readStoredQemuProfile } from '../../ohos/linux/qemu-storage.mjs';

const exec = promisify(execFile);
const qemuImg = process.env.DSH_TEST_QEMU_IMG ?? 'qemu-img';
const skip = process.platform !== 'linux' || spawnSync(qemuImg, ['--version']).status !== 0;
const GiB = 2 ** 30;

function lockExclusive(fd) {
  // The inherited descriptor has the same open-file description. The lock
  // survives the helper's exit and stays held until the owner's fd is closed.
  const result = spawnSync('python3', ['-c', 'import fcntl; fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)'],
    { stdio: ['ignore', 'ignore', 'ignore', fd] });
  if (result.status !== 0) throw Object.assign(new Error('fixture lock busy'), { code: 'EAGAIN' });
}

async function fixture(t, filter = () => undefined, provisionUser = true) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-qemu-storage-')));
  const directory = join(root, 'vm'), source = join(root, 'system.qcow2');
  const calls = [];
  const imageTool = async args => {
    calls.push([...args]);
    const blocked = filter(args);
    if (blocked) return blocked;
    try { return { ...await exec(qemuImg, args), code: 0 }; }
    catch (error) { return { code: error.code, stdout: error.stdout, stderr: error.stderr }; }
  };
  const reopen = () => openQemuStorage({ directory, imageTool, lockExclusive });
  const store = await reopen();
  t.after(async () => { await store.close(); await rm(root, { force: true, recursive: true }); });
  await exec(qemuImg, ['create', '-f', 'qcow2', source, '128M']);
  assert.equal(await store.resizeUser(1), null);
  assert.equal((await readStoredQemuProfile(directory)).sizeGiB, 1);
  await store.provisionSystem(source);
  if (provisionUser) {
    assert.equal(await store.provisionUser(), true);
    assert.equal(await store.provisionUser(), false);
  }
  return { root, directory, source, store, calls, reopen };
}

test('profile validates snapshots, compatibility mode and loopback forward rules', () => {
  const profile = normalizeQemuProfile({ network: 'nat', forwards: [{ hostPort: 2222, guestPort: 22 }], jit: 'tci', rootDevice: '/dev/vda2' });
  assert.equal(profile.cpus, 2);
  assert.equal(profile.shareWorkspace, true);
  assert.equal(profile.forwards[0].hostPort, 2222);
  assert.ok(Object.isFrozen(profile.forwards[0]));
  assert.throws(() => normalizeQemuProfile({ forwards: profile.forwards }), TypeError);
  assert.throws(() => normalizeQemuProfile({ network: 'nat', forwards: [...profile.forwards, ...profile.forwards] }), TypeError);
  assert.throws(() => normalizeQemuProfile({ rootDevice: '/dev/vdb' }), TypeError);
});

test('format admission survives interrupted startup, then boot lock protects image management', { skip }, async t => {
  const { store, reopen, source, calls, directory } = await fixture(t);
  await store.writeProfile({ executionStrategy: 'linux-first', onDemand: true, shareWorkspace: false });
  const first = await store.beginBoot();
  assert.equal(first.userDiskNeedsFormat, true);
  assert.equal(first.instanceId, store.instanceId);
  assert.equal(first.bootMode, 'install');
  assert.equal(first.systemShareTrusted, true);
  assert.equal((await readStoredQemuProfile(directory)).executionStrategy, 'linux-first');
  assert.equal(first.profile.shareWorkspace, false);
  await assert.rejects(store.exportImage('user', source), { code: 'ERR_OHOS_QEMU_STORAGE_BUSY' });
  assert.throws(() => store.close(), { code: 'ERR_OHOS_QEMU_STORAGE_BUSY' });
  await assert.rejects(reopen(), { code: 'ERR_OHOS_LINUX_BUSY' });
  await first.finish({ clean: false });
  await store.close();

  const resumed = await reopen();
  t.after(() => resumed.close());
  assert.equal(resumed.recoveryNeeded, true);
  calls.length = 0;
  const second = await resumed.beginBoot();
  assert.notEqual(second.epoch, first.epoch);
  assert.equal(second.instanceId, first.instanceId);
  assert.equal(second.bootMode, 'resume');
  assert.equal(second.userDiskNeedsFormat, true);
  assert.deepEqual(calls.map(args => args.at(-1)), [second.systemDisk, second.userDisk]);
  await second.userDiskReady();
  await second.finish({ clean: true });
  assert.equal(resumed.recoveryNeeded, false);
  const third = await resumed.beginBoot();
  assert.equal(third.userDiskNeedsFormat, false);
  await third.finish({ clean: true });
});

test('separate system and user images support offline growth, backup, and explicit restore', { skip }, async t => {
  let resizeFault = false;
  const { store, root, source } = await fixture(t, args => resizeFault && args[0] === 'resize' ? { code: 1 } : undefined);
  const first = await store.beginBoot();
  await first.userDiskReady();
  await first.finish({ clean: true });
  const raw = join(root, 'known-data.raw'), seeded = join(root, 'seeded.qcow2');
  const fixtureFile = await open(raw, 'wx', 0o600);
  try {
    await fixtureFile.truncate(GiB);
    await fixtureFile.write(Buffer.from('persistent user bytes'), 0, 21, 128 * 1024);
  } finally { await fixtureFile.close(); }
  await exec(qemuImg, ['convert', '-f', 'raw', '-O', 'qcow2', raw, seeded]);
  await store.importImage('user', seeded, { replace: true });
  const backup = join(root, 'user-backup.qcow2');
  await store.exportImage('user', backup);
  await assert.rejects(store.exportImage('user', backup), { code: 'EEXIST' });
  resizeFault = true;
  await assert.rejects(store.resizeUser(2), { code: 'ERR_OHOS_QEMU_IMAGE_TOOL' });
  assert.equal((await store.check()).userBytes, GiB);
  resizeFault = false;
  assert.equal(await store.resizeUser(2), 2 * GiB);
  assert.equal((await store.check()).userBytes, 2 * GiB);
  await exec(qemuImg, ['compare', '-f', 'qcow2', '-F', 'qcow2', seeded, first.userDisk]);
  await assert.rejects(store.resizeUser(1), { code: 'ERR_OHOS_QEMU_DISK_SHRINK' });
  await assert.rejects(store.importImage('user', backup), { code: 'ERR_OHOS_QEMU_DISK_EXISTS' });
  assert.equal(await store.importImage('user', backup, { replace: true }), GiB);
  await exec(qemuImg, ['compare', '-f', 'qcow2', '-F', 'qcow2', seeded, first.userDisk]);
  await store.writeProfile({ distro: 'debian-12' });
  await store.provisionSystem(source);
  const second = await store.beginBoot();
  assert.notEqual(second.systemDisk, first.systemDisk);
  assert.equal(second.userDisk, first.userDisk);
  assert.equal(second.userDiskNeedsFormat, false);
  await second.finish({ clean: true });
});

test('backing chains are blocked before image tool and imported user disks cannot inherit format permission', { skip }, async t => {
  const { root, source, calls, store } = await fixture(t);
  const linked = join(root, 'linked.qcow2');
  await exec(qemuImg, ['create', '-f', 'qcow2', '-F', 'qcow2', '-b', source, linked]);
  calls.length = 0;
  await assert.rejects(store.importImage('user', linked, { replace: true }), { code: 'ERR_OHOS_QEMU_IMAGE_FORMAT' });
  assert.equal(calls.length, 0);
  await store.importImage('user', source, { replace: true });
  await store.importImage('system', source, { replace: true });
  const boot = await store.beginBoot();
  assert.equal(boot.userDiskNeedsFormat, false);
  assert.equal(boot.systemShareTrusted, false);
  await boot.finish({ clean: true });
});

test('dirty check fails closed and repair backs up the original bytes before publishing', { skip }, async t => {
  let fault = false;
  const { root, store, directory } = await fixture(t, args => fault && args[0] === 'check' && args.at(-1) === join(directory, 'user.qcow2')
    ? { code: 2 } : undefined);
  const first = await store.beginBoot();
  await first.userDiskReady();
  await first.finish({ clean: false });
  fault = true;
  await assert.rejects(store.beginBoot(), { code: 'ERR_OHOS_QEMU_RECOVERY_REQUIRED' });
  const original = await readFile(first.userDisk);
  const backup = join(root, 'original-user.qcow2');
  await store.recoverImage('user', backup);
  assert.deepEqual(await readFile(backup), original);
  fault = false;
  const resumed = await store.beginBoot();
  await resumed.finish({ clean: true });
});

test('custom kernel/initrd update is validated and staged independently of user data', { skip }, async t => {
  const { root, store } = await fixture(t);
  const image = join(root, 'Image'), initrd = join(root, 'initrd');
  await writeFile(image, 'not a kernel');
  await assert.rejects(store.configureBoot({ kernel: image }), { code: 'ERR_OHOS_QEMU_KERNEL_FORMAT' });
  const header = Buffer.alloc(64);
  header.write('ARMd', 56);
  await writeFile(image, header);
  await writeFile(initrd, 'fixture initrd');
  await store.configureBoot({ kernel: image, initrd });
  const boot = await store.beginBoot();
  assert.notEqual(boot.kernel, image);
  assert.equal(boot.systemShareTrusted, false);
  assert.deepEqual(await readFile(boot.kernel), header);
  assert.equal(await readFile(boot.initrd, 'utf8'), 'fixture initrd');
  await boot.finish({ clean: true });
});

test('confirmed maintenance mode keeps user media detached and expires workspace trust across restart', { skip }, async t => {
  const { store, reopen } = await fixture(t, undefined, false);
  await store.forgetSystemShareTrust();
  const maintenance = await store.beginBoot({ maintenance: true });
  assert.equal(maintenance.userDisk, undefined);
  assert.equal(maintenance.userDiskNeedsFormat, false);
  assert.equal(maintenance.systemShareTrusted, false);
  await maintenance.finish({ clean: false });
  await store.close();
  const resumed = await reopen();
  t.after(() => resumed.close());
  // Only the system was dirty. Retrying maintenance still needs no user disk.
  const retry = await resumed.beginBoot({ maintenance: true });
  await retry.finish({ clean: true });
  await resumed.provisionUser();
  const normal = await resumed.beginBoot();
  assert.equal(normal.systemShareTrusted, false);
  assert.equal(normal.userDiskNeedsFormat, true);
  await normal.finish({ clean: true });
});
