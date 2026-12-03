import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import test from 'node:test';
import { encodeWorkspaceSnapshot, receiveWorkspaceOutputs } from '../../ohos/process/files/native-workspace-snapshot.mjs';

const native = fileURLToPath(new URL('../../ohos/native-tools/', import.meta.url));
const grant = { id: 'test', generation: 1 };
const file = Buffer.from([0x00, 0xff, 0xfe, 0x0a]);
const metadata = (properties = {}) => ({
  schemaVersion: 1, type: 2, isDirectory: true, size: 0, dev: 2, ino: 3,
  mtimeSec: 7, mtimeNsec: 0, ctimeSec: 9, ctimeNsec: 0, ...properties,
});
const fixture = (overrides = {}) => ({
  async readdir(path) { return path === '/' ? ['数据'] : ['输入.bin']; },
  async lstatExact(path) {
    return path === '/数据/输入.bin'
      ? metadata({ type: 1, isDirectory: false, isFile: true, size: file.length, mode: 0o4755 })
      : metadata();
  },
  async *readFileChunks() { yield file.subarray(0, 2); yield file.subarray(2); },
  ...overrides,
});
async function encode(fs, signal, inventory) {
  const parts = [];
  for await (const part of encodeWorkspaceSnapshot(fs, grant, { signal, inventory })) parts.push(part);
  return Buffer.concat(parts);
}
function compileDecoder(path) {
  const build = spawnSync(process.env.DSH_TEST_CC ?? 'cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-I', native,
    join(native, 'workspace_snapshot.c'), '-x', 'c', '-', '-o', path], { encoding: 'utf8', input: `
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include "workspace_snapshot.h"

int main(int argc, char **argv) {
    if (argc != 3 || DshImportWorkspace(STDIN_FILENO, argv[1], argv[2])) return 125;
    char *cwd = getcwd(NULL, 0);
    if (!cwd) return 125;
    puts(cwd);
    free(cwd);
    return 0;
}
` });
  assert.ifError(build.error);
  assert.equal(build.status, 0, build.stderr);
}
function decode(input, parent, cwd = '') {
  return spawnSync(join(parent, 'decoder'), [parent, cwd], { input, encoding: 'utf8' });
}

test('workspace snapshot preserves Unicode paths, binary data and user execution permission', { skip: process.platform === 'win32' }, async t => {
  const parent = mkdtempSync(join(tmpdir(), 'dsh-workspace-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  compileDecoder(join(parent, 'decoder'));
  const result = decode(await encode(fixture()), parent, '数据');
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const path = join(result.stdout.trim(), '输入.bin');
  assert.deepEqual(readFileSync(path), file);
  assert.equal(statSync(path).mode & 0o7777, 0o700);
});

test('workspace snapshot rejects traversal and links before reading any file', async () => {
  await assert.rejects(encode(fixture({ async readdir() { return ['..']; } })), { code: 'ERR_WORKSPACE_PATH' });
  await assert.rejects(encode(fixture({
    async lstatExact(path) {
      return path === '/' ? metadata() : metadata({ type: 3, isDirectory: false, isSymbolicLink: true });
    },
  })), { code: 'ERR_WORKSPACE_SCOPE_UNSUPPORTED' });
});

test('workspace snapshot rejects a file changed during transfer and respects cancellation', async () => {
  let observations = 0;
  await assert.rejects(encode(fixture({
    async lstatExact(path) {
      return path === '/数据/输入.bin'
        ? metadata({ type: 1, size: 4, isFile: true, isDirectory: false, ctimeNsec: observations++ })
        : metadata();
    },
  })), { code: 'ERR_WORKSPACE_CHANGED' });
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(encode(fixture(), stop.signal), { name: 'AbortError' });
});

test('complete snapshots describe new paths, checked edits and reverse-order deletions', async () => {
  const original = new Map();
  const before = await encode(fixture(), undefined, original);
  const name = Buffer.from('数据/结果.txt');
  const label = Buffer.alloc(7);
  label[0] = 2;
  label.writeUInt16BE(name.length, 1);
  label.writeUInt32BE(file.length, 3);
  const change = Buffer.concat([before.subarray(0, -7), label, name, file, before.subarray(-7)]);
  const read = bytes => receiveWorkspaceOutputs(Readable.from([bytes.subarray(0, 3), bytes.subarray(3)]), original);
  assert.deepEqual(await read(change), [{ path: '数据/结果.txt', kind: 2, data: file }]);
  assert.deepEqual(await read(before), []);
  await assert.rejects(read(change.subarray(0, -1)), { code: 'ERR_OHOS_NATIVE_OUTPUT' });
  assert.deepEqual(await read(Buffer.from('DSHWS1\n\0\0\0\0\0\0\0')), [
    { path: '数据/输入.bin', before: original.get('数据/输入.bin') },
    { path: '数据', before: original.get('数据') },
  ]);
  const replaced = Buffer.from(before);
  replaced[replaced.length - 8] ^= 1;
  assert.deepEqual(await read(replaced), [{ path: '数据/输入.bin', kind: 3,
    data: Buffer.from([0x00, 0xff, 0xfe, 0x0b]), before: original.get('数据/输入.bin') }]);
});

test('decoder cleans interrupted, duplicate and malformed imports', { skip: process.platform === 'win32' }, async t => {
  const parent = mkdtempSync(join(tmpdir(), 'dsh-workspace-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  compileDecoder(join(parent, 'decoder'));
  const complete = await encode(fixture());
  const traversal = Buffer.from(complete);
  traversal.fill(0x2f, 14, 15);
  for (const data of [complete.subarray(0, -1), traversal, Buffer.concat([complete, Buffer.from([1])]),
    Buffer.concat([complete.subarray(0, -7), complete.subarray(7)])]) {
    const result = decode(data, parent);
    assert.ifError(result.error);
    assert.equal(result.status, 125, result.stderr);
    assert.deepEqual(readdirSync(parent), ['decoder']);
  }
  const outside = decode(complete, parent, '数据/..');
  assert.equal(outside.status, 125, outside.stderr);
  assert.deepEqual(readdirSync(parent), ['decoder']);
});
