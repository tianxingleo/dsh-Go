#!/usr/bin/env python3
"""Build a version-locked CPython site-packages tree from pure PyPI wheels."""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import shutil
import tempfile


HERE = Path(__file__).resolve().parent
INSTALLER = HERE.parents[3] / 'runtime/ohos/native-tools/install-pure.py'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', required=True, type=Path)
    parser.add_argument('--wheels', type=Path, help='Optional cache containing the original wheel filenames')
    args = parser.parse_args()
    output = args.out.absolute()
    if output.exists() or output.is_symlink():
        parser.error('Output already exists')
    output.parent.mkdir(parents=True, exist_ok=True)
    spec = importlib.util.spec_from_file_location('native_package_installer', INSTALLER)
    installer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(installer)
    lock = HERE / 'python-wheels.lock'
    with tempfile.TemporaryDirectory(prefix='.dsh-python-pure-', dir=output.parent) as directory:
        work = Path(directory)
        bundle = work / 'bundle'
        sites = bundle / 'site-packages'
        sites.mkdir(parents=True)
        for row in lock.read_text(encoding='utf-8').splitlines():
            if not row or row.startswith('#'):
                continue
            name, version, filename, sha = row.split()
            source = ((args.wheels / filename).open('rb') if args.wheels else
                      installer.fetch('python', name, version, filename, None, None))
            with source:
                generation = installer.install(work, 'python', name, version, sha, source)
            for part in generation.iterdir():
                destination = sites / part.name
                if destination.exists():
                    raise ValueError(f'Wheel {filename} collides with another package: {part.name}')
                part.rename(destination)
            print(f'{name} {version}', flush=True)
        shutil.copyfile(lock, bundle / lock.name)
        files = []
        for path in sorted(p for p in bundle.rglob('*') if p.is_file()):
            with path.open('rb') as source:
                digest = hashlib.file_digest(source, 'sha256').hexdigest()
            files.append({'path': path.relative_to(bundle).as_posix(), 'size': path.stat().st_size, 'sha256': digest})
        (bundle / 'manifest.json').write_text(json.dumps({'schema': 1, 'python': '3.12', 'files': files}) + '\n', encoding='utf-8')
        bundle.rename(output)


if __name__ == '__main__':
    main()
