#!/usr/bin/env python3
"""Build the Guncat tool bridge and isolated worker against OpenHarmony API 26."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'host'))
import napi_isolation

COMMANDS = {'libmksh.so': 'main', 'libtoybox.so': 'bsh_toybox_main',
            'libdsh_iec_job.so': 'DshRunIecCommand',
            'libgit.so': 'iec_git_main', 'libcurlcmd.so': 'iec_curl_main',
            'libdropbear.so': 'cli_main', 'libjqcmd.so': 'iec_jq_main',
            'libbsdtar.so': 'iec_bsdtar_main', 'libbsdcpio.so': 'iec_bsdcpio_main',
            'libbsdunzip.so': 'iec_bsdunzip_main', 'libzipcmd.so': 'iec_zip_main'}
PYTHON_LIBS = {'libpython3.12.so': 'libdsh_iec_python.so',
               'libcrypto.so.3': 'libdsh_iec_crypto.so', 'libssl.so.3': 'libdsh_iec_ssl.so',
               'libz.so': 'libdsh_iec_z.so', 'libsqlite3.so': 'libdsh_iec_sqlite3.so',
               'libbz2.so': 'libdsh_iec_bz2.so', 'liblzma.so.5': 'libdsh_iec_lzma.so'}
EXTENSION = re.compile(r'[a-zA-Z0-9_]+\.cpython-312-aarch64-linux-gnu\.so')


def elf(readelf, path, export=None, *, allow_lookup_path=False):
    header = subprocess.check_output([readelf, '-h', '-l', '-d', path], text=True)
    if ('AArch64' not in header or 'INTERP' in header or 'DYN (Shared object file)' not in header or
            (not allow_lookup_path and ('(RUNPATH)' in header or '(RPATH)' in header))):
        raise ValueError(f'Invalid ARM64 command ELF: {path}')
    if export:
        symbols = subprocess.check_output([readelf, '--dyn-syms', '--wide', path], text=True)
        if not any(line.split()[-1:] == [export] and 'GLOBAL' in line and 'UND' not in line
                   for line in symbols.splitlines()):
            raise ValueError(f'Cannot find entry {export}: {path}')
    return set(re.findall(r'Shared library: \[([^]]+)\]', header))


def install_python(source, staging, readelf, patchelf):
    binary = source / 'lib'
    allowed = [*PYTHON_LIBS, *(item.name for item in sorted(binary.iterdir()) if EXTENSION.fullmatch(item.name))]
    for name in allowed:
        original = binary / name
        updated = staging / PYTHON_LIBS.get(name, name)
        dependencies = elf(readelf, original, 'Py_BytesMain' if name == 'libpython3.12.so' else None)
        shutil.copy2(original, updated)
        subprocess.run([patchelf, '--set-soname', updated.name, updated], check=True)
        for dependency in sorted(dependencies & PYTHON_LIBS.keys()):
            subprocess.run([patchelf, '--replace-needed', dependency, PYTHON_LIBS[dependency], updated], check=True)
        # All private ABI substitutions must be reproducible and complete.
        expected = {PYTHON_LIBS.get(item, item) for item in dependencies}
        if elf(readelf, updated) != expected:
            raise ValueError(f'Python dependency substitution failed: {name}')
    for name in ('python312.zip', 'cacert.pem'):
        if not (source / 'python' / name).is_file():
            raise ValueError(f'Missing native Python data: {name}')
    shutil.copytree(source / 'python', staging / 'native-tool-data')
    shutil.copytree(source / 'licenses', staging / 'native-tool-notices' / 'python')
    shutil.copy2(source / 'sources.txt', staging / 'native-tool-notices' / 'python' / 'sources.txt')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--sdk-native', required=True, type=Path)
    parser.add_argument('--node-headers', required=True, type=Path)
    parser.add_argument('--libnode', required=True, type=Path)
    parser.add_argument('--iec', required=True, type=Path, help='Output from build-iec-commands.sh')
    parser.add_argument('--python', type=Path, help='Output from build-cpython-base.sh')
    parser.add_argument('--patchelf', type=Path, help='ELF dependency rewriter used to isolate the CPython ABI')
    parser.add_argument('--out', required=True, type=Path)
    args = parser.parse_args()

    sdk, headers, node, iec, out = (value.resolve() for value in
                                   (args.sdk_native, args.node_headers, args.libnode, args.iec, args.out))
    if out.exists():
        parser.error('output already exists')
    if args.python and not args.patchelf:
        parser.error('--python requires --patchelf')
    compiler = sdk / 'llvm/bin/clang'
    readelf = sdk / 'llvm/bin/llvm-readelf'
    rename = HERE.parent / 'node/napi-rename.h'
    napi_isolation.verify(headers, rename, node, readelf)

    with tempfile.TemporaryDirectory(prefix='.dsh-iec-', dir=out.parent) as temporary:
        staging = Path(temporary) / 'output'
        staging.mkdir()
        common = [str(compiler), '--target=aarch64-linux-ohos', f'--sysroot={sdk / "sysroot"}',
                  '-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', '-fPIC', '-fvisibility=hidden',
                  '-shared', '-Wl,-z,defs']
        binding = staging / 'libdsh_iec.so'
        child = staging / 'libdsh_iec_child.so'
        subprocess.run([*common, '-DNAPI_VERSION=8', '-include', rename, '-I', headers,
                        HERE / 'iec-binding.c', '-L', node.parent, '-lnode', '-lchild_process',
                        f'-Wl,-soname,{binding.name}', '-o', binding], check=True)
        subprocess.run([*common, HERE / 'iec-child.c', HERE / 'python_job_policy.c', HERE / 'workspace_snapshot.c',
                        '-ldl', f'-Wl,-soname,{child.name}', '-o', child], check=True)
        napi_isolation.verify(headers, rename, node, readelf, binding, 'addon')

        # Only known command DSOs from the versioned build output enter the
        # App's native link namespace. Keep notices and the exact source pins.
        for name, entry in COMMANDS.items():
            source = iec / 'lib' / name
            if name not in ('libmksh.so', 'libtoybox.so') and not source.is_file():
                continue
            elf(readelf, source, entry)
            shutil.copy2(source, staging / name)
        shutil.copytree(iec / 'licenses', staging / 'native-tool-notices')
        shutil.copy2(iec / 'sources.txt', staging / 'native-tool-notices' / 'sources.txt')
        patches = sorted(iec.glob('*.patch'))
        if patches:
            destination = staging / 'native-tool-notices' / 'patches'
            destination.mkdir()
            for patch in patches:
                shutil.copy2(patch, destination / (patch.name + '.txt'))
        if args.python:
            install_python(args.python.resolve(), staging, readelf, args.patchelf.resolve())
        digest = {}
        for library in sorted(staging.glob('*.so')):
            with library.open('rb') as stream:
                digest[library.name] = hashlib.file_digest(stream, 'sha256').hexdigest()
        (staging / 'native-tool-libraries.json').write_text(json.dumps(digest, indent=2) + '\n', encoding='utf-8')
        staging.rename(out)


if __name__ == '__main__':
    main()
