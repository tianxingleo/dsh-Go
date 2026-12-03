#include "exec/caps.h"
#include "exec/exec_server.h"
#include "exec/exec_session.h"
#include "iec-job.h"
#include "logger/logger.h"
#include <fcntl.h>
#include <sys/socket.h>
#include <unistd.h>
#include <chrono>
#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <thread>

extern "C" {
#include "python_job_policy.h"
}

int main(int argc, char** argv) {
    if ((argc != 4 && argc != 5) || getpid() != getpgrp()) return 125;
    Logger::GetInstance()->SetFile(false);
    Logger::GetInstance()->SetStderr(false);
    setCaps(0x11000);
    int workspace = open(argv[2], O_PATH | O_DIRECTORY | O_CLOEXEC);
    int scratch = open(argv[3], O_PATH | O_DIRECTORY | O_CLOEXEC);
    if (workspace < 0 || scratch < 0 || DshRestrictNativeJob(workspace, scratch, argv[1],
            reinterpret_cast<const void*>(&DshRestrictNativeJob), false, true)) return 3;
    close(workspace);
    close(scratch);
    if (socket(AF_UNIX, SOCK_STREAM, 0) >= 0 || errno != EPERM) return 8;
    const std::string launcher = std::string(argv[1]) + "/fixture";
    if (argc == 5) {
        const char* catalog[] = {launcher.c_str()};
        char* args[] = {const_cast<char*>(catalog[0])};
        int ready[2];
        if (chdir(argv[2]) || pipe2(ready, O_CLOEXEC)) return 16;
        int status = DshRunIecCommand(catalog, 1, 1, args, ready[1]);
        char marker;
        if (read(ready[0], &marker, 1) != 1 || marker != 'R') return 17;
        close(ready[0]);
        return status;
    }
    int ingress[2];
    if (socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0, ingress)) return 1;
    if (setenv("DSH_IEC_EXEC_CHANNEL", std::to_string(ingress[1]).c_str(), 1)) return 2;
    ExecServer server("");
    server.startPrivate(ingress[0]);
    server.setPrivateLaunchers({launcher});
    server.startThread();
    iec::ExecOptions options;
    options.cwd = argv[2];
    options.stdin_data = "controlled input\n";
    options.timeout_ms = 3000;
    iec::ExecState state;
    std::string error, out, err;
    options.cmd = std::string(argv[2]) + "/unlisted";
    if (iec::Start(options, &state, &error) >= 0) return 9;
    options.cmd = launcher;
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
    if (out != "controlled input\n" || err != "fixture stderr\n" || state.exit_code != 23) {
        fprintf(stderr, "exit=%d output=%s error=%s\n", state.exit_code, out.c_str(), err.c_str());
        return 7;
    }
    int in[2], output[2], errors[2];
    if (pipe2(in, O_CLOEXEC) || pipe2(output, O_CLOEXEC) || pipe2(errors, O_CLOEXEC)) return 10;
    const int fd[3] = {in[0], output[1], errors[1]};
    options.stdin_data.clear();
    options.timeout_ms = 0;
    handle = iec::StartAttached(options, fd, &state, &error);
    close(in[0]);
    close(output[1]);
    close(errors[1]);
    if (handle < 0) return 11;
    const char attached_input[] = "inherited input\n";
    if (write(in[1], attached_input, sizeof(attached_input) - 1) != sizeof(attached_input) - 1) return 12;
    close(in[1]);
    if (!iec::Wait(handle, 3000, &state) || !state.exited || state.exit_code != 23 || !iec::Release(handle)) return 13;
    server.stopAndJoin();
    close(ingress[1]);
    char buf[64];
    ssize_t size = read(output[0], buf, sizeof(buf));
    if (size < 0 || std::string(buf, size) != attached_input || read(output[0], buf, 1) != 0) return 14;
    size = read(errors[0], buf, sizeof(buf));
    if (size < 0 || std::string(buf, size) != "fixture stderr\n" || read(errors[0], buf, 1) != 0) return 15;
    close(output[0]);
    close(errors[0]);
    puts("IEC session: confined catalog, private channel, native launch, attached and buffered stdio, EOF, and exit code passed");
}
