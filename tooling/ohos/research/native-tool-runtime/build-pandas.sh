#!/usr/bin/env bash
# Build pandas and ctypes against the same CPython and NumPy used by the runtime.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
LLVM="$(realpath "${OHOS_SDK:?Set OHOS_SDK to the OpenHarmony Linux SDK}")/native/llvm/bin"
CPYTHON="$(realpath "${1:?Pass the build-cpython-base.sh output}")"
NUMPY="$(realpath "${2:?Pass the build-numpy.sh output}")"
BUILD_PYTHON="$(realpath "${3:?Pass host CPython 3.12.15}")"
OUTPUT="$(realpath -m "${4:?Pass a new output directory}")"
SOURCE_CACHE="${5:-}"
JOBS="${DSH_NATIVE_BUILD_JOBS:-$(nproc)}"
[[ "$("$BUILD_PYTHON" --version)" == 'Python 3.12.15' && ! -e "$OUTPUT" && ! -L "$OUTPUT" ]]
(cd "$CPYTHON" && sha256sum --check --quiet SHA256SUMS)
(cd "$NUMPY" && sha256sum --check --quiet SHA256SUMS)
mkdir -p "$(dirname "$OUTPUT")"
WORK="$(mktemp -d "$(dirname "$OUTPUT")/.dsh-pandas-build.XXXXXXXX")"
trap 'status=$?; if ((status)); then
  for log in "$WORK"/{pandas,libffi}.log; do [[ ! -f "$log" ]] || tail -n 30 "$log" >&2; done
  printf "pandas build logs: %s\n" "$WORK" >&2
fi' EXIT
TARGET="$CPYTHON/build-target"
CLANG="$LLVM/aarch64-unknown-linux-ohos-clang"
ARTIFACT="$WORK/artifacts"
ROOTFS="$WORK/alpine"
PANDAS="$WORK/pandas-2.2.3"
mkdir -p "$ARTIFACT"/{lib,site,licenses} "$ROOTFS/libs" "$WORK"/{host,bin}
source "$HERE/build-inputs.sh"
for archive in pandas-2.2.3.tar.gz numpy-2.1.3.tar.gz libffi-release-3.4.6.tar.gz alpine-minirootfs-3.20.3-aarch64.tar.gz; do
  archive_input "$archive" "$WORK/$archive"
done
archive_input cpython "$WORK/python.tgz"
tar -xzf "$WORK/python.tgz" -C "$WORK" Python-3.12.15/Modules/_ctypes
tar -xzf "$WORK/pandas-2.2.3.tar.gz" -C "$WORK"
tar -xzf "$WORK/numpy-2.1.3.tar.gz" -C "$PANDAS" --strip-components=1 \
  --wildcards 'numpy-2.1.3/numpy/*.pxd'
tar -xzf "$WORK/libffi-release-3.4.6.tar.gz" -C "$WORK"
tar -xzf "$WORK/alpine-minirootfs-3.20.3-aarch64.tar.gz" -C "$ROOTFS"
for wheel in Cython-3.0.12-py2.py3-none-any.whl meson-1.7.2-py3-none-any.whl versioneer-0.29-py3-none-any.whl; do
  archive_input "$wheel" "$WORK/$wheel"
  unzip -q "$WORK/$wheel" -d "$WORK/host"
done
for wheel in python_dateutil-2.9.0.post0-py2.py3-none-any.whl pytz-2025.2-py2.py3-none-any.whl \
             tzdata-2025.2-py2.py3-none-any.whl six-1.17.0-py2.py3-none-any.whl; do
  archive_input "$wheel" "$WORK/$wheel"
  unzip -q "$WORK/$wheel" -d "$ARTIFACT/site"
done
FFI="$WORK/ffi"
(
  cd "$WORK/libffi-3.4.6"
  ./configure --host=aarch64-linux-gnu --build=x86_64-linux-gnu --prefix="$FFI" --disable-static \
    CC="$CLANG" AR="$LLVM/llvm-ar" RANLIB="$LLVM/llvm-ranlib" CFLAGS="-O2 -fPIC"
  make -j "$JOBS"
  make install
) > "$WORK/libffi.log" 2>&1
CTYPES="$WORK/Python-3.12.15/Modules/_ctypes"
"$CLANG" -shared -fPIC -O2 -I"$TARGET/include/python3.12" -I"$TARGET/include/python3.12/internal" \
  -I"$FFI/include" -o "$ARTIFACT/lib/_ctypes.cpython-312-aarch64-linux-gnu.so" \
  "$CTYPES"/{_ctypes,callbacks,callproc,cfield,malloc_closure,stgdict}.c \
  -L"$FFI/lib" -lffi -L"$TARGET/lib" -lpython3.12
