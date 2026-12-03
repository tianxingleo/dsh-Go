#!/usr/bin/env python3
"""Select the optional native runtime payloads shared by HAP build and audit."""

import argparse
import hashlib
import json
from pathlib import Path
import re


OPTIONAL = ('libdsh_linux.so', 'libdsh_workspace_grants.so', 'libdsh_image_codec.so')
PYTHON = frozenset({'libdsh_python.so', 'libpython3.14.so'})
QEMU = frozenset({'libdsh_qemu_host.so', 'libdsh_qemu_worker.so', 'libqemu-img.so',
                  'libqemu-system-aarch64-tci.so', 'libqemu-system-aarch64.so'})
IEC = frozenset({'libdsh_iec.so', 'libdsh_iec_child.so', 'libmksh.so', 'libtoybox.so'})
IEC_TOOLS = frozenset({'libgit.so', 'libcurlcmd.so', 'libdropbear.so', 'libdsh_iec_job.so',
                       'libjqcmd.so', 'libbsdtar.so', 'libbsdcpio.so', 'libbsdunzip.so', 'libzipcmd.so'})
IEC_PYTHON = frozenset(f'libdsh_iec_{name}.so' for name in
                       ('python', 'crypto', 'ssl', 'z', 'sqlite3', 'bz2', 'lzma'))
PYTHON_MODULE = re.compile(r'(?:[A-Za-z0-9_]+\.cpython-312-aarch64-linux-gnu'
                           r'|libdsh_iec_(?:ext|dep)_[a-f0-9]{16})\.so')


def iec_extensions(native):
    manifest = native / 'native-tool-libraries.json'
    if not manifest.is_file():
        raise ValueError('Native IEC Python requires native-tool-libraries.json')
    entries = json.loads(manifest.read_text())
    if not isinstance(entries, dict):
        raise ValueError('Invalid native IEC Python module manifest')
    selected = set()
    for name, checksum in entries.items():
        fixed = name in IEC | IEC_TOOLS | IEC_PYTHON
        if not (fixed or PYTHON_MODULE.fullmatch(name)) or not isinstance(checksum, str) or \
                not re.fullmatch(r'[a-f0-9]{64}', checksum):
            raise ValueError(f'Invalid native IEC Python module record: {name}')
        path = native / name
        with path.open('rb') as file:
            actual = hashlib.file_digest(file, 'sha256').hexdigest()
        if actual != checksum:
            raise ValueError(f'Native IEC Python module hash mismatch: {name}')
        if not fixed:
            selected.add(name)
    if not selected:
        raise ValueError('Native IEC Python module manifest is empty')
    return selected


def select(native):
    selected = {name for name in OPTIONAL if (native / name).is_file()}
    problems = []
    for label, group in (('Python', PYTHON), ('QEMU', QEMU), ('IEC', IEC), ('IEC Python', IEC_PYTHON)):
        supplied = {name for name in group if (native / name).is_file()}
        if supplied and supplied != group:
            problems.append('Incomplete native Python input pair' if label == 'Python' else
                            f'Incomplete native {label} input: missing {", ".join(sorted(group - supplied))}')
        selected.update(supplied)
    selected.update(name for name in IEC_TOOLS if (native / name).is_file())
    if selected & (IEC_TOOLS | IEC_PYTHON) and not IEC <= selected:
        problems.append('Extra native tools require the complete IEC gateway')
    if IEC_PYTHON <= selected:
        try:
            selected.update(iec_extensions(native))
        except (OSError, ValueError) as error:
            problems.append(str(error))
    return selected, problems


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('native', type=Path)
    args = parser.parse_args()
    names, problems = select(args.native)
    if problems:
        parser.exit(1, '\n'.join(problems) + '\n')
    for name in sorted(names):
        print(name)


if __name__ == '__main__':
    main()
