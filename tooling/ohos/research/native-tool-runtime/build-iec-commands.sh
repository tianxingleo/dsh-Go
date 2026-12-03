#!/usr/bin/env bash
# Build ARM64 candidate command libraries in a fresh directory outside the app.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
: "${OHOS_SDK:?Set OHOS_SDK to the OpenHarmony Linux SDK directory}"
GUNCAT="$(realpath "${1:?Pass a checkout containing the pinned Guncat commit}")"
OUTPUT="$(realpath -m "${2:?Pass a new destination directory}")"
SOURCE_CACHE="${3:-}"
STAGE="${4:-all}"
[[ "$STAGE" == all || "$STAGE" == shell ]] || { echo 'Expected all or shell' >&2; exit 2; }
[[ ! -e "$OUTPUT" && ! -L "$OUTPUT" ]]
mkdir -p "$(dirname "$OUTPUT")"
SDK="$(realpath "$OHOS_SDK")"
LLVM="$SDK/native/llvm/bin"
[[ -x "$LLVM/clang" && -x "$LLVM/llvm-readelf" && -d "$SDK/native/sysroot" ]]
WORK="$(mktemp -d "$(dirname "$OUTPUT")/.dsh-iec-build.XXXXXXXX")"
# The build tree and recipe logs stay available if an upstream compiler step fails.
trap 'status=$?; if ((status)); then printf "IEC build logs: %s\n" "$WORK" >&2; fi' EXIT
python3 -B "$HERE/stage-iec.py" --guncat "$GUNCAT" --out "$WORK/source"
IEC="$WORK/source/third_party/bettersh/iec"
THIRD="$IEC/thirdparty"
HAR="$IEC/platform/ohos/har/libs/arm64-v8a"
patches=(iec-private-transport.patch iec-private-launchers.patch iec-attached-stdio.patch)
if [[ "$STAGE" == all ]]; then patches+=(iec-mbedtls.patch); fi
for name in "${patches[@]}"; do
  patch --batch --forward --fuzz=0 -d "$IEC" -p1 -i "$HERE/$name"
done
mkdir -p "$THIRD" "$IEC/build/jq" "$WORK/artifacts/licenses"

git_input() {
  local name="$1" url="$2" ref="$3" commit="$4" repo="$WORK/$1.git"
  if [[ -n "$SOURCE_CACHE" ]]; then
    repo="$SOURCE_CACHE/$name"
  else
    git init --bare -q "$repo"
    git -C "$repo" fetch --quiet --depth=1 "$url" "$ref"
    [[ "$(git -C "$repo" rev-parse 'FETCH_HEAD^{commit}')" == "$commit" ]]
  fi
  mkdir "$THIRD/$name"
  git -C "$repo" archive "$commit" | tar -x -C "$THIRD/$name"
  printf '%s %s %s\n' "$name" "$commit" "$url" >> "$WORK/artifacts/sources.txt"
}

source "$HERE/build-inputs.sh"

run() {
  # Upstream script defaults are derived from the staged tree and SDK. Only
  # networking and host process basics are inherited from the build machine.
  env -i PATH="$PATH" LANG=C.UTF-8 OHOS_SDK="$SDK" JOBS="${JOBS:-4}" \
    HTTPS_PROXY="${HTTPS_PROXY:-}" https_proxy="${https_proxy:-}" \
    NO_PROXY="${NO_PROXY:-}" no_proxy="${no_proxy:-}" DROPBEAR_DEBUG_TRACE=0 bash "$IEC/scripts/$1"
}

cp "$WORK/source/UPSTREAM-COMMITS.txt" "$WORK/artifacts/sources.txt"
for name in "${patches[@]}"; do
  install -m 0644 "$HERE/$name" "$WORK/artifacts/"
  printf 'DSH %s sha256:%s\n' "$name" "$(sha256sum < "$WORK/artifacts/$name" | cut -d' ' -f1)" \
    >> "$WORK/artifacts/sources.txt"
done
git_input mksh https://github.com/openharmony/third_party_mksh refs/tags/OpenHarmony-v6.1-Release 7635e6b2ebe700b0dee54dccdea688a4a363e43b
git_input toybox https://github.com/landley/toybox refs/tags/0.8.14 b7ec52ac35e075caffca5d330995d44e8dbfc8c3
run build_mksh.sh
run build_toybox.sh
libraries=(libmksh.so libtoybox.so)

