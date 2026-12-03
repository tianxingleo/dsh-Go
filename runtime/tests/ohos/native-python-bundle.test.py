import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from zipfile import ZipFile


SOURCE = Path(__file__).resolve().parents[2] / 'ohos/package/native-python-bundle.py'
SPEC = importlib.util.spec_from_file_location('native_python_bundle', SOURCE)
BUNDLE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BUNDLE)


class NativePythonBundleTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.rows = []
        self.add('assets.dshws', b'DSHWS1\n' + bytes(7))
        self.add('notices/source.txt', b'release sources')
        self.add('arm64-v8a/libdsh_python_job.so', b'fixture child')
        self.add('arm64-v8a/libdsh_py_dep_0123456789abcdefabcd.so', b'fixture Python')
        self.add('python/python312.zip', b'fixture assets')
        self.add('python/cacert.pem', b'fixture CA')

    def add(self, name, body):
        destination = self.root / name
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(body)
        self.rows.append({'path': name, 'size': len(body), 'sha256': hashlib.sha256(body).hexdigest()})

    def manifest(self):
        data = json.dumps({'schema': 1, 'python': '3.12.15', 'files': self.rows}).encode()
        (self.root / 'manifest.json').write_bytes(data)
        return data

    def test_selects_only_signed_python_files(self):
        manifest = self.manifest()
        payload, libraries, assets = BUNDLE.load_stage(self.root)
        self.assertEqual(payload, manifest)
        self.assertEqual({row['path'] for row in assets}, {'assets.dshws', 'notices/source.txt', 'python/cacert.pem'})
        self.assertEqual(len(libraries), 2)
        self.add('arm64-v8a/libnode.so', b'second node')
        self.manifest()
        with self.assertRaisesRegex(ValueError, 'Unexpected HAP native library'):
            BUNDLE.load_stage(self.root)

    def test_fails_if_a_staged_input_changed(self):
        self.manifest()
        (self.root / 'assets.dshws').write_bytes(b'DSHWS0\n' + bytes(7))
        with self.assertRaisesRegex(ValueError, 'hash mismatch'):
            BUNDLE.load_stage(self.root)

    def test_runtime_hap_assets_pairing_rejects_a_different_manifest(self):
        import subprocess
        import sys

        manifest = self.manifest()
        runtime = self.root / 'internal.zip'
        hap = self.root / 'app.hap'
        with ZipFile(runtime, 'w') as inner:
            inner.writestr(BUNDLE.MANIFEST, manifest)
        with ZipFile(hap, 'w') as archive:
            archive.write(runtime, 'resources/rawfile/dsh-runtime/runtime.zip')
            for row in self.rows:
                if row['path'].startswith('arm64-v8a/'):
                    archive.write(self.root / row['path'], 'libs/' + row['path'])
            for name in (BUNDLE.GRANTS, BUNDLE.HOST):
                archive.writestr(f'libs/arm64-v8a/{name}', b'fixture host')
        base = [sys.executable, '-B', SOURCE, '--hap', hap]
        subprocess.run([*base, '--bundle', self.root], check=True, capture_output=True)
        result = subprocess.run(base, capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('disagree', result.stderr)
        self.add('notices/extra.txt', b'new version')
        self.manifest()
        result = subprocess.run([*base, '--bundle', self.root], capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('runtime manifest', result.stderr)


if __name__ == '__main__':
    unittest.main()
