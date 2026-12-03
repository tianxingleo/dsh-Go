#!/usr/bin/env python3
"""Install pinned pure wheels and npm tarballs into an owner-managed package store."""
import argparse
import email.parser
import fcntl
import gzip
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import ssl
import stat
import sys
import tarfile
import tempfile
import urllib.parse
import urllib.request
import zipfile


MAX_ARCHIVE = 64 * 1024 * 1024
MAX_EXPANDED = 256 * 1024 * 1024
MAX_MEMBERS = 16_384
REGISTRIES = {
    'python': {'pypi.org', 'files.pythonhosted.org'},
    'npm': {'registry.npmjs.org'},
}
NATIVE_SUFFIXES = {'.node', '.pyd', '.dylib', '.dll', '.exe', '.a', '.o', '.wasm'}
NATIVE_HEADERS = (b'\x7fELF', b'MZ', b'\x00asm', b'!<arch>\n', b'\xcf\xfa\xed\xfe', b'\xfe\xed\xfa\xcf',
                  b'\xce\xfa\xed\xfe', b'\xfe\xed\xfa\xce', b'\xca\xfe\xba\xbe', b'\xbe\xba\xfe\xca',
                  b'\xca\xfe\xba\xbf', b'\xbf\xba\xfe\xca')


def package_name(kind, name):
    if kind == 'python' and re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]*', name):
        return re.sub(r'[-_.]+', '-', name).lower()
    if kind == 'npm' and re.fullmatch(r'(?:@[a-z0-9][a-z0-9_.-]*/)?[a-z0-9][a-z0-9_.-]*', name):
        return name
    raise ValueError('Invalid package name')


def registry_url(kind, url):
    parsed = urllib.parse.urlsplit(url)
    if (parsed.scheme != 'https' or parsed.netloc not in REGISTRIES[kind] or parsed.fragment):
        raise ValueError('Unexpected package registry URL')
    return url


def broker_open(kind, url, channel):
    for _ in range(6):
        result = channel.request(registry_url(kind, url))
        status = result['status']
        if status == 200:
            return io.BytesIO(result['body'])
        if status not in (301, 302, 303, 307, 308) or not result['headers'].get('location'):
            raise ValueError(f'Package registry returned HTTP {status}')
        url = urllib.parse.urljoin(url, result['headers']['location'])
    raise ValueError('Too many package registry redirects')


def fetch(kind, name, version, filename, ca, proxy, channel=None):
    class RegistryRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, request, fp, code, msg, headers, newurl):
            return super().redirect_request(request, fp, code, msg, headers, registry_url(kind, newurl))

    if channel is None:
        tls = ssl.create_default_context(cafile=ca)
        opener = urllib.request.build_opener(RegistryRedirect(),
            urllib.request.ProxyHandler({'https': proxy} if proxy else {}), urllib.request.HTTPSHandler(context=tls))

    def open_url(url):
        if channel is not None:
            return broker_open(kind, url, channel)
        return opener.open(registry_url(kind, url), timeout=30)

    slug = urllib.parse.quote(name, safe='')
    release = urllib.parse.quote(version, safe='')
    url = f'https://pypi.org/pypi/{slug}/{release}/json' if kind == 'python' else f'https://registry.npmjs.org/{slug}/{release}'
    with open_url(url) as response:
        metadata = response.read(8 * 1024 * 1024 + 1)
    if len(metadata) > 8 * 1024 * 1024:
        raise ValueError('Registry metadata is too large')
    record = json.loads(metadata)
    if kind == 'python':
        matches = [row['url'] for row in record['urls'] if row['filename'] == filename and row['packagetype'] == 'bdist_wheel']
        if len(matches) != 1:
            raise ValueError('Select an exact wheel filename from the registry')
        url = matches[0]
    else:
        url = record['dist']['tarball']
    return open_url(url)


def member_path(name):
    parts = name.rstrip('/').split('/')
    if ('\\' in name or '\0' in name or any(part in ('', '.', '..') for part in parts)):
        raise ValueError('Unsafe archive member name')
    return PurePosixPath(*parts)


