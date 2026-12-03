import { constants } from 'node:os';
import { PassThrough, Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const signals = Object.fromEntries(Object.entries(constants.signals).map(([name, number]) => [number, name]));
const modes = new Set(['read-only', 'workspace-write']);
const error = (code, message, cause) => Object.assign(new Error(message, { cause }), { code });
const retirementErrors = new Set(['ERR_OHOS_IEC_STOP', 'ERR_OHOS_IEC_WAIT', 'ERR_OHOS_PYTHON_STOP',
  'ERR_OHOS_PYTHON_WAIT', 'ERR_OHOS_PYTHON_REAP', 'ERR_WORKSPACE_DRAIN']);
const deferred = () => {
  const result = Promise.withResolvers();
  result.promise.catch(() => {});
  return result;
};

export function iecCommandName(command) {
  const name = /^(?:\/(?:usr\/|dsh-go\/ohos\/)?bin\/)?([a-z][a-z0-9-]*)$/.exec(command)?.[1];
  return name === 'iec' ? 'sh' : name;
}

/**
 * The application owner supplies a bridge that enforces its advertised modes.
 * The bridge owns job admission and killing/reaping the process tree. It takes
 * only the authorized job policy and the job's requested environment, never
 * an inherited host environment. The bridge enforces workspace and environment
 * restrictions before starting. An optional network grant is created from the
 * owner's admission policy and closed with the job. An aborted admission returns an admitted session
 * to the owner or reaps it before rejecting.
 */
export function createIecBackend({ bridge, createCollector, createNetworkGrant, concurrency = 2 }) {
  if (bridge?.contract !== 'dsh-iec-1' || !Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new TypeError('Invalid IEC provider');
  }
  const confinement = Object.freeze([...new Set(bridge.confinement ?? [])].filter(mode => modes.has(mode)));
  const names = new Set(bridge.commands);
  const commands = Object.freeze(names.has('sh') ? [...names, 'iec'] : [...names]);
  const prepared = new WeakMap();
  const live = new Set(), queue = [], running = new Set(), resourceErrors = new Set();
  const supports = command => names.has(iecCommandName(command));
  const accepts = (policy, argv) => confinement.includes(policy?.mode) && (bridge.accepts?.(policy, argv) ?? true);
  let closed = false, disposal;

  const admit = () => {
    while (!closed && running.size < concurrency && queue.length) {
      const task = queue.shift();
      running.add(task);
      task.run();
    }
  };

  return {
    live,
    commands,
    capabilities: Object.freeze({ confinement, stdin: 'stream', pty: false, requiresPolicy: true }),
    supports,
    accepts,

    prepare(argv, policy, signal) {
      signal?.throwIfAborted();
      if (closed) throw error('ERR_OHOS_PROCESS_CLOSED', 'IEC 命令服务已关闭');
      if (!accepts(policy, argv)) throw error('ERR_OHOS_BACKEND_CONFINEMENT', 'IEC 未提供本次作业需要的隔离');
      if (!supports(argv[0])) throw error('ERR_OHOS_IEC_COMMAND', 'IEC 命令不可用');
      const preparedArgv = Object.freeze([iecCommandName(argv[0]), ...argv.slice(1)]);
      prepared.set(preparedArgv, policy);
      return preparedArgv;
    },

    spawn(spec) {
      if (closed) throw error('ERR_OHOS_PROCESS_CLOSED', 'IEC 命令服务已关闭');
      const policy = prepared.get(spec.argv);
      if (!policy) throw error('ERR_OHOS_BACKEND_CONFINEMENT', 'IEC 作业需要原入口签发的授权');
      prepared.delete(spec.argv);
      if (!Number.isFinite(spec.graceMs) || spec.graceMs <= 0 || spec.graceMs > 2147483647) {
        throw new RangeError('Invalid IEC graceMs');
      }
      if (spec.timeoutMs !== undefined && (!Number.isInteger(spec.timeoutMs) || spec.timeoutMs < 1 || spec.timeoutMs > 2147483647)) {
        throw new RangeError('Invalid IEC timeoutMs');
      }
      if (spec.stdio.control === 'pipe') throw error('ERR_OHOS_STREAM_UNAVAILABLE', 'IEC 没有控制通道');
      spec.signal?.throwIfAborted();

      const admission = new AbortController(), started = deferred(), done = deferred();
      const input = spec.stdio.stdin === 'pipe' ? new PassThrough() : undefined;
      const output = {}, collected = {};
      for (const label of ['stdout', 'stderr']) {
        const mode = spec.stdio[label];
        if (mode === 'pipe') output[label] = new PassThrough();
        else if (mode !== 'inherit') collected[label] = createCollector(mode, label);
      }
      let session, network, stopped, settled = false, timer, streamError;

      function finish(outcome, cause) {
        settled = true;
        clearTimeout(timer);
        network?.close();
        spec.signal?.removeEventListener('abort', abort);
        input?.destroy();
        for (const stream of Object.values(output)) stream.end();
        for (const collector of Object.values(collected)) {
          try { collector.seal(); }
          catch (reason) { resourceErrors.add(reason); cause ??= reason; }
        }
        started.reject(cause ?? error('ERR_OHOS_NOT_STARTED', 'IEC 作业在启动前结束'));
        live.delete(handle);
        running.delete(task);
        if (cause) done.reject(cause);
        else done.resolve(outcome);
        admit();
      }

      const abort = () => handle.terminate();
      const terminateSession = () => {
        try { session.terminate(stopped === 'SIGKILL' ? 0 : spec.graceMs); }
        catch (cause) { resourceErrors.add(cause); streamError ??= cause; }
      };
      const drainOutput = () => {
        for (const stream of Object.values(output)) { stream.unpipe(); stream.resume(); }
      };
      const handle = {
        stdin: input, stdout: output.stdout, stderr: output.stderr, collected,
        started: started.promise, done: done.promise,
        terminate(signal) {
          if (settled || stopped) return;
          stopped = signal === 'SIGKILL' ? signal : 'SIGTERM';
          network?.close();
          const index = queue.indexOf(task);
          if (index >= 0) {
            queue.splice(index, 1);
            finish({ exitCode: null, signal: stopped }, streamError);
          } else if (session) terminateSession();
          else admission.abort();
        },
        async waitForExit(signal) {
          if (!signal || settled) { await done.promise; return true; }
          if (signal.aborted) return false;
          const interrupted = Promise.withResolvers();
          const stopWaiting = () => interrupted.resolve(false);
          signal.addEventListener('abort', stopWaiting, { once: true });
          try { return await Promise.race([done.promise.then(() => true), interrupted.promise]); }
          finally { signal.removeEventListener('abort', stopWaiting); }
        },
      };
      const task = { handle, drainOutput, async run() {
        let failure, outcome;
        const cancelOnError = cause => {
          streamError ??= cause;
          handle.terminate();
        };
        try {
          network = createNetworkGrant?.(policy, spec.argv);
          session = await bridge.start({
            argv: spec.argv, cwd: spec.cwd, env: spec.env, policy,
            signal: admission.signal, network,
          });
          if (stopped) terminateSession();
          started.resolve();

          const drains = ['stdout', 'stderr'].map(label => {
            const sink = output[label] ?? (collected[label]
              ? async source => { for await (const bytes of source) collected[label].push(bytes); }
              : new Writable({ write(bytes, _encoding, callback) { process[label].write(bytes, callback); } }));
            return pipeline(session[label], sink).catch(cancelOnError);
          });
          const initial = spec.stdio.stdin === 'ignore' || input ? [] : [spec.stdio.stdin.data];
          pipeline(input ?? Readable.from(initial), session.stdin).catch(cause => {
            if (!settled && !stopped && cause.code !== 'EPIPE' && cause.code !== 'ERR_STREAM_PREMATURE_CLOSE') cancelOnError(cause);
          });
          let result;
          try { result = await session.done; }
          catch (cause) {
            if (retirementErrors.has(cause?.code) || cause?.workspaceEditCleanupFailed) resourceErrors.add(cause);
            for (const label of ['stdout', 'stderr']) session[label].destroy(cause);
            throw cause;
          }
          await Promise.all(drains);
          if (streamError) throw streamError;
          outcome = { exitCode: result.signal ? null : result.exitCode,
            signal: result.signal ? signals[result.signal] : null };
        } catch (cause) {
          if (!session && stopped && admission.signal.aborted && cause === admission.signal.reason) {
            outcome = { exitCode: null, signal: stopped };
            failure = streamError;
          } else failure = cause;
        }
        finish(outcome, failure);
      } };
      live.add(handle);
      queue.push(task);
      if (spec.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          streamError = error('ERR_OHOS_IEC_TIMEOUT', 'IEC 作业已超时');
          drainOutput();
          abort();
        }, spec.timeoutMs);
      }
      spec.signal?.addEventListener('abort', abort, { once: true });
      admit();
      return handle;
    },

    dispose() {
      if (disposal) return disposal;
      closed = true;
      const jobs = [...running, ...queue];
      for (const { handle, drainOutput } of jobs) {
        drainOutput();
        handle.terminate();
      }
      disposal = (async () => {
        await Promise.allSettled(jobs.map(({ handle }) => handle.done));
        try { await bridge.dispose(); } catch (cause) { resourceErrors.add(cause); }
        if (resourceErrors.size) throw new AggregateError([...resourceErrors], 'IEC 作业资源未全部关闭');
      })();
      return disposal;
    },
  };
}
