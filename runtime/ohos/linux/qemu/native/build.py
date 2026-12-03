#!/usr/bin/env python3
"""Cross-compile the HarmonyOS child-process bridge for the QEMU backend."""

import argparse
from pathlib import Path
import subprocess
import sys


HERE = Path(__file__).resolve().parent
OHOS = HERE.parents[2]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--sdk-native', type=Path, required=True)
    parser.add_argument('--node-headers', type=Path, required=True)
    parser.add_argument('--libnode', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()

    sdk, headers, libnode, output = (path.resolve() for path in
                                    (args.sdk_native, args.node_headers, args.libnode, args.output))
    tools = sdk / 'llvm/bin'
    rename = OHOS / 'node/napi-rename.h'
    audit = [sys.executable, OHOS / 'host/napi_isolation.py', '--node-headers', headers,
             '--rename-header', rename, '--libnode', libnode, '--readelf', tools / 'llvm-readelf']
    subprocess.run(audit, check=True)
    output.mkdir(parents=True, exist_ok=True)
    common = [tools / 'clang', '--target=aarch64-linux-ohos', f'--sysroot={sdk / "sysroot"}',
              '-std=c11', '-D_GNU_SOURCE', '-fvisibility=hidden', '-O2', '-Wall', '-Wextra',
              '-Werror', '-shared', '-fPIC', '-Wl,-z,defs']

    for role in ('host', 'worker'):
        name = f'libdsh_qemu_{role}.so'
        destination = output / name
        options = (['-I', headers, '-include', rename, '-DNAPI_VERSION=8', libnode,
                    '-lchild_process', '-Wl,-z,nodelete'] if role == 'host' else ['-ldl', '-pthread'])
        subprocess.run([*common, HERE / f'{role}.c', *options, f'-Wl,-soname,{name}', '-o', destination],
                       check=True)
        if role == 'host':
            subprocess.run([*audit, '--role', 'addon', '--consumer', destination], check=True)
        print(destination)


if __name__ == '__main__':
    main()
