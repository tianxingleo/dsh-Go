#!/usr/bin/env bash
# OpenHarmony ARM64 LP64 BLAS and LAPACK with the complete musl Fortran runtime.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
: "${OHOS_SDK:?Set OHOS_SDK to the OpenHarmony Linux SDK directory}"
GFORTRAN_ARCHIVE="$(realpath "${1:?Pass the pinned musl cross compiler archive}")"
OUTPUT="$(realpath -m "${2:?Pass a new output directory}")"
SOURCE_CACHE="${3:-}"
JOBS="${JOBS:-3}"
PATCHELF="${PATCHELF:-patchelf}"
SDK="$(realpath "$OHOS_SDK")/native"
LLVM="$SDK/llvm/bin"
CC="$LLVM/aarch64-unknown-linux-ohos-clang"
[[ ! -e "$OUTPUT" && ! -L "$OUTPUT" ]]
mkdir -p "$(dirname "$OUTPUT")"
WORK="$(mktemp -d "$(dirname "$OUTPUT")/.dsh-openblas-build.XXXXXXXX")"
trap 'status=$?; if ((status)); then printf "OpenBLAS build logs: %s\n" "$WORK" >&2; fi' EXIT
mkdir -p "$WORK/artifacts"/{lib,licenses,include}
TOOLCHAIN_SHA512=8695ff86979cdf30fbbcd33061711f5b1ebc3c48a87822b9ca56cde6d3a22abd4dab30fdcd1789ac27c6febbaeb9e5bde59d79d66552fae53d54cc1377a19272
printf '%s  %s\n' "$TOOLCHAIN_SHA512" "$GFORTRAN_ARCHIVE" | sha512sum --check --quiet
printf 'aarch64-linux-musl-cross.tgz sha512:%s https://musl.nn.ci/aarch64-linux-musl-cross.tgz\n' \
  "$TOOLCHAIN_SHA512" > "$WORK/artifacts/sources.txt"
tar -xzf "$GFORTRAN_ARCHIVE" -C "$WORK"
toolchain="$WORK/aarch64-linux-musl-cross"
FC="$toolchain/bin/aarch64-linux-musl-gfortran"
"$FC" --version > "$WORK/artifacts/fortran-version.txt"
for dependency in libgfortran.so.5 libgcc_s.so.1; do
  install -m 0644 "$toolchain/aarch64-linux-musl/lib/$dependency" "$WORK/artifacts/lib/"
done
lib="$WORK/artifacts/lib"
"$CC" -O2 -fPIC -fvisibility=hidden -shared -Wl,-z,defs -Wl,-soname,libdsh_fortran_compat.so \
  -o "$lib/libdsh_fortran_compat.so" "$HERE/fortran-ohos-compat.c"
printf '%s\n' '__environ environ' 'secure_getenv dsh_fortran_secure_getenv' > "$WORK/fortran-symbols.txt"
"$PATCHELF" --rename-dynamic-symbols "$WORK/fortran-symbols.txt" \
  --add-needed libdsh_fortran_compat.so "$lib/libgfortran.so.5"
source "$HERE/build-inputs.sh"
for notice in gcc-11-20211120-COPYING3 gcc-11-20211120-COPYING.RUNTIME; do
  archive_input "$notice" "$WORK/artifacts/licenses/$notice"
done
printf '%s\n' 'GCC 11-20211120 corresponding upstream snapshot https://github.com/gcc-mirror/gcc/tree/c2079b9a7879ec4da5632f7282fa5732404af8c5' \
  >> "$WORK/artifacts/sources.txt"
archive_input OpenBLAS-0.3.28.tar.gz "$WORK/OpenBLAS-0.3.28.tar.gz"
tar -xzf "$WORK/OpenBLAS-0.3.28.tar.gz" -C "$WORK"
blas="$WORK/OpenBLAS-0.3.28"
# OpenBLAS's shared target builds the complete static archive when NO_SHARED
# is set. Its default target also links test programs with the Fortran driver
# and the wrong libc. The OpenHarmony linker produces the shipped DSO below.
make -C "$blas" -j"$JOBS" shared TARGET=ARMV8 CC="$CC" FC="$FC" HOSTCC=cc CROSS_SUFFIX=aarch64-linux-musl- \
  AR="$LLVM/llvm-ar" RANLIB="$LLVM/llvm-ranlib" NO_SHARED=1 USE_THREAD=0 NO_AFFINITY=1 NO_LAPACK=0 \
  > "$WORK/openblas.log" 2>&1
"$CC" -shared -Wl,-z,defs -Wl,-soname,libopenblas.so -o "$lib/libopenblas.so" \
  -Wl,--whole-archive "$blas/libopenblas.a" -Wl,--no-whole-archive \
  -L"$lib" -l:libgfortran.so.5 -l:libgcc_s.so.1 -lm -Wl,--no-undefined
install -m 0644 "$blas/cblas.h" "$blas/lapack-netlib/LAPACKE/include/"*.h "$WORK/artifacts/include/"
install -m 0644 "$blas/LICENSE" "$WORK/artifacts/licenses/OpenBLAS-LICENSE.txt"
for library in "$lib/"*.so*; do
  "$LLVM/llvm-readelf" -h -d --dyn-syms --wide "$library" > "$WORK/elf.txt"
  grep -q 'Machine:.*AArch64' "$WORK/elf.txt"
  # The packaging stage checks the pinned musl libgcc's legacy unwind tags
  # against the exact provider and symbols when it rewrites private SONAMEs.
  if grep -Eq '\(RPATH\)|\(RUNPATH\)' "$WORK/elf.txt"; then
    printf 'Unexpected runtime ABI reference in %s\n' "$library" >&2; exit 1
  fi
  cat "$WORK/elf.txt" >> "$WORK/artifacts/elf.txt"
done
"$LLVM/llvm-nm" -D --defined-only "$lib/libopenblas.so" | grep -E ' T dgesv_$' >/dev/null
(cd "$WORK/artifacts" && find lib include -type f -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
mv -T --no-clobber "$WORK/artifacts" "$OUTPUT"
[[ ! -e "$WORK/artifacts" ]]
printf 'ARM64 OpenBLAS candidate: %s\nBuild files: %s\n' "$OUTPUT" "$WORK"
