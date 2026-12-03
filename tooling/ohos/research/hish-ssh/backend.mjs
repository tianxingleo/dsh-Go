import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Duplex } from 'node:stream';
import { LinuxRuntimeBackend } from './source/runtime/ohos/linux/backend.mjs';
import { failure } from './source/runtime/ohos/linux/controller.mjs';

export function createSshGuestBackend({ destination, port, temporaryRoot }) {
  // OpenSSH sends its last argument to a shell. Only the generated hex nonce
  // enters that fixed command. Job arguments travel separately as JSON frames.
  if (typeof destination !== 'string' || !/^[a-zA-Z0-9_:][a-zA-Z0-9_.:@%-]*$/.test(destination)) throw new TypeError('Invalid SSH destination');
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new TypeError('Invalid SSH port');
  const epoch = randomBytes(32).toString('hex');
  let openDeadline;
  const backend = new LinuxRuntimeBackend({ epoch, temporaryRoot }, {
    createSession() {
      const child = spawn('ssh', [
        '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
        '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'ClearAllForwardings=yes',
        '-o', 'PermitLocalCommand=no', '-o', 'ControlPath=none',
        '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2',
        ...(port === undefined ? [] : ['-p', String(port)]), '--', destination,
        `exec /usr/bin/python3 -u /usr/local/lib/dsh/guest-agent.py --no-mounts --epoch ${epoch}`,
      ], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
      const socket = Duplex.from({ readable: child.stdout, writable: child.stdin });
      const exited = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
      child.on('error', error => socket.destroy(error));
      openDeadline = setTimeout(() => {
        socket.destroy(failure('ERR_OHOS_SSH_OPEN_TIMEOUT', 'SSH guest did not open in time'));
      }, 15_000);
      socket.once('close', () => { if (!socket.readableEnded) child.kill('SIGKILL'); });
      return { child, socket, exited };
    },
    async retireSession({ child, exited }, guestClosed) {
      if (!guestClosed) child.kill('SIGKILL');
      const deadline = setTimeout(() => child.kill('SIGKILL'), 5_000);
      let receipt;
      try { receipt = await exited; } finally { clearTimeout(deadline); }
      if (guestClosed && receipt.code !== 0) {
        throw failure('ERR_OHOS_SSH_RELEASE', 'SSH process did not exit successfully');
      }
      return { ssh: receipt };
    },
  });
  backend.opened.then(() => clearTimeout(openDeadline), () => clearTimeout(openDeadline));
  return backend;
}
