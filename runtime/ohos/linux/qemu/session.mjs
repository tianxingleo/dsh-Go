import { closeSync } from 'node:fs';
import { Socket } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { failure } from '../controller.mjs';

export function loadQemuWorker(nativeLibraryDirectory) {
  if (!isAbsolute(nativeLibraryDirectory)) throw new TypeError('Trusted native directory required');
  const module = { exports: {} };
  process.dlopen(module, join(nativeLibraryDirectory, 'libdsh_qemu_host.so'));
  return module.exports;
}

export function runQemuWorker(binding, mode, argv) {
  if (!['image', 'jit', 'tci'].includes(mode) || !argv.length || argv.length > 125
    || argv.some(arg => typeof arg !== 'string' || /[\0\n\r]/.test(arg))) {
    throw failure('ERR_OHOS_QEMU_ARGUMENTS', 'Invalid internal QEMU arguments');
  }
  const params = [mode, ...argv].join('\n');
  if (Buffer.byteLength(params) > 65536) throw failure('ERR_OHOS_QEMU_ARGUMENTS', 'QEMU arguments are too large');

  const native = binding.start(params);
  let status, socket;
  try {
    status = new Socket({ fd: native.statusFd, readable: true, writable: true });
    socket = new Socket({ fd: native.dataFd, readable: true, writable: mode !== 'image' });
  } catch (cause) {
    for (const [stream, fd] of [[status, native.statusFd], [socket, native.dataFd]]) {
      if (stream) stream.destroy();
      else closeSync(fd);
    }
    throw cause;
  }
  let retired = false, marker = '', stopRequested = false;
  const exited = new Promise((resolve, reject) => {
    status.on('data', bytes => {
      if (marker.length + bytes.length > 1) marker = '?';
      else marker += bytes.toString('ascii');
    });
    status.once('error', reject);
    status.once('end', () => {
      retired = true;
      resolve(marker);
    });
    status.once('close', () => {
      if (!retired) reject(failure('ERR_OHOS_QEMU_RETIRE', 'Worker status channel closed without EOF'));
    });
  });
  exited.catch(() => {});
  function stop() {
    if (!retired && !stopRequested) {
      stopRequested = true;
      binding.stop(native.pid);
    }
  }
  return {
    socket,
    exited,
    stop,
    async join(guestClosed, graceMs = 15_000) {
      if (!guestClosed) stop();
      let deadline;
      const timeout = new Promise((_, reject) => {
        deadline = setTimeout(() => {
          try { stop(); }
          finally { reject(failure('ERR_OHOS_QEMU_RETIRE', 'Worker did not confirm exit')); }
        }, graceMs);
      });
      try { return await Promise.race([exited, timeout]); }
      finally { clearTimeout(deadline); }
    },
  };
}

export function qemuImageTool(binding) {
  return async argv => {
    const worker = runQemuWorker(binding, 'image', argv);
    const output = (async () => {
      const buffers = [];
      let bytes = 0;
      for await (const chunk of worker.socket) {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) throw failure('ERR_OHOS_QEMU_IMAGE_OUTPUT', 'qemu-img output limit exceeded');
        buffers.push(chunk);
      }
      return Buffer.concat(buffers).toString('utf8');
    })();
    try {
      const [stdout, marker] = await Promise.all([output, worker.join(true, 600_000)]);
      if (marker === 'L') throw failure('ERR_OHOS_QEMU_IMAGE_LIBRARY', 'qemu-img library is unavailable');
      return { code: marker === '0' ? 0 : 1, stdout, stderr: '' };
    } catch (cause) {
      try { await worker.join(false); }
      catch (retirementError) { cause.retirementError = retirementError; }
      throw cause;
    } finally { worker.socket.destroy(); }
  };
}
