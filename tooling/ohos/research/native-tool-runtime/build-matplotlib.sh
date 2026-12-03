#!/usr/bin/env bash
# Build the headless Matplotlib backend and its native dependencies for OpenHarmony.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SDK="$(realpath "${OHOS_SDK:?Set OHOS_SDK to the OpenHarmony Linux SDK}")/native"
LLVM="$SDK/llvm/bin"
CPYTHON="$(realpath "${1:?Pass the build-cpython-base.sh output}")"
NUMPY="$(realpath "${2:?Pass the build-numpy.sh output}")"
PANDAS="$(realpath "${3:?Pass the build-pandas.sh output for dateutil}")"
DOCUMENTS="$(realpath "${4:?Pass the build-document-extensions.sh output for Pillow}")"
OUTPUT="$(realpath -m "${5:?Pass a new output directory}")"
SOURCE_CACHE="${6:-}"
JOBS="${DSH_NATIVE_BUILD_JOBS:-$(nproc)}"
[[ ! -e "$OUTPUT" && ! -L "$OUTPUT" ]]
for input in "$CPYTHON" "$NUMPY" "$PANDAS" "$DOCUMENTS"; do
  (cd "$input" && sha256sum --check --quiet SHA256SUMS)
done
mkdir -p "$(dirname "$OUTPUT")"
WORK="$(mktemp -d "$(dirname "$OUTPUT")/.dsh-matplotlib-build.XXXXXXXX")"
trap 'status=$?; if ((status)); then
  for log in "$WORK"/*.log; do [[ ! -f "$log" ]] || tail -n 25 "$log" >&2; done
  printf "Matplotlib build logs: %s\n" "$WORK" >&2
fi' EXIT
ARTIFACT="$WORK/artifacts"
PREFIX="$WORK/prefix"
ROOTFS="$WORK/alpine"
TARGET="$CPYTHON/build-target"
CLANG="$LLVM/aarch64-unknown-linux-ohos-clang"
mkdir -p "$ARTIFACT"/{lib,site,licenses} "$ROOTFS/libs" "$WORK"/{host,bin,pillow}
source "$HERE/build-inputs.sh"
for name in matplotlib-3.9.2 contourpy-1.3.1 kiwisolver-1.4.7 qhull-8.0.2; do
  archive_input "$name.tar.gz" "$WORK/$name.tar.gz"
  tar -xzf "$WORK/$name.tar.gz" -C "$WORK"
done
archive_input freetype-2.13.3.tar.xz "$WORK/freetype.tar.xz"
tar -xJf "$WORK/freetype.tar.xz" -C "$WORK"
archive_input alpine-minirootfs-3.20.3-aarch64.tar.gz "$WORK/alpine.tar.gz"
tar -xzf "$WORK/alpine.tar.gz" -C "$ROOTFS"
for wheel in meson-1.7.2-py3-none-any.whl meson_python-0.17.1-py3-none-any.whl \
             pybind11-2.13.6-py3-none-any.whl cppy-1.3.1-py3-none-any.whl; do
  archive_input "$wheel" "$WORK/$wheel"
  unzip -q "$WORK/$wheel" -d "$WORK/host"
done
for wheel in packaging-24.2-py3-none-any.whl cycler-0.12.1-py3-none-any.whl \
             fonttools-4.55.3-py3-none-any.whl pyparsing-3.2.0-py3-none-any.whl; do
  archive_input "$wheel" "$WORK/$wheel"
  unzip -q "$WORK/$wheel" -d "$ARTIFACT/site"
done

(
  cd "$WORK/freetype-2.13.3"
  ./configure --host=aarch64-linux-gnu --build=x86_64-linux-gnu --prefix="$PREFIX" \
    --without-zlib --without-png --without-harfbuzz --without-brotli --without-bzip2 \
    CC="$CLANG" AR="$LLVM/llvm-ar" RANLIB="$LLVM/llvm-ranlib" CFLAGS="-O2 -fPIC"
  make -j "$JOBS"
  make install
) > "$WORK/freetype.log" 2>&1
(
  cmake -S "$WORK/qhull-8.0.2" -B "$WORK/qhull" -G Ninja \
    -DCMAKE_SYSTEM_NAME=Linux -DCMAKE_SYSTEM_PROCESSOR=aarch64 -DCMAKE_SYSROOT="$SDK/sysroot" \
    -DCMAKE_C_COMPILER="$CLANG" -DCMAKE_CXX_COMPILER="${CLANG}++" \
    -DCMAKE_INSTALL_PREFIX="$PREFIX" -DCMAKE_BUILD_TYPE=Release -DCMAKE_POLICY_VERSION_MINIMUM=3.5
  cmake --build "$WORK/qhull" --parallel "$JOBS"
  cmake --install "$WORK/qhull"
) > "$WORK/qhull.log" 2>&1
cp -L "$PREFIX/lib/libfreetype.so.6" "$PREFIX/lib/libqhull_r.so.8.0" "$ARTIFACT/lib/"
cp "$WORK/freetype-2.13.3/docs/FTL.TXT" "$ARTIFACT/licenses/FreeType-FTL.TXT"
cp "$WORK/qhull-8.0.2/COPYING.txt" "$ARTIFACT/licenses/Qhull-COPYING.txt"

KIWI="$WORK/kiwisolver-1.4.7"
cp -a "$KIWI/py/kiwisolver" "$ARTIFACT/site/"
cp "$KIWI/LICENSE" "$ARTIFACT/licenses/Kiwisolver-LICENSE"
"${CLANG}++" -std=c++17 -O2 -fPIC -shared -I"$KIWI" -I"$WORK/host/cppy/include" \
  -I"$TARGET/include/python3.12" -L"$TARGET/lib" "$KIWI"/py/src/*.cpp -lpython3.12 \
  -o "$ARTIFACT/site/kiwisolver/_cext.cpython-312-aarch64-linux-gnu.so" > "$WORK/kiwisolver.log" 2>&1

cp "$CPYTHON/lib/"*.so* "$PANDAS/lib/"*.so* "$DOCUMENTS/lib/"*.so* "$ARTIFACT/lib/"*.so* "$ROOTFS/libs/"
cp -L "$LLVM/../lib/aarch64-linux-ohos/libc++_shared.so" "$ROOTFS/libs/"
cp -a "$DOCUMENTS/site-packages/PIL" "$WORK/pillow/"
cp -a "$DOCUMENTS/lib/PIL/." "$WORK/pillow/PIL/"
"$CLANG" -O2 -shared -fPIC -Wl,-z,defs -o "$ROOTFS/libs/libexecinfo_stub.so" "$HERE/qemu-ohos-compat.c"
cat > "$WORK/bin/target-python" <<EOF
#!/bin/sh
exec qemu-aarch64 -L "$ROOTFS" -E PYTHONHOME="$TARGET" \
  -E PYTHONPATH="$CPYTHON/python/python312.zip:$ROOTFS/libs:$NUMPY:$PANDAS/site:$ARTIFACT/site:$WORK/pillow\${DSH_MPL_BUILD_PATH:-}" \
  -E LD_LIBRARY_PATH="$ROOTFS/libs" -E LD_PRELOAD="$ROOTFS/libs/libexecinfo_stub.so" \
  "$TARGET/bin/python3.12" "\$@"
EOF
chmod +x "$WORK/bin/target-python"
cat > "$WORK/cross.ini" <<EOF
[binaries]
c = '$CLANG'
cpp = '${CLANG}++'
ar = '$LLVM/llvm-ar'
strip = '$LLVM/llvm-strip'
pkg-config = 'pkg-config'
python = '$WORK/bin/target-python'

[host_machine]
system = 'linux'
cpu_family = 'aarch64'
cpu = 'aarch64'
endian = 'little'

[properties]
needs_exe_wrapper = true
pkg_config_libdir = ['$PREFIX/lib/pkgconfig', '$WORK/host/pybind11/share/pkgconfig']
EOF
sed -i "s/version: run_command(find_program('python3').*\.strip(),/version: '3.9.2',/" "$WORK/matplotlib-3.9.2/meson.build"
meson() { PYTHONPATH="$WORK/host" python3 -P -m mesonbuild.mesonmain "$@"; }
for entry in contourpy-1.3.1 matplotlib-3.9.2; do
  (
    cd "$WORK/$entry"
    opts=()
    if [[ "$entry" == matplotlib-* ]]; then opts=(-Dsystem-freetype=true -Dsystem-qhull=true); fi
    export PYTHONPATH="$WORK/host"
    export DSH_MPL_BUILD_PATH=":$WORK/host"
    meson setup build --cross-file "$WORK/cross.ini" --prefix="$PREFIX" --wrap-mode=nodownload \
      -Dbuildtype=release -Db_lto=false -Dpython.bytecompile=-1 "${opts[@]}"
    ninja -C build -j "$JOBS"
    DESTDIR="$WORK/dest/$entry" meson install -C build --no-rebuild
    package="${entry%-*}"
    installed="$(find "$WORK/dest/$entry" -type d -path "*/site-packages/$package" -print -quit)"
    mv "$installed" "$ARTIFACT/site/"
    if [[ "$entry" == matplotlib-* ]]; then
      mv "$(dirname "$installed")"/{mpl_toolkits,pylab.py} "$ARTIFACT/site/"
    fi
  ) > "$WORK/$entry.log" 2>&1
