#define _GNU_SOURCE
#include "host-syscall-probe.h"
#include <stdbool.h>
#include <AbilityKit/native_child_process.h>
#include <node_api.h>

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>

static napi_value failed(napi_env env, const char *code, int reason)
{
    char detail[120];
    snprintf(detail, sizeof(detail), "Native tool process operation failed (%d)", reason);
    napi_throw_error(env, code, detail);
    return NULL;
}

static int pid_handle(pid_t pid)
{
    return (int)syscall(SYS_pidfd_open, pid, 0);
}

static napi_value supported(napi_env env, napi_callback_info info)
{
    (void)info;
    int fd = DshHostCanProbeNativeTools() ? pid_handle(getpid()) : -1;
    bool ready = fd >= 0 && OH_Ability_IsNativeChildProcessSupported() &&
        syscall(SYS_landlock_create_ruleset, NULL, 0, 1) >= 3;
    if (fd >= 0) close(fd);
    napi_value result;
    napi_get_boolean(env, ready, &result);
    return result;
}

static napi_value start(napi_env env, napi_callback_info info)
{
    size_t argc = 4;
    napi_value argv[4], result, item;
    char parameters[65536];
    size_t length;
    int32_t scope, cwd, python, pid;
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc != 4 ||
        napi_get_value_string_utf8(env, argv[0], NULL, 0, &length) != napi_ok || length >= sizeof(parameters) ||
        napi_get_value_string_utf8(env, argv[0], parameters, sizeof(parameters), &length) != napi_ok ||
        napi_get_value_int32(env, argv[1], &scope) != napi_ok ||
        napi_get_value_int32(env, argv[2], &cwd) != napi_ok ||
        napi_get_value_int32(env, argv[3], &python) != napi_ok || scope < 0 || cwd < 0 || python < -1) {
        return failed(env, "ERR_OHOS_IEC_ARGUMENT", EINVAL);
    }
    // The descriptors are sent via AbilityKit, not by numeric inheritance.
    char *names[] = {"stdin", "stdout", "stderr", "control", "scope", "cwd", "python"};
    NativeChildProcess_Fd fds[7];
    const int number = python < 0 ? 6 : 7;
    int pairs[4][2] = {{-1,-1}, {-1,-1}, {-1,-1}, {-1,-1}};
    int error = 0, pidfd = -1;
    for (int index = 0; index < 4; ++index) {
        if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pairs[index]) < 0) {
            error = errno;
            goto cleanup;
        }
    }
    for (int index = 0; index < number; ++index) {
        fds[index] = (NativeChildProcess_Fd){
            .fdName = names[index],
            .fd = index < 4 ? pairs[index][1] : (index == 4 ? scope : (index == 5 ? cwd : python)),
            .next = index + 1 < number ? &fds[index + 1] : NULL,
        };
    }
    Ability_ChildProcessConfigs *config = OH_Ability_CreateChildProcessConfigs();
    if (!config) { error = ENOMEM; goto cleanup; }
    error = OH_Ability_ChildProcessConfigs_SetIsolationMode(config, NCP_ISOLATION_MODE_ISOLATED);
    if (error == NCP_NO_ERROR) error = OH_Ability_ChildProcessConfigs_SetIsolationUid(config, true);
    if (error == NCP_NO_ERROR) error = OH_Ability_ChildProcessConfigs_SetProcessName(config, "dsh_native_tool");
    if (error == NCP_NO_ERROR) {
        NativeChildProcess_Args args = {.entryParams = parameters, .fdList = {.head = &fds[0]}};
        error = OH_Ability_StartNativeChildProcessWithConfigs("libdsh_iec_child.so:DshIecChild", args, config, &pid);
    }
    OH_Ability_DestroyChildProcessConfigs(config);
    if (error != NCP_NO_ERROR) goto cleanup;

    // Transfer the kernel process identity rather than ever signaling a PID
    // which could be reused. Closing control before admission cancels startup.
    pidfd = pid_handle(pid);
    if (pidfd < 0) { error = errno; goto cleanup; }
    napi_create_object(env, &result);
    napi_create_int32(env, pidfd, &item);
    napi_set_named_property(env, result, "pidfd", item);
    for (int index = 0; index < 4; ++index) {
        napi_create_int32(env, pairs[index][0], &item);
        napi_set_named_property(env, result, names[index], item);
        pairs[index][0] = -1;
    }
