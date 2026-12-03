#!/usr/bin/env python3
"""Exercise the DSH ARM64 guest protocol over verified SSH or a QEMU virtio port."""

import argparse
import json
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
from qcow2 import standalone_image


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]


def port_forward(value):
    try:
        host, guest = map(int, value.split(':'))
    except ValueError as error:
        raise argparse.ArgumentTypeError('expected HOST_PORT:GUEST_PORT') from error
    if not (1 <= host <= 65535 and 1 <= guest <= 65535):
        raise argparse.ArgumentTypeError('ports must be 1–65535')
    return {'hostPort': host, 'guestPort': guest}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--node', default='node')
    parser.add_argument('--process-prefix', required=True, type=Path)
    modes = parser.add_subparsers(dest='mode', required=True)
    ssh = modes.add_parser('ssh')
    ssh.add_argument('--port', type=int)
    ssh.add_argument('destination')
    qemu = modes.add_parser('qemu')
    qemu.add_argument('--qemu', type=Path, required=True)
    qemu.add_argument('--kernel', type=Path, required=True)
    qemu.add_argument('--initrd', type=Path)
    qemu.add_argument('--root-device', default='/dev/vda')
    qemu.add_argument('--system-disk', type=Path, required=True)
    qemu.add_argument('--user-disk', type=Path, required=True)
    qemu.add_argument('--cpus', type=int, default=2)
    qemu.add_argument('--memory-mib', type=int, default=1024)
    qemu.add_argument('--network', choices=('offline', 'nat'), default='offline')
    qemu.add_argument('--forward-tcp', type=port_forward, action='append', default=[])
    args = parser.parse_args()
    process_modules = args.process_prefix.resolve() / 'node_modules'
    collector = process_modules / '@deepseek-ai/dsh-subprocess-local/package.json'
    if not collector.is_file():
        parser.error('--process-prefix must contain the DSH subprocess package')
    if args.mode == 'ssh':
        parameters = [args.destination]
        if args.port is not None:
            parameters.append(str(args.port))
    else:
        qemu, kernel, system_disk, user_disk = (path.resolve(strict=True) for path in
                                               (args.qemu, args.kernel, args.system_disk, args.user_disk))
        standalone_image(system_disk)
        standalone_image(user_disk)
        if system_disk.samefile(user_disk):
            parser.error('system and user disks must be distinct')
        if args.network == 'offline' and args.forward_tcp:
            parser.error('--forward-tcp requires --network nat')
        parameters = [json.dumps({
            'executable': str(qemu), 'kernel': str(kernel), 'systemDisk': str(system_disk), 'userDisk': str(user_disk),
            'rootDevice': args.root_device, 'cpus': args.cpus, 'memoryMiB': args.memory_mib,
            'network': args.network, 'forwards': args.forward_tcp,
            **({'initrd': str(args.initrd.resolve(strict=True))} if args.initrd else {}),
        })]

    with TemporaryDirectory(prefix='dsh-hish-ssh-source-') as staging:
        stage = Path(staging)
        runtime = stage / 'source/runtime/ohos'
        (runtime / 'linux').mkdir(parents=True)
        for name in ('backend.mjs', 'controller.mjs', 'streams.mjs', 'native-session.mjs'):
            shutil.copy2(ROOT / 'runtime/ohos/linux' / name, runtime / 'linux')
        (runtime / 'process').mkdir()
        (runtime / 'process/node_modules').symlink_to(process_modules, target_is_directory=True)
        for name in ('backend.mjs', 'qemu-backend.mjs', 'smoke.mjs'):
            shutil.copy2(HERE / name, stage)
        command = [args.node, str(stage / 'smoke.mjs'), args.mode, *parameters]
        raise SystemExit(subprocess.run(command, check=False).returncode)


if __name__ == '__main__':
    main()
