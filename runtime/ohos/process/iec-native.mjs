import { closeSync, constants, existsSync, openSync, realpathSync } from 'node:fs';
import { Socket } from 'node:net';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { linuxHostPaths } from '../linux/host-paths.mjs';
import { isInside } from './paths.mjs';
import { isLogicalWorkspacePath } from './files/process-authority.mjs';
import { prepareIecGitClone, startIecGitRefs, startIecHttps } from './iec-https.mjs';

const failure = (code, message) => Object.assign(new Error(message), { code });
const scopeFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_CLOEXEC;
const modes = Object.freeze(['read-only', 'workspace-write']);
const libraries = ['libdsh_iec.so', 'libdsh_iec_child.so', 'libmksh.so', 'libtoybox.so'];
const shellCommands = Object.freeze(['iec', 'mksh', 'toybox']);
const pythonFiles = ['python312.zip', 'cacert.pem'];
const pythonModules = ['numpy', 'pandas', 'scipy', 'matplotlib', 'PIL', 'lxml',
  'docx', 'openpyxl', 'pptx', 'reportlab', 'requests', 'sympy'];
const versionOnly = opts => opts.length === 1 && ['--version', '-V', '--help'].includes(opts[0]);
const usesNetwork = ([name, ...opts]) =>
  (['curl', 'ssh'].includes(name) && !versionOnly(opts)) ||
  (['git', 'iec-git'].includes(name) && ['ls-remote', 'clone'].includes(opts[0]));
const usesHostHttps = ([name, option]) => (name === 'curl' ||
  (['git', 'iec-git'].includes(name) && option === 'ls-remote'));
const cloneScript = `set -eu
export GIT_CONFIG_NOSYSTEM=1
git check-ref-format "$2"
mkdir -- "$1"
git -C "$1" init --quiet --template=
if [ "$5" = 1 ]; then printf '%s\\n' "$3" > "$1/.git/shallow"; fi
git -C "$1" index-pack --stdin --strict
git -C "$1" config core.symlinks false
git -C "$1" remote add origin "$4"
git -C "$1" symbolic-ref HEAD "$2"
git -C "$1" update-ref "$2" "$3"
branch=$6
git -C "$1" update-ref "refs/remotes/origin/$branch" "$3"
git -C "$1" config "branch.$branch.remote" origin
git -C "$1" config "branch.$branch.merge" "$2"
git -C "$1" reset --quiet --hard "$3"
`;
let probe;

function sshArguments(args) {
  let i = 0, port = '22', knownHosts, identity;
  for (; args[i]?.startsWith('-'); i++) {
    const option = args[i], value = args[++i];
    if (option === '-p') port = value;
    else if (option === '-i') identity = value;
    else if (option === '--known-hosts') knownHosts = value;
    else throw failure('ERR_OHOS_SSH_ARGUMENT', '受控 SSH 支持 -p、-i 和 --known-hosts');
  }
  const endpoint = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)@([A-Za-z0-9.-]+)$/.exec(args[i] ?? '');
  const relative = value => typeof value === 'string' && value.split('/').every(part =>
    !!part && part !== '.' && part !== '..' && !/[\\\u0000-\u001f\u007f]/.test(part));
  if (!endpoint || !relative(knownHosts) || !relative(identity) || !/^\d{1,5}$/.test(port) ||
      Number(port) < 1 || Number(port) > 65535 || args[i + 1]?.startsWith('-')) {
    throw failure('ERR_OHOS_SSH_ARGUMENT', 'SSH 需要 user@host、工作区内的 -i 密钥和 --known-hosts 文件');
  }
  const hostname = endpoint[2].toLowerCase();
  return { origin: `ssh://${hostname}:${Number(port)}`,
    argv: ['ssh', knownHosts, identity, String(Number(port)), `${endpoint[1]}@${hostname}`, ...args.slice(i + 1)] };
}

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

