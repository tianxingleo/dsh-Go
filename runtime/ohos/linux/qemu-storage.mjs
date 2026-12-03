import { randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { failure } from './controller.mjs';
import { linuxHostLock } from './host-paths.mjs';
import { lockLinuxStorage } from './instance.mjs';
import { normalizeQemuProfile, validQemuDiskSize } from './qemu-profile.mjs';

const GiB = 2 ** 30;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const magic = Buffer.from([0x51, 0x46, 0x49, 0xfb]);
const kernelMagic = Buffer.from([0x41, 0x52, 0x4d, 0x64]);
const token = () => randomBytes(32).toString('hex');

function stablePath(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path || path.includes('\0')) {
    throw new TypeError('An absolute canonical QEMU file path is required');
  }
  return path;
}

async function regularFile(path, privateFile = false) {
  const file = await open(stablePath(path), readFlags);
  try {
    const info = await file.stat();
    if (!info.isFile() || (privateFile && ((info.mode & 0o077) !== 0 || info.nlink !== 1))) {
      throw failure('ERR_OHOS_QEMU_FILE', 'QEMU requires a private regular file');
    }
    return { file, info };
  } catch (error) {
    await file.close();
    throw error;
  }
}

export async function standaloneQcow2Size(path, privateFile = false) {
  const { file } = await regularFile(path, privateFile);
  try {
    const header = Buffer.alloc(104);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    const version = header.readUInt32BE(4);
    const size = header.readBigUInt64BE(24);
    if (bytesRead < 72 || !header.subarray(0, 4).equals(magic) ||
        ![2, 3].includes(version) || (version === 3 && bytesRead < 104) ||
        header.readBigUInt64BE(8) !== 0n || header.readUInt32BE(16) !== 0 ||
        header.readUInt32BE(32) !== 0 || (version === 3 && (header.readBigUInt64BE(72) & 4n) !== 0n) ||
        size === 0n || size > 1024n * BigInt(GiB)) {
      throw failure('ERR_OHOS_QEMU_IMAGE_FORMAT', 'Expected a standalone unencrypted QCOW2 image without backing or external data files');
    }
    return Number(size);
  } finally {
    await file.close();
  }
}

async function copyFrom(source, target, limit = Infinity) {
  const { file, info } = await regularFile(source);
  try {
    if (!info.size || info.size > limit) throw failure('ERR_OHOS_QEMU_FILE_SIZE', 'QEMU file size is unsupported');
    const output = await open(target, 'wx', 0o600);
    try {
      const chunk = Buffer.allocUnsafe(1024 * 1024);
      for (let offset = 0; offset < info.size;) {
        const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, info.size - offset), offset);
        if (!bytesRead) throw failure('ERR_OHOS_QEMU_FILE_CHANGED', 'The QEMU source file changed while copying');
        await output.writeFile(chunk.subarray(0, bytesRead));
        offset += bytesRead;
      }
      await output.sync();
    } finally {
      await output.close();
    }
  } finally {
    await file.close();
  }
}

async function readRecord(path) {
  const opened = await regularFile(path, true).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!opened) return;
  try {
    if (opened.info.size > 8192) throw new TypeError('QEMU storage record exceeds its size limit');
    const value = JSON.parse(await opened.file.readFile('utf8'));
    if (value?.version !== 1) throw new TypeError('Unsupported QEMU storage record version');
    return value;
  } catch (cause) {
    throw Object.assign(failure('ERR_OHOS_QEMU_STORE_RECORD', 'Invalid QEMU storage record'), { cause });
  } finally {
    await opened.file.close();
  }
}

// A profile publication is a rename, so readers see one complete version even
// while the owner holds the VM's exclusive disk lock.
export async function readStoredQemuProfile(directory) {
  return normalizeQemuProfile((await readRecord(join(stablePath(directory), 'profile.json')))?.profile);
}

async function exists(path) {
  try { await lstat(path); return true; }
  catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
}

async function syncDirectory(path) {
  const handle = await open(path, readFlags | constants.O_DIRECTORY);
  try { await handle.sync(); } finally { await handle.close(); }
}

