import { constants, createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const sha256 = /^[a-f0-9]{64}$/;
const fail = (code, message) => Object.assign(new Error(message), { code });

export async function vaultDirectory(path) {
  await mkdir(path, { mode: 0o700 });
  return path;
}

export async function directory(path) {
  try { await vaultDirectory(path); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = await lstat(path);
  if (!stat.isDirectory() || await realpath(path) !== path || (stat.mode & 0o077) !== 0) {
    throw fail('ERR_OHOS_LINUX_VAULT_IDENTITY', 'Linux vault must be a private directory');
  }
  return path;
}

export async function copyDisk(source, destination, bytes, expected, signal) {
  const hash = createHash('sha256');
  let copied = 0;
  await pipeline(createReadStream('', { fd: source.fd, start: 0, autoClose: false }),
    new Transform({
      transform(chunk, _encoding, done) {
        copied += chunk.length;
        if (copied > bytes) return done(fail('ERR_OHOS_LINUX_BACKUP_INTEGRITY', 'Disk length changed during export'));
        hash.update(chunk);
        done(null, chunk);
      },
    }),
    createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal });
  const digest = hash.digest('hex');
  if (copied !== bytes || expected && digest !== expected) {
    throw fail('ERR_OHOS_LINUX_BACKUP_INTEGRITY', 'Disk length or checksum did not match');
  }
  const output = await open(destination, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { await output.sync(); } finally { await output.close(); }
  return digest;
}

async function syncDirectory(path) {
  const handle = await open(path, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}

async function disks(vault) {
  await directory(vault);
  return directory(join(vault, 'disks'));
}

export async function backUpDisk(vault, source, record) {
  const root = await disks(vault);
  const id = randomUUID();
  const staging = await mkdtemp(join(root, '.pending-'));
  try {
    const sha = await copyDisk(source, join(staging, 'disk.ext4'), record.target.bytes);
    const file = await open(join(staging, 'disk.json'), 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify({ id, created: Date.now(), instance: record.persistentInstanceId,
        assetIdentity: record.assetIdentity, assetComponents: record.assetComponents, bytes: record.target.bytes, sha256: sha }) + '\n');
      await file.sync();
    } finally { await file.close(); }
    await syncDirectory(staging);
    await rename(staging, join(root, id));
    await syncDirectory(root);
    return id;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function diskReceipt(root, id) {
  if (!uuid.test(id)) throw fail('ERR_OHOS_LINUX_BACKUP_ID', 'Invalid backup identity');
  const parent = join(root, id);
  if (!(await lstat(parent)).isDirectory() || await realpath(parent) !== parent) {
    throw fail('ERR_OHOS_LINUX_BACKUP_INTEGRITY', 'Backup directory is not canonical');
  }
  const file = await open(join(parent, 'disk.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
      if (!info.isFile() || info.size > 8192) throw fail('ERR_OHOS_LINUX_BACKUP_INTEGRITY', 'Invalid backup record');
    const value = JSON.parse(await file.readFile('utf8'));
    if (value.id !== id || !uuid.test(value.instance) || !sha256.test(value.assetIdentity) ||
        !sha256.test(value.sha256) || !Number.isSafeInteger(value.created) ||
        !Number.isSafeInteger(value.bytes) || value.bytes <= 0 || value.bytes > 4294967296 || value.bytes % 512) {
      throw fail('ERR_OHOS_LINUX_BACKUP_INTEGRITY', 'Invalid backup record');
    }
    return value;
  } finally { await file.close(); }
}

export async function listDiskBackups(vault) {
  const root = await disks(vault);
  const ids = (await readdir(root)).filter(id => uuid.test(id));
  const records = await Promise.all(ids.map(id => diskReceipt(root, id)));
  return records.sort((a, b) => b.created - a.created);
}

export async function restoreDisk(vault, id, compatible, destination, signal) {
  const root = await disks(vault);
  const value = await diskReceipt(root, id);
  if (!compatible(value)) throw fail('ERR_OHOS_LINUX_ASSET_GENERATION', 'Backup uses an unsupported Linux generation');
  const source = await open(join(root, id, 'disk.ext4'), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await source.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size !== value.bytes) {
      throw fail('ERR_OHOS_LINUX_BACKUP_INTEGRITY', 'Invalid backup disk');
    }
    await copyDisk(source, destination, value.bytes, value.sha256, signal);
    return value;
  } finally { await source.close(); }
}

export async function exportDisk(vault, id, workspace) {
  const root = await disks(vault);
  const record = await diskReceipt(root, id);
  const destination = join(workspace, 'dsh-linux-backups');
  try { await mkdir(destination, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (!(await lstat(destination)).isDirectory() || await realpath(destination) !== destination) {
    throw fail('ERR_OHOS_LINUX_VAULT_IDENTITY', 'Invalid backup export directory');
  }
  const stage = await mkdtemp(join(destination, '.pending-'));
  try {
    await restoreDisk(vault, id, value => value.assetIdentity === record.assetIdentity, join(stage, 'disk.ext4'));
    const file = await open(join(stage, 'disk.json'), 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(record) + '\n'); await file.sync(); } finally { await file.close(); }
    await syncDirectory(stage);
    await rename(stage, join(destination, id));
    await syncDirectory(destination);
  } finally { await rm(stage, { recursive: true, force: true }); }
}
