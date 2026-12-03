#!/usr/bin/env python3
"""Cross-build the pinned HiSH ARM64 QEMU runtime for HarmonyOS."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile


REPO = Path(__file__).resolve().parents[2]
LOCK = REPO / 'runtime/ohos/linux/qemu/source-lock.json'
PATCHES = LOCK.parent / 'patches'
HARMONY_DEFINES = (
    '-D_UAPI_LINUX_VIRTIO_VSOCK_H -D_UAPI_LINUX_VIRTIO_TYPES_H '
    '-D_UAPI_LINUX_VIRTIO_RING_H -D_UAPI_LINUX_VIRTIO_PMEM_H '
    '-D_UAPI_LINUX_VIRTIO_NET_H -D_UAPI_LINUX_VIRTIO_IOMMU_H '
    '-D_UAPI_LINUX_VIRTIO_FS_H -D_UAPI_LINUX_VIRTIO_CONSOLE_H '
    '-D_UAPI_LINUX_VIRTIO_CONFIG_H -D_LINUX_SYSINFO_H -UHAVE_OPENAT2_H '
    '-D__user= -D__force= -Wno-unused-command-line-argument'
)


def execute(args, *, cwd=None, env=None):
    subprocess.run([str(x) for x in args], cwd=cwd, env=env, check=True)


def sha256(path):
    with path.open('rb') as file:
        return hashlib.file_digest(file, 'sha256').hexdigest()


def sources(root, cache, lock):
    root.mkdir()
    cache.mkdir(parents=True, exist_ok=True)
    for repo, (url, commit) in lock['git'].items():
        git = cache / repo
        if not git.exists():
            execute(['git', 'init', git])
        present = subprocess.run(['git', '-C', str(git), 'cat-file', '-e', f'{commit}^{{commit}}'],
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
        if present.returncode:
            execute(['git', '-C', git, 'fetch', '--depth=1', url, commit])
        target = root / repo
        target.mkdir()
        with subprocess.Popen(['git', '-C', str(git), 'archive', commit], stdout=subprocess.PIPE) as archive:
            with tarfile.open(fileobj=archive.stdout, mode='r|') as tar:
                tar.extractall(target, filter='data')
            if archive.wait():
                raise ValueError(f'git archive failed for {repo} at {commit}')
    for name, (url, digest) in lock['archives'].items():
        local = cache / name
        if not local.exists():
            temporary = local.with_suffix(local.suffix + '.partial')
            execute(['curl', '--fail', '--location', '--retry', '2', '--output', temporary, url])
            if sha256(temporary) != digest:
                raise ValueError(f'Archive checksum mismatch: {name}')
            temporary.rename(local)
        if sha256(local) != digest:
            raise ValueError(f'Archive checksum mismatch: {name}')
        with tarfile.open(local) as archive:
            archive.extractall(root, filter='data')


def compile_dependencies(src, work, prefix, jobs, env):
    zlib = src / 'zlib-1.3.1'
    execute([zlib / 'configure', '--static', f'--prefix={prefix}'], cwd=zlib, env=env)
    execute(['make', '-j', jobs, 'install'], cwd=zlib, env=env)
    ffi = src / 'libffi-3.4.6'
    execute([ffi / 'configure', '--host=aarch64-linux-gnu', f'--prefix={prefix}',
             '--enable-static', '--disable-shared', '--disable-docs'], cwd=ffi, env=env)
    execute(['make', '-j', jobs, 'install'], cwd=ffi, env=env)
    pixman = src / 'pixman-0.42.2'
    execute([pixman / 'configure', '--host=aarch64-linux-gnu', f'--prefix={prefix}', '--enable-static',
             '--disable-shared', '--disable-gtk', '--disable-libpng', '--disable-arm-neon',
             '--disable-arm-a64-neon'], cwd=pixman, env=env)
    execute(['make', '-j', jobs, 'install'], cwd=pixman, env=env)
    cmake = ['cmake', '-G', 'Ninja', '-DCMAKE_SYSTEM_NAME=Linux', '-DCMAKE_SYSTEM_PROCESSOR=aarch64',
             '-DCMAKE_POSITION_INDEPENDENT_CODE=ON', '-DCMAKE_BUILD_TYPE=Release',
             '-DCMAKE_INSTALL_LIBDIR=lib', f'-DCMAKE_INSTALL_PREFIX={prefix}']
    for name, path, options in (
        ('pcre2', src / 'pcre2-10.45', ['-DBUILD_SHARED_LIBS=OFF', '-DBUILD_STATIC_LIBS=ON',
                                     '-DPCRE2_BUILD_PCRE2GREP=OFF', '-DPCRE2_BUILD_TESTS=OFF']),
        ('zstd', src / 'zstd-1.5.7/build/cmake', ['-DZSTD_BUILD_STATIC=ON', '-DZSTD_BUILD_SHARED=OFF',
                                               '-DZSTD_BUILD_PROGRAMS=OFF', '-DZSTD_BUILD_TESTS=OFF',
                                               '-DZSTD_BUILD_DICTBUILDER=OFF']),
    ):
        output = work / name
        execute([*cmake, '-S', path, '-B', output, *options], env=env)
        execute(['cmake', '--build', output, '--parallel', jobs], env=env)
        execute(['cmake', '--install', output], env=env)


def compile_meson_dependencies(src, work, prefix, llvm, jobs, env):
    cross = work / 'ohos.ini'
    cross.write_text(f"""[binaries]
