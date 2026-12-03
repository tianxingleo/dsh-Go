import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { STATUS_CODES } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { isMainThread } from 'node:worker_threads';
import { linuxHostPaths } from './host-paths.mjs';
import { deriveLinuxJobDiagnostic } from './job-diagnostics.mjs';
import { LinuxProxyPolicy, withoutInheritedProxy } from './proxy.mjs';
import { compatibleLinuxAssets } from './legacy-assets.mjs';
import { directory as checkedDirectory, exportDisk, listDiskBackups } from './vault.mjs';
import { importPackage, nodeBundle, packageEntries, removePackage } from './packages.mjs';

const route = '/dsh-go/v1/linux';
const fail = (code, message, status = 409) => Object.assign(new Error(message), { code, status });
const requestError = message => fail('ERR_OHOS_LINUX_REQUEST', message, 400);
const codeOf = cause => /^[A-Z][A-Z0-9_]{0,127}$/.test(cause?.code ?? '') ? cause.code : 'ERR_OHOS_LINUX_CONTROL';
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const bounded = (value, limit, nul = false) => typeof value === 'string' && Buffer.byteLength(value) <= limit && (nul || !value.includes('\0'));
// A routed command that cannot run ends with this shell status and message.
const routed = (exitCode, code, message) => Object.assign(new Error(message), { code, exitCode });
const settings = '设置 · 能力 · Linux 环境';
const emptyOutput = () => ({ encoding: 'base64', data: '', totalBytes: 0, retainedBytes: 0, truncated: false });
const output = collector => {
  if (!collector) return emptyOutput();
  const { bytes, totalBytes } = collector.snapshot();
  return { encoding: 'base64', data: bytes.toString('base64'), totalBytes,
    retainedBytes: bytes.length, truncated: totalBytes > bytes.length };
};
const noOwner = () => ({ resourcesRetired: true, filesRemoved: true, dataRetained: false,
  ownerQuarantined: false, native: null, releaseErrorCode: null, guestClose: null, cleanCheckpoint: false });
function nativeRetirement(native) {
  if (!native) return null;
  const result = { joined: native.joined === true, retirementError: native.retirementError, apiResult: native.apiResult };
  for (const key of ['joinAttempted', 'joinError', 'waitError']) if (Object.hasOwn(native, key)) result[key] = native[key];
  if (Object.hasOwn(native, 'stopNotification')) {
    const wake = native.stopNotification;
    result.stopNotification = plain(wake) ? { attempted: wake.attempted === true, notified: wake.notified === true,
      unnecessary: wake.unnecessary === true, errorCode: wake.errorCode } : null;
  }
  if (Object.hasOwn(native, 'fdRetirement')) {
    const fds = native.fdRetirement;
    result.fdRetirement = plain(fds) ? { retired: fds.retired === true, consoleError: fds.consoleError,
      wakeReadError: fds.wakeReadError, wakeWriteError: fds.wakeWriteError } : null;
  }
  if (Object.hasOwn(native, 'ramRetirement')) {
    const ram = native.ramRetirement;
    result.ramRetirement = plain(ram) ? { eligible: ram.eligible === true, attempted: ram.attempted === true,
      trackedBytes: ram.trackedBytes, eligibleBytes: ram.eligibleBytes,
      advisedBytes: ram.advisedBytes, errorCode: ram.errorCode } : null;
  }
  return result;
}
function retirement(value) {
  return { resourcesRetired: value.resourcesRetired === true, filesRemoved: value.filesRemoved === true,
    dataRetained: value.dataRetained === true, ownerQuarantined: value.ownerQuarantined === true,
    native: nativeRetirement(value.native),
    releaseErrorCode: value.releaseError ? codeOf(value.releaseError) : null,
    guestClose: value.guestClose ? { ...value.guestClose } : null, cleanCheckpoint: value.cleanCheckpoint === true };
}
function runRequest(body) {
  if (!Number.isSafeInteger(body.requestId) || body.requestId < 1 || !Array.isArray(body.argv) ||
      body.argv.length < 1 || body.argv.length > 128 || !body.argv[0] ||
      body.argv.some(value => !bounded(value, 8192)) ||
      body.argv.reduce((sum, value) => sum + Buffer.byteLength(value), 0) > 24576 || body.cwd !== '/workspace') {
    throw requestError('Expected bounded argv, requestId and explicit private guest cwd');
  }
  const env = body.env === undefined ? {} : body.env;
  const stdin = body.stdin === undefined ? '' : body.stdin;
  if (!plain(env) || Object.keys(env).length > 64 || Buffer.byteLength(JSON.stringify(env)) > 16384 ||
      Object.entries(env).some(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || key.length > 128 || !bounded(value, 4096)) ||
      !bounded(stdin, 16384, true)) throw requestError('Expected bounded batch stdin and explicit guest environment');
  // Sort only env keys for duplicate identity. Never log or return this digest
  // or the credentials that may have been explicitly supplied by the caller.
  return { argv: [...body.argv], cwd: body.cwd, env: Object.fromEntries(Object.entries(env).sort(([a], [b]) => a.localeCompare(b))), stdin };
}

/** One explicit App entry, and the owner of agent/plugin commands routed into the guest. */
export class LinuxControl {
  #instanceId = randomUUID(); #attemptId = null; #phase = 'disabled'; #enabled = false;
  #paths; #assets; #loadModule; #owner; #backend; #installAbort; #installPromise; #installSettled = false;
  #disablePromise; #discardPromise; #shutdownPromise; #closing = false; #shutdownComplete = false;
  #failed = false; #unknown = false; #lastError = null; #progress = null; #retirement = null;
  #job; #nextRequestId = 1; #lastRequestDigest; #routed = null; #exports = Object.freeze([]);
  #proxy = new LinuxProxyPolicy();
  #localProxy; #localProxyOpening; #proxyChoice = 0;
  #storageTask; #vmOptions = {}; #diskBackups = [];
  #packageMount; #packages = []; #packageState = null;
  #qemuAssets; #qemuPackaged; #qemuProfile = null; #qemuTask; #backendChoice = 'auto'; #backendType = null;
  #nativeTools; #qemuMaintenance;