function launch(binding, fds, signal, groupedShell) {
  const { control, stdin, stdout, stderr } = connect(binding, fds);
  const admitted = Promise.withResolvers();
  let settled = false, stopping = false, stopDeadline;
  const terminate = graceMs => {
    if (settled || stopping) return;
    stopping = true;
    stdin.destroy();
    control.write('K');
    // The group-owning supervisor must stay alive until it reaps descendants.
    if (groupedShell) return;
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
        } else if (event === 3 && !rejected && !outcome && value > 0) {
          rejected = ready ? failure('ERR_OHOS_IEC_WAIT', `鸿蒙未确认回收原生工具作业 (${value})`)
            : failure('ERR_OHOS_BACKEND_CONFINEMENT', `鸿蒙原生工具未取得授权工作区或隔离能力 (${value})`);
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
  for (const [command, library] of [['iec-git', 'libgit.so'], ['curl', 'libcurlcmd.so'], ['ssh', 'libdropbear.so'],
    ['jq', 'libjqcmd.so'], ['tar', 'libbsdtar.so'], ['cpio', 'libbsdcpio.so'],
    ['unzip', 'libbsdunzip.so'], ['zip', 'libzipcmd.so']]) {
    if (existsSync(join(libraryDirectory, library))) commands.push(command);
  }
  const dataPath = fileURLToPath(new URL('../native-tools/python/', import.meta.url));
  const python = existsSync(join(libraryDirectory, 'libdsh_iec_python.so')) &&
    pythonFiles.every(name => existsSync(join(dataPath, name))) ? realpathSync(dataPath) : undefined;
  const hasPip = !!python && existsSync(join(python, 'site-packages/pip/__main__.py'));
  const groupedShell = existsSync(join(libraryDirectory, 'libdsh_iec_job.so'));
  if (python) commands.push('python3', 'python');
  if (hasPip) commands.push('pip', 'pip3');
  const bundledPythonModules = python ? pythonModules.filter(name =>
    existsSync(join(python, 'site-packages', name, '__init__.py'))) : [];
  try {
    const module = { exports: {} };
    process.dlopen(module, join(libraryDirectory, libraries[0]));
    const binding = module.exports.supported() === true ? module.exports : undefined;
    return { installed, commands, python, hasPip, groupedShell, bundledPythonModules, binding,
      unavailableReason: binding ? undefined : 'isolation-probe-failed' };
  } catch {
    return { installed, commands, bundledPythonModules, unavailableReason: 'binding-load-failed' };
  }
}

export function nativeToolStatus() {
  const { installed, binding, commands, bundledPythonModules = [], unavailableReason } = probe ??= inspectNativeTools();
  return { installed, available: binding !== undefined, commands: [...commands],
    bundledPythonModules: [...bundledPythonModules], unavailableReason };
}

export function loadNativeIecBridge(openSnapshot, grantForHttps) {
  const { binding, commands, python, hasPip, groupedShell } = probe ??= inspectNativeTools();
  if (!binding && !grantForHttps) return;
  const exposed = new Set(binding ? commands : []);
  if (grantForHttps) { exposed.add('curl'); exposed.add('iec-git'); }
  if (exposed.has('iec-git')) exposed.add('git');
  const advertised = [...exposed];
  const snapshot = groupedShell && openSnapshot?.(advertised.filter(name => !['python', 'python3', 'pip', 'pip3']
    .includes(name)).map(name => name === 'iec' ? 'sh' : name));
  return {
    contract: 'dsh-iec-1', commands: advertised.map(name => name === 'iec' ? 'sh' : name), confinement: modes,
    createNetworkGrant(policy, argv) {
      if (!usesNetwork(argv)) return;
      return usesHostHttps(argv) ? grantForHttps?.(policy) : snapshot?.createNetworkGrant(policy);
    },
    accepts(policy, argv) {
      if (!modes.includes(policy?.mode)) return false;
      const name = argv[0].split('/').at(-1), options = argv.slice(1);
      const logical = isLogicalWorkspacePath(policy.workspaceRoot);
      if (usesNetwork([name, ...options])) {
        const approved = logical && policy.nativeNetworkApproval !== undefined;
        if (usesHostHttps([name, ...options])) return approved && !!grantForHttps;
        return approved && !!snapshot?.createNetworkGrant &&
          (options[0] !== 'clone' || policy.mode === 'workspace-write');
      }
      if (!binding) return false;
      if (!logical && name === 'git') return false;
      if (logical &&
          !snapshot?.commands.includes(name === 'iec' ? 'sh' : name)) return false;
      if ((name === 'python' || name === 'python3') && options?.[0] === '-m' && options?.[1] === 'pip') return hasPip;
      return name !== 'ssh' || versionOnly(options);
    },
    async start(spec) {
      const { argv, cwd, policy, signal } = spec;
      signal.throwIfAborted();
      if (spec.network) {
        if (!isInside(policy.workspaceRoot, cwd)) throw failure('ERR_OHOS_BACKEND_CONFINEMENT', '联网作业的工作目录超出本次授权');
        if (argv[0] === 'ssh') {
          const ssh = sshArguments(argv.slice(1));
          const remote = await spec.network.openSsh(ssh.origin, signal);
          const { nativeNetworkApproval, ...offline } = policy;
          try {
            return await snapshot.start({ ...spec, policy: offline, argv: ssh.argv, env: {},
              network: { ssh: remote, close: () => remote.destroy() } });
          } catch (error) { remote.destroy(); throw error; }
        }
        if (['git', 'iec-git'].includes(argv[0]) && argv[1] === 'clone') {
          const clone = await prepareIecGitClone(argv.slice(1), spec.network, signal);
          const { nativeNetworkApproval, ...offline } = policy;
          const job = await snapshot.start({
            ...spec, policy: offline, network: undefined, env: {},
            argv: ['sh', '-c', cloneScript, 'git-clone', clone.name, clone.ref, clone.oid,
              clone.remote, clone.shallow ? '1' : '0', clone.ref.slice('refs/heads/'.length)],
          });
          job.stdin.end(clone.pack);
          return { ...job, stdin: new Writable({ write(_bytes, _encoding, done) { done(); } }) };
        }
        return (argv[0] === 'curl' ? startIecHttps : startIecGitRefs)(argv.slice(1), spec.network, signal);
      }
      if (!binding) throw failure('ERR_OHOS_BACKEND_CONFINEMENT', '原生联网作业需要本次请求的联网审批');
      if (isLogicalWorkspacePath(policy.workspaceRoot)) {
        const { nativeNetworkApproval, ...offline } = policy;
        return snapshot.start({ ...spec, policy: offline });
      }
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
      const session = launch(binding, fds, signal, groupedShell && (command === 'sh' || command === 'mksh'));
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
    async dispose() { await snapshot?.dispose(); },
  };
}
