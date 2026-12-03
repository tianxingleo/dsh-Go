import { closeSync } from 'node:fs';
import { Socket } from 'node:net';
import { posix } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { serveNativeToolBroker } from '../net/native-tool-broker.mjs';
import { exportGrantedWorkspace, receiveWorkspaceOutputs } from './files/native-workspace-snapshot.mjs';

const startupMs = 30_000;
const failure = (code, message) => Object.assign(new Error(message), { code });
const fields = Object.freeze({
  config: [false, true], workspace: [false, true], stdin: [false, true],
  stdout: [true, false], stderr: [true, false], control: [true, true],
  https: [true, true], assets: [false, true], result: [true, false],
});

function encodeManifest({ pythonHome, modulePaths, scratch, relative, mode, argv, env, shell }) {
  const environment = Object.entries(env ?? {}).flatMap(([key, value]) => {
    if (value === undefined) return [];
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) || /^LD_|^DSH_NATIVE_/.test(key)) {
      throw failure('ERR_OHOS_PYTHON_ARGUMENT', 'Python 作业环境含受保护或无效的名称');
    }
    return [`${key}=${value}`];
  });
  const groups = [modulePaths, argv, environment];
  if (groups.some((items, index) => items.length > [16, 512, 128][index])) {
    throw failure('ERR_OHOS_PYTHON_ARGUMENT', 'Python 作业参数数量超过上限');
  }
  const values = [shell ? 'dsh-iec-job-1' : 'dsh-python-job-2', pythonHome, scratch, relative, mode,
    ...groups.flatMap(items => [String(items.length), ...items])];
  if (values.some(value => typeof value !== 'string' || value.includes('\0'))) {
    throw failure('ERR_OHOS_PYTHON_ARGUMENT', 'Python 作业参数必须为不含空字节的字符串');
  }
  const data = Buffer.from(values.join('\0') + '\0');
  if (data.length >= 128 * 1024) throw failure('ERR_OHOS_PYTHON_ARGUMENT', 'Python 作业参数超过大小上限');
  return data;
}

function openSockets(descriptors) {
  const sockets = {};
  try {
    for (const [name, [readable, writable]] of Object.entries(fields)) {
      if (['https', 'assets', 'result'].includes(name) && descriptors[name] === undefined) continue;
      const stream = new Socket({ fd: descriptors[name], readable, writable, allowHalfOpen: name === 'https' });
      stream.on('error', () => {});
      sockets[name] = stream;
    }
    return sockets;
  } catch (reason) {
    for (const name of Object.keys(fields)) {
      if (sockets[name]) sockets[name].destroy();
      else if (descriptors[name] !== undefined) closeSync(descriptors[name]);
    }
    closeSync(descriptors.pidfd);
    throw reason;
  }
}

async function watchExit(binding, descriptor, signal) {
  while (!binding.exited(descriptor)) await delay(40, null, { signal });
}

async function relaySsh(channel, remote) {
  const through = () => {
    let total = 0;
    const counter = new Transform({ transform(bytes, _encoding, callback) {
      total += bytes.length;
      if (total > 64 * 1024 * 1024) callback(failure('ERR_OHOS_NATIVE_NETWORK_LIMIT', 'SSH 作业传输超过 64 MiB'));
      else callback(null, bytes);
    } });
    counter.once('error', error => { channel.destroy(error); remote.destroy(error); });
    return counter;
  };
  const upstream = through(), downstream = through();
  const done = Promise.all([finished(channel, { cleanup: true }), finished(remote, { cleanup: true })]);
  try {
    remote.pipe(downstream).pipe(channel);
    channel.pipe(upstream).pipe(remote);
    await done;
  } finally {
    upstream.destroy();
    downstream.destroy();
    remote.destroy();
    channel.destroy();
  }
}

