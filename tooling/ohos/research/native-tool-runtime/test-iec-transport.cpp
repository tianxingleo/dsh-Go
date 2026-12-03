#include "exec/caps.h"
#include "exec/exec_server.h"
#include "exec/exec_session.h"
#include "logger/logger.h"
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>
#include <chrono>
#include <cerrno>
#include <cstddef>
#include <cstdio>
#include <cstdlib>
#include <thread>

int main(int argc, char** argv) {
    if (argc != 3) return 125;
    Logger::GetInstance()->SetFile(false);
    Logger::GetInstance()->SetStderr(false);
    setCaps(0x11000);
    int ingress[2];
    if (socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0, ingress)) return 1;
    if (setenv("DSH_IEC_EXEC_CHANNEL", std::to_string(ingress[1]).c_str(), 1)) return 2;
    struct sock_filter instructions[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_connect, 1, 0),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_socket, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    };
    struct sock_fprog filter = {5, instructions};
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) || prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &filter)) return 3;
    ExecServer server("");
    server.startPrivate(ingress[0]);
    server.startThread();
    iec::ExecOptions options;
    options.cmd = argv[1];
    options.cwd = argv[2];
    options.stdin_data = "controlled input\n";
    options.timeout_ms = 3000;
    iec::ExecState state;
    std::string error, out, err;
    int handle = iec::Start(options, &state, &error);
    if (handle < 0) { fprintf(stderr, "%s\n", error.c_str()); return 4; }
    auto limit = std::chrono::steady_clock::now() + std::chrono::seconds(5);
    do {
        iec::ExecChunk chunk;
        if (!iec::Poll(handle, 4096, 4096, &chunk, &state)) return 5;
        out += chunk.out;
        err += chunk.err;
        if (state.exited && state.out_eof && state.err_eof) break;
        std::this_thread::sleep_for(std::chrono::milliseconds(5));
    } while (std::chrono::steady_clock::now() < limit);
    if (!iec::Release(handle)) return 6;
    server.stopAndJoin();
    close(ingress[1]);
    if (out != "controlled input\n" || err != "fixture stderr\n" || state.exit_code != 23) {
        fprintf(stderr, "exit=%d output=%s error=%s\n", state.exit_code, out.c_str(), err.c_str());
        return 7;
    }
    puts("IEC session: inherited-only connection, native launch, stdin, two streams, EOF, and exit code passed");
}
