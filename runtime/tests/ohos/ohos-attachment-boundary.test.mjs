import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, link, mkdir, mkdtemp, open, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const permissions = { skip: process.platform === 'win32' || process.getuid?.() === 0
  ? 'requires non-root POSIX directory permissions' : false };
const publication = Symbol.for('dsh.go.ohos.publication');

test('HarmonyOS stages file uploads below the private home when a higher directory is traverse-only', permissions, async t => {
  const prefix = process.env.DSH_TEST_PREFIX ?? process.env.DSH_PREFIX;
  if (!prefix) throw new Error('Set DSH_TEST_PREFIX or DSH_PREFIX to a prepared HarmonyOS runtime');
  const load = name => import(pathToFileURL(join(resolve(prefix), 'node_modules/@deepseek-ai', name, 'lib/index.js')));
  const [{ Context }, { LocalAttachmentStore }] = await Promise.all([load('cordis'), load('dsh-attachment-local')]);
  const scratch = await mkdtemp(join(tmpdir(), 'ohos-attachment-boundary-'));
  const outside = join(scratch, 'traverse-only');
  const hostHome = join(outside, 'files', 'runtime', 'rootfs', 'root');
  const home = join(hostHome, '.dsh');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const previousHome = process.env.HOME;
  const previousPublication = Object.getOwnPropertyDescriptor(globalThis, publication);
  const ctx = new Context();
  t.after(async () => {
    Object.defineProperty(process, 'platform', platform);
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousPublication === undefined) delete globalThis[publication];
    else Object.defineProperty(globalThis, publication, previousPublication);
    try { await ctx.fiber.dispose(); }
    finally {
      await chmod(outside, 0o700);
      await rm(scratch, { recursive: true, force: true });
    }
  });

  await mkdir(home, { recursive: true });
  await chmod(outside, 0o111);
  await assert.rejects(open(outside, 'r'), { code: 'EACCES' });
  Object.defineProperty(process, 'platform', { value: 'openharmony' });
  process.env.HOME = hostHome;
  // Linux uses the same no-replacement link fast path as the native publisher.
  globalThis[publication] = { protocolVersion: 1, publish: link };
  await ctx.plugin(LocalAttachmentStore, { dshHome: home }).await();

  const chunk = Buffer.alloc(64 * 1024, 0xa5);
  const chunks = 48;
  const ref = await ctx.attachments.saveFileStream({
    name: 'synthetic.zip',
    data: (async function* () { for (let index = 0; index < chunks; index++) yield chunk; })(),
  });
  const stored = [];
  for await (const bytes of ctx.attachments.readFileStream(ref)) stored.push(bytes);
  assert.equal(ref.bytes, chunk.length * chunks);
  assert.deepEqual(Buffer.concat(stored), Buffer.concat(Array(chunks).fill(chunk)));
  assert.deepEqual(await readdir(join(home, 'attachments', 'v1', 'tmp')), []);
});
