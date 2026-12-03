#include <stdbool.h>
#include <AbilityKit/native_child_process.h>
#include <node_api.h>

#include <stdint.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <unistd.h>

static void close_pair(int pair[2]) {
    if (pair[0] >= 0) close(pair[0]);
    if (pair[1] >= 0) close(pair[1]);
}

static napi_value start(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value arg, result;
    size_t length;
    if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1 ||
        napi_get_value_string_utf8(env, arg, NULL, 0, &length) != napi_ok || !length || length > 65536) {
        napi_throw_type_error(env, "ERR_OHOS_QEMU_ARGUMENTS", "Expected bounded QEMU worker arguments");
        return NULL;
    }
    char *params = malloc(length + 1);
    if (params == NULL || napi_get_value_string_utf8(env, arg, params, length + 1, NULL) != napi_ok) {
        free(params);
        napi_throw_error(env, "ERR_OHOS_QEMU_ARGUMENTS", "Could not copy QEMU worker arguments");
        return NULL;
    }

    int data[2] = {-1, -1}, result_channel[2] = {-1, -1};
    if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, data) ||
        socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, result_channel)) {
        close_pair(data);
        close_pair(result_channel);
        free(params);
        napi_throw_error(env, "ERR_OHOS_QEMU_SOCKET", "Cannot allocate QEMU transport");
        return NULL;
    }
    char data_name[] = "data", result_name[] = "status";
    NativeChildProcess_Fd result_fd = {result_name, result_channel[1], NULL};
    NativeChildProcess_Fd data_fd = {data_name, data[1], &result_fd};
    NativeChildProcess_Args args = {params, {&data_fd}};
    // The VM process uses the App's network and data sandbox. Only trusted
    // host code builds its argument list. Guest jobs run inside the VM.
    NativeChildProcess_Options options = {NCP_ISOLATION_MODE_NORMAL, 0};
    int32_t pid = -1;
    int code = OH_Ability_StartNativeChildProcess("libdsh_qemu_worker.so:RunQemuWorker", args, options, &pid);
    close(data[1]);
    close(result_channel[1]);
    free(params);
    if (code != NCP_NO_ERROR || pid <= 0) {
        close(data[0]);
        close(result_channel[0]);
        napi_throw_error(env, "ERR_OHOS_QEMU_CHILD_START", "HarmonyOS did not start the QEMU worker");
        return NULL;
    }
    napi_value data_value, status_value, pid_value;
    if (napi_create_object(env, &result) != napi_ok ||
        napi_create_int32(env, data[0], &data_value) != napi_ok ||
        napi_create_int32(env, result_channel[0], &status_value) != napi_ok ||
        napi_create_int32(env, pid, &pid_value) != napi_ok ||
        napi_set_named_property(env, result, "dataFd", data_value) != napi_ok ||
        napi_set_named_property(env, result, "statusFd", status_value) != napi_ok ||
        napi_set_named_property(env, result, "pid", pid_value) != napi_ok) {
        close(data[0]);
        close(result_channel[0]);
        OH_Ability_KillChildProcess(pid);
        return NULL;
    }
    return result;
}

static napi_value stop(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value arg, result;
    int32_t pid;
    if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1 ||
        napi_get_value_int32(env, arg, &pid) != napi_ok || pid <= 0) {
        napi_throw_type_error(env, "ERR_OHOS_QEMU_CHILD_PID", "Invalid QEMU worker identity");
        return NULL;
    }
    if (napi_create_int32(env, OH_Ability_KillChildProcess(pid), &result) != napi_ok) return NULL;
    return result;
}

NAPI_MODULE_INIT() {
    napi_property_descriptor methods[] = {
        {"start", NULL, start, NULL, NULL, NULL, napi_default, NULL},
        {"stop", NULL, stop, NULL, NULL, NULL, napi_default, NULL},
    };
    if (napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods) != napi_ok) return NULL;
    return exports;
}
