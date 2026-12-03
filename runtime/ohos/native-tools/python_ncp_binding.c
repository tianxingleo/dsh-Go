#define _GNU_SOURCE
#include "host-syscall-probe.h"
#include "python_ncp.h"
#include <stdbool.h>
#include <AbilityKit/native_child_process.h>
#include <node_api.h>
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>

static napi_value Fail(napi_env env, const char *code, int reason)
{
    char message[80];
    snprintf(message, sizeof(message), "原生 Python 子进程操作失败 (%d)", reason);
    napi_throw_error(env, code, message);
    return NULL;
}

static int OpenProcess(pid_t process)
{
    return (int)syscall(SYS_pidfd_open, process, 0);
}

static napi_value Supported(napi_env env, napi_callback_info info)
{
    (void)info;
    int process = DshHostCanProbeNativeTools() ? OpenProcess(getpid()) : -1;
    bool supported = process >= 0 && OH_Ability_IsNativeChildProcessSupported()
        && syscall(SYS_landlock_create_ruleset, NULL, 0, 1) >= 3;
    if (process >= 0) close(process);
    napi_value result;
    return napi_get_boolean(env, supported, &result) == napi_ok ? result : NULL;
}

static bool PutNumber(napi_env env, napi_value object, const char *name, int number)
{
    napi_value value;
    return napi_create_int32(env, number, &value) == napi_ok
        && napi_set_named_property(env, object, name, value) == napi_ok;
}

static napi_value Start(napi_env env, napi_callback_info info)
{
    size_t count = 3;
    napi_value argv[3], result;
    bool network, assets, writable;
    if (napi_get_cb_info(env, info, &count, argv, NULL, NULL) != napi_ok || count != 3
        || napi_get_value_bool(env, argv[0], &network) != napi_ok
        || napi_get_value_bool(env, argv[1], &assets) != napi_ok
        || napi_get_value_bool(env, argv[2], &writable) != napi_ok) return Fail(env, "ERR_OHOS_PYTHON_ARGUMENT", EINVAL);
    if (napi_create_object(env, &result) != napi_ok) return Fail(env, "ERR_OHOS_PYTHON_START", ENOMEM);
    int pairs[CHANNEL_COUNT][2], descriptors[CHANNEL_COUNT], process = -1;
    for (int i = 0; i < CHANNEL_COUNT; i++) pairs[i][0] = pairs[i][1] = descriptors[i] = -1;
    int reason = 0;
    for (int i = 0; i < CHANNEL_COUNT; i++) {
        if ((i == HTTPS && !network) || (i == ASSETS && !assets) || (i == RESULT && !writable)) continue;
        if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pairs[i])) {
            reason = errno;
            goto close_endpoints;
        }
        descriptors[i] = pairs[i][1];
        if (!PutNumber(env, result, DshPythonChannelNames[i], pairs[i][0])) {
            reason = ENOMEM;
            goto close_endpoints;
        }
    }
    int32_t pid;
    reason = DshStartIsolatedPython(descriptors, &pid);
    if (reason) goto close_endpoints;
    process = OpenProcess(pid);
    if (process < 0) reason = errno;
    else if (!PutNumber(env, result, "pidfd", process)) reason = ENOMEM;

close_endpoints:
    for (int i = 0; i < CHANNEL_COUNT; i++) {
        if (pairs[i][1] >= 0) close(pairs[i][1]);
        if (reason && pairs[i][0] >= 0) close(pairs[i][0]);
    }
    // The child reads a start byte before it can inspect any job input. On
    // setup failure the closed control endpoint cancels it without running.
    if (reason) {
        if (process >= 0) close(process);
        return Fail(env, "ERR_OHOS_PYTHON_START", reason);
    }
    return result;
}

static int ProcessArgument(napi_env env, napi_callback_info info)
{
    size_t count = 1;
    napi_value arg;
    int32_t fd = -1;
    if (napi_get_cb_info(env, info, &count, &arg, NULL, NULL) == napi_ok && count == 1) {
        if (napi_get_value_int32(env, arg, &fd) == napi_ok && fd > STDERR_FILENO) return fd;
    }
    return -1;
}

static napi_value Exited(napi_env env, napi_callback_info info)
{
    int process = ProcessArgument(env, info);
    if (process < 0) return Fail(env, "ERR_OHOS_PYTHON_ARGUMENT", EINVAL);
    struct pollfd event = { .fd = process, .events = POLLIN };
    int status;
    do { status = poll(&event, 1, 0); } while (status < 0 && errno == EINTR);
    if (status < 0 || (status && !(event.revents & POLLIN))) {
        return Fail(env, "ERR_OHOS_PYTHON_WAIT", status < 0 ? errno : EIO);
    }
    napi_value result;
    return napi_get_boolean(env, status == 1, &result) == napi_ok ? result : NULL;
}

static napi_value ForceKill(napi_env env, napi_callback_info info)
{
    int process = ProcessArgument(env, info);
    if (process < 0) return Fail(env, "ERR_OHOS_PYTHON_ARGUMENT", EINVAL);
    int reason = 0;
    if (syscall(SYS_pidfd_send_signal, process, SIGKILL, NULL, 0) && errno != ESRCH) reason = errno;
    napi_value result;
    return napi_create_int32(env, reason, &result) == napi_ok ? result : NULL;
}

NAPI_MODULE_INIT()
{
    napi_property_descriptor properties[] = {
        { "supported", NULL, Supported, NULL, NULL, NULL, napi_default, NULL },
        { "startPython", NULL, Start, NULL, NULL, NULL, napi_default, NULL },
        { "exited", NULL, Exited, NULL, NULL, NULL, napi_default, NULL },
        { "forceKill", NULL, ForceKill, NULL, NULL, NULL, napi_default, NULL },
    };
    return napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties) == napi_ok ? exports : NULL;
}
