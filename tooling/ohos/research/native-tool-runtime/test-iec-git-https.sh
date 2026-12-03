#!/usr/bin/env bash
# Exercise the target curl and Git HTTPS helper against a disposable TLS server.
set -euo pipefail
sdk="$(realpath "${1:?Pass the OpenHarmony SDK native directory}")"
commands="$(realpath "${2:?Pass the IEC command bundle}")"
sysroot="$(realpath "${3:?Pass an Alpine ARM64 root for QEMU}")"
work="$(mktemp -d "${TMPDIR:-/tmp}/dsh-iec-git-https.XXXXXXXX")"
printf 'IEC HTTPS test files: %s\n' "$work"
server=
trap 'if [[ -n "$server" ]]; then kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true; fi' EXIT

cat > "$work/run.c" <<'C'
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/select.h>

// Alpine's test loader lacks the OHOS descriptor check exported by libc.
void __fd_chk(int fd)
{
    if (fd < 0 || fd >= FD_SETSIZE) abort();
}

int main(int argc, char **argv)
{
    if (argc < 4) return 127;
    void *library = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
    if (!library) { fprintf(stderr, "%s\n", dlerror()); return 125; }
    int (*entry)(int, char **) = dlsym(library, argv[2]);
    if (!entry) { fprintf(stderr, "%s\n", dlerror()); return 126; }
    return entry(argc - 3, argv + 3);
}
C
"$sdk/llvm/bin/aarch64-unknown-linux-ohos-clang" "$work/run.c" \
  -Wl,--export-dynamic -Wl,--dynamic-linker=/lib/ld-musl-aarch64.so.1 -o "$work/run"
git init -q -b main "$work/source"
git -C "$work/source" -c user.name=Fixture -c user.email=fixture@example.invalid commit --allow-empty -qm fixture
mkdir "$work/public"
git clone -q --bare "$work/source" "$work/public/fixture.git"
git -C "$work/public/fixture.git" update-server-info
expected="$(git -C "$work/source" rev-parse HEAD)"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=fixture.invalid \
  -addext subjectAltName=IP:127.0.0.1 -keyout "$work/key.pem" -out "$work/cert.pem" > "$work/cert.log" 2>&1
cat > "$work/serve.py" <<'PY'
import http.server
from functools import partial
import os
from pathlib import Path
import ssl
import subprocess
from urllib.parse import urlsplit

class GitFixture(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        target = urlsplit(self.path)
        if target.path != '/fixture.git/info/refs' or target.query != 'service=git-upload-pack':
            return super().do_GET()
        result = subprocess.run(['git', 'http-backend'], check=True, stdout=subprocess.PIPE, env={
            'PATH': os.environ['PATH'],
            'GIT_PROJECT_ROOT': str(Path('public').resolve()),
            'GIT_HTTP_EXPORT_ALL': '1',
            'PATH_INFO': target.path,
            'REQUEST_METHOD': 'GET',
            'QUERY_STRING': target.query,
        })
        headers, payload = result.stdout.split(b'\r\n\r\n', 1)
        self.send_response(200)
        for field in headers.decode('ascii').split('\r\n'):
            name, value = field.split(':', 1)
            self.send_header(name, value.strip())
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

handler = partial(GitFixture, directory='public')
server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain('cert.pem', 'key.pem')
server.socket = context.wrap_socket(server.socket, server_side=True)
Path('port').write_text(str(server.server_port))
server.serve_forever()
PY
(cd "$work" && exec python3 -B serve.py) > "$work/server.log" 2>&1 &
server=$!
for ((attempt=0; attempt<100; attempt++)); do
  [[ ! -s "$work/port" ]] || break
  kill -0 "$server"
  sleep 0.05
done
port="$(cat "$work/port")"
base="https://127.0.0.1:$port/fixture.git"
run=(env 'NO_PROXY=127.0.0.1,localhost' qemu-aarch64 -L "$sysroot"
     -E "LD_LIBRARY_PATH=$commands/lib:$sdk/llvm/lib/aarch64-linux-ohos"
     -E "GIT_SSL_CAINFO=$work/cert.pem" -E GIT_CONFIG_NOSYSTEM=1
     -E GIT_CONFIG_COUNT=1 -E GIT_CONFIG_KEY_0=protocol.version -E GIT_CONFIG_VALUE_0=0
     -E "HOME=$work" "$work/run")
"${run[@]}" "$commands/lib/libcurlcmd.so" iec_curl_main curl \
  --fail --silent --show-error --max-time 10 --cacert "$work/cert.pem" "$base/info/refs" > "$work/refs"
grep -Fx "$expected"$'\trefs/heads/main' "$work/refs"
code=0
"${run[@]}" "$commands/lib/libcurlcmd.so" iec_curl_main curl --fail --silent --max-time 10 \
  --resolve "localhost:$port:127.0.0.1" --cacert "$work/cert.pem" \
  "https://localhost:$port/fixture.git/info/refs" > "$work/wrong-host" || code=$?
[[ "$code" == 60 ]]
(cd "$work/source" && printf 'capabilities\nlist\n\n' |
  timeout 15s "${run[@]}" "$commands/lib/libgit-remote-http.so" \
    iec_git_remote_http_main git-remote-https origin "$base") > "$work/git-refs"
grep -Fx "$expected refs/heads/main" "$work/git-refs"
grep -Fq 'GET /fixture.git/info/refs?service=git-upload-pack' "$work/server.log"
