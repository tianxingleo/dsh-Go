"""Assemble the HarmonyOS raw resource from pinned npm archives."""

import hashlib
from pathlib import Path
import sys
import tarfile
import zipfile


HERE = Path(__file__).resolve().parent
OUTPUT = HERE.parents[2] / 'app/ohos/entry/src/main/resources/rawfile/dsh-document-viewer.zip'
ASSETS_OUTPUT = HERE.parents[2] / 'app/assets/document-viewer/dsh-document-viewer.zip'
INPUTS = {
    'file-viewer-docx-0.3.43.tgz': '6726f28185f647bef424b9bdcc36b1aa4d2f05b5cf55beec8504e5f46fdb7615',
    'file-viewer-renderer-pdf-3.3.7.tgz': 'c8e4692c3f06a38a87eb3bda65102ee971e5b91f54679d2b1eec1c1844fb597b',
    'jszip-3.10.2.tgz': '4ee15dcb3f5433b736a41d091bcad37facee4a4aa96f9e21194789da886ac226',
    'pako-1.0.11.tgz': '0d4028dc0352a740c30cbfd772917f2744986d42bfa0b06ec7642bffe7ad3941',
}


def add(assets, tar, source, destination):
    with tar.extractfile(source) as stream:
        assets[destination] = stream.read()


def main(folder):
    assets = {name: (HERE / name).read_bytes() for name in ('index.html', 'viewer.js')}
    for name, digest in INPUTS.items():
        path = folder / name
        if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            raise SystemExit(f'Unexpected SHA-256 for {name}')
        with tarfile.open(path, 'r:gz') as tar:
            if name.startswith('file-viewer-docx-'):
                add(assets, tar, 'package/dist/docx-preview.min.js', 'docx-preview.min.js')
                add(assets, tar, 'package/LICENSE', 'licenses/docx.txt')
            elif name.startswith('file-viewer-renderer-pdf-'):
                prefix = 'package/dist/vendor/pdfjs/'
                for member in tar:
                    if not member.isfile() or not member.name.startswith(prefix):
                        continue
                    path = member.name.removeprefix(prefix)
                    if path.startswith(('legacy/build/', 'cmaps/', 'standard_fonts/', 'wasm/')) or '/' not in path:
                        add(assets, tar, member.name, f'pdfjs/{path}')
            elif name.startswith('jszip-'):
                add(assets, tar, 'package/dist/jszip.min.js', 'jszip.min.js')
                add(assets, tar, 'package/LICENSE.markdown', 'licenses/jszip.txt')
            else:
                add(assets, tar, 'package/LICENSE', 'licenses/pako.txt')
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(OUTPUT, 'w') as bundle:
        for name, data in sorted(assets.items()):
            bundle.writestr(zipfile.ZipInfo(name), data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    # The app also loads the bundle from its own assets on HarmonyOS; keep the
    # checked-in copy identical so every flutter build has it.
    ASSETS_OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    ASSETS_OUTPUT.write_bytes(OUTPUT.read_bytes())


if __name__ == '__main__':
    main(Path(sys.argv[1]))
