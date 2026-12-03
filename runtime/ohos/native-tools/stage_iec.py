#!/usr/bin/env python3
"""Stage the pinned IEC/Python reference sources without copying HAP binaries."""
import argparse
import io
from pathlib import Path
import subprocess
import tarfile
import tempfile

GUNCAT = '58d90582fa9f9af9e9b58b3b84d6a5495c078b7f'
IEC_BASE = 'b1b89fa43b847167424420c33ff9b1b56cc43f08'
IEC_REFERENCE = '7b843cc680e0c735ef1ba4b4e61de42f2369e0d7'
SOURCES = ('LICENSE', 'LICENSES', 'THIRD_PARTY_NOTICES.md', 'third_party/bettersh',
           'tooling/python', 'tools/build-iec-runtime.sh', 'docs/legal/OFL-1.1-SourceHanSans.txt',
           'entry/src/main/resources/rawfile/python/cacert.pem',
           'entry/src/main/resources/rawfile/python/fonts/SourceHanSansSC-Regular.otf')
EXCLUDED = (
    'third_party/bettersh/iec/platform/ohos/har/libs/',
    'third_party/bettersh/feature/bsh_main/libs/',
)


def stage(checkout, output):
    def git(*args):
        return subprocess.check_output(['git', '-C', str(checkout), *args])

    candidates = git('ls-tree', '-r', '-z', GUNCAT, '--', *SOURCES).split(b'\0')
    files = []
    for item in filter(None, candidates):
        attributes, path = item.decode().split('\t', 1)
        if path.startswith(EXCLUDED) or Path(path).name == '.gitmodules':
            continue
        if attributes.split()[0] not in ('100644', '100755'):
            raise ValueError(f'Source is not a regular Git blob: {path}')
        if any(part in {'.git', '.gitmodules'} for part in Path(path).parts):
            raise ValueError(f'Unexpected Git metadata: {path}')
        files.append(path)

    # Only select actual Git blobs. No pre-built shared objects, embedded archives
    # or foreign toolchains enter this tree.
    archived_types = {'.a', '.apk', '.hap', '.har', '.xz', '.zip', '.tar', '.gz', '.tgz', '.jar'}
    files = [path for path in files if '.so' not in Path(path).name.split('.debug')[0].lower()
             and Path(path).suffix.lower() not in archived_types]
    required = {
        'LICENSE', 'THIRD_PARTY_NOTICES.md', 'third_party/bettersh/VENDOR.md',
        'third_party/bettersh/iec/LICENSE', 'third_party/bettersh/iec/exec/exec_session.cpp',
        'third_party/bettersh/iec/exec/py_runner.cpp', 'tooling/python/build-cpython-ohos.sh',
        'docs/legal/OFL-1.1-SourceHanSans.txt', 'entry/src/main/resources/rawfile/python/cacert.pem',
        'entry/src/main/resources/rawfile/python/fonts/SourceHanSansSC-Regular.otf',
    }
    if not required.issubset(files):
        raise ValueError('Pinned source tree is incomplete')

    output = output.absolute()
    if output.exists() or output.is_symlink():
        raise ValueError('Output exists')
    with tempfile.TemporaryDirectory(prefix='dsh-iec-', dir=output.parent) as temp:
        private = Path(temp) / 'source'
        private.mkdir()
        # Read the selected version from the Git object database. Worktree edits
        # cannot change a staged file. Process a directory at a time on Windows
        # to keep the executable command line bounded.
        for start in range(0, len(files), 64):
            selected = files[start:start + 64]
            data = git('archive', '--format=tar', GUNCAT, '--', *selected)
            with tarfile.open(fileobj=io.BytesIO(data)) as archive:
                for member in archive:
                    if member.isdir():
                        continue
                    if not member.isfile() or member.name not in selected:
                        raise ValueError(f'Unexpected archive member: {member.name}')
                    destination = private / member.name
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    with destination.open('xb') as out:
                        out.write(archive.extractfile(member).read())
                    destination.chmod(member.mode & 0o755)
        (private / 'UPSTREAM-COMMITS.txt').write_text(
            f'Guncat={GUNCAT}\nIEC_BASE={IEC_BASE}\nIEC_REFERENCE={IEC_REFERENCE}\n', encoding='utf-8')
        if output.exists() or output.is_symlink():
            raise ValueError('Output exists')
        private.rename(output)
    return len(files)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--guncat', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    print(f'Staged {stage(args.guncat, args.out)} files from {GUNCAT}')


if __name__ == '__main__':
    main()
