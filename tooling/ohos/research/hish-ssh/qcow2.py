#!/usr/bin/env python3
"""Manage standalone QCOW2 images offline for ARM64 guest testing."""

import argparse
import json
import os
from pathlib import Path
import stat
import struct
import subprocess
from tempfile import TemporaryDirectory


def standalone_image(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as image:
        if not stat.S_ISREG(os.fstat(image.fileno()).st_mode):
            raise ValueError('image must be a regular file')
        header = image.read(104)
    if len(header) < 72 or header[:4] != b'QFI\xfb':
        raise ValueError('image must be QCOW2')
    version, backing_offset, backing_size, _, virtual_size, encryption = struct.unpack_from('>IQIIQI', header, 4)
    if version not in (2, 3) or (version == 3 and len(header) < 104):
        raise ValueError('unsupported QCOW2 header')
    external_data = version == 3 and bool(struct.unpack_from('>Q', header, 72)[0] & 4)
    if backing_offset or backing_size or external_data or encryption or not virtual_size:
        raise ValueError('image must be standalone, unencrypted and nonempty')
    return virtual_size


def run(qemu_img, *args):
    result = subprocess.run([qemu_img, *map(str, args)], check=True, stdout=subprocess.PIPE, text=True)
    return result.stdout


def publish(qemu_img, target, operation):
    if target.exists() or target.is_symlink():
        raise FileExistsError(target)
    with TemporaryDirectory(dir=target.parent, prefix='.dsh-qcow2-') as temporary:
        disk = Path(temporary) / 'disk.qcow2'
        operation(disk)
        standalone_image(disk)
        run(qemu_img, 'check', '-f', 'qcow2', disk)
        disk.chmod(0o600)
        with disk.open('rb') as image:
            os.fsync(image.fileno())
        # Publish without overwriting an existing image, including one that
        # appeared while qemu-img was running.
        os.link(disk, target)
        directory = os.open(target.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--qemu-img', default='qemu-img')
    operations = parser.add_subparsers(dest='operation', required=True)
    for name in ('create', 'grow', 'copy', 'check'):
        command = operations.add_parser(name)
        command.add_argument('image', type=Path)
        if name in ('create', 'grow'):
            command.add_argument('size_gib', type=int)
        if name == 'copy':
            command.add_argument('target', type=Path)
    args = parser.parse_args()
    image = args.image.absolute()
    try:
        if args.operation == 'create':
            if args.size_gib < 1:
                raise ValueError('size must be at least 1 GiB')
            publish(args.qemu_img, image, lambda disk: run(args.qemu_img, 'create', '-f', 'qcow2', disk, f'{args.size_gib}G'))
            return

        size = standalone_image(image)
        if args.operation == 'check':
            result = run(args.qemu_img, 'check', '--output=json', '-f', 'qcow2', image)
            print(json.dumps({'virtualSize': size, 'check': json.loads(result)}))
        elif args.operation == 'grow':
            if args.size_gib * (1 << 30) <= size:
                raise ValueError('new virtual size must be larger than the current size')
            run(args.qemu_img, 'check', '-f', 'qcow2', image)
            run(args.qemu_img, 'resize', '-f', 'qcow2', image, f'{args.size_gib}G')
        else:
            publish(args.qemu_img, args.target.absolute(),
                    lambda disk: run(args.qemu_img, 'convert', '-f', 'qcow2', '-O', 'qcow2', image, disk))
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f'QCOW2 {args.operation} failed: {error}\n')


if __name__ == '__main__':
    main()
