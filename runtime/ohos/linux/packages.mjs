import { constants } from 'node:fs';
import { lstat, mkdtemp, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { copyDisk, directory } from './vault.mjs';

const namePattern = /^(?:[A-Za-z0-9][A-Za-z0-9._+-]{0,150}\.(?:whl|apk)|dsh-toolbox-node\.zip)$/;
export const nodeBundle = 'dsh-toolbox-node.zip';
export const nodeBundleHash = 'ef9ef005d1c7554967d647e53430f0bd244a1c5a9131cce32476464a4433908f';
const digestPattern = /^[a-f0-9]{64}$/;
const prefix = '.entry-';
const limit = 96;
const fail = message => Object.assign(new Error(message), { code: 'ERR_OHOS_LINUX_PACKAGE_CACHE' });

async function packagesDirectory(vault) {
  await directory(vault);
  return directory(join(vault, 'packages'));
}

export async function packageEntries(vault) {
  const root = await packagesDirectory(vault);
  const names = (await readdir(root)).filter(name => name.startsWith(prefix)).map(name => name.slice(prefix.length)).sort();
  if (names.length > limit || names.some(name => !namePattern.test(name))) throw fail('Invalid package cache');
  return Promise.all(names.map(async name => {
    const path = join(root, prefix + name);
    if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) throw fail('Invalid package entry');
    const receipt = await open(join(path, 'sha256'), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await receipt.stat();
      if (!info.isFile() || info.size !== 64) throw fail('Invalid package receipt');
      const sha256 = await receipt.readFile('utf8');
      if (!digestPattern.test(sha256)) throw fail('Invalid package receipt');
      return { name, sha256 };
    } finally { await receipt.close(); }
  }));
}

async function syncDirectory(path) {
  const fd = await open(path, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
  try { await fd.sync(); } finally { await fd.close(); }
}

export async function importPackage(vault, workspace, name, sha256) {
  if (!namePattern.test(name ?? '') || !digestPattern.test(sha256 ?? '')) throw fail('Invalid package name or SHA-256');
  if (name === nodeBundle && sha256 !== nodeBundleHash) throw fail('Invalid Node toolbox release');
  const root = await packagesDirectory(vault);
  const entries = await packageEntries(vault);
  const existing = entries.find(item => item.name === name);
  if (existing?.sha256 === sha256) return;
  if (existing || entries.length >= limit) throw fail('Package exists or cache is full');
  const inbox = join(workspace, 'dsh-linux-import');
  if (!(await lstat(inbox)).isDirectory() || await realpath(inbox) !== inbox) throw fail('Invalid package import directory');
  const source = await open(join(inbox, name), constants.O_RDONLY | constants.O_NOFOLLOW);
  let stage;
  try {
    const info = await source.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > 128 * 1024 * 1024) throw fail('Invalid package file');
    stage = await mkdtemp(join(root, '.pending-'));
    await copyDisk(source, join(stage, name), info.size, sha256);
    const receipt = await open(join(stage, 'sha256'), 'wx', 0o600);
    try { await receipt.writeFile(sha256); await receipt.sync(); } finally { await receipt.close(); }
    // UID mapping is provided by the fixed read-only 9P export. There are no
    // credentials in this directory. The containing vault remains private.
    await syncDirectory(stage);
    await rename(stage, join(root, prefix + name));
    await syncDirectory(root);
  } finally {
    await source.close();
    if (stage) await rm(stage, { recursive: true, force: true });
  }
}

export async function removePackage(vault, name) {
  if (!namePattern.test(name ?? '')) throw fail('Invalid package name');
  const root = await packagesDirectory(vault);
  const entry = (await packageEntries(vault)).find(item => item.name === name);
  if (!entry) return;
  const pending = join(root, '.removed-' + randomUUID());
  await rename(join(root, prefix + name), pending);
  await syncDirectory(root);
  await rm(pending, { recursive: true, force: true });
}
