// Only a synthetic fixture is passed to the isolated process.
#define _GNU_SOURCE
#include <stdbool.h>
#include <AbilityKit/native_child_process.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

struct observation {
    uint32_t uid;
    int path_error;
    int read_byte;
    int write_error;
    int network_socket_error;
    int channel_byte;
};

static const unsigned char kChallenge = 0xa7;

__attribute__((visibility("default")))
void DshNativeProbeChild(NativeChildProcess_Args args)
{
    struct observation result = { .uid = getuid(), .read_byte = -1, .channel_byte = -1 };
    int reply = -1;
    for (NativeChildProcess_Fd *fd = args.fdList.head; fd; fd = fd->next) {
        if (!strcmp(fd->fdName, "reply")) {
            reply = fd->fd;
        } else if (!strcmp(fd->fdName, "fixture")) {
            unsigned char byte;
            if (read(fd->fd, &byte, 1) == 1) result.read_byte = byte;
            result.write_error = write(fd->fd, "x", 1) == -1 ? errno : 0;
        }
    }
    int opened = open(args.entryParams, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    result.path_error = opened == -1 ? errno : 0;
    if (opened != -1) close(opened);
    int network = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    result.network_socket_error = network == -1 ? errno : 0;
    if (network != -1) close(network);
    if (reply != -1) {
        unsigned char challenge;
        if (recv(reply, &challenge, sizeof(challenge), 0) == (ssize_t)sizeof(challenge)) result.channel_byte = challenge;
        (void)send(reply, &result, sizeof(result), MSG_NOSIGNAL);
    }
}

__attribute__((visibility("default")))
int DshNativeProbe(const char *scratch, char *output, size_t capacity)
{
    const char marker = 'D';
    struct observation result = {0};
    int status = -1, observed = -1, unlinked = 0;
    int sockets[2] = {-1, -1};
    int sink = -1, fixture = -1;
    int32_t pid = -1;
    char path[1024];
    int size = snprintf(path, sizeof(path), "%s/dsh-native-probe-XXXXXX", scratch);
    if (size < 0 || (size_t)size >= sizeof(path)) return -1;

    sink = mkostemp(path, O_CLOEXEC);
    if (sink < 0) return -1;
    if (write(sink, &marker, 1) != 1) goto cleanup;
    fixture = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (fixture < 0 || socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sockets) != 0) goto cleanup;
    if (send(sockets[0], &kChallenge, sizeof(kChallenge), MSG_NOSIGNAL) != (ssize_t)sizeof(kChallenge)) goto cleanup;

    char reply_key[] = "reply", fixture_key[] = "fixture";
    NativeChildProcess_Fd reply_fd = {.fdName = reply_key, .fd = sockets[1], .next = NULL};
    NativeChildProcess_Fd fixture_fd = {.fdName = fixture_key, .fd = fixture, .next = &reply_fd};
    NativeChildProcess_Args args = {.entryParams = path, .fdList = {.head = &fixture_fd}};
    Ability_ChildProcessConfigs *configs = OH_Ability_CreateChildProcessConfigs();
    if (!configs) goto cleanup;
    status = OH_Ability_ChildProcessConfigs_SetIsolationMode(configs, NCP_ISOLATION_MODE_ISOLATED);
    if (status == NCP_NO_ERROR) status = OH_Ability_ChildProcessConfigs_SetIsolationUid(configs, true);
    if (status == NCP_NO_ERROR) {
        status = OH_Ability_StartNativeChildProcessWithConfigs("libdsh_native_probe.so:DshNativeProbeChild",
                                                              args, configs, &pid);
    }
    (void)OH_Ability_DestroyChildProcessConfigs(configs);
    close(sockets[1]);
    sockets[1] = -1;
    if (status == NCP_NO_ERROR) {
        struct pollfd waiting = {.fd = sockets[0], .events = POLLIN};
        // A POLLHUP without the complete small observation is a failed probe.
        if (poll(&waiting, 1, 3000) > 0 && (waiting.revents & POLLIN)) {
            observed = recv(sockets[0], &result, sizeof(result), 0) == (ssize_t)sizeof(result);
        }
        if (observed != 1 && pid > 0) (void)OH_Ability_KillChildProcess(pid);
    }
cleanup:
    if (fixture != -1) close(fixture);
    if (sockets[0] != -1) close(sockets[0]);
    if (sockets[1] != -1) close(sockets[1]);
    close(sink);
    unlinked = unlink(path);
    return snprintf(output, capacity,
        "{\"startStatus\":%d,\"observationReceived\":%s,\"parentUid\":%u,\"childUid\":%u,"
        "\"pathOpenErrno\":%d,\"fdReadMatches\":%s,\"fdWriteErrno\":%d,\"networkSocketErrno\":%d,"
        "\"channelReadMatches\":%s,\"fixtureRemoved\":%s}",
        status, observed == 1 ? "true" : "false", (unsigned)getuid(), result.uid,
        result.path_error, result.read_byte == marker ? "true" : "false",
        result.write_error, result.network_socket_error, result.channel_byte == kChallenge ? "true" : "false",
        unlinked == 0 ? "true" : "false");
}
