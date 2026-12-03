#!/usr/bin/env bash
# Cross-build SciPy against source-built BLAS and a real musl Fortran runtime.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
: "${OHOS_SDK:?Set OHOS_SDK to the OpenHarmony Linux SDK directory}"
CPYTHON="$(realpath "${1:?Pass the built target CPython}")"
NUMPY="$(realpath "${2:?Pass the built target NumPy}")"
CTYPES="$(realpath "${3:?Pass the pandas/ctypes build output}")"
BLAS="$(realpath "${4:?Pass the OpenBLAS build output}")"
GFORTRAN="$(realpath "${5:?Pass the pinned musl cross compiler archive}")"
OUTPUT="$(realpath -m "${6:?Pass a fresh output directory}")"
SOURCE_CACHE="${7:-}"
JOBS="${JOBS:-2}"
SDK="$(realpath "$OHOS_SDK")/native"
LLVM="$SDK/llvm/bin"
CLANG="$LLVM/aarch64-unknown-linux-ohos-clang"
HOST_PYTHON="$SDK/llvm/python3/bin/python3.12"
TARGET="$CPYTHON/build-target"
[[ ! -e "$OUTPUT" && ! -L "$OUTPUT" ]]
for tool in qemu-aarch64 unzip ninja pkg-config; do command -v "$tool" >/dev/null; done
for input in "$CPYTHON" "$NUMPY" "$CTYPES" "$BLAS"; do
  (cd "$input" && sha256sum --check --quiet SHA256SUMS)
done
mkdir -p "$(dirname "$OUTPUT")"
WORK="$(mktemp -d "$(dirname "$OUTPUT")/.dsh-scipy-build.XXXXXXXX")"
trap 'status=$?; if ((status)); then
  [[ ! -f "$WORK/scipy.log" ]] || tail -n 45 "$WORK/scipy.log" >&2
  printf "SciPy build logs: %s\n" "$WORK" >&2
fi' EXIT
ARTIFACT="$WORK/artifacts"
ROOTFS="$WORK/alpine"
mkdir -p "$ARTIFACT"/{site,lib,licenses} "$ROOTFS/libs" "$WORK"/{host,bin,pkgconfig,target-site}
source "$HERE/build-inputs.sh"
for source in scipy-1.14.1.tar.gz alpine-minirootfs-3.20.3-aarch64.tar.gz; do archive_input "$source" "$WORK/$source"; done
tar -xzf "$WORK/scipy-1.14.1.tar.gz" -C "$WORK"
tar -xzf "$WORK/alpine-minirootfs-3.20.3-aarch64.tar.gz" -C "$ROOTFS"
for wheel in numpy-2.1.3-cp312-cp312-manylinux_2_17_x86_64.manylinux2014_x86_64.whl \
  meson-1.7.2-py3-none-any.whl pybind11-2.13.6-py3-none-any.whl Cython-3.0.12-py2.py3-none-any.whl; do
  archive_input "$wheel" "$WORK/$wheel"
  unzip -q "$WORK/$wheel" -d "$WORK/host"
done
cp -a "$NUMPY/numpy" "$WORK/target-site/"
# The deployed NumPy omits its code generators. Keep the target's genuine C
# headers and supplement only the architecture-neutral f2py support sources.
mkdir -p "$WORK/target-site/numpy/f2py"
cp -a "$WORK/host/numpy/f2py/src" "$WORK/target-site/numpy/f2py/"
toolchain_sha="$(awk '/^aarch64-linux-musl-cross.tgz sha512:/ {sub(/^sha512:/, "", $2); print $2}' "$BLAS/sources.txt")"
[[ "$toolchain_sha" == 8695ff86979cdf30fbbcd33061711f5b1ebc3c48a87822b9ca56cde6d3a22abd4dab30fdcd1789ac27c6febbaeb9e5bde59d79d66552fae53d54cc1377a19272 ]]
printf '%s  %s\n' "$toolchain_sha" "$GFORTRAN" | sha512sum --check --quiet
tar -xzf "$GFORTRAN" -C "$WORK"
fc="$WORK/aarch64-linux-musl-cross/bin/aarch64-linux-musl-gfortran"
cp "$BLAS/lib/"*.so* "$ARTIFACT/lib/"
cp "$CPYTHON/lib/"*.so* "$CTYPES/lib/"*.so* "$BLAS/lib/"*.so* "$ROOTFS/libs/"
cp -L "$LLVM/../lib/aarch64-linux-ohos/libc++_shared.so" "$ROOTFS/libs/"
"$CLANG" -O2 -shared -fPIC -Wl,-z,defs -o "$ROOTFS/libs/libexecinfo_stub.so" "$HERE/qemu-ohos-compat.c"
cat > "$WORK/bin/target-python" <<EOF
#!/bin/sh
exec qemu-aarch64 -L "$ROOTFS" -E PYTHONHOME="$TARGET" \
  -E PYTHONPATH="$CPYTHON/python/python312.zip:$ROOTFS/libs:$WORK/target-site:$ARTIFACT/site" \
  -E LD_LIBRARY_PATH="$ROOTFS/libs" -E LD_PRELOAD="$ROOTFS/libs/libexecinfo_stub.so" \
  "$TARGET/bin/python3.12" "\$@"
