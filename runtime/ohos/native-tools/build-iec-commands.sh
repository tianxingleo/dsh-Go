#!/usr/bin/env bash
# Keep the application build and the verified IEC command recipe on the same inputs.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
exec bash "$HERE/../../../tooling/ohos/research/native-tool-runtime/build-iec-commands.sh" "$@"
