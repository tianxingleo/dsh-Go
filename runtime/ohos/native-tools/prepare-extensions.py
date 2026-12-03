#!/usr/bin/env python3
"""Stage selected prebuilt Guncat ARM64 OHOS Python extensions from a fixed Git tree."""

import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
from zipfile import ZipFile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from build import EXTENSION, PYTHON_LIBS, elf
from stage_iec import GUNCAT

BINARIES = Path('entry/libs/arm64-v8a')
PYTHON = Path('entry/src/main/resources/rawfile/python')
PACKAGES = ('PIL', 'lxml', 'numpy', 'pandas', 'matplotlib', 'scipy', 'kiwisolver', 'contourpy', 'psutil', 'regex')
ROOT_DEPENDENCIES = ('libc++_shared.so', 'libexslt.so.0', 'libffi.so.8', 'libfreetype.so.6',
                     'libgcc_s.so.1', 'libgfortran.so.5', 'libjpeg.so.62', 'libmvec.so.1',
                     'libopenblas.so', 'libpng16.so.16', 'libqhull_r.so.8', 'libqhull_r.so.8.0',
                     'libxml2.so.2', 'libxslt.so.1')
EXPECTED_CTYPES = '_ctypes.cpython-312-aarch64-linux-gnu.so'
LIMITED_EXTENSION = re.compile(r'[a-zA-Z0-9_]+\.abi3\.so')


def pinned_source(checkout, target):
    # Git supplies only tracked blobs at this exact commit. Refuse paths that
    # silently became links or left the known package subtrees.
    candidates = [BINARIES / name for name in (*PACKAGES, *ROOT_DEPENDENCIES, EXPECTED_CTYPES)]
    candidates.extend((PYTHON / 'extras.zip', PYTHON / 'site-packages.zip',
                       Path('LICENSES'), Path('THIRD_PARTY_NOTICES.md'), Path('tooling/python/vendor-licenses.md')))
    git = ['git', '-c', f'safe.directory={checkout}', '-C', checkout]
    listing = subprocess.check_output([*git, 'ls-tree', '-r', '-z', GUNCAT,
                                       '--', *candidates]).split(b'\0')
    files = []
    for row in filter(None, listing):
        mode, name = row.decode().split('\t', 1)
        if mode.split()[0] not in ('100644', '100755'):
            raise ValueError(f'Pinned native dependency must be an ordinary Git file: {name}')
        files.append(name)
    with subprocess.Popen([*git, 'archive', '--format=tar', GUNCAT, '--', *files], stdout=subprocess.PIPE) as source:
        with tarfile.open(fileobj=source.stdout, mode='r|') as archive:
            keep = set(files)
            for member in archive:
                if member.isdir():
                    continue
                if member.name not in keep or not member.isfile():
                    raise ValueError(f'Unexpected source archive member: {member.name}')
                archive.extract(member, target, filter='data')
        if source.wait():
            raise ValueError('Cannot read pinned Guncat source tree')


def safe_packages(source, output):
    for name in ('site-packages.zip', 'extras.zip'):
        with ZipFile(source / PYTHON / name) as archive:
            for entry in archive.infolist():
                path = PurePosixPath(entry.filename)
                # PyCryptodome loads its raw DSOs by nested filesystem names;
                # its pure half alone prevents consumers from falling back.
                if (entry.is_dir() or path.parts == ('sitecustomize.py',) or path.parts[:1] == ('Crypto',) or
                        '__pycache__' in path.parts or path.suffix == '.pyc'):
                    continue
                if (path.is_absolute() or '..' in path.parts or '\\' in entry.filename or path.suffix == '.so' or
                        stat.S_IFMT(entry.external_attr >> 16) not in (0, stat.S_IFREG)):
                    raise ValueError(f'Unexpected Python package member: {entry.filename}')
                target = output.joinpath(*path.parts)
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(entry) as data, target.open('wb') as file:
                    shutil.copyfileobj(data, file)
    shutil.copy2(HERE / 'extension-finder.py', output / 'sitecustomize.py')


def identifier(prefix, name):
    return f'libdsh_iec_{prefix}_{hashlib.sha256(name.encode()).hexdigest()[:16]}.so'