// Only the engine owner supplies this private root and image-tool capability.
// Import/export paths come from the app's authorized file staging, never jobs.
export async function openQemuStorage({ directory, imageTool, lockExclusive = linuxHostLock() }) {
  if (typeof imageTool !== 'function') throw new TypeError('A trusted image tool is required');
  stablePath(directory);
  const { root, lock, verifyRoot } = await lockLinuxStorage(directory, lockExclusive);
  const profilePath = join(directory, 'profile.json');
  const dirtyPath = join(directory, 'active.json');
  const bootPath = join(directory, 'custom-boot.json');
  const initPath = join(directory, 'user-initialization.json');
  const identityPath = join(directory, 'identity.json');
  let profile, instanceId, lastBoot, dirty, boot, active, closing, operating = false;

  const diskPath = (role, distro = profile.distro) => {
    if (role === 'system') return join(directory, `system-${distro}.qcow2`);
    if (role === 'user') return join(directory, 'user.qcow2');
    throw new TypeError('Select the QEMU system disk or user disk');
  };
  const systemIdentity = (distro = profile.distro) => join(directory, `system-${distro}.identity.json`);

  async function scratch(operation, parent = directory) {
    const stage = await mkdtemp(join(parent, '.qemu-pending-'));
    try { return await operation(stage); }
    finally { await rm(stage, { recursive: true, force: true }); }
  }

  async function record(target, data) {
    await scratch(async stage => {
      const path = join(stage, 'record');
      const handle = await open(path, 'wx', 0o600);
      try { await handle.writeFile(JSON.stringify({ version: 1, ...data }) + '\n'); await handle.sync(); }
      finally { await handle.close(); }
      await verifyRoot();
      await rename(path, target);
      await root.sync();
    });
  }

  async function tool(args, code = 'ERR_OHOS_QEMU_IMAGE_TOOL') {
    const result = await imageTool(Object.freeze(args));
    if (result?.code !== 0) {
      throw Object.assign(failure(code, `QEMU image operation ${args[0]} failed`), { exitCode: result?.code });
    }
  }

  async function checked(path, privateFile = true) {
    const virtualSize = await standaloneQcow2Size(path, privateFile);
    await tool(['check', '-f', 'qcow2', path], 'ERR_OHOS_QEMU_RECOVERY_REQUIRED');
    return virtualSize;
  }

  async function prepareOutput(path) {
    const { file } = await regularFile(path);
    try { await file.chmod(0o600); await file.sync(); }
    finally { await file.close(); }
    return checked(path);
  }

  async function publishOutput(work, target, { replace = false, identityFile } = {}) {
    const size = await prepareOutput(work);
    await verifyRoot();
    // All writers of this private directory hold the same flock. Rename keeps
    // only one link even if the engine exits before scratch cleanup.
    if (!replace && await exists(target)) throw failure('ERR_OHOS_QEMU_DISK_EXISTS', 'Explicit disk replacement is required');
    if (identityFile) await record(identityFile, { disk: await fileIdentity(work) });
    await rename(work, target);
    await root.sync();
    return size;
  }

  async function fileIdentity(path) {
    const info = await lstat(path, { bigint: true });
    return { dev: String(info.dev), ino: String(info.ino) };
  }

  async function matchesDiskRecord(identityFile, path) {
    const disk = (await readRecord(identityFile))?.disk;
    if (!disk) return false;
    const current = await fileIdentity(path);
    return disk.dev === current.dev && disk.ino === current.ino;
  }

  async function exclusive(operation, lease) {
    if (closing) throw failure('ERR_OHOS_QEMU_STORE_CLOSED', 'QEMU storage is closed');
    if (operating || (active && active !== lease)) throw failure('ERR_OHOS_QEMU_STORAGE_BUSY', 'QEMU storage is already in use');
    operating = true;
    try { await verifyRoot(); return await operation(); }
    finally { operating = false; }
  }

  async function converted(role, source, { replace = false, provision = false } = {}) {
    const target = diskPath(role);
    if (await exists(target)) {
      if (provision) return standaloneQcow2Size(target, true);
      if (!replace) throw failure('ERR_OHOS_QEMU_DISK_EXISTS', 'Explicit disk replacement is required');
      // Keep the selected pathname when validation or conversion fails.
      const { file } = await regularFile(target, true);
      await file.close();
    }
    return scratch(async stage => {
      const input = join(stage, 'import.qcow2'), output = join(stage, 'disk.qcow2');
      await copyFrom(source, input);
      await checked(input);
      await tool(['convert', '-f', 'qcow2', '-O', 'qcow2', input, output]);
      return publishOutput(output, target, { replace,
        identityFile: provision && profile.distro !== 'custom' ? systemIdentity() : undefined });
    });
  }

  async function authorizedDestination(destination) {
    const path = stablePath(destination);
    const local = relative(directory, path);
    if (!local || (!isAbsolute(local) && local !== '..' && !local.startsWith(`..${sep}`))) {
      throw new TypeError('Export destination must be outside the QEMU storage directory');
    }
    if (await realpath(dirname(path)) !== dirname(path)) throw new TypeError('Export parent must be canonical');
    return path;
  }

  async function exportTo(target, destination, prepare) {
    const output = await authorizedDestination(destination);
    return scratch(async stage => {
      const work = join(stage, 'backup.qcow2');
      await prepare(target, work);
      await link(work, output);
      await syncDirectory(dirname(output));
    }, dirname(output));
  }

  async function closeHandles() {
    try { await root.close(); } finally { await lock.close(); }
  }

  async function saveProfile(input) {
    const next = normalizeQemuProfile({ ...profile, ...input });
    await record(profilePath, { profile: next });
    profile = next;
    return profile;
  }

  try {
    for (const name of await readdir(directory)) {
      if (/^\.qemu-pending-[A-Za-z0-9]{6}$/.test(name)) await rm(join(directory, name), { recursive: true, force: true });
    }
    const identity = await readRecord(identityPath);
    if (identity) {
      if (typeof identity.instanceId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(identity.instanceId)) {
        throw failure('ERR_OHOS_QEMU_STORE_RECORD', 'Invalid QEMU storage identity');
      }
      instanceId = identity.instanceId;
    } else {
      instanceId = randomUUID();
      await record(identityPath, { instanceId });
    }
    profile = await readStoredQemuProfile(directory);
    lastBoot = await readRecord(dirtyPath);
    if (lastBoot && (normalizeQemuProfile({ distro: lastBoot.distro }).distro !== lastBoot.distro ||
        typeof lastBoot.epoch !== 'string' || !/^[a-f0-9]{64}$/.test(lastBoot.epoch) || typeof lastBoot.clean !== 'boolean' ||
        (lastBoot.hasUserDisk !== undefined && typeof lastBoot.hasUserDisk !== 'boolean'))) {
      throw failure('ERR_OHOS_QEMU_STORE_RECORD', 'Invalid QEMU shutdown marker');
    }
    dirty = lastBoot?.clean === false ? lastBoot : undefined;
    boot = await readRecord(bootPath);
    if (boot && (typeof boot.name !== 'string' || !/^boot-[a-f0-9]{64}$/.test(boot.name) || typeof boot.hasInitrd !== 'boolean')) {
      throw failure('ERR_OHOS_QEMU_STORE_RECORD', 'Invalid custom QEMU boot record');
    }
  } catch (cause) {
    await closeHandles();
    throw cause;
  }

  return Object.freeze({
    instanceId,
    readProfile: () => profile,
    get recoveryNeeded() { return !!dirty && !active; },
    writeProfile: input => exclusive(() => saveProfile(input)),
    forgetSystemShareTrust: () => exclusive(() => record(systemIdentity(), { disk: null })),
    provisionSystem: source => exclusive(() => converted('system', source, { provision: true })),
    provisionUser: () => exclusive(async () => {
      const path = diskPath('user');
      if (await exists(path)) { await standaloneQcow2Size(path, true); return false; }
      await scratch(async stage => {
        const work = join(stage, 'disk.qcow2');
        await tool(['create', '-f', 'qcow2', work, `${profile.sizeGiB}G`]);
        await publishOutput(work, path, { identityFile: initPath });
      });
      return true;
    }),
    importImage: (role, source, options) => exclusive(() => converted(role, source, options)),
    exportImage: (role, destination) => exclusive(() => exportTo(diskPath(role), destination, async (source, output) => {
      await checked(source);
      await tool(['convert', '-f', 'qcow2', '-O', 'qcow2', source, output]);
      await prepareOutput(output);
    })),
    resizeUser: sizeGiB => exclusive(async () => {
      if (!validQemuDiskSize(sizeGiB)) throw new TypeError('Invalid QEMU user disk size');
      const target = diskPath('user');
      if (!await exists(target)) { await saveProfile({ sizeGiB }); return null; }
      const virtualSize = await checked(target);
      if (sizeGiB * GiB < virtualSize) throw failure('ERR_OHOS_QEMU_DISK_SHRINK', 'The QEMU user disk can only grow');
      if (sizeGiB * GiB > virtualSize) {
        if (await matchesDiskRecord(initPath, target)) {
          throw failure('ERR_OHOS_QEMU_USER_UNINITIALIZED', 'Boot the VM to initialize the user disk before growing it');
        }
        await scratch(async stage => {
          const work = join(stage, 'grow.qcow2');
          await tool(['convert', '-f', 'qcow2', '-O', 'qcow2', target, work]);
          await tool(['resize', '-f', 'qcow2', work, `${sizeGiB}G`]);
          await publishOutput(work, target, { replace: true });
        });
      }
      await saveProfile({ sizeGiB });
      return sizeGiB * GiB;
    }),
    check: () => exclusive(async () => ({
      systemBytes: await checked(diskPath('system', dirty?.distro)),
      userBytes: (await exists(diskPath('user'))) ? await checked(diskPath('user')) : null,
      uncleanShutdown: !!dirty,
    })),
    recoverImage: (role, backupDestination) => exclusive(async () => {
      const target = diskPath(role, dirty?.distro);
      const identityFile = role === 'system' && await matchesDiskRecord(systemIdentity(dirty?.distro), target)
        ? systemIdentity(dirty?.distro) : undefined;
      // Store a user-selected unmodified backup before attempting repair. QEMU
      // may discard corrupt metadata, so repair is never run on the live file.
      await exportTo(target, backupDestination, copyFrom);
      return scratch(async stage => {
        const work = join(stage, 'repair.qcow2');
        await copyFrom(target, work);
        await standaloneQcow2Size(work, true);
        await tool(['check', '-r', 'all', '-f', 'qcow2', work]);
        return publishOutput(work, target, { replace: true, identityFile });
      });
    }),
    configureBoot: ({ kernel, initrd }) => exclusive(async () => {
      const name = `boot-${token()}`;
      const currentDirectory = join(directory, name);
      await mkdir(currentDirectory, { mode: 0o700 });
      try {
        const target = join(currentDirectory, 'Image');
        await copyFrom(kernel, target, 256 * 1024 * 1024);
        const { file } = await regularFile(target, true);
        try {
          const value = Buffer.alloc(4);
          if ((await file.read(value, 0, 4, 56)).bytesRead !== 4 || !value.equals(kernelMagic)) {
            throw failure('ERR_OHOS_QEMU_KERNEL_FORMAT', 'A raw ARM64 Linux Image is required');
          }
        } finally { await file.close(); }
        if (initrd) await copyFrom(initrd, join(currentDirectory, 'initrd'), 512 * 1024 * 1024);
        await syncDirectory(currentDirectory);
        const next = { name, hasInitrd: !!initrd };
        await record(bootPath, next);
        const previous = boot;
        boot = next;
        if (previous) await rm(join(directory, previous.name), { recursive: true, force: true });
      } catch (cause) {
        // A rename followed by a failed directory sync may already be visible.
        // Keep that generation available, and let the next open read the record.
        const selected = await readRecord(bootPath).catch(() => ({ name }));
        if (selected?.name !== name) await rm(currentDirectory, { recursive: true, force: true });
        else boot = selected;
        throw cause;
      }
    }),
    beginBoot: ({ maintenance = false } = {}) => exclusive(async () => {
      if (typeof maintenance !== 'boolean') throw new TypeError('Invalid QEMU maintenance flag');
      const systemDisk = diskPath('system');
      const userDisk = maintenance ? undefined : diskPath('user');
      await standaloneQcow2Size(systemDisk, true);
      if (userDisk) await standaloneQcow2Size(userDisk, true);
      if (dirty) {
        await checked(diskPath('system', dirty.distro));
        if (dirty.hasUserDisk !== false) await checked(diskPath('user'));
      }
      const assets = boot ? { kernel: join(directory, boot.name, 'Image'),
        ...(boot.hasInitrd ? { initrd: join(directory, boot.name, 'initrd') } : {}) } : {};
      for (const path of Object.values(assets)) {
        const { file } = await regularFile(path, true);
        await file.close();
      }
      const userDiskNeedsFormat = !maintenance && await matchesDiskRecord(initPath, userDisk);
      // User-supplied boot code can read every offered device before starting
      // the Agent. Only a bundled system without a custom kernel gets exports.
      const systemShareTrusted = !maintenance && !boot && profile.distro !== 'custom' &&
        await matchesDiskRecord(systemIdentity(), systemDisk);
      const epoch = token(), lease = { epoch, distro: profile.distro, hasUserDisk: !maintenance };
      const bootMode = lastBoot ? 'resume' : 'install';
      await record(dirtyPath, { ...lease, clean: false });
      lastBoot = dirty = active = lease;
      return Object.freeze({ instanceId, bootMode, systemDisk, userDisk, profile, epoch, maintenance, userDiskNeedsFormat, systemShareTrusted, ...assets,
        // Call after the trusted guest initialization has mounted the user disk.
        userDiskReady: () => exclusive(async () => {
          if (active !== lease) throw new TypeError('Current QEMU boot lease required');
          if (userDiskNeedsFormat && await matchesDiskRecord(initPath, userDisk)) await record(initPath, { disk: null });
        }, lease),
        // Invoke only after the native child has retired, including on abort.
        finish: ({ clean }) => exclusive(async () => {
          if (active !== lease || typeof clean !== 'boolean') throw new TypeError('Current QEMU boot lease and close status required');
          if (clean) { await record(dirtyPath, { ...lease, clean: true }); dirty = undefined; }
          active = undefined;
        }, lease),
      });
    }),
    close() {
      if (active || operating) throw failure('ERR_OHOS_QEMU_STORAGE_BUSY', 'Retire QEMU before closing its storage');
      return closing ??= closeHandles();
    },
  });
}
