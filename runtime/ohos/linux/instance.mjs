import { constants, createReadStream } from 'node:fs';
import * as promises from 'node:fs/promises';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { backUpDisk, copyDisk, restoreDisk } from './vault.mjs';

const fail = (code, message, cause) => Object.assign(new Error(message, { cause }), { code });
const identity = info => ({ dev: String(info.dev), ino: String(info.ino) });
const same = (a, b) => String(a.dev) === String(b.dev) && String(a.ino) === String(b.ino);
const decimal = value => typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value);
const inode = value => value && Object.keys(value).length === 2 && decimal(value.dev) && decimal(value.ino);
const privateFile = info => info.isFile() && info.nlink === 1n && (info.mode & 0o077n) === 0n;
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
// Names an explicit discard gives entries it has taken out of the instance
// namespace. Such an entry is garbage: never an instance, never resumed.
const discarded = /^\.discard-[A-Za-z0-9_-]+$/;
const targetName = /^(target|recovered-[a-f0-9]{32})\.ext4$/;
const MiB = 1024 * 1024;
const validSize = value => Number.isSafeInteger(value) && value > 0 && value % 512 === 0 && value <= 4096 * MiB;

export function cleanGuestClose(value, epoch) {
  return exact(value, ['epoch', 'rootfsSync', 'syncMethod', 'syncScope']) && value.epoch === epoch &&
    value.rootfsSync === true && value.syncMethod === 'syncfs' && value.syncScope === 'rootfs';
}
const cleanNative = value => value?.joined === true && value.retirementError === false && [-3, -4].includes(value.apiResult) &&
  (value.fdRetirement === undefined || value.fdRetirement?.retired === true);

function assetComponents(manifest) {
  const roles = {};
  for (const key of ['bios', 'kernel', 'tools', 'bootstrap', 'empty', 'archive']) {
    const item = manifest[key];
    if (!item || !Number.isSafeInteger(item.bytes) || item.bytes <= 0 || !hex(item.sha256)) throw new TypeError('Pinned Linux asset identity is required');
    roles[key] = { bytes: item.bytes, sha256: item.sha256 };
    if (key === 'bootstrap' || key === 'empty') {
      if (!Number.isSafeInteger(item.expandedBytes) || item.expandedBytes <= 0 || !hex(item.expandedSha256)) throw new TypeError('Pinned expanded Linux image identity is required');
      Object.assign(roles[key], { expandedBytes: item.expandedBytes, expandedSha256: item.expandedSha256 });
    }
  }
  return roles;
}

const assetIdentity = components => createHash('sha256').update(JSON.stringify(components)).digest('hex');
function compatibleFamily(components, expected) {
  return components && expected && ['bios', 'kernel', 'archive'].every(role =>
    components[role].sha256 === expected[role].sha256 && components[role].bytes === expected[role].bytes);
}