function launch(binding, descriptors, configBytes, snapshot, assets, output, signal, broker, connect, closeProcess) {
  const sockets = connect(descriptors);
  const { stdin, stdout, stderr, control } = sockets;
  const ready = Promise.withResolvers();
  const transfer = new AbortController();
  const wait = new AbortController();
  let closed = false, retired = false, stopped = false, reapDeadline, hardFailure, transferFailure;
  const terminate = () => {
    if (closed || stopped) return;
    stopped = true;
    transfer.abort();
    broker?.close();
    stdin.destroy();
    sockets.result?.destroy();
    if (retired) return;
    control.end('K');
    // Killing the supervisor can orphan a descendant outside App ownership.
    reapDeadline = setTimeout(() => {
      hardFailure = failure('ERR_OHOS_PYTHON_REAP', '鸿蒙未在期限内确认原生作业退出');
      wait.abort(hardFailure);
      control.destroy(hardFailure);
    }, 4000);
  };
  const abort = () => terminate();
  signal.addEventListener('abort', abort, { once: true });

  let admitted = false, outcome, setupFailure;
  const completion = (async () => {
    let pending = Buffer.alloc(0);
    for await (const bytes of control) {
      pending = Buffer.concat([pending, bytes]);
      while (pending.length >= 8) {
        const event = pending.readInt32LE(0), value = pending.readInt32LE(4);
        pending = pending.subarray(8);
        if (event === 1 && value === 0 && !admitted && !outcome && !setupFailure) {
          admitted = true;
          ready.resolve();
        } else if (event === 2 && value >= -64 && value <= 255 && !outcome && !setupFailure) {
          outcome = value < 0 ? { exitCode: null, signal: -value } : { exitCode: value, signal: null };
        } else if (event === 3 && value > 0 && !outcome && !setupFailure) {
          setupFailure = failure(admitted ? 'ERR_OHOS_PYTHON_REAP' : 'ERR_OHOS_BACKEND_CONFINEMENT',
            `原生 Python 作业准备或清理失败 (${value})`);
        } else throw failure('ERR_OHOS_PYTHON_PROTOCOL', '原生 Python 返回了无效的进程状态');
      }
    }
    if (setupFailure) throw setupFailure;
    if (pending.length || (!outcome && !stopped)) throw failure('ERR_OHOS_PYTHON_PROTOCOL', '原生 Python 缺少完整的退出状态');
    if (!admitted && !stopped) throw failure('ERR_OHOS_BACKEND_CONFINEMENT', '原生 Python 在建立隔离前结束');
    return outcome ?? { exitCode: null, signal: 9 };
  })();
  completion.catch(error => { ready.reject(error); terminate(); });

  // The descriptor interlock keeps the child idle until abort and exit
  // observers are attached. Only host-owned sources write config and workspace.
  if (signal.aborted) terminate();
  else control.write('S');
  const pump = [
    pipeline(Readable.from([configBytes]), sockets.config, { signal: transfer.signal }),
    pipeline(Readable.from(snapshot(transfer.signal)), sockets.workspace, { signal: transfer.signal }),
  ];
  if (assets) pump.push(pipeline(assets(transfer.signal), sockets.assets, { signal: transfer.signal }));
  if (broker) pump.push(broker.ssh
    ? relaySsh(sockets.https, broker.ssh) : serveNativeToolBroker(sockets.https, broker));
  const received = output && receiveWorkspaceOutputs(sockets.result, output.inventory, { complete: output.complete });
  received?.catch(error => {
    if (!stopped) { transferFailure ??= error; terminate(); }
  });
  for (const work of pump) work.catch(error => {
    if (error.code === 'ERR_WORKSPACE_DRAIN' || (!closed && !stopped)) {
      transferFailure ??= error;
      ready.reject(error);
      terminate();
    }
  });
  const deadline = setTimeout(() => {
    ready.reject(failure('ERR_OHOS_PYTHON_START_TIMEOUT', '原生 Python 作业启动超时'));
    terminate();
  }, startupMs);
  ready.promise.then(() => clearTimeout(deadline), () => clearTimeout(deadline));

  const exited = watchExit(binding, descriptors.pidfd, wait.signal);
  exited.catch(() => terminate());
  const done = Promise.allSettled([completion, exited]).then(async ([state, reaped]) => {
    retired = true;
    clearTimeout(reapDeadline);
    broker?.close();
    sockets.https?.destroy();
    await Promise.allSettled(pump);
    const files = await received?.catch(() => undefined);
    if (hardFailure) throw hardFailure;
    if (reaped.status === 'rejected') throw reaped.reason;
    if (transferFailure) throw transferFailure;
    if (state.status === 'rejected') throw state.reason;
    if (output && !stopped && state.value.exitCode === 0) {
      if (!files) throw failure('ERR_OHOS_NATIVE_OUTPUT', '原生作业结束时缺少文件结果');
      await output.publish(files, transfer.signal);
    }
    return state.value;
  }).finally(() => {
    closed = true;
    transfer.abort();
    clearTimeout(reapDeadline);
    clearTimeout(deadline);
    signal.removeEventListener('abort', abort);
    closeProcess(descriptors.pidfd);
    control.destroy();
    ready.reject(signal.reason ?? failure('ERR_OHOS_PYTHON_START', '原生 Python 作业在启动前结束'));
  });
  done.catch(() => {});
  return { stdin, stdout, stderr, started: ready.promise, done, terminate };
}

