#!/usr/bin/env bash
# Build the complete arm64 Python bundle for compose-runtime.py and build-hap.sh.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
: "${OHOS_SDK:?Set OHOS_SDK to the OpenHarmony Linux SDK directory}"
guncat="$(realpath "${1:?Pass a checkout with the pinned Guncat commit}")"
host_python="$(realpath "${2:?Pass the host CPython 3.12.15 executable}")"
fortran="$(realpath "${3:?Pass the pinned musl Fortran compiler archive}")"
output="$(realpath -m "${4:?Pass a fresh output directory}")"
source_cache="${5:-}"
wheel_cache="${6:-}"
patch="$(realpath "$(command -v "${PATCHELF:-patchelf}")")"
[[ ! -e "$output" && ! -L "$output" ]]
mkdir -p "$(dirname "$output")"
work="$(mktemp -d "$(dirname "$output")/.dsh-native-python-build.XXXXXXXX")"
printf 'Python build intermediates: %s\n' "$work"

bash "$HERE/build-cpython-base.sh" "$guncat" "$host_python" "$work/cpython" "$source_cache"
bash "$HERE/build-numpy.sh" "$guncat" "$work/cpython" "$host_python" "$work/numpy" "$source_cache"
bash "$HERE/build-pandas.sh" "$work/cpython" "$work/numpy" "$host_python" "$work/pandas" "$source_cache"
bash "$HERE/build-document-extensions.sh" "$guncat" "$work/cpython" "$work/documents" "$source_cache"
bash "$HERE/build-matplotlib.sh" "$work/cpython" "$work/numpy" "$work/pandas" "$work/documents" \
  "$work/matplotlib" "$source_cache"
PATCHELF="$patch" bash "$HERE/build-openblas.sh" "$fortran" "$work/openblas" "$source_cache"
bash "$HERE/build-scipy.sh" "$work/cpython" "$work/numpy" "$work/pandas" "$work/openblas" \
  "$fortran" "$work/scipy" "$source_cache"

wheels=()
if [[ -n "$wheel_cache" ]]; then wheels=(--wheels "$wheel_cache"); fi
python3 -I -B "$HERE/build-pure-bundle.py" --out "$work/pure" "${wheels[@]}"
python3 -I -B "$HERE/stage-native-python.py" --sdk-native "$OHOS_SDK/native" --patchelf "$patch" \
  --cpython "$work/cpython" --numpy "$work/numpy" --pandas "$work/pandas" --documents "$work/documents" \
  --matplotlib "$work/matplotlib" --scipy "$work/scipy" --pure "$work/pure" --out "$output"
