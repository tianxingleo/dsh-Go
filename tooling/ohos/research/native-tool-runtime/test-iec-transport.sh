#!/usr/bin/env bash
# Exercise the pinned IEC execution service with socket opening denied by Linux.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
guncat="$(realpath "${1:?Pass a checkout with the pinned Guncat commit}")"
work="$(mktemp -d "${TMPDIR:-/tmp}/dsh-iec-transport.XXXXXXXX")"
printf 'IEC test files: %s\n' "$work"
python3 -I -B "$HERE/stage-iec.py" --guncat "$guncat" --out "$work/source"
iec="$work/source/third_party/bettersh/iec"
patch --batch --forward --fuzz=0 -d "$iec" -p1 -i "$HERE/iec-private-transport.patch"
patch --batch --forward --fuzz=0 -d "$iec" -p1 -i "$HERE/iec-private-launchers.patch"
patch --batch --forward --fuzz=0 -d "$iec" -p1 -i "$HERE/iec-attached-stdio.patch"
cp "$HERE/test-iec-transport.cpp" "$iec/main.cpp"
install -m 0644 "$HERE/iec-job.cpp" "$HERE/iec-job.h" "$HERE/iec-job.cmake" "$iec/"
repo="$(cd "$HERE/../../../.." && pwd)"
policy="$repo/runtime/ohos/native-tools"
cp "$policy/python_job_policy.c" "$policy/python_job_policy.h" "$iec/"
cat >> "$iec/CMakeLists.txt" <<'CMAKE'
include(iec-job.cmake)
target_sources(iec_server PRIVATE python_job_policy.c)
target_link_libraries(iec_server PRIVATE dsh_iec_job)
CMAKE
cat > "$work/fixture.c" <<'C'
#include <stdio.h>
int fixture(int argc, char **argv) {
    char line[64];
    if (argc != 1 || !argv[0] || !fgets(line, sizeof(line), stdin)) return 10;
    fputs(line, stdout);
    fputs("fixture stderr\n", stderr);
    return 23;
}
C
mkdir "$work/commands" "$work/workspace" "$work/scratch"
cc -O2 -fPIC -shared "$work/fixture.c" -o "$work/commands/libfixture.so"
printf '#IECSOv2\n%s\nfixture\n2\n2\n' "$work/commands/libfixture.so" > "$work/commands/fixture"
chmod 700 "$work/commands/fixture"
cp -p "$work/commands/fixture" "$work/workspace/unlisted"
cmake -S "$iec" -B "$work/build" -G Ninja
cmake --build "$work/build" --target iec_server --parallel "${JOBS:-3}"
timeout 12s setsid "$work/build/dist/iec_server" "$work/commands" "$work/workspace" "$work/scratch"
code=0
printf 'worker input\n' | timeout 12s setsid "$work/build/dist/iec_server" "$work/commands" \
  "$work/workspace" "$work/scratch" worker > "$work/worker.out" 2> "$work/worker.err" || code=$?
[[ "$code" == 23 ]]
[[ "$(cat "$work/worker.out")" == 'worker input' ]]
[[ "$(cat "$work/worker.err")" == 'fixture stderr' ]]
printf 'IEC worker: isolated catalog dispatch, inherited stdio and exit code passed\n'
