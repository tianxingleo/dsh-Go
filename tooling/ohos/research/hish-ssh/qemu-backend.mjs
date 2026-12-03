import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import { LinuxRuntimeBackend } from './source/runtime/ohos/linux/backend.mjs';
import { failure } from './source/runtime/ohos/linux/controller.mjs';

const qemuValue = path => path.replaceAll(',', ',,');
const disk = (path, index) => `file=${qemuValue(path)},format=qcow2,if=virtio,index=${index},cache=none`;

// Desktop ARM64 system-emulation driver. The HAP can reuse the guest protocol
// with a native VM owner once libqemu's process and signing lifecycle is wired.
export function createQemuGuestBackend({ executable, kernel, initrd, rootDevice = '/dev/vda', systemDisk, userDisk,
  temporaryRoot, cpus = 2, memoryMiB = 1024, network = 'offline', forwards = [] }) {
  const paths = [executable, kernel, systemDisk, userDisk, temporaryRoot, ...(initrd === undefined ? [] : [initrd])];
  if (!paths.every(path => typeof path === 'string'
    && isAbsolute(path) && !path.includes('\0'))) throw new TypeError('QEMU requires absolute input paths');
  if (!/^\/dev\/vda(?:[1-9][0-9]*)?$/.test(rootDevice)) throw new TypeError('Root must be on the system disk');
  if (systemDisk === userDisk) throw new TypeError('System and user disks must be distinct');
  if (!Number.isInteger(cpus) || cpus < 1 || cpus > 8 || !Number.isInteger(memoryMiB) || memoryMiB < 256 || memoryMiB > 8192) {
    throw new RangeError('Unsupported VM CPU or memory allocation');
  }
  if (network !== 'offline' && network !== 'nat') throw new TypeError('Unknown VM network mode');
  if (network === 'offline' && forwards.length) throw new TypeError('Port forwarding requires NAT');
  const networkArgs = network === 'offline' ? ['-nic', 'none'] : [
    '-netdev', ['user', 'id=dshnet', ...forwards.map(({ hostPort, guestPort }) => {
      if (![hostPort, guestPort].every(port => Number.isInteger(port) && port > 0 && port <= 65535)) {
        throw new TypeError('Invalid forwarded port');
      }
      return `hostfwd=tcp:127.0.0.1:${hostPort}-:${guestPort}`;
    })].join(','), '-device', 'virtio-net-pci,netdev=dshnet,romfile=',
  ];

  const epoch = randomBytes(32).toString('hex');
  const path = join(temporaryRoot, 'guest.sock');
  let bootDeadline;
  const backend = new LinuxRuntimeBackend({ epoch, temporaryRoot }, {
    createSession() {
      const input = new PassThrough();
      const output = new PassThrough();
      const transport = Duplex.from({ writable: input, readable: output });
      const session = { socket: transport, child: undefined, exited: undefined };
      const server = createServer(channel => {
        server.close();
        channel.on('error', error => transport.destroy(error));
        transport.once('close', () => channel.destroy());
        input.pipe(channel);
        channel.pipe(output);
      });
      server.on('error', error => transport.destroy(error));
      transport.once('close', () => { if (server.listening) server.close(); });
      server.listen(path, () => {
        if (transport.destroyed) { server.close(); return; }
        const argv = ['-machine', 'virt', '-cpu', 'max', '-accel', 'tcg', '-display', 'none',
          '-monitor', 'none', '-serial', 'none', '-no-reboot', '-smp', String(cpus), '-m', String(memoryMiB),
          '-kernel', kernel, ...(initrd === undefined ? [] : ['-initrd', initrd]),
          '-append', `root=${rootDevice} rw rootwait dsh.epoch=${epoch}`,
          '-drive', disk(systemDisk, 0), '-drive', disk(userDisk, 1),
          '-device', 'virtio-serial-device', '-chardev', `socket,id=dsh,path=${qemuValue(path)}`,
          '-device', 'virtserialport,chardev=dsh,name=io.dsh.go.guest', ...networkArgs];
        const child = spawn(executable, argv, { stdio: ['ignore', 'ignore', 'inherit'] });
        session.child = child;
        session.exited = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
        child.on('error', error => transport.destroy(error));
        child.once('close', () => {
          if (server.listening) transport.destroy(failure('ERR_OHOS_QEMU_START', 'QEMU exited before guest connected'));
        });
      });
      bootDeadline = setTimeout(() => {
        transport.destroy(failure('ERR_OHOS_QEMU_BOOT_TIMEOUT', 'ARM64 guest boot timeout'));
      }, 120_000);
      return session;
    },
    async retireSession({ socket, child, exited }, guestClosed) {
      if (!child) { socket.destroy(); return {}; }
      if (!guestClosed) child.kill('SIGKILL');
      const stopDeadline = setTimeout(() => child.kill('SIGKILL'), 15_000);
      let receipt;
      try { receipt = await exited; } finally { clearTimeout(stopDeadline); }
      if (guestClosed && receipt.code !== 0) throw failure('ERR_OHOS_QEMU_RETIRE', 'QEMU did not confirm normal exit');
      return { qemu: receipt };
    },
  });
  backend.opened.then(() => clearTimeout(bootDeadline), () => clearTimeout(bootDeadline));
  return backend;
}
