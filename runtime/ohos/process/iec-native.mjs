import { closeSync, constants, existsSync, openSync, realpathSync } from 'node:fs';
import { Socket } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { linuxHostPaths } from '../linux/host-paths.mjs';
import { isInside } from './paths.mjs';
import { isLogicalWorkspacePath } from './files/process-authority.mjs';

const failure = (code, message) => Object.assign(new Error(message), { code });
const scopeFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_CLOEXEC;
const modes = Object.freeze(['read-only', 'workspace-write']);
const libraries = ['libdsh_iec.so', 'libdsh_iec_child.so', 'libmksh.so', 'libtoybox.so'];
const shellCommands = Object.freeze(['iec', 'mksh', 'toybox']);
const pythonFiles = ['python312.zip', 'cacert.pem'];
let probe;

function directory(path) {
  const fd = openSync(path, scopeFlags);
  try {
    if (realpathSync(`/proc/self/fd/${fd}`) !== path) {
      throw failure('ERR_OHOS_BACKEND_CONFINEMENT', '原生工具的工作区路径在打开时发生变化');
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function connect(binding, fds) {
  const sockets = {};
  try {
    for (const name of ['stdin', 'stdout', 'stderr', 'control']) {
      sockets[name] = new Socket({
        fd: fds[name], readable: name !== 'stdin', writable: name === 'stdin' || name === 'control',
      });
      // The bridge or the job handles the transport error through completion.
      sockets[name].on('error', () => {});
    }
    return sockets;
  } catch (error) {
    for (const name of ['stdin', 'stdout', 'stderr', 'control']) {
      if (sockets[name]) sockets[name].destroy();
      else closeSync(fds[name]);
    }
    binding.forceKill(fds.pidfd);
    closeSync(fds.pidfd);
    throw error;
  }
}

function launch(binding, fds, signal) {
  const { control, stdin, stdout, stderr } = connect(binding, fds);
  const admitted = Promise.withResolvers();
  let settled = false, stopping = false, stopDeadline;
  const terminate = graceMs => {
    if (settled || stopping) return;
    stopping = true;
    stdin.destroy();
    control.write('K');
    stopDeadline = setTimeout(() => {
      // The pid handle is still held. It never refers to a recycled PID.
      const reason = binding.forceKill(fds.pidfd);
      if (reason) control.destroy(failure('ERR_OHOS_IEC_STOP', `鸿蒙未能终止原生工具 (${reason})`));
    }, Math.max(250, graceMs));
  };
  const cancel = () => terminate(0);
  let retirement;
  try {
    retirement = binding.waitForExit(fds.pidfd);
  } catch (error) {
    terminate(0);
    clearTimeout(stopDeadline);
    binding.forceKill(fds.pidfd);
    closeSync(fds.pidfd);
    control.destroy();
    stdout.destroy();
    stderr.destroy();
    throw error;
  }
  const status = (async () => {
    let rest = Buffer.alloc(0), outcome, ready = false, rejected;
    for await (const chunk of control) {
      rest = Buffer.concat([rest, chunk]);
      while (rest.length >= 8) {
        const event = rest.readInt32LE(0), value = rest.readInt32LE(4);
        rest = rest.subarray(8);
        if (event === 1 && value === 0 && !ready && !rejected && !outcome) {
          ready = true;
          admitted.resolve();
        } else if (event === 2 && !outcome && value >= -64 && value <= 255) {
          outcome = { exitCode: value < 0 ? null : value, signal: value < 0 ? -value : null };
        } else if (event === 3 && !rejected && !ready && !outcome) {
          rejected = failure('ERR_OHOS_BACKEND_CONFINEMENT', `鸿蒙原生工具未取得授权工作区或隔离能力 (${value})`);
        } else {
          throw failure('ERR_OHOS_IEC_PROTOCOL', '原生工具返回了无效的进程状态');
        }
      }
    }
    if (rejected) throw rejected;
    if (rest.length || (outcome && ready === false && !stopping) || (!outcome && !stopping)) {
      throw failure('ERR_OHOS_IEC_PROTOCOL', '原生工具关闭时缺少可核实的进程状态');
    }
    return outcome ?? { exitCode: null, signal: 9 };
  })();
  status.catch(error => { admitted.reject(error); terminate(0); });
  const done = Promise.allSettled([status, retirement]).then(([wire, processExit]) => {
    if (processExit.status === 'rejected') throw processExit.reason;
    if (processExit.value) throw failure('ERR_OHOS_IEC_WAIT', `系统未确认原生工具已退出 (${processExit.value})`);
    if (wire.status === 'rejected') throw wire.reason;
    return wire.value;
  }).finally(() => {
    settled = true;
    clearTimeout(stopDeadline);
    closeSync(fds.pidfd);
    signal.removeEventListener('abort', cancel);
    admitted.reject(signal.aborted ? signal.reason : failure('ERR_OHOS_NOT_STARTED', '原生工具在启动前退出'));
  });
  done.catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  else control.write('S');
  return { stdin, stdout, stderr, done, started: admitted.promise, terminate };
}

function inspectNativeTools() {
  const libraryDirectory = linuxHostPaths()?.nativeLibraryDirectory;
  const installed = process.platform === 'openharmony' && libraryDirectory !== undefined &&
    libraries.every(name => existsSync(join(libraryDirectory, name)));
  if (!installed || typeof process.geteuid !== 'function') return { installed, commands: [] };
  const commands = [...shellCommands];
  for (const [command, library] of [['iec-git', 'libgit.so'], ['curl', 'libcurlcmd.so'], ['ssh', 'libdropbear.so']]) {
    if (existsSync(join(libraryDirectory, library))) commands.push(command);
  }
  const dataPath = fileURLToPath(new URL('../native-tools/python/', import.meta.url));
  const python = existsSync(join(libraryDirectory, 'libdsh_iec_python.so')) &&
    pythonFiles.every(name => existsSync(join(dataPath, name))) ? realpathSync(dataPath) : undefined;
  const hasPip = !!python && existsSync(join(python, 'site-packages/pip/__main__.py'));
  if (python) commands.push('python3', 'python');
  if (hasPip) commands.push('pip', 'pip3');
  try {
    const module = { exports: {} };
    process.dlopen(module, join(libraryDirectory, libraries[0]));
    return { installed, commands, python, hasPip, binding: module.exports.supported() === true ? module.exports : undefined };
  } catch {
    return { installed, commands };
  }
}

export function nativeToolStatus() {
  const { installed, binding, commands } = probe ??= inspectNativeTools();
  return { installed, available: binding !== undefined, commands: [...commands] };
}

export function loadNativeIecBridge() {
  const { binding, commands, python, hasPip } = probe ??= inspectNativeTools();
  if (!binding) return;
  return {
    contract: 'dsh-iec-1', commands: commands.map(name => name === 'iec' ? 'sh' : name), confinement: modes,
    accepts(policy, argv) {
      if (!modes.includes(policy?.mode) || isLogicalWorkspacePath(policy.workspaceRoot)) return false;
      // This provider's process policy is offline. Requests needing network
      // or arbitrary SSH/Git helper execution remain owned by the Linux VM.
      const name = argv?.[0]?.split('/').at(-1), options = argv?.slice(1);
      if ((name === 'python' || name === 'python3') && options?.[0] === '-m' && options?.[1] === 'pip') return hasPip;
      return name !== 'curl' && name !== 'ssh' || options?.length === 1 && ['--version', '-V', '--help'].includes(options[0]);
    },
    async start({ argv, cwd, policy, signal }) {
      signal.throwIfAborted();
      const root = realpathSync(policy.workspaceRoot);
      const candidate = realpathSync(cwd);
      if (root !== policy.workspaceRoot || !isInside(root, candidate)) {
        throw failure('ERR_OHOS_BACKEND_CONFINEMENT', '原生工具只能从当前授权工作区内启动');
      }
      const [command, ...arguments_] = argv;
      const pythonCommand = ['python3', 'python', 'pip', 'pip3'].includes(command);
      const program = pythonCommand ? ['python3', ...(/^pip/.test(command) ? ['-m', 'pip'] : []), ...arguments_]
        : [command === 'iec-git' ? 'git' : command, ...arguments_];
      const words = program.map(value => {
        if (typeof value !== 'string' || value.includes('\0')) throw new TypeError('IEC 参数必须是无 NUL 的字符串');
        return Buffer.from(value).toString('hex');
      }).join('\n');
      const parameters = `${process.geteuid()}\n${policy.mode === 'read-only' ? 'r' : 'w'}\n${words}`;
      let scope, working, pythonData = -1, fds;
      try {
        scope = directory(root);
        working = directory(candidate);
        if (pythonCommand && python) pythonData = directory(python);
        fds = binding.start(parameters, scope, working, pythonData);
      } finally {
        if (pythonData >= 0) closeSync(pythonData);
        if (working !== undefined) closeSync(working);
        if (scope !== undefined) closeSync(scope);
      }
      const session = launch(binding, fds, signal);
      try {
        await session.started;
        return session;
      } catch (error) {
        try { await session.done; } catch (cause) { if (error === signal.reason) throw cause; }
        session.stdout.destroy();
        session.stderr.destroy();
        throw error;
      }
    },
    async dispose() {},
  };
}
