#!/usr/bin/env bash
# Assemble an unsigned HarmonyOS HAP on a local Linux builder (see
# setup-local-builder.sh) from GitHub Actions artifacts.
#
#   [DSH_LOCAL_ROOT=$HOME/dsh-hap] tooling/ohos/ci/assemble-local-hap.sh \
#     <extracted-aot-dir> <native-arm64-dir> <output-hap>
#
# The AOT comes from the macOS job, the native set from the Linux toolchain
# job (`unsigned-hap-aot-*` / `unsigned-hap-native-*` artifacts of
# .github/workflows/ohos-unsigned-hap.yml). Only the AOT changes per app
# commit; a native set is reused until its pins change (see the ci README).
# This build ships no TinyEMU backend (compose --without-linux) and no
# image codec, the same options the Actions workflow uses.
set -euo pipefail

AOT="$(realpath "${1:?Pass the extracted unsigned-hap-aot directory}")"
NATIVE="$(realpath "${2:?Pass the native arm64-v8a directory}")"
HAP="$(realpath -m "${3:?Pass the output HAP path}")"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
ROOT="${DSH_LOCAL_ROOT:-$HOME/dsh-hap}"
SDK="$ROOT/sdk"
NODE_HEADERS="$ROOT/headers/node-source/src"
NODE_BIN="$ROOT/host-node/bin/node"

for file in "$AOT/arm64-v8a/app.so" "$AOT/flutter_assets/AssetManifest.bin" \
    "$NATIVE/libnode.so" "$NATIVE/libdsh_flock.so" "$NATIVE/libdsh_require_builtin.so" \
    "$NODE_HEADERS/node_api.h" "$REPO/runtime/ohos/package/compose-runtime.py"; do
  [ -f "$file" ] || { echo "missing: $file" >&2; exit 1; }
done
for part in ets js native toolchains; do
  [ -f "$SDK/$part/oh-uni-package.json" ] || { echo "missing SDK part: $part" >&2; exit 1; }
done
test "$("$NODE_BIN" --version)" = v24.22.1
command -v java >/dev/null && command -v python3 >/dev/null && command -v unzip >/dev/null
export PATH="$(dirname "$NODE_BIN"):$PATH"

cd -- "$REPO"
# Stable work directory: re-running resumes (npm and all download caches
# persist) instead of starting over. Phase outputs are rebuilt fresh because
# the composers refuse to overwrite.
work="$ROOT/work-assemble"
mkdir -p -- "$work"
rm -rf -- "$work/prepared" "$work/esbuild" "$work/composed" "$work/imports.json" "$work/arkts"/check-*
echo "work: $work"
log() { echo "[$(date -u +%H:%M:%SZ)] $*"; }

composition=runtime/ohos/package/composition.json
npm_version="$(python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1], encoding="utf-8"))["installation"]["npmVersion"])' "$composition")"
log "phase: pinned npm $npm_version"
npm install --prefix "$work/npm" --ignore-scripts --no-audit --no-fund "npm@$npm_version"
npm_bin="$work/npm/node_modules/.bin/npm"
prepared="$work/prepared"
log "phase: prepare-inputs"
python3 -I -B runtime/ohos/package/prepare-inputs.py --target ohos --node "$NODE_BIN" \
  --npm "$npm_bin" --cache "$work/npm-cache" --out "$prepared"
esbuild="$work/esbuild"
mkdir -- "$esbuild"
cp runtime/ohos/node/build-tools/package{,-lock}.json "$esbuild/"
log "phase: esbuild"
"$npm_bin" ci --prefix "$esbuild" --ignore-scripts --no-audit --no-fund
process=runtime/ohos/process
log "phase: rg-regex"
NODE_PATH="$prepared/process/node_modules" "$NODE_BIN" "$process/build-rg-regex.mjs" "$esbuild"
log "phase: compose-runtime"
python3 -I -B runtime/ohos/package/compose-runtime.py --target ohos --node "$NODE_BIN" \
  --dsh-prefix "$prepared/dsh" --process-prefix "$prepared/process" \
  --target-report "$prepared/target-report.json" --prepared-inputs "$prepared/prepared-inputs.json" \
  --regex-artifact "$process/build/re2js-unicode.mjs" --esbuild-prefix "$esbuild" \
  --runtime-core app/ohos/entry/src/main/ets/runtime/RuntimeCore.ets \
  --imports-report "$work/imports.json" --out "$work/composed" --without-linux
log "phase: check-arkts"
bash tooling/ohos/check-arkts.sh --sdk "$SDK" --work "$work/arkts" --full --hms-stubs \
  --aot "$AOT" --native "$NATIVE" --node-headers "$NODE_HEADERS" \
  --runtime "$work/composed/dsh-runtime-rawfile.zip"
cp -- "$work"/arkts/check-*/app/ohos/entry/build/default/outputs/default/entry-default-unsigned.hap "$HAP"
ls -la -- "$HAP"
sha256sum -- "$HAP"
