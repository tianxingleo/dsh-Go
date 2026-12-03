from concurrent.futures import ThreadPoolExecutor
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import socket
import struct
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import zipfile


PATH = Path(__file__).resolve().parents[2] / 'ohos/native-tools/install-pure.py'
SPEC = importlib.util.spec_from_file_location('installer', PATH)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)
COMPOSER_SPEC = importlib.util.spec_from_file_location('composer', PATH.parents[1] / 'package/compose-runtime.py')
COMPOSER = importlib.util.module_from_spec(COMPOSER_SPEC)
COMPOSER_SPEC.loader.exec_module(COMPOSER)
NETWORK_SPEC = importlib.util.spec_from_file_location('tool_network', PATH.with_name('tool_network.py'))
NETWORK = importlib.util.module_from_spec(NETWORK_SPEC)
NETWORK_SPEC.loader.exec_module(NETWORK)


def wheel(version, extra=None):
    result = io.BytesIO()
    with zipfile.ZipFile(result, 'w') as archive:
        archive.writestr('example.py', f'VERSION = {version!r}')
        archive.writestr('example.dist-info/METADATA', f'Name: example\nVersion: {version}\n')
        archive.writestr('example.dist-info/WHEEL', 'Root-Is-Purelib: true\nTag: py2.py3-none-any\n')
        if extra:
            archive.writestr(*extra)
    return result.getvalue()


def npm(extra=None):
    result = io.BytesIO()
    with tarfile.open(fileobj=result, mode='w:gz') as archive:
        entries = {'package/index.js': b'module.exports = 1;', 'package/package.json': json.dumps({
            'name': '@test/example', 'version': '1.0.0', 'scripts': {'install': 'exit 1'},
        }).encode()}
        for name, data in entries.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
        if extra:
            archive.addfile(extra)
    return result.getvalue()