  constructor({ hostPaths, assetsDirectory, qemuAssetsDirectory, initialQemuProfile, nativeTools } = {}, internals = {}) {
    this.#paths = hostPaths; this.#assets = assetsDirectory;
    this.#qemuAssets = qemuAssetsDirectory;
    this.#qemuPackaged = !!hostPaths && !!qemuAssetsDirectory
      && existsSync(join(qemuAssetsDirectory, 'manifest.json'))
      && existsSync(join(hostPaths.nativeLibraryDirectory, 'libdsh_qemu_host.so'));
    this.#qemuProfile = initialQemuProfile ?? null;
    this.#nativeTools = nativeTools;
    // Test-only constructor seam. The production factory below exposes no
    // caller-selected manifest, directory, module, environment or native path.
    this.#loadModule = internals.loadModule ?? (() => import('./owner.mjs'));
  }
  /** App directories every VM of this attempt exports over virtio-9p. */
  get exports() {
    return this.#backendType === 'qemu' && this.#backend && !this.#owner?.sharing
      ? Object.freeze([]) : this.#exports;
  }
  executionStrategy() { return this.#qemuProfile?.executionStrategy ?? 'auto'; }
  canRoute() {
    return (this.#enabled || this.#qemuPackaged && this.#backendChoice !== 'tinyemu' && this.#qemuProfile?.onDemand)
      && !this.#closing && !this.#failed && !this.#unknown && !this.#disablePromise && !this.#qemuTask;
  }
  terminalAvailable() {
    return this.status().admission && this.#backend?.terminalAvailable === true;
  }
  async spawnTerminal(spec) {
    if (!this.terminalAvailable()) throw fail('ERR_OHOS_PTY_UNAVAILABLE', 'Start the QEMU guest before opening its terminal');
    if (this.#routed || this.#job && this.#job.state !== 'settled') {
      throw fail('ERR_OHOS_LINUX_BUSY', 'A Linux command is still running');
    }
    const env = this.#proxy.forRequest(withoutInheritedProxy(spec.env)).environment;
    const pending = { label: 'shell', handle: null };
    this.#routed = pending;
    let terminal;
    try {
      const signals = [spec.signal, this.#installAbort?.signal].filter(Boolean);
      terminal = await this.#backend.spawnTerminal({
        ...spec, cwd: '/workspace', env, signal: signals.length ? AbortSignal.any(signals) : undefined,
      });
      pending.handle = {
        terminate: () => terminal.terminate(),
        waitForExit: async () => { await terminal.done; return true; },
      };
    } catch (cause) {
      if (this.#routed === pending) this.#routed = null;
      throw cause;
    }
    terminal.done.catch(() => {}).finally(() => { if (this.#routed === pending) this.#routed = null; });
    return terminal;
  }
  exportWorkspaces(roots) {
    if (!Array.isArray(roots) || roots.length > 4 || !roots.every(root => typeof root === 'string' && root.startsWith('/') && !root.includes('\0'))) {
      throw new TypeError('At most four absolute App directories can be exported');
    }
    // The VM learns its exports at boot; a later owner cannot change a started attempt,
    // and its commands outside those directories are refused as not exported.
    if (this.#attemptId === null) this.#exports = Object.freeze(roots.map((path, index) => Object.freeze({ tag: 'dsh' + index, path })));
  }
  /** Retained results and an idle retained VM are not work; uncertain retirement is. */
  hasActiveWork() {
    if (this.#shutdownComplete) return false;
    return this.#unknown || this.#backend?.state === 'quarantined'
      || (this.#job !== undefined && this.#job.state !== 'settled') || this.#routed !== null
      || (this.#installPromise !== undefined && !this.#installSettled)
      || this.#disablePromise !== undefined || this.#discardPromise !== undefined || this.#storageTask !== undefined || this.#qemuTask !== undefined
      || (this.#closing && !this.#shutdownComplete);
  }
  status() {
    const backendState = this.#backend?.state ?? null;
    const unknown = this.#unknown || backendState === 'quarantined' || this.#job?.state === 'unknown';
    const guestOpened = backendState === 'opened' && !this.#backend.closed;
    const admission = this.#enabled && this.#phase === 'enabled' && guestOpened && !unknown && !this.#closing && !this.#disablePromise;
    const job = this.#job;
    return { v: 1, instanceId: this.#instanceId, attemptId: this.#attemptId,
      ...(this.#qemuPackaged ? { qemuAvailable: true, qemuProfile: this.#qemuProfile,
        backendType: this.#backendType, qemuMode: this.#backendType === 'qemu' ? this.#owner?.mode ?? null : null } : {}),
      ...(this.#nativeTools ? { nativeTools: this.#nativeTools() } : {}),
      persistentInstanceId: this.#owner?.persistentInstanceId ?? null, bootMode: this.#owner?.bootMode ?? null,
      nativeMemoryRelease: this.#owner?.nativeOwnerCreated ? 'process-exit' : null,
      proxy: this.#proxy.status(),
      diskBackups: this.#diskBackups.map(({ id, created, bytes }) => ({ id, created, bytes })),
      packages: this.#packages.map(({ name, sha256 }) => ({ name, sha256 })),
      packageState: this.#packageState,
      state: unknown ? 'unknown' : this.#phase, enabled: this.#enabled, admission, guestOpened,
      ownerRetained: !!this.#owner, workspaceLease: false,
      restartRequired: this.#failed || this.#closing || unknown, shutdownComplete: this.#shutdownComplete,
      nextRequestId: this.#nextRequestId, ownerState: this.#owner?.state ?? null, backendState,
      progress: this.#progress && { ...this.#progress }, lastErrorCode: unknown ? 'ERR_OHOS_LINUX_UNKNOWN' : this.#lastError,
      job: job ? { id: job.id, proxyRevision: job.proxyRevision, state: unknown && job.state !== 'settled' ? 'unknown' : job.state,
        started: job.started, cancelRequested: job.cancelRequested, outcome: job.outcome && { ...job.outcome },
        errorCode: job.errorCode, diagnostic: job.diagnostic && { ...job.diagnostic },
        stdout: output(job.handle.collected.stdout), stderr: output(job.handle.collected.stderr) } : null,
      retirement: this.#retirement && { ...this.#retirement, native: nativeRetirement(this.#retirement.native),
        guestClose: this.#retirement.guestClose && { ...this.#retirement.guestClose } } };
  }
  command(body) {
    if (!plain(body) || body.v !== 1 || typeof body.instanceId !== 'string' ||
        !(body.attemptId === null || typeof body.attemptId === 'string')) throw requestError('Invalid control identity');
    const fields = { setEnabled: ['enabled', 'backend'], setProxy: ['proxy'],
      runPrivateGuest: ['requestId', 'argv', 'cwd', 'env', 'stdin'], shutdown: [], discardRetained: [],
      configureQemu: ['profile'], resizeQemuUser: ['sizeGiB'], qemuFile: ['transfer', 'operation', 'initrd'],
      updateQemuPackages: [],
recover: [], backup: [], refreshVault: [], restoreBackup: ['backupId'], exportBackup: ['backupId'],
      setResources: ['memoryMiB', 'diskMiB'], importPackage: ['name', 'sha256'], removePackage: ['name'], applyPackages: [] };

    if (!Object.hasOwn(fields, body.action) || Object.keys(body).some(key => !['v', 'instanceId', 'attemptId', 'action', ...fields[body.action]].includes(key))) {
      throw requestError('Unknown action or field');
    }
    if (body.instanceId !== this.#instanceId || body.attemptId !== this.#attemptId) throw fail('ERR_OHOS_LINUX_STALE', 'Control identity no longer matches this runtime attempt');
    if (body.action === 'setEnabled') {
      if (typeof body.enabled !== 'boolean') throw requestError('enabled must be boolean');
      if (body.backend !== undefined) {
        if (!['auto', 'qemu', 'tinyemu'].includes(body.backend)) throw requestError('Invalid Linux backend');
        if ((this.#enabled || this.#installPromise) && this.#backendChoice !== body.backend) {
          throw fail('ERR_OHOS_LINUX_BUSY', 'Select the backend before enabling Linux');
        }
        if (body.backend === 'qemu' && !this.#qemuPackaged) throw fail('ERR_OHOS_QEMU_UNAVAILABLE', 'QEMU assets are unavailable');
        this.#backendChoice = body.backend;
      }
      this.#setEnabled(body.enabled);
    } else if (body.action === 'setProxy') {
      if (this.#closing) throw fail('ERR_OHOS_LINUX_CLOSED', 'Final shutdown already started');
      if (body.proxy?.mode === 'local') return this.#enableLocalProxy(body.proxy);
      this.#proxy.set(body.proxy);
      this.#proxyChoice++;
    } else if (body.action === 'runPrivateGuest') this.#run(body);
    else if (body.action === 'discardRetained') return this.#discard();
    else if (body.action === 'setResources') {
      if (this.#closing) throw fail('ERR_OHOS_LINUX_CLOSED', 'Final shutdown already started');
      if (![256, 384, 512, 768, 1024].includes(body.memoryMiB) ||
          (body.diskMiB !== null && ![512, 1024, 2048, 4096].includes(body.diskMiB))) throw requestError('Unsupported Linux capacity');
      this.#vmOptions = { memoryMiB: body.memoryMiB, diskMiB: body.diskMiB ?? undefined };
    } else if (body.action === 'recover' || body.action === 'restoreBackup') {
      if (body.action === 'restoreBackup' && !this.#diskBackups.some(item => item.id === body.backupId)) throw requestError('Unknown Linux backup');
      this.#requireOffline();
      this.#resetAttempt();
      this.#setEnabled(true, { repair: true, restore: body.backupId });
    } else if (['refreshVault', 'backup', 'exportBackup', 'importPackage', 'removePackage', 'applyPackages'].includes(body.action)) {
      return this.#manageStorage(body);
    } else if (['configureQemu', 'resizeQemuUser', 'qemuFile', 'updateQemuPackages'].includes(body.action)) return this.#manageQemu(body);
    else this.shutdown();
    return this.status();
  }
  #requireOffline() {
    if (this.#closing || this.#storageTask || this.#discardPromise || this.#disablePromise ||
        this.#routed || (this.#job && this.#job.state !== 'settled') ||
        (this.#installPromise && !this.#installSettled) || this.#backend ||
        this.#owner?.nativeOwnerCreated || this.status().state === 'unknown') {
      throw fail('ERR_OHOS_LINUX_RESTART_REQUIRED', 'The App must be restarted with Linux off before disk maintenance');
    }
  }
  #resetAttempt() {
    this.#owner = undefined; this.#installPromise = undefined; this.#installAbort = undefined;
    this.#installSettled = false; this.#failed = false; this.#retirement = null; this.#progress = null;
    this.#lastError = null; this.#phase = 'disabled'; this.#enabled = false;
  }
  #appWorkspace() {
    const workspace = this.#exports.find(item => basename(item.path) === 'workspace');
    if (!workspace) throw fail('ERR_OHOS_LINUX_WORKSPACE_UNAVAILABLE', 'App workspace is unavailable');
    return workspace.path;
  }
  async #restoreHostTools() {
    if (!(await packageEntries(this.#paths.vault)).some(item => item.name === nodeBundle)) return;
    const module = await import('./node-toolbox.mjs');
    try { await module.restoreNodeToolbox(this.#paths.vault, this.#appWorkspace()); }
    catch (cause) { throw Object.assign(fail('ERR_OHOS_LINUX_NODE_TOOLBOX', 'Node toolbox restoration failed'), { cause }); }
  }
  async #manageStorage(body) {
    const vault = this.#paths?.vault;
    if (!vault) throw fail('ERR_OHOS_LINUX_HOST_PATHS', 'Trusted Linux vault is unavailable', 503);
    if (this.#closing || this.#storageTask || this.#discardPromise || (this.#installPromise && !this.#installSettled)) {
      throw fail('ERR_OHOS_LINUX_BUSY', 'Linux storage is busy');
    }
    if (body.action === 'backup') this.#requireOffline();
    this.#storageTask = (async () => {
      if (body.action === 'backup') {
        const module = await this.#loadModule();
        await module.backupLinuxInstallation({ directory: this.#paths.directory, vault });
      } else if (body.action === 'exportBackup') {
        await exportDisk(vault, body.backupId, this.#appWorkspace());
      } else if (body.action === 'importPackage') {
        await importPackage(vault, this.#appWorkspace(), body.name, body.sha256);
        if (body.name === nodeBundle) await this.#restoreHostTools();
        this.#packageState = null;
      } else if (body.action === 'removePackage') {
        await removePackage(vault, body.name);
        this.#packageState = null;
      } else if (body.action === 'applyPackages') {
        if (!this.status().admission) throw fail('ERR_OHOS_LINUX_DISABLED', 'Linux must be open to install packages');
        try { await this.#applyPackages(AbortSignal.timeout(300000)); }
        catch (error) { this.#packageState = codeOf(error); throw error; }
      }
      this.#diskBackups = (await listDiskBackups(vault)).slice(0, 20);
      this.#packages = await packageEntries(vault);
    })();
    try { await this.#storageTask; }
    finally { this.#storageTask = undefined; }
    return this.status();
  }
  async #applyPackages(signal) {
    if (!this.#packageMount) throw fail('ERR_OHOS_LINUX_WORKSPACE_UNAVAILABLE', 'No export slot is available for the package vault');
    if (this.#routed || (this.#job && this.#job.state !== 'settled')) throw fail('ERR_OHOS_LINUX_BUSY', 'Close active Linux jobs before applying packages');
    const entries = await packageEntries(this.#paths.vault);
    this.#packages = entries;
    const spec = { argv: ['/usr/bin/python3', '-I', '/usr/local/lib/dsh/packages.py', '/dsh-package-cache'], cwd: '/workspace',
      env: { HOME: '/workspace', TMPDIR: '/tmp', PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' },
      stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
      signal, graceMs: 10000, mounts: [{ tag: this.#packageMount.tag, source: '', target: '/dsh-package-cache', readOnly: true }] };
    const handle = this.#backend.spawn(spec);
    const job = this.#routed = { handle, label: 'Linux 软件包' };
    try {
      const outcome = await handle.done;
      if (outcome.exitCode !== 0) throw fail('ERR_OHOS_LINUX_PACKAGE_INSTALL', 'Offline Linux package installation failed');
      this.#packageState = 'ready';
    } finally {
      if (this.#routed === job) this.#routed = null;
    }
  }
  async #enableLocalProxy(configuration) {
    if (Object.keys(configuration).length !== 1) throw requestError('Invalid host proxy configuration');
    const choice = ++this.#proxyChoice;
    this.#localProxyOpening ??= import('./local-proxy.mjs')
      .then(module => module.openLinuxLocalProxy())
      .then(proxy => this.#localProxy = proxy)
      .catch(cause => {
        this.#localProxyOpening = undefined;
        throw Object.assign(fail('ERR_OHOS_LINUX_PROXY_START', 'The Linux host proxy could not start'), { cause });
      });
    const local = await this.#localProxyOpening;
    if (this.#closing) {
      local.close();
      throw fail('ERR_OHOS_LINUX_CLOSED', 'Final shutdown already started');
    }
    if (choice === this.#proxyChoice) this.#proxy.set(configuration, local.url);
    return this.status();
  }
  #progressEvent(event) {
    this.#progress = { stage: typeof event.stage === 'string' ? event.stage.slice(0, 64) : 'unknown',
      done: Number.isSafeInteger(event.done) && event.done >= 0 ? event.done : null,
      total: Number.isSafeInteger(event.total) && event.total >= 0 ? event.total : null,
      step: typeof event.step === 'string' ? event.step.slice(0, 32) : null };
  }
  #setEnabled(enabled, recovery = {}) {
    if (this.#closing) throw fail('ERR_OHOS_LINUX_CLOSED', 'Final shutdown already started');
    if (this.#storageTask) throw fail('ERR_OHOS_LINUX_BUSY', 'Linux storage is busy');
    if (enabled) {
      if (this.#qemuTask) throw fail('ERR_OHOS_LINUX_BUSY', 'QEMU storage operation is in progress');
      if (this.#disablePromise) throw fail('ERR_OHOS_LINUX_BUSY', 'Disable has not settled');
      if (this.#discardPromise || this.#storageTask) throw fail('ERR_OHOS_LINUX_BUSY', 'Linux storage is busy');
      if (this.#failed || this.status().state === 'unknown') throw fail('ERR_OHOS_LINUX_RESTART_REQUIRED', 'This owner cannot be restarted');
      if (!this.#paths) throw fail('ERR_OHOS_LINUX_HOST_PATHS', 'Trusted preload paths are unavailable', 503);
      this.#enabled = true;
      if (this.#installPromise) {
        if (this.#backend?.state === 'opened' && !this.#backend.closed) this.#phase = 'enabled';
        return;
      }
      this.#attemptId = randomUUID(); this.#phase = 'installing'; this.#installAbort = new AbortController();
      this.#backendType = recovery.repair || this.#backendChoice === 'tinyemu' || !this.#qemuPackaged ? 'tinyemu' : 'qemu';
      this.#installPromise = this.#install(recovery); this.#installPromise.catch(() => {});
      return;
    }
    this.#enabled = false;
    if (this.#disablePromise || this.#discardPromise || this.#storageTask) return;
    if (!this.#installPromise) { this.#phase = 'disabled'; return; }
    const installing = !this.#backend;
    // A running VM has one native lifetime. Ordinary off uses its final join
    // barrier; discarded RAM pages cannot resume in this App process.
    if (!installing && this.#backendType !== 'qemu') { this.shutdown(); return; }
    this.#phase = 'disabling';
    if (installing) this.#installAbort.abort(fail('ABORT_ERR', 'Installation cancelled by explicit switch'));
    this.#disablePromise = (async () => {
      await this.#installPromise.catch(() => {});
      try { await this.#drainJob(); } catch (cause) { this.#recordUnknown(cause); }
      if (this.#owner) this.#retirement = retirement(await this.#owner.dispose());
      if (this.#backendType === 'qemu' && this.#retirement?.resourcesRetired !== false) {
        this.#installPromise = undefined;
        this.#installAbort = undefined;
        this.#backend = undefined;
        this.#failed = false;
        this.#unknown = false;
        this.#lastError = null;
        this.#job = undefined;
        this.#routed = null;
      }
      if (!this.#closing) this.#phase = 'disabled';
    })().catch(cause => this.#recordUnknown(cause)).finally(() => { this.#disablePromise = undefined; });
  }
  async #install(recovery) {
    const signal = this.#installAbort.signal;
    try {
      const onProgress = event => this.#progressEvent(event);
      let result;
      if (this.#backendType === 'qemu') {
        const { QemuInstallationOwner } = await import('./qemu/owner.mjs');
        signal.throwIfAborted();
        this.#owner = new QemuInstallationOwner({
          paths: this.#paths, assetsDirectory: this.#qemuAssets,
          exports: this.#qemuProfile?.shareWorkspace === false ? [] : this.#exports, onProgress,
          allowJit: this.#paths.allowJit, onProfile: profile => { this.#qemuProfile = profile; },
        });
        try {
          result = await this.#owner.install({ signal });
        } catch (cause) {
          // An automatic migration fallback is safe only when OHOS refused
          // to create a native process. Once a worker starts, preserve the
          // original error and retire it according to its own protocol.
          if (this.#backendChoice !== 'auto' || cause.code !== 'ERR_OHOS_QEMU_CHILD_START' ||
              this.#owner.nativeOwnerCreated || signal.aborted) throw cause;
          const released = await this.#owner.dispose();
          if (!released.resourcesRetired) throw cause;
          this.#backendType = 'tinyemu';
          this.#owner = undefined;
        }
      }
      if (!result) {
        const module = await this.#loadModule(); signal.throwIfAborted();
        let manifest;
        try { manifest = await module.loadLinuxInstallationManifest({ assetsDirectory: this.#assets }); }
        catch (cause) { throw Object.assign(fail('ERR_OHOS_LINUX_ASSETS_UNAVAILABLE', 'Signed Linux assets are unavailable'), { cause }); }
        signal.throwIfAborted();
        this.#owner = module.createLinuxInstallationOwner({ ...this.#paths, manifest, exports: this.#exports, onProgress });
        result = await this.#owner.install({ signal });
      }
       if (!result) {
        const module = await this.#loadModule(); signal.throwIfAborted();
        let manifest;
        try { manifest = await module.loadLinuxInstallationManifest({ assetsDirectory: this.#assets }); }
        catch (cause) { throw Object.assign(fail('ERR_OHOS_LINUX_ASSETS_UNAVAILABLE', 'Signed Linux assets are unavailable'), { cause }); }
        signal.throwIfAborted();
        const vault = this.#paths.vault;
        this.#packageMount = undefined;
        if (vault && this.#exports.length < 4) {
          await checkedDirectory(vault);
          this.#packageMount = { tag: 'dsh' + this.#exports.length, path: await checkedDirectory(join(vault, 'packages')) };
        }
        const exports = this.#packageMount ? [...this.#exports, this.#packageMount] : this.#exports;
        this.#owner = module.createLinuxInstallationOwner({ ...this.#paths, ...this.#vmOptions, ...recovery, manifest, exports,
          compatible: vault ? compatibleLinuxAssets(manifest) : [], persistentCache: vault && join(vault, 'base'),
          onProgress });
          result = await this.#owner.install({ signal });
      }
      this.#backend = result.backend; signal.throwIfAborted();
      if (this.#backend.state !== 'opened' || this.#backend.closed) throw fail('ERR_OHOS_LINUX_UNKNOWN', 'Guest opening did not remain valid');
      if (this.#packageMount) {
        try { await this.#restoreHostTools(); await this.#applyPackages(signal); }
        catch (cause) { this.#packageState = codeOf(cause); }
      }
      if (!this.#closing && this.#enabled) this.#phase = 'enabled';
    } catch (cause) {
      this.#failed = true; this.#lastError = codeOf(cause);
      if (this.#owner) this.#retirement = retirement(await this.#owner.dispose());
      if (cause.code === 'ERR_OHOS_LINUX_UNKNOWN' || this.#owner?.state === 'quarantined') this.#recordUnknown(cause);
      if (!this.#closing && !signal.aborted) this.#phase = cause.code === 'ERR_OHOS_LINUX_ASSETS_UNAVAILABLE' ? 'unavailable' : 'failed';
      throw cause;
    } finally { this.#installSettled = true; }
  }

  #manageQemu(body) {
    if (!this.#qemuPackaged) throw fail('ERR_OHOS_QEMU_UNAVAILABLE', 'QEMU assets are unavailable', 503);
    if (this.#closing || this.#enabled || this.#installPromise || this.#qemuTask || this.#disablePromise) {
      throw fail('ERR_OHOS_LINUX_BUSY', 'Stop the VM before managing QEMU storage');
    }
    if (body.profile !== undefined && !plain(body.profile)) throw requestError('Invalid QEMU profile');
    this.#qemuTask = (async () => {
      if (body.action === 'updateQemuPackages') {
        await this.#updateQemuPackages();
        return this.status();
      }
      const { qemuStorage } = await import('./qemu/owner.mjs');
      const storage = await qemuStorage(this.#paths);
      try {
        if (body.action === 'resizeQemuUser') await storage.resizeUser(body.sizeGiB);
        else if (body.action === 'qemuFile') await this.#transferQemu(storage, body);
        else if (body.profile !== undefined) await storage.writeProfile(body.profile);
        this.#qemuProfile = storage.readProfile();
      } finally { await storage.close(); }
      return this.status();
    })().finally(() => { this.#qemuTask = undefined; });
    return this.#qemuTask;
  }

  async #updateQemuPackages() {
    this.#qemuMaintenance = new AbortController();
    const signal = AbortSignal.any([this.#qemuMaintenance.signal, AbortSignal.timeout(600_000)]);
    const { QemuInstallationOwner } = await import('./qemu/owner.mjs');
    const owner = new QemuInstallationOwner({
      paths: this.#paths, assetsDirectory: this.#qemuAssets, exports: [], maintenance: true,
      onProgress: event => this.#progressEvent(event), onProfile: profile => { this.#qemuProfile = profile; },
    });
    try {
      const { backend } = await owner.install({ signal });
      const job = backend.spawnPackageUpdate({ signal, env: this.#proxy.forRequest({}).environment });
      job.stdout?.resume();
      job.stderr?.resume();
      if ((await job.done).exitCode !== 0) throw fail('ERR_OHOS_QEMU_UPDATE_FAILED', 'The guest package update failed');
    } finally {
      const result = await owner.dispose();
      this.#qemuMaintenance = undefined;
      if (!result.resourcesRetired) this.#recordUnknown(fail('ERR_OHOS_QEMU_RETIRE', 'Guest update did not retire'));
    }
  }

  async #transferQemu(storage, body) {
    if (typeof body.transfer !== 'string' ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(body.transfer) ||
        !['importSystem', 'importUser', 'exportSystem', 'exportUser', 'repairSystem', 'repairUser', 'kernel'].includes(body.operation)) {
      throw requestError('Invalid QEMU file transfer');
    }
    const directory = join(dirname(this.#paths.directory), 'qemu-transfers', body.transfer);
    if (!(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) {
      throw requestError('No authorized QEMU file transfer');
    }
    const disk = join(directory, 'disk');
    const role = body.operation.endsWith('System') ? 'system' : 'user';
    if (body.operation.startsWith('import')) await storage.importImage(role, disk, { replace: true });
    else if (body.operation.startsWith('export')) await storage.exportImage(role, disk);
    else if (body.operation.startsWith('repair')) await storage.recoverImage(role, disk);
    else await storage.configureBoot({ kernel: disk, initrd: body.initrd === true ? join(directory, 'initrd') : undefined });
  }
  /**
   * The explicit 重新安装 Linux: deletes the retained instance, for one that
   * openLinuxInstance refuses to resume. Only while Linux is off (or its
   * install has settled as failed), nothing is in flight, and an owner of
   * this process, if any, never created a VM and is confirmed retired; one
   * that did may still hold the disk until the App process exits. Such a
   * VM-less attempt is then forgotten, so the next switch-on in this same
   * process is a fresh install. The switch stays off; nothing turns it on.
   */
  async #discard() {
    if (this.#closing) throw fail('ERR_OHOS_LINUX_CLOSED', 'Final shutdown already started');
    const failedInstall = this.#installSettled && ['failed', 'unavailable'].includes(this.#phase);
    if (this.#discardPromise || this.#storageTask || this.#disablePromise || (this.#installPromise && !this.#installSettled) ||
        (this.#enabled && !failedInstall) || (this.#job && this.#job.state !== 'settled') || this.#routed) {
      throw fail('ERR_OHOS_LINUX_BUSY', 'Linux must be off and idle before its data is discarded');
    }
    const owner = this.#owner, attempt = this.#installPromise;
    if (this.status().state === 'unknown' || (owner && (owner.nativeOwnerCreated || this.#retirement?.resourcesRetired !== true))) {
      throw fail('ERR_OHOS_LINUX_RESTART_REQUIRED', 'A Linux owner of this process may still hold the retained data');
    }
    if (!this.#paths) throw fail('ERR_OHOS_LINUX_HOST_PATHS', 'Trusted preload paths are unavailable', 503);
    this.#enabled = false;
    this.#discardPromise = (async () => {
      try {
        const module = await this.#loadModule();
        await module.discardLinuxInstallation({ directory: this.#paths.directory });
      } catch (cause) { this.#lastError = codeOf(cause); throw cause; }
      this.#lastError = null;
      if (attempt) {
        this.#owner = undefined; this.#installPromise = undefined; this.#installAbort = undefined;
        this.#installSettled = false; this.#failed = false; this.#retirement = null; this.#progress = null;
      }
      if (!this.#closing) this.#phase = 'disabled';
    })();
    try { await this.#discardPromise; } finally { this.#discardPromise = undefined; }
    return this.status();
  }
  #run(body) {
    const request = runRequest(body), digest = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    if (this.#job?.id === body.requestId && digest === this.#lastRequestDigest) return;
    if (body.requestId !== this.#nextRequestId) throw fail('ERR_OHOS_LINUX_REQUEST_REUSED', 'Request identity is old, reused or out of order');
    if (!this.status().admission) throw fail('ERR_OHOS_LINUX_DISABLED', 'Private guest admission is closed');
    if ((this.#job && this.#job.state !== 'settled') || this.#routed || this.#storageTask) throw fail('ERR_OHOS_LINUX_BUSY', 'One private guest job is still live or unknown');
    if (this.#nextRequestId >= Number.MAX_SAFE_INTEGER) throw fail('ERR_OHOS_LINUX_REQUEST_REUSED', 'Request identity space exhausted');
    const proxy = this.#proxy.forRequest(request.env);
    const handle = this.#backend.spawn({ argv: request.argv, cwd: request.cwd, env: proxy.environment, graceMs: 10000,
      stdio: { stdin: { data: request.stdin }, stdout: { maxBytes: 16384 }, stderr: { maxBytes: 16384 } } });
    const job = { id: body.requestId, proxyRevision: proxy.revision, handle, state: 'queued', started: false, cancelRequested: false, outcome: null, errorCode: null, diagnostic: null };
    this.#job = job; this.#lastRequestDigest = digest; this.#nextRequestId++;
    handle.started.then(() => { job.started = true; if (job.state === 'queued') job.state = 'running'; }, () => {});
    job.settled = handle.done.then(outcome => {
      job.outcome = outcome; job.state = 'settled';
      job.diagnostic = deriveLinuxJobDiagnostic({ state: job.state, outcome, stderr: output(handle.collected.stderr) });
    }, cause => {
      job.state = 'unknown'; job.errorCode = codeOf(cause); this.#recordUnknown(cause);
    });
  }
  /**
   * Run an agent or plugin command. It waits for a resuming VM, never installs
   * one. The guest runs one job at a time, shared with runPrivateGuest: a
   * command waits up to waitMs for that lane and then fails as busy, so a
   * long-lived server holding it cannot queue every later command forever.
   */
  async spawnRouted(spec, { signal, label, waitMs = 10000, resumeMs = 120000 } = {}) {
    signal?.throwIfAborted();
    const onDemand = !this.#enabled && this.canRoute();
    if (onDemand) this.#setEnabled(true);
    const resumeBy = performance.now() + resumeMs, busyBy = performance.now() + waitMs;
    for (;;) {
      signal?.throwIfAborted();
      const status = this.status(), busy = (this.#job && this.#job.state !== 'settled') || this.#routed || this.#storageTask;
      if (status.admission && !busy) break;
      if (!status.enabled && !this.#closing) throw routed(127, 'ERR_OHOS_LINUX_DISABLED', `Linux 环境未开启：请在 ${settings} 中打开后重试。`);
      if (!status.admission) {
        if (!onDemand && status.state === 'installing' && this.#owner?.bootMode === 'install') {
          throw routed(127, 'ERR_OHOS_LINUX_INSTALLING', `Linux 环境正在首次安装，完成后重试；进度见 ${settings}。`);
        }
        if (status.state !== 'installing' || performance.now() >= resumeBy) {
          throw routed(127, 'ERR_OHOS_LINUX_UNAVAILABLE', `Linux 环境当前不可用（${status.state}${status.lastErrorCode ? '，' + status.lastErrorCode : ''}）：请在 ${settings} 查看，必要时重启 App。`);
        }
      } else if (performance.now() >= busyBy) {
        throw routed(126, 'ERR_OHOS_LINUX_BUSY', `Linux 环境同一时间只运行一个命令，现在被 ${this.#routed?.label ?? '另一个命令'} 占用；请等它结束后重试。`);
      }
      await delay(100, undefined, { signal });
    }
    let env;
    try { env = this.#proxy.forRequest(withoutInheritedProxy(spec.env)).environment; }
    catch (cause) { throw routed(126, codeOf(cause), `命令自带的代理变量与 ${settings} 的代理设置冲突；去掉它们，或把代理改回“继承”。`); }
    const handle = this.#backend.spawn({ ...spec, env });
    const job = this.#routed = { handle, label };
    handle.done.catch(() => {}).finally(() => { if (this.#routed === job) this.#routed = null; });
    return handle;
  }
  #recordUnknown(cause) { this.#unknown = true; this.#lastError = codeOf(cause); }
  async #drainJob() {
    const routedJob = this.#routed?.handle;
    if (routedJob) {
      routedJob.terminate('SIGTERM');
      if (await routedJob.waitForExit() !== true) throw fail('ERR_OHOS_LINUX_UNKNOWN', 'Routed job release was not confirmed');
    }
    const job = this.#job;
    if (!job || job.state === 'settled') return;
    if (!job.cancelRequested) { job.cancelRequested = true; job.handle.terminate('SIGTERM'); }
    if (await job.handle.waitForExit() !== true) throw fail('ERR_OHOS_LINUX_UNKNOWN', 'Job release was not confirmed');
    await job.settled;
    if (job.state === 'unknown') throw fail('ERR_OHOS_LINUX_UNKNOWN', 'Job outcome remains unknown');
  }
  shutdown() {
    if (this.#shutdownPromise) return this.#shutdownPromise;
    this.#closing = true; this.#enabled = false; this.#phase = 'stopping';
    this.#installAbort?.abort(fail('ABORT_ERR', 'Final Linux shutdown'));
    this.#qemuMaintenance?.abort(fail('ABORT_ERR', 'Final Linux shutdown'));
    this.#shutdownPromise = (async () => {
      // Await the whole chain, including lazy module/manifest reads before an
      // owner exists. No-owner is safe only after those continuations ended.
      await this.#installPromise?.catch(() => {}); await this.#disablePromise; await this.#storageTask?.catch(() => {});
      // A discard holds the root flock but no VM; let it finish before stopping.
      await this.#discardPromise?.catch(() => {});
      await this.#qemuTask?.catch(() => {});
      try { await this.#drainJob(); } catch (cause) { this.#recordUnknown(cause); }
      if (this.#backend?.state === 'quarantined') this.#recordUnknown(fail('ERR_OHOS_LINUX_UNKNOWN', 'Guest transport failed'));
      this.#retirement = this.#owner ? retirement(await this.#owner.dispose()) : noOwner();
      this.#shutdownComplete = this.#retirement.resourcesRetired;
      if (!this.#shutdownComplete) this.#recordUnknown(fail('ERR_OHOS_LINUX_UNKNOWN', 'Native resource retirement was not confirmed'));
      this.#phase = 'stopped';
      return this.status();
    })().catch(cause => { this.#recordUnknown(cause); return this.status(); })
      .finally(() => this.#localProxy?.close());
    return this.#shutdownPromise;
  }
}

const paths = linuxHostPaths();
const qemuAssetsDirectory = fileURLToPath(new URL('./qemu-assets/', import.meta.url));
let initialQemuProfile;
let nativeTools;
if (paths && existsSync(join(qemuAssetsDirectory, 'manifest.json'))) {
  const { qemuStorageDirectory } = await import('./qemu/owner.mjs');
  const { readStoredQemuProfile } = await import('./qemu-storage.mjs');
  initialQemuProfile = await readStoredQemuProfile(qemuStorageDirectory(paths)).catch(() => undefined);
}
if (paths && existsSync(join(paths.nativeLibraryDirectory, 'libdsh_iec.so'))) {
  ({ nativeToolStatus: nativeTools } = await import('../process/iec-native.mjs'));
}

let production;
export function createLinuxControl() {
  if (!isMainThread) throw fail('ERR_OHOS_LINUX_OWNER', 'Only the application main thread owns Linux');
  return production ??= new LinuxControl({ hostPaths: paths, initialQemuProfile, nativeTools,
    assetsDirectory: fileURLToPath(new URL('./assets/', import.meta.url)),
    qemuAssetsDirectory });
}

function readJson(req) {
  if ((req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() !== 'application/json') throw fail('ERR_OHOS_LINUX_REQUEST', 'Expected application/json', 415);
  return new Promise((resolve, reject) => {
    const chunks = []; let bytes = 0, settled = false;
    const finish = (cause, value) => {
      if (settled) return; settled = true; clearTimeout(timer);
      req.off('data', data); req.off('end', end); req.off('error', broken); req.off('aborted', broken);
      if (cause) { req.resume(); reject(cause); } else resolve(value);
    };
    const data = chunk => { bytes += chunk.length; if (bytes > 65536) finish(fail('ERR_OHOS_LINUX_REQUEST', 'Control body exceeds bound', 413)); else chunks.push(chunk); };
    const end = () => { try { const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
      if (!plain(body)) throw requestError('Expected object'); finish(undefined, body); } catch { finish(requestError('Invalid JSON object')); } };
    const broken = () => finish(requestError('Request stream failed'));
    const timer = setTimeout(() => finish(fail('ERR_OHOS_LINUX_REQUEST', 'Request body timed out', 408)), 10000);
    req.on('data', data); req.on('end', end); req.on('error', broken); req.on('aborted', broken);
  });
}
export function registerLinuxControlRoutes(ctx, control) {
  const handler = async (req, res) => {
    const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-type': 'application/json; charset=utf-8' };
    const reply = (status, body) => { if (status === 408 || status === 413) headers.connection = 'close';
      if (!res.destroyed && !res.writableEnded) { res.writeHead(status, headers); res.end(req.method === 'HEAD' ? undefined : JSON.stringify(body)); } };
    try {
      const connection = ctx.get('connection'), rejection = connection === undefined ? 503 : connection.requestRejection(req);
      if (rejection !== undefined) { reply(rejection, { error: STATUS_CODES[rejection] ?? 'Request rejected' }); return; }
      if (!['GET', 'POST'].includes(req.method)) { headers.allow = 'GET, POST'; reply(405, { error: 'Method Not Allowed' }); return; }
      if (req.url !== route) throw requestError('Control route does not accept query or path arguments');
      if (req.method === 'GET') reply(200, control.status());
      else {
        // 202: accepted, may still be running. 200: discardRetained has finished.
        const body = await readJson(req), status = await control.command(body);
        reply(['discardRetained', 'backup', 'exportBackup', 'refreshVault', 'importPackage', 'removePackage', 'applyPackages', 'configureQemu', 'resizeQemuUser', 'qemuFile', 'updateQemuPackages'].includes(body.action) ? 200 : 202, status);
      }
    } catch (cause) {
      const status = cause.status ?? (cause instanceof TypeError ? 400 : 409);
      reply(status, { v: 1, error: { code: codeOf(cause), message: STATUS_CODES[status] ?? 'Linux control failed' }, status: control.status() });
    }
  };
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: route, handler }), 'ohos explicit Linux control');
}