done
cp "$WORK/contourpy-1.3.1/LICENSE" "$ARTIFACT/licenses/ContourPy-LICENSE"
cp -a "$WORK/matplotlib-3.9.2/LICENSE" "$ARTIFACT/licenses/Matplotlib"
FONT="$CPYTHON/python/fonts/SourceHanSansSC-Regular.otf"
cp "$FONT" "$ARTIFACT/site/matplotlib/mpl-data/fonts/ttf/"
cp "$CPYTHON/licenses/OFL-1.1-SourceHanSans.txt" "$ARTIFACT/licenses/"
export MPLCONFIGDIR="$WORK/mpl-cache"
"$WORK/bin/target-python" -P -B -c '
from pathlib import Path
import sys
import warnings
from PIL import Image
import matplotlib
matplotlib.use("Agg")
from matplotlib import font_manager, pyplot as plt
figure = plt.figure()
assert figure.add_subplot(projection="3d").name == "3d"
plt.close(figure)
warnings.filterwarnings("error", message=r"Glyph .* missing from font")
path = Path(matplotlib.get_data_path()) / "fonts" / "ttf" / "SourceHanSansSC-Regular.otf"
font = font_manager.FontProperties(fname=path)
plt.contour([[1, 4, 2], [3, 2, 0], [2, 0, 1]])
plt.title("中文绘图", fontproperties=font)
plt.savefig(sys.argv[1])
with Image.open(sys.argv[1]) as image:
    assert image.format == "PNG" and image.width > 0 and image.height > 0
print("Matplotlib", matplotlib.__version__, "ARM64 Chinese chart passed")
' "$WORK/plot.png"
while IFS= read -r -d '' lib; do
  "$LLVM/llvm-strip" --strip-unneeded "$lib"
  "$LLVM/llvm-readelf" -h "$lib" | grep 'Machine:.*AArch64' >/dev/null
  "$LLVM/llvm-readelf" -d "$lib" >> "$ARTIFACT/elf.txt"
done < <(find "$ARTIFACT"/{lib,site} -name '*.so*' -type f -print0)
(cd "$ARTIFACT" && find lib site -type f -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
mv -T --no-clobber "$ARTIFACT" "$OUTPUT"
[[ ! -e "$ARTIFACT" ]]
printf 'Matplotlib candidate: %s\nSource and build logs: %s\n' "$OUTPUT" "$WORK"
