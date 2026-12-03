#!/usr/bin/env python3
"""Validate isolated CPython build inputs and their compiled HAP pairing."""

import argparse
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import re
from zipfile import ZipFile


PREFIX = 'runtime/ohos/native-tools/builtin/'
MANIFEST = 'files/' + PREFIX + 'manifest.json'
CHILD = 'libdsh_python_job.so'
HOST = 'libdsh_native_process.so'
GRANTS = 'libdsh_workspace_grants.so'
NATIVE = re.compile(r'(?:libdsh_python_job|libdsh_py_(?:dep|ext)_[a-f0-9]{20})\.so')
SHA256 = re.compile(r'[a-f0-9]{64}')


def verify(path, record):
    if path.resolve() != path or not path.is_file() or path.stat().st_size != record['size']:
        raise ValueError(f'Invalid native Python artifact: {record["path"]}')
    with path.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != record['sha256']:
            raise ValueError(f'Native Python artifact hash mismatch: {record["path"]}')


def load_stage(bundle):
    manifest = bundle / 'manifest.json'
    if manifest.is_symlink() or not manifest.is_file():
        raise ValueError('Missing native Python input manifest')
    payload = manifest.read_bytes()
    data = json.loads(payload)
    if data['schema'] != 1 or data['python'] != '3.12.15':
        raise ValueError('Unsupported native Python input version')
    names, libraries, assets = set(), [], []
    for row in data['files']:
        name = row['path']
        path = PurePosixPath(name)
        if (not path.parts or path.is_absolute() or name in names or '\\' in name or '..' in path.parts
                or path.as_posix() != name or not SHA256.fullmatch(row['sha256'])
                or type(row['size']) is not int or row['size'] < 0):
            raise ValueError(f'Invalid native Python input path: {name}')
        names.add(name)
        if path.parts[0] == 'arm64-v8a':
            if len(path.parts) != 2 or not NATIVE.fullmatch(path.name) or not row['size']:
                raise ValueError(f'Unexpected HAP native library: {name}')
            libraries.append(row)
        elif path.parts[0] == 'notices' or name in ('assets.dshws', 'python/cacert.pem'):
            assets.append(row)
        elif path.parts[0] == 'python':
            continue
        else:
            raise ValueError(f'Unknown native Python artifact: {name}')
        verify(bundle / path, row)
    if not {'assets.dshws', 'python/cacert.pem', f'arm64-v8a/{CHILD}'} <= names or not any(
            Path(row['path']).name.startswith('libdsh_py_dep_') for row in libraries):
        raise ValueError('Missing native Python assets, child entry or runtime library')
    return payload, sorted(libraries, key=lambda row: row['path']), assets


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--bundle', type=Path)
    archive = parser.add_mutually_exclusive_group()
    archive.add_argument('--runtime', type=Path)
    archive.add_argument('--hap', type=Path)
    args = parser.parse_args()
    candidate = load_stage(args.bundle.resolve()) if args.bundle else None
    if args.runtime or args.hap:
        with ZipFile(args.runtime or args.hap) as package:
            name = 'dsh-runtime/runtime.zip' if args.runtime else 'resources/rawfile/dsh-runtime/runtime.zip'
            with ZipFile(io.BytesIO(package.read(name))) as runtime:
                rows = runtime.namelist()
                if (MANIFEST in rows) != bool(candidate) or rows.count(MANIFEST) > 1:
                    raise ValueError('HAP native Python inputs and rawfile runtime disagree')
                if candidate and runtime.read(MANIFEST) != candidate[0]:
                    raise ValueError('HAP native Python artifacts differ from the runtime manifest')
            if args.hap and candidate:
                for row in candidate[1]:
                    with package.open('libs/' + row['path']) as stream:
                        if hashlib.file_digest(stream, 'sha256').hexdigest() != row['sha256']:
                            raise ValueError(f'HAP library differs from native Python input: {row["path"]}')
                for name in (HOST, GRANTS):
                    if package.getinfo('libs/arm64-v8a/' + name).file_size == 0:
                        raise ValueError(f'HAP isolated Python requires {name}')
    if candidate:
        for row in candidate[1]:
            print(PurePosixPath(row['path']).name)


if __name__ == '__main__':
    main()
