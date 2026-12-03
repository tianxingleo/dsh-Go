#!/usr/bin/env python3
"""Create a DSH-compatible ARM64 QCOW2 system image from a prepared distro root."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory


SOURCE = Path(__file__).resolve().parents[2] / 'runtime/ohos/linux'
DISTROS = {'debian-12': ('debian', '12'), 'ubuntu-24.04': ('ubuntu', '24.04')}
SERVICE = """[Unit]
Description=DSH Linux guest control
After=local-fs.target

[Service]
Type=simple
ExecStartPre=/usr/local/lib/dsh/guest-init.sh mounted
ExecStart=/usr/local/lib/dsh/guest-init.sh run

[Install]
WantedBy=multi-user.target
"""


def require_arm64(path, root):
    real = path.resolve(strict=True)
    if not real.is_relative_to(root):
        raise ValueError(f'Guest program escapes the input root: {path.name}')
    with real.open('rb') as stream:
        header = stream.read(20)
    if header[:6] != b'\x7fELF\x02\x01' or header[18:20] != b'\xb7\x00':
        raise ValueError(f'Guest program is not little-endian ARM64: {path.name}')


def guest_path(root, relative):
    path = root / relative
    if path.resolve().is_relative_to(root):
        return path
    raise ValueError(f'Guest directory escapes the input root: {relative}')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--distro', choices=DISTROS, required=True)
    parser.add_argument('--root-tree', type=Path, required=True)
    parser.add_argument('--size-gib', type=int, default=4)
    parser.add_argument('--qemu-img', default='qemu-img')
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    root_tree, output = args.root_tree.resolve(strict=True), args.out.absolute()
    if args.size_gib < 1 or output.exists() or output.is_symlink():
        parser.error('Supply a positive disk size and a new output image')

    try:
        meta = guest_path(root_tree, 'etc/os-release').read_text().splitlines()
        facts = dict((k, v.strip('"')) for line in meta if '=' in line for k, v in (line.split('=', 1),))
        if (facts.get('ID'), facts.get('VERSION_ID')) != DISTROS[args.distro]:
            raise ValueError('Unexpected distribution ID or version')
        require_arm64(root_tree / 'usr/bin/python3', root_tree)
        require_arm64(root_tree / 'usr/lib/systemd/systemd', root_tree)
        with TemporaryDirectory(prefix='.dsh-qemu-system-', dir=output.parent) as scratch:
            root = Path(scratch) / 'root'
            root.mkdir()
            subprocess.run(['cp', '-a', '--reflink=auto', str(root_tree) + '/.', root], check=True)
            workspace = guest_path(root, 'workspace')
            workspace.mkdir(exist_ok=True, mode=0o700)
            os.chown(workspace, 60081, 60081)
            for name, entry in (
                ('passwd', 'dsh-job:!:60081:60081:DSH guest job:/workspace:/usr/sbin/nologin'),
                ('group', 'dsh-job:x:60081:'),
            ):
                accounts = guest_path(root, f'etc/{name}')
                records = accounts.read_text().splitlines()
                if entry not in records:
                    for fields in map(lambda line: line.split(':'), records):
                        if len(fields) > 2 and (fields[0] == 'dsh-job' or fields[2] == '60081'):
                            raise ValueError(f'DSH guest identity collides with an existing {name} entry')
                    accounts.write_text('\n'.join([*records, entry, '']))
            guest = guest_path(root, 'usr/local/lib/dsh')
            guest.mkdir(parents=True, exist_ok=True)
            for source in (SOURCE / 'guest-agent.py', SOURCE / 'qemu/guest-init.sh',
                           SOURCE / 'qemu/guest-virtio.sh', SOURCE / 'qemu/package-update.sh'):
                target = guest_path(root, f'usr/local/lib/dsh/{source.name}')
                target.write_bytes(source.read_bytes().replace(b'\r\n', b'\n'))
                target.chmod(0o755 if source.suffix == '.sh' else 0o644)
            unit = guest_path(root, 'etc/systemd/system/dsh-guest.service')
            unit.parent.mkdir(parents=True, exist_ok=True)
            unit.write_text(SERVICE)
            wants = guest_path(root, 'etc/systemd/system/multi-user.target.wants')
            wants.mkdir(parents=True, exist_ok=True)
            (wants / unit.name).symlink_to('../dsh-guest.service')

            raw = Path(scratch) / 'system.ext4'
            with raw.open('wb') as disk:
                disk.truncate(args.size_gib << 30)
            subprocess.run(['mke2fs', '-q', '-F', '-t', 'ext4', '-d', root, raw], check=True)
            image = Path(scratch) / 'system.qcow2'
            subprocess.run([args.qemu_img, 'convert', '-f', 'raw', '-O', 'qcow2', raw, image], check=True)
            subprocess.run([args.qemu_img, 'check', '-f', 'qcow2', image], check=True)
            os.link(image, output)
        with output.open('rb') as stream:
            sha256 = hashlib.file_digest(stream, 'sha256').hexdigest()
        print(json.dumps({'path': output.name, 'bytes': output.stat().st_size, 'sha256': sha256}))
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f'Unable to prepare QEMU system image: {error}\n')


if __name__ == '__main__':
    main()