class InstallTests(unittest.TestCase):
    def test_update_rollback_and_failed_update_leave_workspace_and_config_intact(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ('config.json', 'workspace.txt'):
                (root / name).write_text(name)
            first = self.install(root, 'python', 'Example', '1.0', wheel('1.0'))
            abandoned = first.parent / '.extract-interrupted'
            abandoned.mkdir()
            (abandoned / 'partial').write_text('interrupted write')
            second = self.install(root, 'python', 'example', '2.0', wheel('2.0'))
            self.assertFalse(abandoned.exists())
            self.install(root, 'python', 'example', '2.0', wheel('2.0'))
            with self.assertRaisesRegex(ValueError, 'SHA-256 differs'):
                MODULE.install(root, 'python', 'example', '3.0', 'a' * 64, io.BytesIO(wheel('3.0')))
            self.assertEqual(MODULE.rollback(root, 'python', 'example'), first)
            self.assertEqual((first / 'example.py').read_text(), "VERSION = '1.0'")
            self.assertEqual(MODULE.rollback(root, 'python', 'example'), second)
            for name in ('config.json', 'workspace.txt'):
                self.assertEqual((root / name).read_text(), name)

    def test_wheel_rejects_path_traversal_and_native_or_autoload_members(self):
        cases = [('../secret', b'text'), ('example.so.1', b'text'), ('init.pth', b'import x'),
                 ('data.txt', b'\x7fELF'), ('example.data/data/bin/external', b'text')]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for extra in cases:
                with self.subTest(extra=extra), self.assertRaises(ValueError):
                    self.install(root, 'python', 'example', '1.0', wheel('1.0', extra))
            self.assertFalse(list(root.rglob('selection.json')))

    def test_wheel_skips_manual_pages_and_launchers_outside_the_import_path(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for path in ('example.data/data/share/man/man1/example.1', 'example.data/scripts/launcher'):
                with self.subTest(path=path):
                    generation = self.install(root, 'python', 'example', '1.0', wheel('1.0', (path, b'content')))
                    self.assertFalse((generation / 'example.data').exists())
                    self.assertTrue((generation / 'example.py').is_file())

    def test_npm_scoped_package_and_no_lifecycle_script(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            generation = self.install(root, 'npm', '@test/example', '1.0.0', npm())
            self.assertEqual((generation / 'index.js').read_bytes(), b'module.exports = 1;')
            link = tarfile.TarInfo('package/link')
            link.type = tarfile.SYMTYPE
            link.linkname = 'index.js'
            with self.assertRaisesRegex(ValueError, 'link or special'):
                self.install(root, 'npm', '@test/example', '1.0.0', npm(link))
            self.assertEqual(MODULE.selection(generation.parent)['current'], generation.name)

    def test_export_npm_copies_nested_files_without_chmod(self):
        previous = Path.cwd()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            generation = self.install(root / '.dsh-packages', 'npm', '@test/example', '1.0.0', npm())
            (generation / 'lib').mkdir()
            (generation / 'lib/helper.js').write_bytes(b'export default 7;')
            try:
                os.chdir(root)
                with (
                    patch.object(MODULE, '__file__', str(root / 'install_pure.py')),
                    patch.object(os, 'chmod', side_effect=PermissionError()),
                ):
                    exported = MODULE.export_npm('@test/example')
                self.assertEqual((exported / 'lib/helper.js').read_bytes(), b'export default 7;')
            finally:
                os.chdir(previous)

    def test_registry_rejects_other_origins(self):
        for url in ('http://pypi.org', 'https://pypi.org.invalid', 'https://pypi.org@invalid',
                    'https://user@pypi.org', 'https://pypi.org:123'):
            with self.subTest(url=url), self.assertRaises(ValueError):
                MODULE.registry_url('python', url)
        self.assertEqual(MODULE.registry_url('python', 'https://files.pythonhosted.org/path'),
                         'https://files.pythonhosted.org/path')

    def test_package_fetch_uses_the_approved_channel_for_metadata_and_redirects(self):
        data = wheel('1.0')
        filename = 'example-1.0-py3-none-any.whl'
        first = 'https://pypi.org/pypi/example/1.0/json'
        package = 'https://files.pythonhosted.org/download'
        seen = []

        class Channel:
            def request(self, url):
                seen.append(url)
                if url == first:
                    return {'status': 200, 'headers': {}, 'body': json.dumps({'urls': [
                        {'url': package, 'filename': filename, 'packagetype': 'bdist_wheel'},
                    ]}).encode()}
                if url == package:
                    return {'status': 302, 'headers': {'location': '/archive'}}
                return {'status': 200, 'headers': {}, 'body': data}

        with MODULE.fetch('python', 'example', '1.0', filename, None, None, Channel()) as archive:
            self.assertEqual(archive.read(), data)
        self.assertEqual(seen, [first, package, 'https://files.pythonhosted.org/archive'])

        class UnapprovedRedirect(Channel):
            def request(self, url):
                if url == package:
                    return {'status': 302, 'headers': {'location': 'https://other.example.invalid/archive'}}
                return super().request(url)

        with self.assertRaisesRegex(ValueError, 'Unexpected package registry URL'):
            MODULE.fetch('python', 'example', '1.0', filename, None, None, UnapprovedRedirect())

    def test_concurrent_updates_publish_two_complete_generations(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with ThreadPoolExecutor(max_workers=2) as pool:
                jobs = [pool.submit(self.install, root, 'python', 'example', version, wheel(version))
                        for version in ('1.0', '2.0')]
                first, second = [job.result() for job in jobs]
            selection = MODULE.selection(first.parent)
            self.assertEqual({selection['current'], selection['previous']}, {first.name, second.name})
            self.assertEqual((first / 'example.py').read_text(), "VERSION = '1.0'")
            self.assertEqual((second / 'example.py').read_text(), "VERSION = '2.0'")

    def test_rollback_recovers_when_the_active_generation_disappears(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            first = self.install(root, 'python', 'example', '1.0', wheel('1.0'))
            second = self.install(root, 'python', 'example', '2.0', wheel('2.0'))
            shutil.rmtree(second)
            self.assertEqual(MODULE.rollback(root, 'python', 'example'), first)
            record = MODULE.selection(first.parent)
            self.assertEqual(record, {'schema': 1, 'current': first.name, 'previous': None})

    def test_composition_matches_the_bundle_receipt(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            bundle = base / 'bundle'
            (bundle / 'site-packages').mkdir(parents=True)
            files = {'site-packages/example.py': b'value = 1\n', 'python-wheels.lock': b'fixed inputs\n'}
            for name, data in files.items():
                (bundle / name).write_bytes(data)
            (bundle / 'manifest.json').write_text(json.dumps({'schema': 1, 'python': '3.12', 'files': [
                {'path': name, 'size': len(data), 'sha256': hashlib.sha256(data).hexdigest()}
                for name, data in files.items()
            ]}))
            destination = base / 'payload'
            COMPOSER.compose_native_pure(COMPOSER.Composer(destination), bundle)
            self.assertEqual((destination / 'runtime/ohos/native-tools/pure/site-packages/example.py').read_bytes(),
                             files['site-packages/example.py'])
            (bundle / 'site-packages/example.py').write_bytes(b'value = 2\n')
            with self.assertRaisesRegex(ValueError, 'member differs'):
                COMPOSER.compose_native_pure(COMPOSER.Composer(base / 'bad'), bundle)

    def test_python_network_client_round_trips_binary_data_on_the_job_descriptor(self):
        host, child = socket.socketpair()
        with host, child:
            channel = NETWORK.NativeHttpsChannel(child.fileno())
            self.addCleanup(channel.close)

            def respond():
                with host.makefile('rb') as reader:
                    for result in ({'error': 'ERR_OHOS_NATIVE_NETWORK_DENIED'},
                                   {'status': 200, 'headers': {'content-type': 'application/octet-stream'}, 'body': 'AP8='}):
                        size, = struct.unpack('!I', reader.read(4))
                        request = json.loads(reader.read(size))
                        self.assertEqual(request, {'method': 'POST', 'url': 'https://registry.example.com/',
                                                   'headers': {}, 'body': '/wA='})
                        data = json.dumps(result).encode()
                        host.sendall(struct.pack('!I', len(data)) + data)

            with ThreadPoolExecutor(max_workers=1) as pool:
                handler = pool.submit(respond)
                with self.assertRaisesRegex(OSError, 'ERR_OHOS_NATIVE_NETWORK_DENIED'):
                    channel.request('https://registry.example.com/', 'POST', body=b'\xff\0')
                result = channel.request('https://registry.example.com/', 'POST', body=b'\xff\0')
                handler.result(timeout=2)
            self.assertEqual(result['body'], b'\0\xff')

    @staticmethod
    def install(root, kind, name, version, data):
        return MODULE.install(root, kind, name, version, hashlib.sha256(data).hexdigest(), io.BytesIO(data))


if __name__ == '__main__':
    unittest.main()
