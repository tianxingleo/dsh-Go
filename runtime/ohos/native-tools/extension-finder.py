"""Load the signed extension half of selected native Python packages."""

import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import sys


class NativeExtensionFinder:
    def __init__(self, library, extensions):
        self.library = library
        self.extensions = extensions
        self.namespaces = set()
        for module in extensions:
            while '.' in module:
                module = module.rsplit('.', 1)[0]
                self.namespaces.add(module)

    def find_spec(self, fullname, path=None, target=None):
        name = self.extensions.get(fullname)
        if name is None:
            if fullname in self.namespaces:
                return importlib.machinery.ModuleSpec(fullname, loader=None, is_package=True)
            return None
        candidate = str(self.library / name)
        loader = importlib.machinery.ExtensionFileLoader(fullname, candidate)
        return importlib.util.spec_from_file_location(fullname, candidate, loader=loader)


library = os.environ.get('DSH_IEC_LIBRARY_DIR')
if library:
    with Path(__file__).with_name('native-extensions.json').open(encoding='utf-8') as metadata:
        extensions = json.load(metadata)
    sys.meta_path.append(NativeExtensionFinder(Path(library), extensions))
