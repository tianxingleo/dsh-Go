#!/usr/bin/env bash
# One-time preparation of a local Linux builder for HarmonyOS HAP assembly:
# pinned host Node, the four OpenHarmony SDK parts, and the pinned Node
# headers. Re-running reuses everything already verified.
#
#   [DSH_LOCAL_ROOT=$HOME/dsh-hap] tooling/ohos/ci/setup-local-builder.sh
#
# The Dart AOT and the native set come from GitHub Actions artifacts (see
# assemble-local-hap.sh); they are inputs, not prepared here.
set -euo pipefail

ROOT="${DSH_LOCAL_ROOT:-$HOME/dsh-hap}"
mkdir -p -- "$ROOT/dl" "$ROOT/sdk" "$ROOT/headers" "$ROOT/host-node"
cd -- "$ROOT/dl"

fetch() { # file url sha256
  if [ ! -f "$1" ]; then
    curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
      --retry 2 --connect-timeout 20 --max-time 2700 --output "$1.part" "$2"
    mv -- "$1.part" "$1"
  fi
  echo "$3  $1" | sha256sum --check
}

fetch node-linux.tar.xz \
  https://nodejs.org/dist/v24.22.1/node-v24.22.1-linux-x64.tar.xz \
  6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6
tar -xJf node-linux.tar.xz -C "$ROOT/host-node" --strip-components=1
test "$("$ROOT/host-node/bin/node" --version)" = v24.22.1
export PATH="$ROOT/host-node/bin:$PATH"

fetch ohos-sdk.tar.gz \
  https://repo.huaweicloud.com/openharmony/os/7.0-Release/ohos-sdk-windows_linux-public.tar.gz \
  130a438cbcddd46a2a5b09ee9925339cddf4cca99223329b860f96a5c72f338f
for part in ets js native toolchains; do
  member="$(tar -tzf ohos-sdk.tar.gz | grep -E "^ohos-sdk/linux/$part-linux-x64-.*\.zip$" | head -1)"
  test -n "$member" || { echo "no $part member"; tar -tzf ohos-sdk.tar.gz | head -50; exit 1; }
  echo "extracting $member"
  tar -xOzf ohos-sdk.tar.gz "$member" > "$part.zip"
  # Each part zip already carries its top-level directory.
  rm -rf -- "$ROOT/sdk/$part"
  unzip -q -o "$part.zip" -d "$ROOT/sdk"
done
# Keep the part zips and tarballs: re-running this script reuses them.

fetch node-src.tar.xz \
  https://nodejs.org/dist/v24.22.1/node-v24.22.1.tar.xz \
  4f5379796280cdaeb0c2f358fd04b6a16cc4fb7dfa83b5a8c91a9d963b435231
mkdir -p -- "$ROOT/headers/node-source"
tar -xJf node-src.tar.xz -C "$ROOT/headers/node-source" --strip-components=1
# The pristine source has no include/ tree; the packager accepts the src
# directory (build-hap.sh documents both forms).
test -f "$ROOT/headers/node-source/src/node_api.h"

python3 - "$ROOT/sdk/ets/oh-uni-package.json" <<'PY'
import json
import sys
manifest = json.loads(open(sys.argv[1], encoding='utf-8').read())
assert manifest['apiVersion'] == '26', manifest
print('SDK', manifest['version'], 'API', manifest['apiVersion'])
PY
python3 --version
java -version 2>&1 | head -1
echo SETUP_DONE
