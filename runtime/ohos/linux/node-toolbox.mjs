import { constants, createReadStream, closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { nodeBundle, nodeBundleHash, packageEntries } from './packages.mjs';

export async function restoreNodeToolbox(vault, workspace) {
  const release = (await packageEntries(vault)).find(item => item.name === nodeBundle);
  if (!release) return;
  if (!workspace || await realpath(workspace) !== workspace || release.sha256 !== nodeBundleHash) {
    throw new Error('Invalid Node toolbox cache');
  }
  const target = join(workspace, 'dsh-toolbox-node');
  try {
    if (!(await lstat(target)).isDirectory()) throw new Error('Node toolbox destination exists');
    return;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const path = join(vault, 'packages', '.entry-' + nodeBundle, nodeBundle);
  const source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let stage;
  const opened = new Set();
  try {
    const hash = createHash('sha256');
    const stream = () => createReadStream('', { fd: source.fd, start: 0, autoClose: false });
    for await (const bytes of stream()) hash.update(bytes);
    if (hash.digest('hex') !== nodeBundleHash) throw new Error('Node toolbox checksum differs');
    const { Unzip, UnzipInflate } = await import('fflate');
    stage = await mkdtemp(join(workspace, '.dsh-node-pending-'));
    const unzip = new Unzip(entry => {
      const parts = entry.name.split('/');
      if (parts.shift() !== 'dsh-toolbox-node') throw new Error('Invalid Node toolbox entry');
      if (parts.at(-1) === '') parts.pop();
      if (parts.some(component => component === '.' || component === '..' || !component || /[\\\0]/.test(component))) {
        throw new Error('Invalid Node toolbox entry');
      }
      const output = join(stage, ...parts);
      if (entry.name.endsWith('/')) {
        mkdirSync(output, { recursive: true, mode: 0o700 });
        return;
      }
      mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
      const file = openSync(output, 'wx', 0o600);
      opened.add(file);
      entry.ondata = (error, data, final) => {
        if (error) throw error;
        if (data.length) {
          let position = 0;
          while (position < data.length) position += writeSync(file, data, position, data.length - position);
        }
        if (final) { closeSync(file); opened.delete(file); }
      };
      entry.start();
    });
    unzip.register(UnzipInflate);
    for await (const bytes of stream()) unzip.push(bytes);
    unzip.push(new Uint8Array(), true);
    if (opened.size) throw new Error('Node toolbox archive is incomplete');
    await mkdir(target, { mode: 0o700 });
    try { await rename(stage, target); }
    catch (error) { await rm(target, { recursive: false, force: true }).catch(() => {}); throw error; }
  } finally {
    for (const file of opened) closeSync(file);
    await source.close();
    if (stage) await rm(stage, { recursive: true, force: true });
  }
}
