#include "iec-job.h"
#include "exec/caps.h"
#include "exec/exec_server.h"
#include "exec/exec_session.h"
#include "logger/logger.h"

#include <algorithm>
#include <cerrno>
#include <cstdlib>
#include <fcntl.h>
#include <limits.h>
#include <string>
#include <sys/socket.h>
#include <unistd.h>
#include <vector>

extern "C" int DshRunIecCommand(const char *const catalog[], size_t catalog_size,
    int argc, char *const argv[], int ready_fd)
{
    if (argc < 1 || !catalog_size || getpgrp() != getpid()) return 125;
    std::vector<std::string> launchers(catalog, catalog + catalog_size);
    if (std::find(launchers.begin(), launchers.end(), argv[0]) == launchers.end()) return 125;
    char cwd[PATH_MAX];
    if (!getcwd(cwd, sizeof(cwd))) return 125;
    int endpoints[2];
    if (socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0, endpoints)) return 125;
    // mksh reserves 0–31 for shell redirections. The IEC stand-in must keep
    // this endpoint open when it applies exec's close-on-exec semantics.
    const int client_fd = fcntl(endpoints[1], F_DUPFD, 32);
    close(endpoints[1]);
    if (client_fd < 0) {
        close(endpoints[0]);
        return 125;
    }
    int result = 125;
    bool owns_server_end = false;
    try {
        Logger::GetInstance()->SetFile(false);
        Logger::GetInstance()->SetStderr(false);
        setCaps(0x1000);  // fork only, with the signed launcher catalog
        const std::string client = std::to_string(client_fd);
        if (setenv("DSH_IEC_EXEC_CHANNEL", client.c_str(), 1)) {
            close(endpoints[0]);
            close(client_fd);
            if (ready_fd >= 0) close(ready_fd);
            return 125;
        }
        ExecServer server("");
        server.setPrivateLaunchers(std::move(launchers));
        server.startPrivate(endpoints[0]);
        owns_server_end = true;
        server.startThread();
        ssize_t ready = 1;
        if (ready_fd >= 0) {
            do { ready = write(ready_fd, "R", 1); } while (ready < 0 && errno == EINTR);
            close(ready_fd);
        }
        ready_fd = -1;
        if (ready == 1) {
            iec::ExecOptions options;
            options.cmd = argv[0];
            options.args.assign(argv + 1, argv + argc);
            options.cwd = cwd;
            const int stdio[3] = {STDIN_FILENO, STDOUT_FILENO, STDERR_FILENO};
            iec::ExecState state;
            int handle = iec::StartAttached(options, stdio, &state, nullptr);
            if (handle >= 0 && iec::Wait(handle, 0, &state) && iec::Release(handle)) {
                result = state.signal ? -state.signal : state.exit_code;
            }
        }
        server.stopAndJoin();
    } catch (...) {
        // The supervisor still owns termination and cleanup after setup fails.
    }
    if (!owns_server_end) close(endpoints[0]);
    close(client_fd);
    if (ready_fd >= 0) close(ready_fd);
    return result;
}
