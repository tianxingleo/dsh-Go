import { LinuxRuntimeBackend } from '../backend.mjs';
import { failure } from '../controller.mjs';
import { runQemuWorker } from './session.mjs';

const option = value => value.replaceAll(',', ',,');
const disk = (path, index) => `file=${option(path)},format=qcow2,if=virtio,index=${index},cache=none`;

export function qemuArguments(lease, kernel, exports, maintenance = false) {
  const { profile } = lease;
  const commandLine = [
    `root=${profile.rootDevice}`, 'rw', 'rootwait',
    `dsh.epoch=${lease.epoch}`,
    ...(exports.length ? ['dsh.exports=1'] : []),
    ...(maintenance ? ['dsh.maintenance=1'] : lease.userDiskNeedsFormat ? ['dsh.provisionUser=1'] : []),
  ];
  const args = [
    '-machine', 'virt', '-cpu', 'max', '-accel', 'tcg', '-display', 'none',
    '-monitor', 'none', '-serial', 'none', '-no-reboot', '-nodefaults',
    '-smp', String(profile.cpus), '-m', String(profile.memoryMiB),
    '-kernel', lease.kernel ?? kernel,
    ...(lease.initrd ? ['-initrd', lease.initrd] : []),
    '-append', commandLine.join(' '),
    '-drive', disk(lease.systemDisk, 0),
    ...(maintenance ? [] : ['-drive', disk(lease.userDisk, 1)]),
    '-device', 'virtio-serial-device', '-chardev', '@dsh-guest-socket@',
    '-device', 'virtserialport,chardev=dsh,name=io.dsh.go.guest',
  ];
  if (profile.network === 'nat') {
    const forwards = profile.forwards.map(({ hostPort, guestPort }) => `hostfwd=tcp:127.0.0.1:${hostPort}-:${guestPort}`);
    args.push('-netdev', ['user', 'id=dshnet', ...forwards].join(','),
      '-device', 'virtio-net-pci,netdev=dshnet,romfile=');
  } else {
    args.push('-nic', 'none');
  }
  for (const { path, tag } of exports) {
    args.push('-fsdev', `local,id=${tag},path=${option(path)},security_model=mapped-xattr`,
      '-device', `virtio-9p-device,fsdev=${tag},mount_tag=${tag}`);
  }
  return args;
}

export function createQemuRuntime({ lease, kernel, temporaryRoot, exports, binding, mode, onRetired, maintenance }) {
  const worker = runQemuWorker(binding, mode, qemuArguments(lease, kernel, exports, maintenance));
  return new LinuxRuntimeBackend({
    epoch: lease.epoch, temporaryRoot, exports: exports.map(item => item.tag),
    closeTimeoutMs: 20_000, maintenance,
  }, {
    createSession: () => worker,
    async retireSession(_session, guestClosed) {
      const marker = await worker.join(guestClosed);
      onRetired(marker);
      if (guestClosed && marker !== '0') {
        throw failure('ERR_OHOS_QEMU_RETIRE', 'QEMU did not confirm normal shutdown');
      }
      return { qemu: { exited: true, code: marker === '0' ? 0 : null } };
    },
  });
}