cleanup:
    for (int index = 0; index < 4; ++index) {
        for (int side = 0; side < 2; ++side) if (pairs[index][side] >= 0) close(pairs[index][side]);
    }
    if (error) return failed(env, "ERR_OHOS_IEC_START", error);
    return result;
}

struct retirement {
    napi_async_work work;
    napi_deferred deferred;
    int fd;
    int error;
};

static void wait_for_process(napi_env env, void *data)
{
    (void)env;
    struct retirement *wait = data;
    struct pollfd process = {.fd = wait->fd, .events = POLLIN};
    int status;
    do { status = poll(&process, 1, -1); } while (status < 0 && errno == EINTR);
    wait->error = status < 0 ? errno : ((process.revents & POLLIN) ? 0 : EIO);
    if (close(wait->fd) < 0 && !wait->error) wait->error = errno;
}

static void finish_wait(napi_env env, napi_status status, void *data)
{
    struct retirement *wait = data;
    napi_value value;
    napi_create_int32(env, status == napi_ok ? wait->error : ECANCELED, &value);
    napi_resolve_deferred(env, wait->deferred, value);
    napi_delete_async_work(env, wait->work);
    free(wait);
}

static napi_value wait_for_exit(napi_env env, napi_callback_info info)
{
    size_t argc = 1;
    napi_value argv, promise, name;
    int32_t fd;
    if (napi_get_cb_info(env, info, &argc, &argv, NULL, NULL) != napi_ok || argc != 1 ||
        napi_get_value_int32(env, argv, &fd) != napi_ok || fd < 0) {
        return failed(env, "ERR_OHOS_IEC_ARGUMENT", EINVAL);
    }
    struct retirement *wait = calloc(1, sizeof(*wait));
    if (!wait) return failed(env, "ERR_OHOS_IEC_WAIT", ENOMEM);
    wait->fd = fcntl(fd, F_DUPFD_CLOEXEC, 0);
    if (wait->fd < 0) {
        int reason = errno;
        free(wait);
        return failed(env, "ERR_OHOS_IEC_WAIT", reason);
    }
    napi_create_promise(env, &wait->deferred, &promise);
    napi_create_string_utf8(env, "DSH native tool exit", NAPI_AUTO_LENGTH, &name);
    if (napi_create_async_work(env, NULL, name, wait_for_process, finish_wait, wait, &wait->work) != napi_ok ||
        napi_queue_async_work(env, wait->work) != napi_ok) {
        if (wait->work) napi_delete_async_work(env, wait->work);
        close(wait->fd);
        free(wait);
        return failed(env, "ERR_OHOS_IEC_WAIT", EIO);
    }
    return promise;
}

static napi_value force_kill(napi_env env, napi_callback_info info)
{
    size_t argc = 1;
    napi_value argv, result;
    int32_t fd;
    if (napi_get_cb_info(env, info, &argc, &argv, NULL, NULL) != napi_ok || argc != 1 ||
        napi_get_value_int32(env, argv, &fd) != napi_ok || fd < 0) {
        return failed(env, "ERR_OHOS_IEC_ARGUMENT", EINVAL);
    }
    int error = 0;
    if (syscall(SYS_pidfd_send_signal, fd, SIGKILL, NULL, 0) < 0 && errno != ESRCH) error = errno;
    napi_create_int32(env, error, &result);
    return result;
}

NAPI_MODULE_INIT()
{
    napi_property_descriptor methods[] = {
        {"supported", NULL, supported, NULL, NULL, NULL, napi_default, NULL},
        {"start", NULL, start, NULL, NULL, NULL, napi_default, NULL},
        {"waitForExit", NULL, wait_for_exit, NULL, NULL, NULL, napi_default, NULL},
        {"forceKill", NULL, force_kill, NULL, NULL, NULL, napi_default, NULL},
    };
    napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
    return exports;
}
