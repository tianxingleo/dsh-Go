#!/usr/bin/env bash
# Rebuild the pinned CPython 3.12 standard library for an ARM64 candidate.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
: "${OHOS_SDK:?Set OHOS_SDK to the OpenHarmony Linux SDK directory}"
GUNCAT="$(realpath "${1:?Pass a checkout containing the pinned Guncat commit}")"
BUILD_PYTHON="$(realpath "${2:?Pass an executable host CPython 3.12.15}")"
OUTPUT="$(realpath -m "${3:?Pass a new destination directory}")"
SOURCE_CACHE="${4:-}"
[[ "$("$BUILD_PYTHON" --version)" == 'Python 3.12.15' ]]
[[ ! -e "$OUTPUT" && ! -L "$OUTPUT" ]]
SDK="$(realpath "$OHOS_SDK")"
LLVM="$SDK/native/llvm/bin"
[[ -x "$LLVM/aarch64-unknown-linux-ohos-clang" && -d "$SDK/native/sysroot" ]]
for tool in zip tclsh perl; do command -v "$tool" >/dev/null; done
mkdir -p "$(dirname "$OUTPUT")"
WORK="$(mktemp -d "$(dirname "$OUTPUT")/.dsh-cpython-build.XXXXXXXX")"
trap 'status=$?; if ((status)); then printf "CPython build logs: %s\n" "$WORK" >&2; fi' EXIT
python3 -B "$HERE/stage-iec.py" --guncat "$GUNCAT" --out "$WORK/source"
patch --batch --forward --fuzz=0 -d "$WORK/source" -p1 -i "$HERE/cpython-openssl.patch"
mkdir -p "$WORK/toolchain/sdk/default" "$WORK/deps" "$WORK/cpython" "$WORK/artifacts/licenses"
ln -s "$SDK" "$WORK/toolchain/sdk/default/openharmony"
cp "$WORK/source/UPSTREAM-COMMITS.txt" "$WORK/artifacts/sources.txt"

source "$HERE/build-inputs.sh"

archive_input cpython "$WORK/cpython/Python-3.12.15.tgz"
archive_input openssl "$WORK/deps/openssl-3.0.22.tar.gz"
archive_input sqlite "$WORK/deps/version-3.45.3.tar.gz"
archive_input bzip2 "$WORK/deps/bzip2-1.0.8.tar.gz"
archive_input xz "$WORK/deps/xz-5.4.6.tar.gz"
archive_input zlib "$WORK/cpython/zlib-1.3.1.tar.gz"

PYTHON_SOURCE="$WORK/source/tooling/python"
env -i PATH="$PATH" LANG=C.UTF-8 TOOL_HOME="$WORK/toolchain" WORK="$WORK/deps" \
  OPENSSL_VERSION=3.0.22 bash "$PYTHON_SOURCE/build-native-deps.sh"
env -i PATH="$PATH" LANG=C.UTF-8 TOOL_HOME="$WORK/toolchain" WORK="$WORK/cpython" \
  BUILD_PYTHON="$BUILD_PYTHON" PY_DEPS_PREFIX="$WORK/deps/prefix" bash "$PYTHON_SOURCE/build-cpython-ohos.sh"

LIBS="$WORK/source/entry/libs/arm64-v8a"
RAW="$WORK/source/entry/src/main/resources/rawfile/python"
"$LLVM/aarch64-unknown-linux-ohos-clang" -O2 -fPIC -shared -Wl,-z,defs -Wl,-soname,libpycmd.so \
  -o "$LIBS/libpycmd.so" "$WORK/source/third_party/bettersh/iec/scripts/optional/python_entry.c"
"$LLVM/llvm-nm" --dynamic --defined-only "$LIBS/libpycmd.so" | grep ' iec_python_main$' >/dev/null
NATIVE_TOOLS="$(realpath "$HERE/../../../../runtime/ohos/native-tools")"
"$LLVM/aarch64-unknown-linux-ohos-clang" -std=gnu11 -O2 -fPIC -shared -Wall -Wextra -Werror \
  -Wno-unused-command-line-argument -Wl,-z,defs -Wl,-soname,libdsh_python_job.so \
  -I"$WORK/cpython/dest/usr/local/include/python3.12" \
  -o "$LIBS/libdsh_python_job.so" "$NATIVE_TOOLS"/{python_job,python_job_policy,python_ncp,workspace_snapshot}.c \
  -L"$LIBS" -lpython3.12 -ldl
"$LLVM/llvm-nm" --dynamic --defined-only "$LIBS/libdsh_python_job.so" | grep ' DshRunPythonJob$' >/dev/null
"$LLVM/llvm-nm" --dynamic --defined-only "$LIBS/libdsh_python_job.so" | grep ' DshIsolatedPythonMain$' >/dev/null
for lib in libpython3.12.so libdsh_python_job.so libz.so libssl.so.3 libcrypto.so.3 libsqlite3.so libbz2.so liblzma.so.5; do
  [[ -s "$LIBS/$lib" ]]
done
for extension in _ssl _hashlib _sqlite3 _bz2 _lzma _socket zlib; do
  [[ -s "$LIBS/$extension.cpython-312-aarch64-linux-gnu.so" ]]
done
for file in "$LIBS"/*.so*; do
  "$LLVM/llvm-readelf" -h "$file" | grep 'Machine:.*AArch64' >/dev/null
  "$LLVM/llvm-readelf" -d "$file" >> "$WORK/artifacts/elf.txt"
done
mv "$LIBS" "$WORK/artifacts/lib"
mv "$RAW" "$WORK/artifacts/python"
BUILD_TARGET="$WORK/artifacts/build-target"
mkdir -p "$BUILD_TARGET/bin" "$BUILD_TARGET/lib" "$BUILD_TARGET/include"
install -m 0755 "$WORK/cpython/dest/usr/local/bin/python3.12" "$BUILD_TARGET/bin/"
install -m 0644 "$WORK/artifacts/lib/libpython3.12.so" "$BUILD_TARGET/lib/"
cp -a "$WORK/cpython/dest/usr/local/include/python3.12" "$BUILD_TARGET/include/"
for name in CPython-LICENSE Apache-2.0-OpenSSL; do
  install -m 0644 "$WORK/source/LICENSES/$name.txt" "$WORK/artifacts/licenses/$name.txt"
done
install -m 0644 "$WORK/source/docs/legal/OFL-1.1-SourceHanSans.txt" "$WORK/artifacts/licenses/"
install -m 0644 "$WORK/source/THIRD_PARTY_NOTICES.md" "$WORK/artifacts/licenses/"
install -m 0644 "$HERE/cpython-openssl.patch" "$WORK/artifacts/"
install -m 0644 "$WORK/deps/bzip2-1.0.8/LICENSE" "$WORK/artifacts/licenses/bzip2-LICENSE.txt"
install -m 0644 "$WORK/deps/xz-5.4.6/COPYING" "$WORK/artifacts/licenses/xz-COPYING.txt"
install -m 0644 "$WORK/deps/sqlite-version-3.45.3/LICENSE.md" "$WORK/artifacts/licenses/sqlite-LICENSE.md"
install -m 0644 "$WORK/cpython/zlib-1.3.1/LICENSE" "$WORK/artifacts/licenses/zlib-LICENSE.txt"
(cd "$WORK/artifacts" && find lib python build-target -type f -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
mv -T --no-clobber "$WORK/artifacts" "$OUTPUT"
[[ ! -e "$WORK/artifacts" ]]
printf 'CPython candidate: %s\nSource and build logs: %s\n' "$OUTPUT" "$WORK"