c = '{env['CC']}'
cpp = '{env['CXX']}'
ar = '{llvm / 'llvm-ar'}'
strip = '{llvm / 'llvm-strip'}'
pkg-config = '{shutil.which('pkg-config')}'

[host_machine]
system = 'linux'
cpu_family = 'aarch64'
cpu = 'aarch64'
endian = 'little'

[properties]
needs_exe_wrapper = true
pkg_config_libdir = '{env['PKG_CONFIG_LIBDIR']}'
""")
    for name, options in (
        ('glib-2.82.0', ['-Dselinux=disabled', '-Dlibelf=disabled', '-Dlibmount=disabled', '-Dsysprof=disabled',
                         '-Ddtrace=disabled', '-Dsystemtap=disabled', '-Dintrospection=disabled',
                         '-Dtests=false', '-Dinstalled_tests=false', '-Dnls=disabled', '-Dman-pages=disabled']),
        ('libslirp', []),
    ):
        output = work / name
        execute(['meson', 'setup', output, src / name, '--cross-file', cross, '--wrap-mode=nodownload',
                 '--prefix', prefix, '--libdir', 'lib', '--buildtype=release', '-Ddefault_library=static',
                 *options], env=env)
        execute(['meson', 'compile', '-C', output, '-j', jobs], env=env)
        execute(['meson', 'install', '-C', output], env=env)


def build_qemu(src, work, output, prefix, env, jobs, interpreter):
    mode = 'tci' if interpreter else 'jit'
    tree = work / mode
    tree.mkdir()
    qemu = src / 'qemu'
    includes = (f'-I{prefix}/include -I{prefix}/include/glib-2.0 '
                f'-I{prefix}/lib/glib-2.0/include -I{prefix}/include/pixman-1')
    execute([qemu / 'configure', '--target-list=aarch64-softmmu', '--cross-prefix=',
             '--host-cc=cc', '--without-default-features', '--disable-download',
             '--disable-rust', '--disable-docs', '--disable-werror', '--disable-kvm', '--disable-xen',
             '--disable-debug-info', '--disable-stack-protector', '--enable-tcg', '--enable-tools', '--enable-fdt=internal',
             '--with-coroutine=sigaltstack', '--enable-slirp', '--enable-virtfs', '--enable-attr',
             '--enable-zstd', '--enable-strip', '--enable-trace-backends=nop',
             f'--extra-cflags={HARMONY_DEFINES} {includes}', f'--extra-ldflags=-L{prefix}/lib -Wl,--exclude-libs,ALL',
             *(['--enable-tcg-interpreter'] if interpreter else [])], cwd=tree, env=env)
    targets = [f'libqemu-system-aarch64{"-tci" if interpreter else ""}.so']
    if interpreter:
        targets.append('libqemu-img.so')
    execute(['make', '-j', jobs, *targets], cwd=tree, env=env)
    for name in targets:
        shutil.copyfile(tree / name, output / name)


def patch_tci_soname(qemu):
    path = qemu / 'meson.build'
    before = '    emulator = shared_library(exe_name,\n'
    after = """    emulator_name = exe_name
    if get_option('tcg_interpreter')
      emulator_name += '-tci'
    endif
    emulator = shared_library(emulator_name,
"""
    text = path.read_text()
    if text.count(before) != 1:
        raise ValueError('The pinned QEMU shared-library declaration changed')
    path.write_text(text.replace(before, after))


def stage_qemu_subprojects(src):
    projects = src / 'qemu/subprojects'
    for name in ('dtc', 'keycodemapdb', 'berkeley-softfloat-3', 'berkeley-testfloat-3'):
        target = projects / name
        shutil.move(src / name, target)
        overlay = projects / 'packagefiles' / name
        if overlay.is_dir():
            shutil.copytree(overlay, target, dirs_exist_ok=True)


def write_notices(src, destination):
    destination.mkdir()
    for name, relative in {
        'QEMU-LICENSE.txt': 'qemu/LICENSE',
        'QEMU-GPL-2.0.txt': 'qemu/COPYING',
        'QEMU-LGPL-2.1.txt': 'qemu/COPYING.LIB',
        'GLib-COPYING.txt': 'glib-2.82.0/COPYING',
        'GVDB-COPYING.txt': 'glib-2.82.0/subprojects/gvdb/COPYING',
        'proxy-libintl-COPYING.txt': 'glib-2.82.0/subprojects/proxy-libintl/COPYING',
        'libslirp-COPYRIGHT.txt': 'libslirp/COPYRIGHT',
        'libffi-LICENSE.txt': 'libffi-3.4.6/LICENSE',
        'libfdt-BSD-2-Clause.txt': 'qemu/subprojects/dtc/BSD-2-Clause',
        'libfdt-GPL.txt': 'qemu/subprojects/dtc/GPL',
        'libfdt-README-LICENSE.txt': 'qemu/subprojects/dtc/README.license',
        'keycodemapdb-BSD.txt': 'qemu/subprojects/keycodemapdb/LICENSE.BSD',
        'keycodemapdb-GPL-2.0.txt': 'qemu/subprojects/keycodemapdb/LICENSE.GPL2',
        'PCRE2-COPYING.txt': 'pcre2-10.45/COPYING',
        'pixman-COPYING.txt': 'pixman-0.42.2/COPYING',
        'zlib-LICENSE.txt': 'zlib-1.3.1/LICENSE',
        'zstd-LICENSE.txt': 'zstd-1.5.7/LICENSE',
        'zstd-GPL-2.0.txt': 'zstd-1.5.7/COPYING',
    }.items():
        shutil.copyfile(src / relative, destination / name)
    for file in sorted((src / 'glib-2.82.0/LICENSES').glob('*.txt')):
        shutil.copyfile(file, destination / ('GLib-' + file.name))
    for path in (LOCK, LOCK.with_name('guest-source-lock.json'), LOCK.with_name('THIRD-PARTY-NOTICES.md')):
        shutil.copyfile(path, destination / path.name)
    for path in sorted(PATCHES.glob('*.patch')):
        shutil.copyfile(path, destination / (path.name + '.txt'))


def write_source_bundle(cache, work, lock):
    output = work / 'qemu-corresponding-source.tar.gz'
    with tempfile.TemporaryDirectory(prefix='.qemu-source-', dir=work) as temporary, \
            tarfile.open(output, 'w:gz', compresslevel=6) as archive:
        for name, (_, commit) in lock['git'].items():
            snapshot = Path(temporary) / f'{name}-{commit}.tar'
            execute(['git', '-C', cache / name, 'archive', '--format=tar',
                     f'--prefix={name}/', f'--output={snapshot}', commit])
            archive.add(snapshot, 'source/' + snapshot.name)
        for name in lock['archives']:
            with (cache / name).open('rb') as file:
                member = tarfile.TarInfo('source/' + name)
                member.size = os.fstat(file.fileno()).st_size
                member.mode = 0o644
                archive.addfile(member, file)
        files = [Path(__file__).resolve(), LOCK, LOCK.with_name('THIRD-PARTY-NOTICES.md'),
                 LOCK.parent / 'native/build.py', LOCK.parent / 'native/worker.c',
                 *sorted(PATCHES.glob('*.patch'))]
        for path in files:
            archive.add(path, 'dsh-go/' + path.relative_to(REPO).as_posix())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--sdk-native', required=True, type=Path)
    parser.add_argument('--cache', required=True, type=Path)
    parser.add_argument('--out', required=True, type=Path)
    parser.add_argument('--jobs', type=int, default=4)
    args = parser.parse_args()
    if args.jobs < 1:
        parser.error('--jobs must be positive')
    work, cache = args.out.resolve(), args.cache.resolve()
    llvm = args.sdk_native.resolve() / 'llvm/bin'
    if not (llvm / 'aarch64-unknown-linux-ohos-clang').is_file():
        parser.error('--sdk-native has no HarmonyOS ARM64 Clang')
    work.mkdir()
    output, prefix, src = work / 'lib', work / 'sysroot', work / 'source'
    output.mkdir()
    lock = json.loads(LOCK.read_text())
    sources(src, cache, lock)
    stage_qemu_subprojects(src)
    shutil.move(src / 'proxy-libintl', src / 'glib-2.82.0/subprojects/proxy-libintl')
    for patch in sorted(PATCHES.glob('*.patch')):
        execute(['git', 'apply', patch], cwd=src / 'qemu')
    patch_tci_soname(src / 'qemu')
    env = {
        **os.environ, 'CC': str(llvm / 'aarch64-unknown-linux-ohos-clang'),
        'CXX': str(llvm / 'aarch64-unknown-linux-ohos-clang++'), 'AR': str(llvm / 'llvm-ar'),
        'RANLIB': str(llvm / 'llvm-ranlib'), 'STRIP': str(llvm / 'llvm-strip'),
        'CFLAGS': '-O2 -fPIC', 'CXXFLAGS': '-O2 -fPIC',
        'PKG_CONFIG_PATH': '', 'PKG_CONFIG_LIBDIR': str(prefix / 'lib/pkgconfig'),
    }
    jobs = str(args.jobs)
    compile_dependencies(src, work, prefix, jobs, env)
    compile_meson_dependencies(src, work, prefix, llvm, jobs, env)
    build_qemu(src, work, output, prefix, env, jobs, interpreter=True)
    build_qemu(src, work, output, prefix, env, jobs, interpreter=False)
    for path in output.glob('*.so'):
        execute([llvm / 'llvm-strip', '--strip-unneeded', path])
    write_notices(src, work / 'notices')
    write_source_bundle(cache, work, lock)
    print(json.dumps({path.name: sha256(path) for path in sorted(output.glob('*.so'))}, indent=2))


if __name__ == '__main__':
    main()
