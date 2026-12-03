#!/usr/bin/env bash
# Cross-build NumPy against the checked CPython candidate and smoke-test it with QEMU.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
: "${OHOS_SDK:?Set OHOS_SDK to the OpenHarmony Linux SDK directory}"
GUNCAT="$(realpath "${1:?Pass a checkout containing the pinned Guncat commit}")"
CPYTHON="$(realpath "${2:?Pass the build-cpython-base.sh output}")"
BUILD_PYTHON="$(realpath "${3:?Pass a host CPython 3.12.15 executable}")"
OUTPUT="$(realpath -m "${4:?Pass a new output directory}")"
SOURCE_CACHE="${5:-}"
SDK="$(realpath "$OHOS_SDK")"
[[ "$("$BUILD_PYTHON" --version)" == 'Python 3.12.15' ]]
[[ ! -e "$OUTPUT" && ! -L "$OUTPUT" ]]
for tool in qemu-aarch64 unzip ninja pkg-config; do command -v "$tool" >/dev/null; done
(cd "$CPYTHON" && sha256sum --check --quiet SHA256SUMS)
mkdir -p "$(dirname "$OUTPUT")"
WORK="$(mktemp -d "$(dirname "$OUTPUT")/.dsh-numpy-build.XXXXXXXX")"
trap 'status=$?; if ((status)); then printf "NumPy build logs: %s\n" "$WORK" >&2; fi' EXIT
python3 -B "$HERE/stage-iec.py" --guncat "$GUNCAT" --out "$WORK/source"
patch --batch --forward --fuzz=0 -d "$WORK/source" -p1 -i "$HERE/numpy-build.patch"

DATA="$WORK/numpy"
ROOTFS="$DATA/alpine-a64"
LIBS="$WORK/source/entry/libs/arm64-v8a"
RAW="$WORK/source/entry/src/main/resources/rawfile/python"
mkdir -p "$ROOTFS/py/site" "$ROOTFS/libs" "$LIBS" "$WORK/bin" "$WORK/artifacts"
cp "$WORK/source/UPSTREAM-COMMITS.txt" "$WORK/artifacts/sources.txt"
source "$HERE/build-inputs.sh"
for input in numpy-2.1.3.tar.gz Cython-3.0.12-py2.py3-none-any.whl alpine-minirootfs-3.20.3-aarch64.tar.gz; do
  archive_input "$input" "$WORK/$input"
done
tar -xzf "$WORK/alpine-minirootfs-3.20.3-aarch64.tar.gz" -C "$ROOTFS"
tar -xzf "$WORK/numpy-2.1.3.tar.gz" -C "$DATA"
unzip -q "$WORK/Cython-3.0.12-py2.py3-none-any.whl" -d "$ROOTFS/py/site"
cp "$CPYTHON/lib/"*.so* "$ROOTFS/libs/"
cp "$CPYTHON/lib/"*.cpython-312-aarch64-linux-gnu.so "$LIBS/"
cp "$CPYTHON/python/python312.zip" "$RAW/"
"$SDK/native/llvm/bin/aarch64-unknown-linux-ohos-clang" -O2 -fPIC -shared -Wl,-z,defs \
  -o "$ROOTFS/libs/libexecinfo_stub.so" "$HERE/qemu-ohos-compat.c"
cat > "$WORK/bin/cython" <<EOF
#!/bin/sh
export PYTHONPATH="$ROOTFS/py/site"
exec "$BUILD_PYTHON" -m cython "\$@"
EOF
chmod +x "$WORK/bin/cython"
env -i PATH="$WORK/bin:$PATH" LANG=C.UTF-8 WORK="$DATA" TC="$SDK/native" PYDEST="$CPYTHON/build-target" \
  bash "$WORK/source/tooling/python/build-numpy-ohos.sh" 2.1.3 > "$WORK/build.log" 2>&1 || {
    tail -n 40 "$WORK/build.log" >&2; exit 1;
  }
mv "$LIBS/numpy" "$WORK/artifacts/"
cp "$DATA/numpy-2.1.3/LICENSE.txt" "$HERE/numpy-build.patch" "$WORK/artifacts/"
(cd "$WORK/artifacts" && find numpy -type f -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
while IFS= read -r -d '' lib; do
  "$SDK/native/llvm/bin/llvm-readelf" -h "$lib" | grep 'Machine:.*AArch64' >/dev/null
  "$SDK/native/llvm/bin/llvm-readelf" -d "$lib" >> "$WORK/artifacts/elf.txt"
done < <(find "$WORK/artifacts/numpy" -type f -name '*.so' -print0)
mv -T --no-clobber "$WORK/artifacts" "$OUTPUT"
[[ ! -e "$WORK/artifacts" ]]
tail -n 6 "$WORK/build.log"
printf 'NumPy candidate: %s\nSource and build logs: %s\n' "$OUTPUT" "$WORK"
