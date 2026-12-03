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
cp "$HERE/test-iec-transport.cpp" "$iec/main.cpp"
cat >> "$iec/CMakeLists.txt" <<'CMAKE'
target_sources(iec_server PRIVATE common/sock_client.c common/rpc.c exec/exec_session.cpp)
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
cc -O2 -fPIC -shared "$work/fixture.c" -o "$work/libfixture.so"
printf '#IECSOv2\n%s\nfixture\n2\n1\n' "$work/libfixture.so" > "$work/fixture"
chmod 700 "$work/fixture"
cmake -S "$iec" -B "$work/build" -G Ninja
cmake --build "$work/build" --target iec_server --parallel "${JOBS:-3}"
"$work/build/dist/iec_server" "$work/fixture" "$work"