function decode(text, expected, compatible, repair, components) {
  let value;
  try { value = JSON.parse(text); }
  catch (cause) { throw fail('ERR_OHOS_LINUX_INSTANCE_CORRUPT', 'Linux instance record is not valid JSON', cause); }
  const fields = ['version', 'persistentInstanceId', 'state', 'epoch', 'assetIdentity', 'root', 'instance', 'target', 'guestClose', 'native'];
  if (value?.version === 3) fields.push('assetComponents');
  if (!exact(value, fields) ||
      ![2, 3].includes(value.version) || typeof value.persistentInstanceId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.persistentInstanceId) ||
      !['preparing', 'booting', 'active', 'clean'].includes(value.state) || !hex(value.epoch) || !hex(value.assetIdentity) ||
      !inode(value.root) || !inode(value.instance) || text !== JSON.stringify(value) + '\n') {
    throw fail('ERR_OHOS_LINUX_INSTANCE_CORRUPT', 'Unsupported or ambiguous Linux instance record');
  }
  if (value.version === 3) {
    try {
      const parsed = assetComponents(value.assetComponents);
      if (assetIdentity(parsed) !== value.assetIdentity ||
          JSON.stringify(parsed) !== JSON.stringify(value.assetComponents)) throw new TypeError();
    } catch (cause) {
      throw fail('ERR_OHOS_LINUX_INSTANCE_CORRUPT', 'The asset fingerprint does not match its recorded components', cause);
    }
  }
  if (value.state !== 'clean' && (!repair || !['booting', 'active'].includes(value.state))) {
    throw fail('ERR_OHOS_LINUX_RECOVERY_REQUIRED', 'The retained Linux instance has no confirmed clean close; automatic overwrite is forbidden');
  }
  if (expected !== undefined && value.assetIdentity !== expected && !compatible.includes(value.assetIdentity) &&
      !compatibleFamily(value.assetComponents, components)) {
    throw fail('ERR_OHOS_LINUX_ASSET_GENERATION', 'Retained Linux instance belongs to an unsupported asset generation');
  }
  if (!exact(value.target, ['name', 'bytes', 'dev', 'ino']) || !targetName.test(value.target.name) ||
      !validSize(value.target.bytes) || !decimal(value.target.dev) || !decimal(value.target.ino) ||
      (value.state === 'clean' && (!cleanGuestClose(value.guestClose, value.epoch) ||
        !exact(value.native, ['joined', 'retirementError', 'apiResult']) || !cleanNative(value.native))) ||
      (value.state !== 'clean' && (value.guestClose !== null || value.native !== null))) {
    throw fail('ERR_OHOS_LINUX_INSTANCE_CORRUPT', 'Linux record lacks exact disk or close identity');
  }
  return value;
}