def install_libraries(source, output, readelf, patchelf, sdk):
    libs = source / BINARIES
    extensions = {}
    work = {}
    abi = {}
    aliases = {**PYTHON_LIBS, 'libz.so.1': PYTHON_LIBS['libz.so']}
    dependencies = {name: libs / name for name in ROOT_DEPENDENCIES}
    if not (output / EXPECTED_CTYPES).is_file():
        ctypes_extension = work[EXPECTED_CTYPES] = libs / EXPECTED_CTYPES
        abi[EXPECTED_CTYPES] = elf(readelf, ctypes_extension, 'PyInit__ctypes', allow_lookup_path=True)
    for package in PACKAGES:
        for file in sorted((libs / package).rglob('*.so')):
            if not (EXTENSION.fullmatch(file.name) or LIMITED_EXTENSION.fullmatch(file.name)):
                if not file.name.startswith('lib') or file.name in dependencies:
                    raise ValueError(f'Unexpected Python native dependency: {file}')
                dependencies[file.name] = file
                continue
            relative = file.relative_to(libs)
            module = relative.name.split('.')[0]
            full_name = '.'.join([*relative.parts[:-1], module])
            name = identifier('ext', full_name)
            extensions[full_name] = name
            work[name] = file
            abi[name] = elf(readelf, file, 'PyInit_' + module, allow_lookup_path=True)
    if not all(any(module.startswith(package + '.') for module in extensions) for package in ('PIL', 'lxml', 'numpy', 'pandas', 'matplotlib', 'scipy')):
        raise ValueError('The pinned tree lacks required extensions')
    pending = {dep for item in abi.values() for dep in item}
    while pending:
        dependency = pending.pop()
        if dependency in aliases or (output / dependency).is_file():
            continue
        if dependency in dependencies:
            original = dependencies[dependency]
            name = aliases[dependency] = identifier('dep', dependency)
            work[name] = original
            abi[name] = elf(readelf, original, allow_lookup_path=True)
            pending.update(abi[name])
        elif not (sdk / 'sysroot/usr/lib/aarch64-linux-ohos' / dependency).is_file():
            raise ValueError(f'Unresolved Python native dependency: {dependency}')
    affinity = identifier('dep', 'pthread-affinity')
    if 'libopenblas.so' in aliases:
        subprocess.run([sdk / 'llvm/bin/clang', '--target=aarch64-linux-ohos',
                        '--sysroot=' + str(sdk / 'sysroot'), '-shared', '-fPIC', '-fvisibility=hidden',
                        '-Wall', '-Wextra', '-Werror', '-Wl,-z,defs', '-Wl,-soname,' + affinity,
                        HERE / 'affinity.c', '-o', output / affinity], check=True)
        elf(readelf, output / affinity)
    for name, original in work.items():
        library = output / name
        shutil.copy2(original, library)
        subprocess.run([patchelf, '--remove-rpath', library], check=True)
        subprocess.run([patchelf, '--set-soname', name, library], check=True)
        for dependency in sorted(abi[name] & aliases.keys()):
            subprocess.run([patchelf, '--replace-needed', dependency, aliases[dependency], library], check=True)
        expected = {aliases.get(item, item) for item in abi[name]}
        if name == aliases.get('libopenblas.so'):
            subprocess.run([patchelf, '--add-needed', affinity, library], check=True)
            expected.add(affinity)
        if elf(readelf, library) != expected:
            raise ValueError(f'Wrong dependency rewrite: {name}')
    return extensions


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('guncat', 'base', 'sdk-native', 'patchelf', 'out'):
        parser.add_argument('--' + name, required=True, type=Path)
    args = parser.parse_args()
    out = args.out.resolve()
    if out.exists():
        parser.error('output already exists')
    sdk = args.sdk_native.resolve()
    with tempfile.TemporaryDirectory(prefix='.dsh-python-ext-', dir=out.parent) as working:
        source = Path(working) / 'source'
        source.mkdir()
        pinned_source(args.guncat.resolve(), source)
        stage = Path(working) / 'bundle'
        shutil.copytree(args.base.resolve(), stage)
        packages = stage / 'native-tool-data/site-packages'
        safe_packages(source, packages)
        extensions = install_libraries(source, stage, sdk / 'llvm/bin/llvm-readelf', args.patchelf.resolve(), sdk)
        (packages / 'native-extensions.json').write_text(json.dumps(extensions, sort_keys=True, indent=2) + '\n', encoding='utf-8')
        licenses = stage / 'native-tool-notices/guncat-extensions'
        shutil.copytree(source / 'LICENSES', licenses)
        shutil.copy2(source / 'THIRD_PARTY_NOTICES.md', licenses)
        shutil.copy2(source / 'tooling/python/vendor-licenses.md', licenses)
        (licenses / 'source.txt').write_text(f'https://github.com/zhubowen-bot/Guncat-Work-for-hmos {GUNCAT}\n', encoding='utf-8')
        digest = {}
        for library in sorted(stage.glob('*.so')):
            with library.open('rb') as stream:
                digest[library.name] = hashlib.file_digest(stream, 'sha256').hexdigest()
        (stage / 'native-tool-libraries.json').write_text(json.dumps(digest, indent=2) + '\n', encoding='utf-8')
        stage.rename(out)
    print(f'Prepared {len(extensions)} pinned ARM64 OHOS Python extensions in {out}')


if __name__ == '__main__':
    main()