def extract(kind, source, output, name, version):
    total = 0
    count = 0

    def write(path, size, stream):
        nonlocal total, count
        total += size
        count += 1
        if total > MAX_EXPANDED or count > MAX_MEMBERS or size < 0:
            raise ValueError('Package expands beyond the installation limit')
        lower = path.name.lower()
        if path.suffix.lower() in NATIVE_SUFFIXES or lower.endswith('.so') or '.so.' in lower or lower == 'binding.gyp':
            raise ValueError('Native extensions must be built into the HAP')
        if kind == 'python' and (path.suffix.lower() == '.pth' or path.parts[0].endswith('.data')):
            raise ValueError('Wheel requires an installation hook or an external destination')
        head = stream.read(min(8, size))
        if head.startswith(NATIVE_HEADERS):
            raise ValueError('Package contains a native binary')
        destination = output / path
        destination.parent.mkdir(parents=True, exist_ok=True)
        with destination.open('xb') as file:
            file.write(head)
            shutil.copyfileobj(stream, file, 65536)
            if file.tell() != size:
                raise ValueError('Wrong expanded package member size')
            file.flush()
            os.fsync(file.fileno())

    if kind == 'python':
        with zipfile.ZipFile(source) as archive:
            if len(archive.infolist()) > MAX_MEMBERS:
                raise ValueError('Too many wheel members')
            for item in archive.infolist():
                path = member_path(item.filename)
                if stat.S_IFMT(item.external_attr >> 16) not in (0, stat.S_IFREG, stat.S_IFDIR):
                    raise ValueError('Wheel contains a link or special file')
                if item.is_dir():
                    continue
                if path.parts[0].endswith('.data') and (path.parts[1:2] == ('scripts',)
                        or path.parts[1:4] == ('data', 'share', 'man')):
                    # Importable packages do not install launchers or manual pages.
                    continue
                with archive.open(item) as stream:
                    write(path, item.file_size, stream)
        wheel_records = list(output.glob('*.dist-info/WHEEL'))
        if len(wheel_records) != 1:
            raise ValueError('Missing unambiguous wheel metadata')
        parser = email.parser.Parser()
        metadata_path = wheel_records[0].with_name('METADATA')
        if wheel_records[0].stat().st_size > 65536 or metadata_path.stat().st_size > 1024 * 1024:
            raise ValueError('Wheel metadata is too large')
        wheel = parser.parsestr(wheel_records[0].read_text(encoding='utf-8'), headersonly=True)
        metadata = parser.parsestr(metadata_path.read_text(encoding='utf-8'), headersonly=True)
        tags = wheel.get_all('Tag', [])
        if (wheel.get('Root-Is-Purelib', '').lower() != 'true' or not tags
                or any(not re.fullmatch(r'py(?:2|3|312)(?:\.py(?:2|3|312))*-none-any', tag) for tag in tags)
                or not any(re.search(r'(?:^|\.)py(?:3|312)(?:\.|-)', tag) for tag in tags)):
            raise ValueError('Only pure Python 3.12-compatible wheels are supported')
        if package_name(kind, metadata.get('Name', '')) != name or metadata.get('Version') != version:
            raise ValueError('Wheel metadata differs from the requested release')
    else:
        class BoundedTar:
            def __init__(self, stream):
                self.stream = stream
                self.remaining = MAX_EXPANDED + 4 * 1024 * 1024

            def read(self, size):
                result = self.stream.read(min(size, self.remaining + 1))
                self.remaining -= len(result)
                if self.remaining < 0:
                    raise ValueError('npm tarball exceeds the expanded size limit')
                return result

        with gzip.GzipFile(fileobj=source) as stream, tarfile.open(fileobj=BoundedTar(stream), mode='r|') as archive:
            for index, item in enumerate(archive, 1):
                path = member_path(item.name)
                if index > MAX_MEMBERS or path.parts[0] != 'package':
                    raise ValueError('Invalid npm tarball layout')
                if item.isdir():
                    continue
                if not item.isfile() or len(path.parts) < 2 or item.sparse is not None:
                    raise ValueError('npm tarball contains a link or special file')
                with archive.extractfile(item) as stream:
                    write(PurePosixPath(*path.parts[1:]), item.size, stream)
        metadata_path = output / 'package.json'
        if metadata_path.stat().st_size > 1024 * 1024:
            raise ValueError('npm metadata is too large')
        metadata = json.loads(metadata_path.read_bytes())
        if metadata.get('name') != name or metadata.get('version') != version or metadata.get('gypfile'):
            raise ValueError('npm metadata differs from the requested pure release')


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def activate(slot, values):
    with tempfile.NamedTemporaryFile(dir=slot, prefix='.selection-', mode='w', delete=False, encoding='utf-8') as file:
        pending = Path(file.name)
        try:
            json.dump(values, file)
            file.flush()
            os.fsync(file.fileno())
            os.replace(pending, slot / 'selection.json')
            sync_dir(slot)
        finally:
            pending.unlink(missing_ok=True)


def generation_exists(slot, value):
    return value is not None and not (slot / value).is_symlink() and (slot / value).is_dir()


def selection(slot, *, recover=False):
    try:
        record = json.loads((slot / 'selection.json').read_bytes())
    except FileNotFoundError:
        return {'schema': 1, 'current': None, 'previous': None}
    if record.get('schema') != 1 or any(value is not None and (not isinstance(value, str)
            or not re.fullmatch('[a-f0-9]{64}', value) or (not recover and not generation_exists(slot, value)))
            for value in (record['current'], record['previous'])):
        raise ValueError('Package selection is damaged')
    return record