EOF
for command in cython f2py; do
  if [[ "$command" == f2py ]]; then module=numpy.f2py; else module=cython; fi
  cat > "$WORK/bin/$command" <<EOF
#!/bin/sh
export PYTHONPATH="$WORK/host"
exec "$HOST_PYTHON" -P -m "$module" "\$@"
EOF
done
cat > "$WORK/bin/fortran" <<EOF
#!/usr/bin/env bash
set -eu
for flag in "\$@"; do
  case "\$flag" in -c|-E|-cpp|--version|-v|-dumpversion|-print-search-dirs) exec "$fc" "\$@";;
    -Wl,-v) exec "$LLVM/ld.lld" -v;;
  esac
done
# Meson probes this compiler by compiling and linking a .f source in one
# invocation. Compile Fortran sources before handing the link to the SDK.
objects=()
temporary=""
trap 'if [[ -n "\$temporary" ]]; then rm -f -- "\$temporary/"*.o; rmdir -- "\$temporary"; fi' EXIT
for arg in "\$@"; do
  case "\$arg" in
    *.f|*.F|*.f90|*.F90)
      if [[ -z "\$temporary" ]]; then temporary=\$(mktemp -d); fi
      object="\$temporary/\${#objects[@]}.o"
      "$fc" -O2 -fPIC -c "\$arg" -o "\$object"
      objects+=("\$object");;
    *) objects+=("\$arg");;
  esac
done
"$CLANG" "\${objects[@]}" -L"$BLAS/lib" -Wl,-rpath-link,"$BLAS/lib" -l:libgfortran.so.5 -l:libgcc_s.so.1 -lm
EOF
chmod +x "$WORK/bin/"*
cat > "$WORK/pkgconfig/openblas.pc" <<EOF
Name: OpenBLAS
Description: OpenHarmony ARM64 BLAS and LAPACK
Version: 0.3.28
Libs: -L$BLAS/lib -lopenblas
Cflags: -I$BLAS/include
EOF
cat > "$WORK/cross.ini" <<EOF
[binaries]
c = '$CLANG'
cpp = '${CLANG}++'
fortran = '$WORK/bin/fortran'
ar = '$LLVM/llvm-ar'
strip = '$LLVM/llvm-strip'
python = '$WORK/bin/target-python'
cython = '$WORK/bin/cython'
f2py = '$WORK/bin/f2py'
pkg-config = 'pkg-config'

[host_machine]
system = 'linux'
cpu_family = 'aarch64'
cpu = 'aarch64'
endian = 'little'

[properties]
needs_exe_wrapper = true

[built-in options]
c_link_args = ['-L$TARGET/lib', '-L$BLAS/lib', '-Wl,-rpath-link,$BLAS/lib']
cpp_link_args = ['-L$TARGET/lib', '-L$BLAS/lib', '-Wl,-rpath-link,$BLAS/lib']
EOF
(
  cd "$WORK/scipy-1.14.1"
  export PATH="$WORK/bin:$PATH" PYTHONPATH="$WORK/host"
  export PKG_CONFIG_LIBDIR="$WORK/pkgconfig:$WORK/host/pybind11/share/pkgconfig"
  export PKG_CONFIG_ALLOW_CROSS=1
  python3 -P -m mesonbuild.mesonmain setup build --cross-file "$WORK/cross.ini" \
    --wrap-mode=nodownload -Dbuildtype=release -Dpython.bytecompile=-1 \
    -Dblas=openblas -Dlapack=openblas -Duse-pythran=false
  ninja -C build -j "$JOBS"
  DESTDIR="$WORK/dest" python3 -P -m mesonbuild.mesonmain install -C build --no-rebuild
) > "$WORK/scipy.log" 2>&1
site="$(find "$WORK/dest" -type d -path '*/site-packages/scipy' -print -quit)"
mv "$site" "$ARTIFACT/site/"
cp "$WORK/scipy-1.14.1/LICENSE.txt" "$ARTIFACT/licenses/SciPy-LICENSE.txt"
cp -a "$BLAS/licenses/." "$ARTIFACT/licenses/"
cat "$BLAS/sources.txt" >> "$ARTIFACT/sources.txt"
find "$ARTIFACT/site/scipy" -type f -name '*.so' -exec "$LLVM/llvm-strip" --strip-unneeded {} +
"$WORK/bin/target-python" -P -B -c '
import numpy as np
from scipy import integrate, linalg, optimize, signal
x = linalg.solve([[3., 1.], [1., 2.]], [9., 8.])
assert np.allclose(x, [2, 3])
assert np.isclose(integrate.quad(lambda x: x * x, 0, 1)[0], 1 / 3)
assert np.isclose(optimize.brentq(lambda x: x * x - 2, 0, 2), np.sqrt(2))
assert np.allclose(signal.fftconvolve([1, 2], [3, 4]), [3, 10, 8])
print("SciPy ARM64 LAPACK, quadrature, root finding and FFT convolution passed")
'
(cd "$ARTIFACT" && find lib site -type f -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
mv -T --no-clobber "$ARTIFACT" "$OUTPUT"
[[ ! -e "$ARTIFACT" ]]
printf 'ARM64 SciPy candidate: %s\nBuild files: %s\n' "$OUTPUT" "$WORK"
