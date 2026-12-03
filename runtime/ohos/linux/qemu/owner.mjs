import { createReadStream } from 'node:fs';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { failure } from '../controller.mjs';
import { openQemuStorage } from '../qemu-storage.mjs';
import { createQemuRuntime } from './runtime.mjs';
import { loadQemuWorker, qemuImageTool } from './session.mjs';

export const qemuStorageDirectory = paths => join(dirname(paths.directory), 'qemu-arm64');

export function qemuStorage(paths, binding = loadQemuWorker(paths.nativeLibraryDirectory)) {
  return openQemuStorage({ directory: qemuStorageDirectory(paths), imageTool: qemuImageTool(binding) });
}

async function verifiedAsset(directory, record, name, signal) {
  if (record?.path !== name || !Number.isSafeInteger(record.bytes) || record.bytes <= 0
    || !/^[a-f0-9]{64}$/.test(record.sha256)) throw failure('ERR_OHOS_QEMU_ASSETS', 'Invalid QEMU asset metadata');
  const path = join(directory, name);
  if ((await stat(path)).size !== record.bytes) throw failure('ERR_OHOS_QEMU_ASSETS', 'QEMU asset size mismatch');
  const hash = createHash('sha256');
  for await (const data of createReadStream(path, { signal })) hash.update(data);
  if (hash.digest('hex') !== record.sha256) throw failure('ERR_OHOS_QEMU_ASSETS', 'QEMU asset digest mismatch');
  return path;
}

export class QemuInstallationOwner {
  state = 'idle';
  mode = null;
  sharing = false;
  #options;
  #abort = new AbortController();
  #storage;
  #lease;
  #backend;
  #retired;
  #install;
  #disposal;
  constructor(options) { this.#options = options; }
  get persistentInstanceId() { return this.#lease?.instanceId ?? null; }
  get bootMode() { return this.#lease?.bootMode ?? null; }
  get nativeOwnerCreated() { return this.#backend !== undefined; }

  install({ signal } = {}) {
    if (this.#install) return this.#install;
    const ownSignal = signal ? AbortSignal.any([this.#abort.signal, signal]) : this.#abort.signal;
    this.#install = this.#open(ownSignal);
    return this.#install;
  }

  async #open(signal) {
    const { paths, assetsDirectory, onProgress, onProfile, exports, allowJit, maintenance } = this.#options;
    signal.throwIfAborted();
    const binding = loadQemuWorker(paths.nativeLibraryDirectory);
    this.#storage = await qemuStorage(paths, binding);
    this.state = 'preparing';
    onProgress({ stage: 'prepare-start' });
    const profile = this.#storage.readProfile();
    onProfile(profile);
    if (maintenance && profile.network !== 'nat') {
      throw failure('ERR_OHOS_QEMU_UPDATE_NETWORK', 'Package updates require QEMU NAT');
    }
    const manifest = JSON.parse(await readFile(join(assetsDirectory, 'manifest.json'), { encoding: 'utf8', signal }));
    if (manifest.version !== 1) throw failure('ERR_OHOS_QEMU_ASSETS', 'Unsupported QEMU assets');
    if (manifest.systems?.[profile.distro]) {
      const name = `system-${profile.distro}.qcow2`;
      const system = await verifiedAsset(assetsDirectory, manifest.systems[profile.distro], name, signal);
      await this.#storage.provisionSystem(system);
    }
    if (!maintenance) await this.#storage.provisionUser();
    const kernel = await verifiedAsset(assetsDirectory, manifest.kernel, 'kernel-aarch64.bin', signal);
    const temporaryRoot = join(qemuStorageDirectory(paths), 'spill');
    await mkdir(temporaryRoot, { mode: 0o700, recursive: true });
    signal.throwIfAborted();
    if (maintenance) await this.#storage.forgetSystemShareTrust();
    this.#lease = await this.#storage.beginBoot({ maintenance: !!maintenance });
    const allowedExports = !maintenance && this.#lease.systemShareTrusted && profile.shareWorkspace ? exports : [];
    this.sharing = allowedExports.length > 0;
    let mode = allowJit && profile.jit !== 'tci' ? 'jit' : 'tci';
    this.state = 'booting';
    onProgress({ stage: 'boot-start' });
    const start = () => {
      const backend = createQemuRuntime({ lease: this.#lease, kernel, temporaryRoot, exports: allowedExports, binding, mode, maintenance,
        onRetired: receipt => { this.#retired = receipt; } });
      this.#retired = undefined;
      this.#backend = backend;
      return this.#waitForOpening(signal);
    };
    try { await start(); }
    catch (cause) {
      await this.#backend?.dispose().catch(() => {});
      // The worker emits these markers before it can open either disk.
      if (mode !== 'jit' || !['J', 'L'].includes(this.#retired) || signal.aborted) throw cause;
      mode = 'tci';
      await start();
    }
    if (!maintenance) await this.#lease.userDiskReady?.();
    this.state = 'active';
    this.mode = mode;
    onProgress({ stage: 'opened-private-guest' });
    return { backend: this.#backend };
  }

  async #waitForOpening(signal) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
    deadline.throwIfAborted();
    const waiting = Promise.withResolvers();
    const abort = () => waiting.reject(deadline.reason);
    deadline.addEventListener('abort', abort, { once: true });
    try { await Promise.race([this.#backend.opened, waiting.promise]); }
    finally { deadline.removeEventListener('abort', abort); }
  }

  dispose() {
    if (this.#disposal) return this.#disposal;
    this.#abort.abort(failure('ABORT_ERR', 'QEMU owner stopped'));
    return this.#disposal = this.#close();
  }

  async #close() {
    await this.#install?.catch(() => {});
    let closed, releaseError;
    try { closed = await this.#backend?.dispose(); }
    catch (cause) { releaseError = cause; }
    let resourcesRetired = !this.#backend || this.#retired !== undefined;
    const clean = !!closed?.guestClose && this.#retired === '0';
    let checkpoint = false;
    if (resourcesRetired) {
      try {
        await this.#lease?.finish({ clean });
        checkpoint = clean;
      } catch (cause) { releaseError ??= cause; }
      try { await this.#storage?.close(); }
      catch (cause) { releaseError ??= cause; resourcesRetired = false; }
    }
    this.state = resourcesRetired ? 'stopped' : 'quarantined';
    return {
      resourcesRetired, filesRemoved: false, dataRetained: !!this.#storage,
      ownerQuarantined: !resourcesRetired,
      native: this.#backend ? { joined: this.#retired !== undefined, retirementError: !resourcesRetired, apiResult: clean ? 0 : null } : null,
      guestClose: closed?.guestClose ?? null, cleanCheckpoint: checkpoint, releaseError,
    };
  }
}
