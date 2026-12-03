#!/usr/bin/env bash
# Cross-build lxml and Pillow against the same pinned CPython and zlib.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
: "${OHOS_SDK:?Set OHOS_SDK to the OpenHarmony Linux SDK directory}"
GUNCAT="$(realpath "${1:?Pass a checkout containing the pinned Guncat commit}")"
CPYTHON="$(realpath "${2:?Pass the build-cpython-base.sh output}")"
OUTPUT="$(realpath -m "${3:?Pass a new output directory}")"
SOURCE_CACHE="${4:-}"
SDK="$(realpath "$OHOS_SDK")"
[[ ! -e "$OUTPUT" && ! -L "$OUTPUT" ]]
for tool in qemu-aarch64 unzip ninja pkg-config autoreconf; do command -v "$tool" >/dev/null; done
(cd "$CPYTHON" && sha256sum --check --quiet SHA256SUMS)
mkdir -p "$(dirname "$OUTPUT")"
WORK="$(mktemp -d "$(dirname "$OUTPUT")/.dsh-document-build.XXXXXXXX")"
trap 'status=$?; if ((status)); then printf "Document extension logs: %s\n" "$WORK" >&2; fi' EXIT
python3 -B "$HERE/stage-iec.py" --guncat "$GUNCAT" --out "$WORK/source"

LXML="$WORK/lxml"
PILLOW="$WORK/pillow"
HARNESS="$WORK/harness"
ROOTFS="$HARNESS/alpine-a64"
LIBS="$WORK/source/entry/libs/arm64-v8a"
mkdir -p "$LIBS" "$ROOTFS" "$LXML" "$PILLOW/prefix/include" "$PILLOW/prefix/lib" \
  "$WORK/artifacts/lib" "$WORK/artifacts/site-packages" "$WORK/artifacts/licenses"
cp "$WORK/source/UPSTREAM-COMMITS.txt" "$WORK/artifacts/sources.txt"
source "$HERE/build-inputs.sh"
for input in libxml2-2.13.5.tar.gz libxslt-1.1.42.tar.gz lxml-5.3.0.tar.gz; do
  archive_input "$input" "$WORK/$input"
  tar -xzf "$WORK/$input" -C "$LXML"
done
for input in libpng-1.6.44.tar.gz libjpeg-turbo-3.0.4.tar.gz Pillow-11.0.0.tar.gz; do
  archive_input "$input" "$WORK/$input"
  tar -xzf "$WORK/$input" -C "$PILLOW"
done
archive_input zlib "$WORK/zlib-1.3.1.tar.gz"
tar -xzf "$WORK/zlib-1.3.1.tar.gz" -C "$WORK" zlib-1.3.1/zlib.h zlib-1.3.1/zconf.h
cp "$WORK/zlib-1.3.1/"{zlib.h,zconf.h} "$PILLOW/prefix/include/"
cp "$CPYTHON/lib/libz.so" "$PILLOW/prefix/lib/"
archive_input alpine-minirootfs-3.20.3-aarch64.tar.gz "$WORK/alpine.tar.gz"
tar -xzf "$WORK/alpine.tar.gz" -C "$ROOTFS"
mkdir -p "$ROOTFS/usr/local/lib" "$ROOTFS/usr/local/bin" "$ROOTFS/py/site" "$ROOTFS/libs"
archive_input setuptools-80.9.0-py3-none-any.whl "$WORK/setuptools.whl"
unzip -q "$WORK/setuptools.whl" -d "$ROOTFS/py/site"
cp "$CPYTHON/build-target/bin/python3.12" "$ROOTFS/usr/local/bin/"
cp "$CPYTHON/lib/"*.so* "$ROOTFS/libs/"
cp "$CPYTHON/python/python312.zip" "$ROOTFS/py/"
"$SDK/native/llvm/bin/aarch64-unknown-linux-ohos-clang" -O2 -fPIC -shared -Wl,-z,defs \
  -o "$ROOTFS/libs/libexecinfo_stub.so" "$HERE/qemu-ohos-compat.c"
cat > "$ROOTFS/run-python.sh" <<EOF
#!/bin/sh
export PYTHONHOME="$ROOTFS/usr/local"
export PYTHONPATH="$ROOTFS/py/python312.zip:$ROOTFS/py/site:$ROOTFS/libs"
export LD_LIBRARY_PATH="$ROOTFS/libs"
exec qemu-aarch64 -L "$ROOTFS" -E LD_PRELOAD="$ROOTFS/libs/libexecinfo_stub.so" "$ROOTFS/usr/local/bin/python3.12" "\$@"
EOF
chmod +x "$ROOTFS/run-python.sh"

# The pinned recipe has already changed into src/lxml when it starts copying.
LXML_RECIPE="$WORK/source/tooling/python/build-lxml-ohos.sh"
grep -F 'cp -f "src/lxml/$f"' "$LXML_RECIPE" > /dev/null
sed -i 's|cp -f "src/lxml/\$f"|cp -f "\$f"|' "$LXML_RECIPE"
for unit in lxml pillow; do
  if [[ "$unit" == lxml ]]; then build="$LXML"; version=5.3.0; else build="$PILLOW"; version=11.0.0; fi
  env -i PATH="$PATH" LANG=C.UTF-8 WORK="$build" NPWORK="$HARNESS" TC="$SDK/native" \
    PYINC="$CPYTHON/build-target/include/python3.12" PYLIB="$CPYTHON/build-target/lib" \
    bash "$WORK/source/tooling/python/build-$unit-ohos.sh" "$version" > "$WORK/$unit.log" 2>&1 || {
      tail -n 40 "$WORK/$unit.log" >&2; exit 1;
    }
done

cp -a "$LIBS/"{lxml,PIL,libxml2.so.2,libxslt.so.1,libexslt.so.0,libpng16.so.16,libjpeg.so.62} "$WORK/artifacts/lib/"
cp -a "$LXML/lxml-5.3.0/src/lxml" "$PILLOW/extras-src/PIL" "$WORK/artifacts/site-packages/"
find "$WORK/artifacts/site-packages" -type f \( -name '*.so' -o -name '*.c' -o -name '*.h' -o -name '*.pxi' -o -name '*.pxd' -o -name '*.pyc' \) -delete
cp "$LXML/lxml-5.3.0/"LICENSE* "$WORK/artifacts/licenses/"
for input in "$LXML/libxml2-2.13.5/Copyright" "$LXML/libxslt-1.1.42/Copyright" \
  "$PILLOW/Pillow-11.0.0/LICENSE" "$PILLOW/libpng-1.6.44/LICENSE" "$PILLOW/libjpeg-turbo-3.0.4/LICENSE.md"; do
  install -m 0644 "$input" "$WORK/artifacts/licenses/$(basename "$(dirname "$input")")-$(basename "$input")"
done
while IFS= read -r -d '' lib; do
  "$SDK/native/llvm/bin/llvm-readelf" -h "$lib" | grep 'Machine:.*AArch64' >/dev/null
  "$SDK/native/llvm/bin/llvm-readelf" -d "$lib" >> "$WORK/artifacts/elf.txt"
done < <(find "$WORK/artifacts/lib" -type f -name '*.so*' -print0)
(cd "$WORK/artifacts" && find lib site-packages -type f -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
mv -T --no-clobber "$WORK/artifacts" "$OUTPUT"
[[ ! -e "$WORK/artifacts" ]]
printf 'Document extension candidates: %s\nSource and build logs: %s\n' "$OUTPUT" "$WORK"
