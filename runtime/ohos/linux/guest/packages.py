"""Apply the App-approved offline packages in the private Linux workspace."""

import gzip
from hashlib import file_digest, sha256
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile


HOME = Path("/workspace")
ROOT = HOME / ".local/share/dsh-packages"
CURRENT = ROOT / "current"
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._+-]{0,150}\.(?:whl|apk)\Z")
SHA = re.compile(r"[a-f0-9]{64}\Z")
APK_DIRS = tuple(PurePosixPath(path) for path in
                 ("bin", "sbin", "lib", "usr/bin", "usr/sbin", "usr/lib", "usr/share"))


def cache_entries(cache):
    for path in sorted(cache.glob(".entry-*")):
        name = path.name.removeprefix(".entry-")
        if name == "dsh-toolbox-node.zip":
            continue
        digest = (path / "sha256").read_text()
        if not NAME.fullmatch(name) or not SHA.fullmatch(digest):
            raise ValueError("Invalid offline package entry")
        yield path / name, digest


def apk_data(source, prefix):
    subprocess.run(["/sbin/apk", "--no-network", "verify", str(source)], check=True)
    deferred_links = []
    with gzip.open(source, "rb") as data, tarfile.open(fileobj=data, mode="r|", ignore_zeros=True) as archive:
        for entry in archive:
            path = PurePosixPath(entry.name)
            if path.is_absolute() or ".." in path.parts:
                raise ValueError("Invalid APK path")
            if not any(path.is_relative_to(root) for root in APK_DIRS):
                continue
            target = prefix / str(path)
            # Symlinks are created after regular files, and their destinations
            # must be confined to the managed prefix.
            if any(parent.is_symlink() for parent in target.parents if parent != prefix):
                raise ValueError("APK path traverses a link")
            if entry.isdir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            if entry.isfile():
                with archive.extractfile(entry) as data_file, target.open("xb") as output:
                    shutil.copyfileobj(data_file, output)
                target.chmod(entry.mode & 0o755)
            elif entry.issym() or entry.islnk():
                deferred_links.append((target, entry.linkname, entry.islnk()))
    for target, name, hard in deferred_links:
        source_path = PurePosixPath(name)
        target_path = (prefix / str(source_path).lstrip("/")) if source_path.is_absolute() or hard else target.parent / name
        if not target_path.resolve().is_relative_to(prefix):
            raise ValueError("APK link escapes its package prefix")
        if hard:
            os.link(target_path, target, follow_symlinks=False)
        else:
            target.symlink_to(os.path.relpath(target_path, target.parent))


def apply(cache):
    entries = list(cache_entries(cache))
    if not entries and not CURRENT.is_symlink():
        return
    desired = sha256("".join(f"{source.name} {digest}\n" for source, digest in entries).encode()).hexdigest()
    receipt = CURRENT / "packages.sha256"
    if receipt.is_file() and receipt.read_text() == desired:
        return
    ROOT.mkdir(parents=True, exist_ok=True)
    temporary = Path(tempfile.mkdtemp(dir=ROOT, prefix="stage-"))
    pending = ROOT / (temporary.name + ".link")
    try:
        files = temporary / "archives"
        files.mkdir()
        for source, digest in entries:
            target = files / source.name
            with source.open("rb") as incoming, target.open("xb") as output:
                shutil.copyfileobj(incoming, output)
            with target.open("rb") as stream:
                if file_digest(stream, "sha256").hexdigest() != digest:
                    raise ValueError(f"Package checksum differs: {source.name}")
        wheels = sorted(files.glob("*.whl"))
        if wheels:
            temp = temporary / "tmp"
            temp.mkdir()
            subprocess.run([
                sys.executable, "-I", "-c",
                "import runpy,sys; sys.path[0:0]=['/opt/dsh-toolbox/site',"
                "'/workspace/.local/share/dsh-toolbox/site'];runpy.run_module('pip',run_name='__main__')",
                "install", "--disable-pip-version-check",
                "--no-index", "--only-binary=:all:", "--no-cache-dir", "--ignore-installed",
                "--find-links", str(files), "--target", str(temporary / "python"), *map(str, wheels),
            ], check=True, cwd=temporary, env={**os.environ, "TMPDIR": str(temp)})
            shutil.rmtree(temp)
        for apk in sorted(files.glob("*.apk")):
            apk_data(apk, temporary / "apk")
        shutil.rmtree(files)
        (temporary / "packages.sha256").write_text(desired)
        old = CURRENT.readlink() if CURRENT.is_symlink() else None
        pending.symlink_to(temporary.name)
        pending.replace(CURRENT)
        if old is not None and len(old.parts) == 1 and old.name.startswith("stage-") and not (ROOT / old).is_symlink():
            shutil.rmtree(ROOT / old, ignore_errors=True)
    finally:
        pending.unlink(missing_ok=True)
        if not CURRENT.is_symlink() or CURRENT.readlink() != Path(temporary.name):
            shutil.rmtree(temporary)


if __name__ == "__main__":
    apply(Path(sys.argv[1]))
