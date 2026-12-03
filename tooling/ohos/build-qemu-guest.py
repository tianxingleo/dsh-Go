#!/usr/bin/env python3
"""Create the verified ARM64 Alpine boot assets used by the QEMU runtime."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile


REPO = Path(__file__).resolve().parents[2]
SOURCE = REPO / 'runtime/ohos/linux/qemu'
ROOT_SIZE = 512 * 1024 * 1024
EXECUTOR_ID = 60081
GUEST_PACKAGES = {'blkid', 'e2fsprogs', 'e2fsprogs-extra', 'python3',
                  'curl', 'git', 'openssh-client-default', 'py3-pip', 'npm'}


def sha256(path):
    with path.open('rb') as file:
        return hashlib.file_digest(file, 'sha256').hexdigest()


def obtain(cache, name, record):
    path = cache / name
    if not path.exists():
        temporary = path.with_suffix(path.suffix + '.partial')
        subprocess.run(['curl', '--fail', '--location', '--retry', '2', '--output', temporary, record[0]],
                       check=True)
        if sha256(temporary) != record[1]:
            raise ValueError(f'Checksum mismatch: {name}')
        temporary.rename(path)
    if sha256(path) != record[1]:
        raise ValueError(f'Checksum mismatch: {name}')
    return path


def row(path):
    return {'path': path.name, 'bytes': path.stat().st_size, 'sha256': sha256(path)}


def add_executor_account(root):
    account = 'dsh-job'
    for name, record in (
        ('passwd', f'{account}:*:{EXECUTOR_ID}:{EXECUTOR_ID}:DSH job:/workspace:/sbin/nologin'),
        ('group', f'{account}:x:{EXECUTOR_ID}:'),
    ):
        target = root / 'etc' / name
        existing = [entry.split(':') for entry in target.read_text().splitlines()]
        if any(len(entry) > 2 and (entry[0] == account or entry[2] == str(EXECUTOR_ID)) for entry in existing):
            raise ValueError(f'Conflicting DSH executor in {name}')
        with target.open('a') as file:
            file.write(record + '\n')


def build(out, cache, apk, image):
    if out.exists():
        raise ValueError('The requested guest asset output already exists')
    cache.mkdir(parents=True, exist_ok=True)
    lock = json.loads((SOURCE / 'guest-source-lock.json').read_text())
    kernel = obtain(cache, 'kernel-aarch64.bin', lock['kernel'])
    root_archive = obtain(cache, 'alpine-minirootfs.tar.gz', lock['rootfs'])
    packages = [obtain(cache, name, entry) for name, entry in lock['packages'].items()]
    with tempfile.TemporaryDirectory(prefix='.qemu-guest-', dir=out.parent) as temporary:
        root = Path(temporary) / 'root'
        root.mkdir()
        subprocess.run(['tar', '--numeric-owner', '-xf', root_archive, '-C', root], check=True)
        world = root / 'etc/apk/world'
        base_packages = set(world.read_text().splitlines())
        apk_root = [apk, '--root', root, '--arch', 'aarch64', '--no-network', '--no-cache']
        subprocess.run([*apk_root, '--no-scripts', 'add', *packages], check=True)
        subprocess.run([*apk_root, 'info', '-e', *sorted(GUEST_PACKAGES)], check=True)
        # apk pins arguments supplied as local files to their package hashes.
        # Future apk upgrades must follow the signed distribution repositories.
        world.write_text('\n'.join(sorted(base_packages | GUEST_PACKAGES)) + '\n')
        add_executor_account(root)
        workspace = root / 'workspace'
        workspace.mkdir(mode=0o700)
        os.chown(workspace, EXECUTOR_ID, EXECUTOR_ID)
        guest = root / 'usr/local/lib/dsh'
        guest.mkdir(parents=True)
        for source, mode in (
            (SOURCE / 'guest-init.sh', 0o755),
            (SOURCE.parent / 'guest-agent.py', 0o644),
            (SOURCE / 'guest-virtio.sh', 0o755),
            (SOURCE / 'package-update.sh', 0o755),
        ):
            target = guest / source.name
            target.write_bytes(source.read_bytes().replace(b'\r\n', b'\n'))
            target.chmod(mode)
        (root / 'etc/inittab').write_text(
            '::sysinit:/usr/local/lib/dsh/guest-init.sh\n'
            '::once:/usr/local/lib/dsh/guest-init.sh run\n'
            '::shutdown:/bin/sync\n'
            '::shutdown:/bin/umount -a -r\n'
        )
        raw = Path(temporary) / 'system.ext4'
        with raw.open('wb') as disk:
            disk.truncate(ROOT_SIZE)
        subprocess.run(['mke2fs', '-q', '-F', '-t', 'ext4', '-d', root, raw], check=True)
        staging = Path(temporary) / 'assets'
        staging.mkdir()
        packaged_kernel = staging / 'kernel-aarch64.bin'
        shutil.copyfile(kernel, packaged_kernel)
        system = staging / 'system-alpine.qcow2'
        subprocess.run([image, 'convert', '-f', 'raw', '-O', 'qcow2', raw, system], check=True)
        subprocess.run([image, 'check', '-f', 'qcow2', system], check=True)
        manifest = {'version': 1, 'kernel': row(packaged_kernel), 'systems': {'alpine': row(system)}}
        (staging / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
        staging.rename(out)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cache', required=True, type=Path)
    parser.add_argument('--out', required=True, type=Path)
    parser.add_argument('--apk', default='apk.static', help='Host-native Alpine package manager')
    parser.add_argument('--qemu-img', default='qemu-img')
    args = parser.parse_args()
    try:
        build(args.out.resolve(), args.cache.resolve(), args.apk, args.qemu_img)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f'QEMU guest build failed: {error}\n')


if __name__ == '__main__':
    main()