function checkRoot(directory, lockExclusive) {
  if (typeof directory !== 'string' || !isAbsolute(directory) || directory === '/' || directory.includes('\0') || resolve(directory) !== directory) throw new TypeError('A canonical private Linux root is required');
  if (typeof lockExclusive !== 'function') throw fail('ERR_OHOS_LINUX_LOCK_UNAVAILABLE', 'The trusted native Linux installation lock is unavailable');
}
async function directoryIdentity(fs, name, handle, saved) {
  const [named, held, canonical] = await Promise.all([fs.lstat(name, { bigint: true }), handle.stat({ bigint: true }), fs.realpath(name)]);
  if (!named.isDirectory() || !held.isDirectory() || canonical !== name || !same(named, held) || (saved && !same(held, saved))) throw fail('ERR_OHOS_LINUX_DIRECTORY_IDENTITY', 'Linux private directory identity changed');
  return held;
}
// Opens the fixed private root, tightens only that verified inode to 0700 and
// takes the real native flock on its fixed `.lock`. On failure every
// descriptor opened here is closed again, which also releases the flock.
async function lockRoot(fs, directory, lockExclusive) {
  const lockPath = join(directory, '.lock');
  let root, lock;
  try {
    await fs.mkdir(directory, { mode: 0o700 }).catch(cause => { if (cause.code !== 'EEXIST') throw cause; });
    root = await fs.open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const rootInfo = await directoryIdentity(fs, directory, root);
    await root.chmod(0o700);
    lock = await fs.open(lockPath, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    const lockInfo = await lock.stat({ bigint: true });
    if (!privateFile(lockInfo)) throw fail('ERR_OHOS_LINUX_LOCK_IDENTITY', 'Linux lock must be a private single-link ordinary file');
    try { if (lockExclusive(lock.fd) !== undefined) throw new TypeError('lockExclusive must return undefined synchronously'); }
    catch (cause) {
      if (['EAGAIN', 'EWOULDBLOCK'].includes(cause.code)) throw fail('ERR_OHOS_LINUX_BUSY', 'Another live owner holds this Linux environment', cause);
      throw cause;
    }
    const namedLock = await fs.lstat(lockPath, { bigint: true });
    if (!privateFile(namedLock) || !same(namedLock, lockInfo)) throw fail('ERR_OHOS_LINUX_LOCK_IDENTITY', 'Linux lock path changed during acquisition');
    async function verifyRoot() {
      await directoryIdentity(fs, directory, root, rootInfo);
      const named = await fs.lstat(lockPath, { bigint: true });
      if (!privateFile(named) || !same(named, lockInfo) || !same(await lock.stat({ bigint: true }), lockInfo)) throw fail('ERR_OHOS_LINUX_LOCK_IDENTITY', 'Linux lock inode changed');
    }
    return { root, lock, rootInfo, verifyRoot };
  } catch (cause) {
    for (const handle of [root, lock].filter(Boolean)) await handle.close().catch(closeError => { cause.linuxCloseError ??= closeError; });
    throw cause;
  }
}

// QEMU has a separate private root and uses the same native flock boundary.
export function lockLinuxStorage(directory, lockExclusive, fs = promises) {
  checkRoot(directory, lockExclusive);
  return lockRoot(fs, directory, lockExclusive);
}
// A directory goes recursively (fs.rm never follows a link inside it). Any
// other entry, a planted symlink included, is unlinked by name: never opened,
// never followed, so nothing outside the root can be touched.
async function removeEntry(fs, path) {
  if ((await fs.lstat(path)).isDirectory()) await fs.rm(path, { recursive: true, force: true });
  else await fs.unlink(path);
}
async function removeDiscarded(fs, directory, names, verifyRoot, root) {
  for (const name of names) { await verifyRoot(); await removeEntry(fs, join(directory, name)); }
  if (names.length) await root.sync();
}

// All paths are fixed below the host-captured private root. The real native
// flock is held until retirement AND metadata handling finish; its inode is
// never replaced. fs is injectable only for precise persistence fault tests.
export async function openLinuxInstance({ directory, manifest, lockExclusive, diskBytes, repair = false,
  compatible = [], signal, vault, restore }, { fs = promises } = {}) {
  checkRoot(directory, lockExclusive);
  const components = assetComponents(manifest);
  const expected = assetIdentity(components);
  const seedBytes = manifest.empty.expandedBytes;
  if (diskBytes !== undefined && (!validSize(diskBytes) || diskBytes < seedBytes)) throw new TypeError('Invalid Linux disk capacity');
  let root, lock, instance, target, rootInfo, instanceInfo, targetInfo, record, path, verifyRoot, existing = false;
  let candidate, candidateInfo, candidateName, candidateActive = false, storageMode, currentName = 'target.ext4';
  const handles = () => [candidate, target, instance, root, lock].filter(Boolean);
  async function assertDisk(name, handle, expectedInfo) {
    const named = await fs.lstat(join(path, name), { bigint: true });
    const held = await handle.stat({ bigint: true });
    if (!privateFile(named) || !privateFile(held) || !same(named, expectedInfo) ||
        !same(held, expectedInfo) || held.size !== expectedInfo.size) {
      throw fail('ERR_OHOS_LINUX_TARGET_IDENTITY', 'Retained Linux target identity or size changed');
    }
  }
  async function verify() {
    await verifyRoot();
    await directoryIdentity(fs, path, instance, instanceInfo);
    if (target) await assertDisk(currentName, target, targetInfo);
    if (candidate) await assertDisk(candidateName, candidate, candidateInfo);
  }
  async function bindTarget() {
    const name = join(path, currentName);
    target = await fs.open(name, constants.O_RDONLY | constants.O_NOFOLLOW);
    targetInfo = await target.stat({ bigint: true });
    if (!privateFile(targetInfo) || targetInfo.size !== BigInt(record.target?.bytes ?? diskBytes ?? seedBytes) ||
        (record.target && !same(record.target, targetInfo))) throw fail('ERR_OHOS_LINUX_TARGET_IDENTITY', 'Linux target must be the original private ordinary disk file');
    await verify();
    return { name: currentName, bytes: Number(targetInfo.size), ...identity(targetInfo) };
  }
  async function write(name, value) {
    await verify();
    const pending = join(path, name + '.pending');
    const file = await fs.open(pending, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await file.writeFile(JSON.stringify(value) + '\n'); await file.sync(); }
    finally { await file.close(); }
    await fs.rename(pending, join(path, name));
    // A failure here does NOT undo rename. The caller reports an unconfirmed
    // checkpoint; the next process validates the current visible record only.
    await instance.sync();
  }
  async function persist(next) { await write('instance.json', next); record = next; }
  async function prepareCandidate() {
    candidateName = 'recovered-' + randomBytes(16).toString('hex') + '.ext4';
    const output = join(path, candidateName);
    await verify();
    let bytes = record.target?.bytes;
    if (restore) {
      const restored = await restoreDisk(vault, restore, receipt => {
        if ([expected, ...compatible].includes(receipt.assetIdentity)) return true;
        if (!receipt.assetComponents) return false;
        const parsed = assetComponents(receipt.assetComponents);
        return assetIdentity(parsed) === receipt.assetIdentity && compatibleFamily(parsed, components);
      }, output, signal);
      bytes = restored.bytes;
    } else {
      await copyDisk(target, output, bytes, undefined, signal);
    }
    if (diskBytes !== undefined && diskBytes < bytes) throw fail('ERR_OHOS_LINUX_SHRINK', 'Linux disks cannot be shrunk');
    storageMode = diskBytes > bytes ? 'grow' : 'repair';
    candidate = await fs.open(output, constants.O_RDWR | constants.O_NOFOLLOW);
    if (storageMode === 'grow') await candidate.truncate(diskBytes);
    await candidate.sync();
    candidateInfo = await candidate.stat({ bigint: true });
    await verify();
    await instance.sync();
  }
  try {
    ({ root, lock, rootInfo, verifyRoot } = await lockRoot(fs, directory, lockExclusive));
    const listed = (await fs.readdir(directory)).filter(name => name !== '.lock');
    // Conservative until a discard interrupted by a crash is finished: its
    // leftovers are deleted under this lock before anything counts as data.
    existing = listed.length > 0;
    await removeDiscarded(fs, directory, listed.filter(name => discarded.test(name)), verifyRoot, root);
    const names = listed.filter(name => !discarded.test(name));
    existing = names.length > 0;
    if (existing) {
      if (names.length !== 1 || !/^\.installation-[A-Za-z0-9_-]+$/.test(names[0])) throw fail('ERR_OHOS_LINUX_RETAINED_INSTANCE', 'Ambiguous retained Linux data requires explicit recovery');
      path = join(directory, names[0]);
    } else path = await fs.mkdtemp(join(directory, '.installation-'));
    instance = await fs.open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    instanceInfo = await directoryIdentity(fs, path, instance);
    if ((instanceInfo.mode & 0o077n) !== 0n) throw fail('ERR_OHOS_LINUX_DIRECTORY_IDENTITY', 'Linux instance directory is not private');
    if (existing) {
      let file;
      try {
        file = await fs.open(join(path, 'instance.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
        const info = await file.stat({ bigint: true });
        if (!privateFile(info) || info.size > 8192n) throw fail('ERR_OHOS_LINUX_INSTANCE_CORRUPT', 'Linux record is not a bounded private file');
        record = decode(await file.readFile('utf8'), restore ? undefined : expected, compatible, repair || !!restore, components);
      } catch (cause) {
        if (cause.code === 'ENOENT') throw fail('ERR_OHOS_LINUX_RETAINED_INSTANCE', 'An older or incomplete Linux instance cannot be promoted to clean', cause);
        throw cause;
      } finally { if (file) await file.close(); }
      if (!same(record.root, rootInfo) || !same(record.instance, instanceInfo)) throw fail('ERR_OHOS_LINUX_DIRECTORY_IDENTITY', 'Retained Linux directory identity changed');
      currentName = record.target.name;
      await bindTarget();
      if (!restore && diskBytes !== undefined && diskBytes < record.target.bytes) throw fail('ERR_OHOS_LINUX_SHRINK', 'Linux disks cannot be shrunk');
      if (restore || repair || diskBytes > record.target.bytes || record.assetIdentity !== expected || record.state !== 'clean') await prepareCandidate();
      // Mutable target bytes have no template checksum. Immutable boot copies
      // do, and are verified anew before a resumed VM opens any disk.
      for (const key of ['bios', 'kernel', 'tools']) {
        const file = await fs.open(storageMode || currentName !== 'target.ext4'
          ? manifest[key].path : join(path, key + '.bin'), constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const info = await file.stat({ bigint: true });
          if (!(storageMode || currentName !== 'target.ext4' ? info.isFile() : privateFile(info)) ||
              info.size !== BigInt(manifest[key].bytes)) throw fail('ERR_OHOS_LINUX_IMAGE_INTEGRITY', 'Retained boot asset identity changed');
          const hash = createHash('sha256');
          for await (const bytes of createReadStream('', { fd: file.fd, autoClose: false })) hash.update(bytes);
          if (hash.digest('hex') !== manifest[key].sha256) throw fail('ERR_OHOS_LINUX_IMAGE_INTEGRITY', 'Retained boot asset checksum changed');
        } finally { await file.close(); }
      }
    } else {
      record = { version: 3, persistentInstanceId: randomUUID(), state: 'preparing', epoch: randomBytes(32).toString('hex'), assetIdentity: expected,
        root: identity(rootInfo), instance: identity(instanceInfo), target: null, guestClose: null, native: null, assetComponents: components };
      await persist(record); await root.sync();
      if (restore) await prepareCandidate();
    }
  } catch (cause) {
    cause.linuxDataRetained = existing;
    if (candidateName) await fs.unlink(join(path, candidateName)).catch(() => {});
    if (!existing && path) {
      try { await fs.rm(path, { recursive: true, force: true }); await root.sync(); }
      catch (cleanup) { cause.linuxDataRetained = true; cause.linuxCleanupError = cleanup; }
    }
    for (const handle of handles()) await handle.close().catch(closeError => { cause.linuxCloseError ??= closeError; });
    throw cause;
  }
  return Object.freeze({
    directory: path, existing,
    persistentInstanceId: record.persistentInstanceId,
    epoch: existing || candidate ? randomBytes(32).toString('hex') : record.epoch,
    target: join(path, candidateName ?? currentName),
    retainedTarget: existing ? join(path, currentName) : null,
    storageMode,
    size: candidateInfo ? Number(candidateInfo.size) : record.target?.bytes ?? diskBytes ?? seedBytes,
    runtimeAssets: !!storageMode || currentName !== 'target.ext4',
    verify,
    async prepared(source) {
      if (existing) throw new TypeError('A retained target cannot be prepared again');
      await verify();
      if (diskBytes !== undefined && diskBytes > seedBytes) {
        const disk = await fs.open(source, constants.O_RDWR | constants.O_NOFOLLOW);
        try { await disk.truncate(diskBytes); await disk.sync(); } finally { await disk.close(); }
      }
      await fs.rename(source, join(path, 'target.ext4'));
      record = { ...record, target: await bindTarget() };
    },
    async config(name, value) {
      if (!['guest.cfg', 'resume.cfg'].includes(name)) throw new TypeError('Fixed Linux config name required');
      await write(name, value); return join(path, name);
    },
    async booting(epoch) {
      if (!hex(epoch) || ((existing || candidate) && epoch === record.epoch) || (!target && !candidate)) throw new TypeError('A fresh epoch and verified target are required');
      if (!candidate) await persist({ ...record, state: 'booting', epoch, guestClose: null, native: null });
    },
    async active(epoch) {
      if (!candidate) await persist({ ...record, state: 'active' });
      else {
        if (!hex(epoch) || epoch === record.epoch) throw new TypeError('A fresh recovery epoch is required');
        // Once a new record may be visible, retiring code must keep its target
        // even when the directory sync reports an error.
        candidateActive = true;
        await persist({ ...record, version: 3, assetIdentity: expected, assetComponents: components, state: 'active', epoch, guestClose: null, native: null,
          target: { name: candidateName, bytes: Number(candidateInfo.size), ...identity(candidateInfo) } });
      }
    },
    async rollbackCandidate() {
      if (!candidate || candidateActive) return;
      await verify();
      await fs.unlink(join(path, candidateName));
      await instance.sync();
    },
    async clean(result) {
      if (record.state !== 'active' || result?.closed !== true || !cleanGuestClose(result.guestClose, record.epoch) || !cleanNative(result.native)) throw fail('ERR_OHOS_LINUX_CLEAN_UNCONFIRMED', 'Only this lifetime\'s fulfilled guest close and native retirement can authorize a checkpoint');
      await persist({ ...record, state: 'clean', guestClose: { ...result.guestClose }, native: { joined: true, retirementError: false, apiResult: result.native.apiResult } });
    },
    async removeUnpublished() {
      if (existing) throw new TypeError('Retained Linux data cannot be removed');
      await verify(); await fs.rm(path, { recursive: true, force: true }); await root.sync();
    },
    async release() {
      // Closing this descriptor releases flock. Call only once native resources
      // are confirmed retired; process death still relies on durable dirty state.
      const failures = [];
      for (const handle of handles()) try { await handle.close(); } catch (cause) { failures.push(cause); }
      if (failures.length) throw new AggregateError(failures, 'Linux instance descriptor release failed');
    },
  });
}

// Disk export is possible even for dirty or older generations. This only reads
// the selected inode under the VM owner's lock. It never grants boot eligibility.
export async function backupLinuxInstance({ directory, lockExclusive, vault }, { fs = promises } = {}) {
  checkRoot(directory, lockExclusive);
  const { root, lock, rootInfo, verifyRoot } = await lockRoot(fs, directory, lockExclusive);
  let instance, target, descriptor;
  try {
    const candidates = (await fs.readdir(directory)).filter(name => /^\.installation-[A-Za-z0-9_-]+$/.test(name));
    if (candidates.length !== 1) throw fail('ERR_OHOS_LINUX_RETAINED_INSTANCE', 'Expected one retained Linux installation');
    const path = join(directory, candidates[0]);
    instance = await fs.open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const identity = await directoryIdentity(fs, path, instance);
    descriptor = await fs.open(join(path, 'instance.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await descriptor.stat({ bigint: true });
    if (!privateFile(info) || info.size > 8192n || (identity.mode & 0o077n) !== 0n) {
      throw fail('ERR_OHOS_LINUX_INSTANCE_CORRUPT', 'Invalid Linux backup source');
    }
    const record = decode(await descriptor.readFile('utf8'), undefined, [], true);
    target = await fs.open(join(path, record.target.name), constants.O_RDONLY | constants.O_NOFOLLOW);
    const disk = await target.stat({ bigint: true });
    if (!same(record.root, rootInfo) || !same(record.instance, identity) ||
        !privateFile(disk) || !same(disk, record.target) || disk.size !== BigInt(record.target.bytes)) {
      throw fail('ERR_OHOS_LINUX_TARGET_IDENTITY', 'Linux backup source changed');
    }
    await verifyRoot();
    return await backUpDisk(vault, target, record);
  } finally {
    await Promise.allSettled([target, descriptor, instance, root, lock].filter(Boolean).map(file => file.close()));
  }
}

// The explicit, user-confirmed way out of a retained instance that cannot be
// resumed. Under the same real flock and root/lock identity checks as
// openLinuxInstance, every entry but `.lock` is first renamed to `.discard-*`
// (root fsync), so a crash can never leave half an instance that might be
// resumed; then each is removed without following links (root fsync again).
// The root and the `.lock` inode stay. The next open installs afresh.
export async function discardLinuxInstance({ directory, lockExclusive }, { fs = promises } = {}) {
  checkRoot(directory, lockExclusive);
  const { root, lock, verifyRoot } = await lockRoot(fs, directory, lockExclusive);
  let failed = false;
  try {
    await verifyRoot();
    const names = (await fs.readdir(directory)).filter(name => name !== '.lock'), doomed = [];
    for (const name of names) {
      if (discarded.test(name)) { doomed.push(name); continue; }
      const renamed = '.discard-' + randomBytes(16).toString('hex');
      await verifyRoot(); await fs.rename(join(directory, name), join(directory, renamed));
      doomed.push(renamed);
    }
    if (doomed.length) await root.sync();
    await removeDiscarded(fs, directory, doomed, verifyRoot, root);
    return { removed: names.length };
  } catch (cause) { failed = true; throw cause; }
  finally {
    // Closing the lock descriptor releases flock.
    const failures = [];
    for (const handle of [lock, root]) try { await handle.close(); } catch (cause) { failures.push(cause); }
    if (failures.length && !failed) throw new AggregateError(failures, 'Linux root descriptor release failed');
  }
}