cp -L "$FFI/lib/libffi.so.8" "$ARTIFACT/lib/"
cp "$WORK/libffi-3.4.6/LICENSE" "$ARTIFACT/licenses/libffi-LICENSE"
cp "$WORK/pandas-2.2.3/LICENSE" "$ARTIFACT/licenses/pandas-LICENSE"

cp "$CPYTHON/lib/"*.so* "$ROOTFS/libs/"
cp "$ARTIFACT/lib/"*.so* "$ROOTFS/libs/"
cp -L "$LLVM/../lib/aarch64-linux-ohos/libc++_shared.so" "$ROOTFS/libs/"
"$CLANG" -O2 -shared -fPIC -Wl,-z,defs -o "$ROOTFS/libs/libexecinfo_stub.so" "$HERE/qemu-ohos-compat.c"
cat > "$WORK/bin/target-python" <<EOF
#!/bin/sh
exec qemu-aarch64 -L "$ROOTFS" -E PYTHONHOME="$TARGET" \
  -E PYTHONPATH="$CPYTHON/python/python312.zip:$ROOTFS/libs:$NUMPY:$ARTIFACT/site\${DSH_PANDAS_BUILD_PATH:-}" \
  -E LD_LIBRARY_PATH="$ROOTFS/libs" -E LD_PRELOAD="$ROOTFS/libs/libexecinfo_stub.so" \
  "$TARGET/bin/python3.12" "\$@"
EOF
cat > "$WORK/bin/cython" <<EOF
#!/bin/sh
export PYTHONPATH="$WORK/host"
exec "$BUILD_PYTHON" -P -m cython -I "$PANDAS" "\$@"
EOF
cat > "$WORK/bin/meson" <<EOF
#!/bin/sh
export PYTHONPATH="$WORK/host"
exec python3 -P -m mesonbuild.mesonmain "\$@"
EOF
chmod +x "$WORK/bin/"*
cat > "$WORK/cross.ini" <<EOF
[binaries]
c = '$CLANG'
cpp = '${CLANG}++'
ar = '$LLVM/llvm-ar'
strip = '$LLVM/llvm-strip'
python = '$WORK/bin/target-python'
cython = '$WORK/bin/cython'

[host_machine]
system = 'linux'
cpu_family = 'aarch64'
cpu = 'aarch64'
endian = 'little'

[properties]
needs_exe_wrapper = true
EOF
(
  cd "$PANDAS"
  export PYTHONPATH="$WORK/host"
  export DSH_PANDAS_BUILD_PATH=":$WORK/host"
  export PATH="$WORK/bin:$PATH"
  export PYTHON="$WORK/bin/target-python"
  meson setup build --cross-file "$WORK/cross.ini" --prefix="$WORK/prefix" \
    --wrap-mode=nodownload -Dbuildtype=release -Dpython.bytecompile=-1
  ninja -C build -j "$JOBS"
  DESTDIR="$WORK/dest" meson install -C build --no-rebuild
) > "$WORK/pandas.log" 2>&1
installed="$(find "$WORK/dest" -type d -path '*/site-packages/pandas' -print -quit)"
mv "$installed" "$ARTIFACT/site/"
find "$ARTIFACT/site/pandas" -type f -name '*.so' -exec "$LLVM/llvm-strip" --strip-unneeded {} +
"$WORK/bin/target-python" -P -B -c '
import ctypes
import pandas as pd
frame = pd.DataFrame({"类型": ["甲", "甲", "乙"], "数量": [1, 2, 3]})
assert frame.groupby("类型")["数量"].sum().to_dict() == {"甲": 3, "乙": 3}
assert ctypes.sizeof(ctypes.c_int) == 4
print("pandas", pd.__version__, "ARM64 groupby and ctypes passed")
'
while IFS= read -r -d '' lib; do
  "$LLVM/llvm-readelf" -h "$lib" | grep 'Machine:.*AArch64' >/dev/null
  "$LLVM/llvm-readelf" -d "$lib" >> "$ARTIFACT/elf.txt"
done < <(find "$ARTIFACT"/{lib,site} -name '*.so*' -type f -print0)
(cd "$ARTIFACT" && find lib site -type f -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
mv -T --no-clobber "$ARTIFACT" "$OUTPUT"
[[ ! -e "$ARTIFACT" ]]
printf 'pandas candidate: %s\nSource and build logs: %s\n' "$OUTPUT" "$WORK"
