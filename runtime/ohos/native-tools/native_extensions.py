"""Import CPython extension modules from the signed HAP native-library directory."""

from importlib.machinery import ExtensionFileLoader
from importlib.util import spec_from_file_location
import json
import os
import re
import sys


class _NativeExtensionFinder:
    def __init__(self, library_directory, modules):
        self.library_directory = library_directory
        self.modules = modules

    def find_spec(self, fullname, path=None, target=None):
        filename = self.modules.get(fullname)
        if filename is None:
            return None
        library = os.path.join(self.library_directory, filename)
        return spec_from_file_location(fullname, library, loader=ExtensionFileLoader(fullname, library))


def install(python_home, library_directory):
    with open(os.path.join(python_home, 'native-extensions.json'), encoding='utf-8') as manifest:
        modules = json.load(manifest)
    if not isinstance(modules, dict) or any(
            not re.fullmatch(r'[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*', module) or
            not isinstance(name, str) or not re.fullmatch(r'libdsh_py_ext_[a-f0-9]{20}\.so', name)
            for module, name in modules.items()):
        raise ValueError('ERR_OHOS_PYTHON_EXTENSION_MANIFEST')
    sys.meta_path.insert(0, _NativeExtensionFinder(library_directory, modules))