if [[ "$STAGE" == all ]]; then
  archive_input zlib "$THIRD/zlib-1.3.1.tar.gz"
  archive_input mbedtls "$THIRD/mbedtls-3.6.8.tar.bz2"
  printf '%s\n' 'Mbed TLS source 82e69999f91126589a28b70dd75b69fbcabe2711 GPL-2.0-or-later' \
    >> "$WORK/artifacts/sources.txt"
  archive_input curl "$THIRD/curl-8.22.0.tar.gz"
  archive_input libarchive "$THIRD/libarchive-3.7.7.tar.xz"
  archive_input jq "$IEC/build/jq/jq.tar.gz"
  archive_input onig "$IEC/build/jq/onig.tar.gz"
  git_input pcre2 https://github.com/PCRE2Project/pcre2 refs/tags/pcre2-10.47 f454e231fe5006dd7ff8f4693fd2b8eb94333429
  git_input dropbear https://github.com/mkj/dropbear refs/tags/DROPBEAR_2025.89 179de98f7b9584a309ffc48e39c61da940760740
  git_input git https://github.com/git/git refs/tags/v2.56.0 a018953688f1b10bddf91bff8747068f5f4746a4
  if [[ ! -f "$THIRD/dropbear/configure" ]]; then
    (cd "$THIRD/dropbear" && autoreconf -fi)
  fi
  mkdir "$THIRD/mbedtls"
  tar -xjf "$THIRD/mbedtls-3.6.8.tar.bz2" -C "$THIRD/mbedtls" --strip-components=1
  cmake -S "$THIRD/mbedtls" -B "$IEC/build/mbedtls-build" -G Ninja \
    -DCMAKE_TOOLCHAIN_FILE="$SDK/native/build/cmake/ohos.toolchain.cmake" \
    -DOHOS_ARCH=arm64-v8a -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_LIBDIR=lib \
    -DCMAKE_INSTALL_PREFIX="$IEC/build/mbedtls" -DCMAKE_POSITION_INDEPENDENT_CODE=ON \
    -DCMAKE_C_FLAGS=-Wno-unused-command-line-argument \
    -DENABLE_PROGRAMS=OFF -DENABLE_TESTING=OFF
  cmake --build "$IEC/build/mbedtls-build" --target install --parallel "${JOBS:-4}"
  for recipe in optional/build_zlib.sh optional/build_pcre2.sh \
    optional/build_curl.sh build_libarchive.sh build_extra_commands.sh optional/build_jq.sh \
    optional/build_curlcmd.sh optional/build_dropbear.sh optional/build_git.sh; do
    run "$recipe"
  done
  cmake -S "$IEC/platform/ohos/har/src/main/cpp" -B "$IEC/build/har" -G Ninja \
    -DCMAKE_TOOLCHAIN_FILE="$SDK/native/build/cmake/ohos.toolchain.cmake" \
    -DOHOS_ARCH=arm64-v8a -DCMAKE_BUILD_TYPE=Release
  cmake --build "$IEC/build/har" --target iec_har ncploader --parallel "${JOBS:-4}"
  install -m 0644 "$IEC/build/har/libiec_server.so" "$IEC/build/har/libncploader.so" "$HAR/"
  install -m 0644 "$HERE/iec-job.cpp" "$HERE/iec-job.h" "$HERE/iec-job.cmake" "$IEC/"
  printf '\ninclude(iec-job.cmake)\n' >> "$IEC/CMakeLists.txt"
  cmake -S "$IEC" -B "$IEC/build/dsh-job" -G Ninja \
    -DCMAKE_TOOLCHAIN_FILE="$SDK/native/build/cmake/ohos.toolchain.cmake" \
    -DOHOS_ARCH=arm64-v8a -DCMAKE_BUILD_TYPE=Release
  cmake --build "$IEC/build/dsh-job" --target dsh_iec_job --parallel "${JOBS:-4}"
  install -m 0644 "$IEC/build/dsh-job/dist/libdsh_iec_job.so" "$HAR/"
  "$LLVM/llvm-nm" --defined-only "$HAR/libgit-remote-http.so" > "$WORK/git-tls-symbols.txt"
  awk '/ mbedtls_ssl_handshake$/ { found = 1 }
       / (SSL_connect|SSL_do_handshake|mbedtls_everest_setup)$/ { unexpected = 1 }
       END { exit !found || unexpected }' "$WORK/git-tls-symbols.txt"
  libraries+=(libarchive.so.13 libbsdtar.so libbsdcpio.so libbsdunzip.so libzipcmd.so libjqcmd.so \
    libcurlcmd.so libdropbear.so libgit.so libgit-remote-http.so libiec_server.so libncploader.so libdsh_iec_job.so)
fi

mkdir "$WORK/artifacts/lib"
for file in "${libraries[@]}"; do
  "$LLVM/llvm-readelf" -h "$HAR/$file" | grep 'Machine:.*AArch64' > /dev/null
  "$LLVM/llvm-readelf" -d "$HAR/$file" >> "$WORK/artifacts/elf.txt"
  install -m 0644 "$HAR/$file" "$WORK/artifacts/lib/$file"
done
license_names=(BetterSH-MIT IEC-MIT mksh-MirOS toybox-0BSD)
if [[ "$STAGE" == all ]]; then
  license_names+=(GPL-2.0 curl-LICENSE dropbear-MIT jq-MIT libarchive-BSD-2-Clause oniguruma-BSD-2-Clause)
  install -m 0644 "$THIRD/mbedtls/LICENSE" "$WORK/artifacts/licenses/mbedtls-LICENSE.txt"
  install -m 0644 "$THIRD/pcre2/LICENCE.md" "$WORK/artifacts/licenses/pcre2-LICENCE.md"
  install -m 0644 "$THIRD/pcre2/COPYING" "$WORK/artifacts/licenses/pcre2-COPYING.txt"
  install -m 0644 "$THIRD/zlib-1.3.1/LICENSE" "$WORK/artifacts/licenses/zlib-LICENSE.txt"
fi
for name in "${license_names[@]}"; do
  install -m 0644 "$WORK/source/LICENSES/$name.txt" "$WORK/artifacts/licenses/$name.txt"
done
install -m 0644 "$WORK/source/LICENSE" "$WORK/artifacts/licenses/Guncat-LICENSE.txt"
install -m 0644 "$WORK/source/THIRD_PARTY_NOTICES.md" "$WORK/artifacts/licenses/THIRD_PARTY_NOTICES.md"
install -m 0644 "$WORK/source/third_party/bettersh/VENDOR.md" "$WORK/artifacts/licenses/IEC-VENDOR.md"
(cd "$WORK/artifacts" && sha256sum lib/* > SHA256SUMS)
mv -T --no-clobber "$WORK/artifacts" "$OUTPUT"
[[ ! -e "$WORK/artifacts" ]]
printf 'IEC candidate libraries: %s\nSource and build logs: %s\n' "$OUTPUT" "$WORK"