/** The App owner supplies immutable, verified runtime paths and the native ABI. */
export function createNativePythonBridge({ binding, pythonHome, modulePaths, scratch, assets, publish,
    snapshot = exportGrantedWorkspace, shellCommands, packageJob, jobAssets },
    { connect = openSockets, closeProcess = closeSync } = {}) {
  if (!binding.supported()) return;
  let unreaped;
  const confinement = Object.freeze(publish ? ['read-only', 'workspace-write'] : ['read-only']);
  const shell = shellCommands !== undefined;
  const accepts = (policy, argv) => confinement.includes(policy?.mode)
    && /^\/workspaces\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(policy.workspaceRoot)
    && (!shell || policy.nativeNetworkApproval === undefined)
    && !(argv?.[1] === '-m' && argv?.[2] === 'pip');
  return {
    contract: 'dsh-iec-1', commands: shellCommands ?? ['python3'], confinement,
    accepts,
    async start({ argv, cwd, env, policy, signal, network }) {
      signal.throwIfAborted();
      if (unreaped) throw unreaped;
      const root = policy.workspaceRoot;
      const relative = posix.relative(root, cwd);
      if (!accepts(policy, argv)
          || !posix.isAbsolute(cwd) || relative === '..' || relative.startsWith('../') || posix.isAbsolute(relative)) {
        throw failure('ERR_OHOS_BACKEND_CONFINEMENT', '原生 Python 工作目录必须属于本次授权工作区');
      }
      const pkg = packageJob?.(argv, policy, network);
      const writable = policy.mode === 'workspace-write';
      const jobArgv = pkg?.argv ?? argv;
      const manifest = encodeManifest({ pythonHome, modulePaths, scratch, relative: pkg ? '' : relative,
        mode: policy.mode, argv: jobArgv, env, shell });
      const output = writable ? { inventory: new Map(), complete: !!pkg,
        publish: pkg?.publish ?? ((files, active) => publish(files, policy, active)) } : undefined;
      const assetSource = assets && (pkg ? assets : jobAssets?.(policy) ?? assets);
      const workspace = pkg?.snapshot ?? (active => snapshot(root, active, policy.nativeWorkspaceGrant, output?.inventory));
      const session = launch(binding, binding.startPython(!!network, !!assetSource, writable), manifest,
        workspace, assetSource, output,
        signal, network, connect, closeProcess);
      session.done.catch(error => {
        if (['ERR_OHOS_PYTHON_STOP', 'ERR_OHOS_PYTHON_REAP', 'ERR_OHOS_PYTHON_WAIT'].includes(error.code)) unreaped ??= error;
      });
      try {
        await session.started;
        return session;
      } catch (reason) {
        session.terminate();
        session.stdout.destroy();
        session.stderr.destroy();
        try { await session.done; } catch (error) {
          if (error.code === 'ERR_OHOS_PYTHON_STOP' || error.code === 'ERR_OHOS_PYTHON_REAP') throw error;
        }
        throw signal.reason ?? reason;
      }
    },
    async dispose() { if (unreaped) throw unreaped; },
  };
}
