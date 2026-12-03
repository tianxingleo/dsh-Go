#!/usr/bin/env python3
"""Merge source-built Python artifacts and isolate their HAP ELF names."""

import argparse
import hashlib
import importlib.util
import json
from pathlib import Path, PurePosixPath
import re
import shutil
import struct
import subprocess
import tempfile


EXTENSION = re.compile(r'([A-Za-z0-9_]+)\.(?:cpython-312-aarch64-linux-gnu|abi3)\.so')
LIBRARY = re.compile(r'lib[a-zA-Z0-9_+.-]+\.so(?:\.[0-9]+)*')
PLATFORM_LIBS = {'libc.so', 'libc++_shared.so', 'libdl.so', 'libm.so', 'libpthread.so', 'librt.so'}
CHILD = 'libdsh_python_job.so'
INTERPRETER = 'libpython3.12.so'
TOOL_SOURCE = Path(__file__).resolve().parents[4] / 'runtime/ohos/native-tools'
AUDIT_SPEC = importlib.util.spec_from_file_location('build_hap_libs', TOOL_SOURCE.parent / 'native/build-hap-libs.py')
ABI = importlib.util.module_from_spec(AUDIT_SPEC)
AUDIT_SPEC.loader.exec_module(ABI)


def checksum(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def verified(root):
    files = {}
    for row in (root / 'SHA256SUMS').read_text(encoding='utf-8').splitlines():
        digest, separator, name = row.partition('  ')
        path = PurePosixPath(name)
        if (not separator or not re.fullmatch(r'[0-9a-f]{64}', digest) or path.is_absolute() or
                path.as_posix() != name or any(part == '..' or '\\' in part for part in path.parts) or name in files):
            raise ValueError(f'Invalid artifact integrity entry: {row}')
        source = root.joinpath(*path.parts)
        if source.resolve() != source or not source.is_file() or checksum(source) != digest:
            raise ValueError(f'Artifact integrity check failed: {source}')
        files[name] = source
    return files


def add(mapping, name, source):
    if name in mapping:
        if checksum(mapping[name]) != checksum(source):
            raise ValueError(f'Conflicting Python artifact: {name}')
    else:
        mapping[name] = source


def write_assets(payload, output):
    members = sorted(payload.rglob('*'))
    if len(members) > 32768 or sum(path.stat().st_size for path in members if path.is_file()) > 256 * 1024 * 1024:
        raise ValueError('Native Python assets exceed the isolated process resource ceiling')
    with output.open('wb') as stream:
        stream.write(b'DSHWS1\n')
        for entry in members:
            name = entry.relative_to(payload).as_posix().encode()
            directory = entry.is_dir()
            stream.write(struct.pack('>BHI', 1 if directory else 2, len(name), 0 if directory else entry.stat().st_size))
            stream.write(name)
            if not directory:
                with entry.open('rb') as source:
                    shutil.copyfileobj(source, stream)
        stream.write(bytes(7))


def elf(readelf, path, unwinder):
    header = subprocess.check_output([readelf, '-h', '-l', '-d', '-V', '--dyn-syms', '--wide', path], text=True)
    if ('AArch64' not in header or 'INTERP' in header or 'DYN (Shared object file)' not in header
            or '(TEXTREL)' in header):
        raise ValueError(f'Invalid OpenHarmony AArch64 library: {path}')
    if not ABI.private_unwind_versions(header, path.name, unwinder):
        raise ValueError(f'Unexpected glibc ABI references: {path}')
    needed = set(re.findall(r'\(NEEDED\).*\[([^\]]+)\]', header))
    soname = re.findall(r'\(SONAME\).*\[([^\]]+)\]', header)
    return needed, soname


class RuntimeStage:
    def __init__(self):
        self.libraries = {}
        self.assets = {}
        self.modules = {}
        self.module_directories = set()
        self.notices = {}

    def extension(self, path, source):
        module_name = EXTENSION.fullmatch(path.name)
        if module_name is None:
            raise ValueError(f'Unsupported native Python extension: {path}')
        module = '.'.join((*path.parts[:-1], module_name[1]))
        binary_name = 'libdsh_py_ext_' + hashlib.sha256(module.encode()).hexdigest()[:20] + '.so'
        if module in self.modules and self.modules[module] != binary_name:
            raise ValueError(f'Conflicting Python module: {module}')
        self.modules[module] = binary_name
        if len(path.parts) > 1:
            self.module_directories.add(path.parent)
        add(self.libraries, binary_name, source)

    def ingest(self, label, root):
        for name, source in verified(root).items():
            path = PurePosixPath(name)
            group, *rest = path.parts
            if group == 'build-target':
                continue
            if group == 'lib' and len(rest) == 1:
                if path.name == 'libpycmd.so':
                    continue
                if EXTENSION.fullmatch(path.name):
                    self.extension(PurePosixPath(path.name), source)
                    continue
                if LIBRARY.fullmatch(path.name):
                    add(self.libraries, path.name, source)
                    continue
                raise ValueError(f'Unexpected runtime library: {name}')
            if group == 'lib':
                self.extension(PurePosixPath(*rest), source)
            elif group == 'python':
                add(self.assets, '/'.join(rest), source)
            else:
                package = PurePosixPath(*rest) if group in ('site', 'site-packages') else path
                if EXTENSION.fullmatch(path.name):
                    self.extension(package, source)
                elif LIBRARY.fullmatch(path.name):
                    add(self.libraries, path.name, source)
                else:
                    add(self.assets, 'site-packages/' + package.as_posix(), source)
        for source in sorted(root.rglob('*')):
            name = source.relative_to(root)
            if name.parts[0] == 'licenses' or source.name in ('sources.txt', 'LICENSE.txt'):
                if source.is_file():
                    if source.resolve() != source:
                        raise ValueError(f'Unexpected license or source symlink: {source}')
                    add(self.notices, f'{label}/{name.as_posix()}', source)

    def ingest_pure(self, root):
        manifest = root / 'manifest.json'
        data = json.loads(manifest.read_text(encoding='utf-8'))
        if data['schema'] != 1 or data['python'] != '3.12':
            raise ValueError('Unexpected pure Python bundle schema')
        for record in data['files']:
            name = record['path']
            path = PurePosixPath(name)
            if (path.as_posix() != name or path.is_absolute() or '\\' in name
                    or '..' in path.parts or (path.parts[0] != 'site-packages' and name != 'python-wheels.lock')):
                raise ValueError(f'Unexpected pure Python bundle path: {name}')
            source = root / name
            if source.resolve() != source or source.stat().st_size != record['size'] or checksum(source) != record['sha256']:
                raise ValueError(f'Pure Python bundle integrity check failed: {name}')
            if name == 'python-wheels.lock':
                add(self.notices, 'pure/' + name, source)
            else:
                add(self.assets, name, source)

    def write(self, destination, readelf, patch, sdk_lib):
        for name in ('native_extensions.py', 'tool_network.py'):
            add(self.assets, name, TOOL_SOURCE / name)
        add(self.assets, 'install_pure.py', TOOL_SOURCE / 'install-pure.py')
        for directory, items in [('python', self.assets), ('notices', self.notices)]:
            for name, source in sorted(items.items()):
                output = destination / directory / name
                output.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source, output)
        # A package such as scipy.sparse.linalg._propack can contain just
        # extension libraries. Keep its namespace even though its ELF entries
        # are installed in the HAP's flat native directory.
        for directory in self.module_directories:
            (destination / 'python/site-packages' / directory).mkdir(parents=True, exist_ok=True)
        libs = destination / 'arm64-v8a'
        libs.mkdir()
        aliases = {name: 'libdsh_py_dep_' + hashlib.sha256(name.encode()).hexdigest()[:20] + '.so'
                   for name in self.libraries
                   if LIBRARY.fullmatch(name) and name != CHILD and not name.startswith('libdsh_py_ext_')}
        for name, source in sorted(self.libraries.items()):
            renamed = aliases.get(name, name)
            needed, _ = elf(readelf, source, ABI.MUSL_UNWINDER)
            for dependency in needed - aliases.keys():
                if dependency not in PLATFORM_LIBS or not (sdk_lib / dependency).is_file():
                    if dependency != 'libc++_shared.so' or not (sdk_lib.parents[3] /
                            'llvm/lib/aarch64-linux-ohos/libc++_shared.so').is_file():
                        raise ValueError(f'{source.name} requires unresolved library {dependency}')
            output = libs / renamed
            if output.exists():
                raise ValueError(f'Native Python library name collision: {renamed}')
            shutil.copyfile(source, output)
            arguments = [patch, '--remove-rpath', '--set-soname', renamed]
            for dependency in sorted(needed & aliases.keys()):
                arguments.extend(('--replace-needed', dependency, aliases[dependency]))
            if name.startswith('libdsh_py_ext_') and INTERPRETER not in needed:
                arguments.extend(('--add-needed', aliases[INTERPRETER]))
                needed.add(INTERPRETER)
            subprocess.run([*arguments, output], check=True)
            expected = {aliases.get(dependency, dependency) for dependency in needed}
            if elf(readelf, output, ABI.PACKAGED_UNWINDER) != (expected, [renamed]):
                raise ValueError(f'Native Python ELF rewrite failed for {source.name}')

        if CHILD not in self.libraries or 'python312.zip' not in self.assets or 'cacert.pem' not in self.assets:
            raise ValueError('Native Python candidate lacks its child entry, stdlib or CA bundle')
        (destination / 'python/native-extensions.json').write_text(
            json.dumps(self.modules, sort_keys=True, indent=2) + '\n', encoding='utf-8')
        write_assets(destination / 'python', destination / 'assets.dshws')
        rows = []
        for path in sorted(destination.rglob('*')):
            if path.is_file():
                rows.append({'path': path.relative_to(destination).as_posix(), 'sha256': checksum(path),
                             'size': path.stat().st_size})
        (destination / 'manifest.json').write_text(
            json.dumps({'schema': 1, 'python': '3.12.15', 'files': rows}, indent=2) + '\n', encoding='utf-8')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    groups = ('cpython', 'numpy', 'pandas', 'matplotlib', 'documents')
    for name in (*groups, 'pure', 'sdk-native', 'patchelf', 'out'):
        parser.add_argument('--' + name, type=Path, required=True)
    parser.add_argument('--scipy', type=Path, help='Output of build-scipy.sh with a verified Fortran runtime')
    args = parser.parse_args()
    destination = args.out.resolve()
    if destination.exists() or args.out.is_symlink():
        parser.error('Output must be a new directory')
    sdk = args.sdk_native.resolve()
    stage = RuntimeStage()
    for group in groups:
        stage.ingest(group, getattr(args, group).resolve())
    if args.scipy:
        stage.ingest('scipy', args.scipy.resolve())
    stage.ingest_pure(args.pure.resolve())
    with tempfile.TemporaryDirectory(prefix='.dsh-python-package-', dir=destination.parent) as working:
        working = Path(working)
        stage.write(working, sdk / 'llvm/bin/llvm-readelf', args.patchelf.resolve(),
                    sdk / 'sysroot/usr/lib/aarch64-linux-ohos')
        working.rename(destination)


if __name__ == '__main__':
    main()
