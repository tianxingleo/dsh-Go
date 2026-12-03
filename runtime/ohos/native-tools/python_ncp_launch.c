#include "python_ncp.h"
#include <stdbool.h>
#include <AbilityKit/native_child_process.h>
#include <stdio.h>
#include <unistd.h>

int DshStartIsolatedPython(const int descriptors[CHANNEL_COUNT], int32_t *pid)
{
    static const char entry[] = "libdsh_python_job.so:DshIsolatedPythonMain";
    *pid = -1;
    NativeChildProcess_Fd list[CHANNEL_COUNT];
    NativeChildProcess_Fd *head = NULL;
    for (int i = 0; i < CHANNEL_COUNT; i++) {
        if (i >= HTTPS && descriptors[i] == -1) continue;
        if (descriptors[i] <= STDERR_FILENO) return NCP_ERR_INVALID_PARAM;
        for (int j = 0; j < i; j++) {
            if (descriptors[j] == descriptors[i]) return NCP_ERR_INVALID_PARAM;
        }
        list[i] = (NativeChildProcess_Fd){ .fdName = (char *)DshPythonChannelNames[i], .fd = descriptors[i], .next = head };
        head = &list[i];
    }
    Ability_ChildProcessConfigs *options = OH_Ability_CreateChildProcessConfigs();
    if (!options) return NCP_ERR_INTERNAL;
    char host_uid[32];
    snprintf(host_uid, sizeof(host_uid), "%lu", (unsigned long)getuid());
    NativeChildProcess_Args args = { .entryParams = host_uid, .fdList = { .head = head } };
    int status = OH_Ability_ChildProcessConfigs_SetIsolationMode(options, NCP_ISOLATION_MODE_ISOLATED);
    if (status == NCP_NO_ERROR) status = OH_Ability_ChildProcessConfigs_SetIsolationUid(options, true);
    if (status == NCP_NO_ERROR) status = OH_Ability_StartNativeChildProcessWithConfigs(entry, args, options, pid);
    (void)OH_Ability_DestroyChildProcessConfigs(options);
    if (status == NCP_NO_ERROR && *pid <= 0) status = NCP_ERR_INTERNAL;
    if (status != NCP_NO_ERROR) *pid = -1;
    return status;
}