def install(root, kind, name, version, expected, stream):
    name = package_name(kind, name)
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9.!+_-]{0,127}', version) or not re.fullmatch('[a-f0-9]{64}', expected):
        raise ValueError('A pinned release version and SHA-256 are required')
    slot = root / 'packages' / 'v1' / kind / name.replace('/', '%2f')
    slot.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.TemporaryFile(dir=slot) as source:
        size = 0
        digest = hashlib.sha256()
        while chunk := stream.read(65536):
            size += len(chunk)
            if size > MAX_ARCHIVE:
                raise ValueError('Compressed package exceeds the installation limit')
            digest.update(chunk)
            source.write(chunk)
        if digest.hexdigest() != expected:
            raise ValueError('Package SHA-256 differs from the requested release')
        source.seek(0)
        generation = slot / expected
        with (slot / '.lock').open('ab') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            for path in slot.glob('.extract-*'):
                shutil.rmtree(path)
            with tempfile.TemporaryDirectory(dir=slot, prefix='.extract-') as path:
                output = Path(path) / 'package'
                output.mkdir(mode=0o700)
                extract(kind, source, output, name, version)
                for directory, _, _ in os.walk(output, topdown=False):
                    sync_dir(directory)
                current = selection(slot)['current']
                if current != expected:
                    if not generation.exists():
                        output.rename(generation)
                        sync_dir(slot)
                    activate(slot, {'schema': 1, 'current': expected, 'previous': current})
        return generation


def rollback(root, kind, name):
    slot = root / 'packages' / 'v1' / kind / package_name(kind, name).replace('/', '%2f')
    with (slot / '.lock').open('ab') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        record = selection(slot, recover=True)
        if not generation_exists(slot, record['previous']):
            raise ValueError('No previous package version to restore')
        displaced = record['current'] if generation_exists(slot, record['current']) else None
        record['current'], record['previous'] = record['previous'], displaced
        activate(slot, record)
        return slot / record['current']


def mount_python_packages(root):
    packages = root / 'packages' / 'v1' / 'python'
    if not packages.is_dir():
        return
    for slot in sorted(packages.iterdir()):
        if not slot.is_dir() or slot.is_symlink():
            continue
        current = selection(slot)['current']
        if current is not None:
            # Shipped standard modules and extensions keep precedence. Do not
            # process .pth files or import package code during initialization.
            sys.path.append(str(slot / current))


def export_npm(name):
    slot = Path(__file__).resolve().parent / '.dsh-packages' / 'packages' / 'v1' / 'npm' / name.replace('/', '%2f')
    current = selection(slot)['current']
    if current is None:
        raise ValueError('No active npm package to export')
    target = Path('node_modules').joinpath(*name.split('/'))
    target.parent.mkdir(parents=True, exist_ok=True)
    target.mkdir()
    # The isolated workspace is discarded if copying fails.
    package = slot / current
    for directory, folders, files in os.walk(package):
        source = Path(directory)
        output = target / source.relative_to(package)
        for folder in folders:
            (output / folder).mkdir()
        for file in files:
            shutil.copyfile(source / file, output / file)
    return target


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, help='Private package store owned by the runtime')
    parser.add_argument('kind', choices=REGISTRIES)
    parser.add_argument('name')
    action = parser.add_subparsers(dest='action', required=True)
    install_parser = action.add_parser('install')
    install_parser.add_argument('version')
    install_parser.add_argument('sha256')
    install_parser.add_argument('--wheel')
    install_parser.add_argument('--archive', type=Path)
    install_parser.add_argument('--ca')
    install_parser.add_argument('--proxy')
    action.add_parser('rollback')
    action.add_parser('export')
    args = parser.parse_args()
    name = package_name(args.kind, args.name)
    if args.action == 'export':
        if args.kind != 'npm' or args.root:
            parser.error('Export reads the active npm package into node_modules')
        print(export_npm(name))
        return
    if args.root is None:
        parser.error('Install and rollback require --root')
    if args.action == 'rollback':
        print(rollback(args.root, args.kind, name))
        return
    if args.kind == 'python' and not args.archive and not args.wheel:
        parser.error('An online Python install needs --wheel')
    descriptor = os.environ.get('DSH_NATIVE_HTTPS_FD')
    channel = None
    if descriptor is not None and not args.archive:
        if args.ca or args.proxy:
            parser.error('The approved job channel owns TLS and proxy configuration')
        from tool_network import NativeHttpsChannel
        channel = NativeHttpsChannel(int(descriptor))
    try:
        source = (args.archive.open('rb') if args.archive else
                  fetch(args.kind, name, args.version, args.wheel, args.ca, args.proxy, channel))
        with source:
            print(install(args.root, args.kind, name, args.version, args.sha256, source))
    finally:
        if channel is not None:
            channel.close()


if __name__ == '__main__':
    main()
