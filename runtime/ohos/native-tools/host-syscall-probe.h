#ifndef DSH_HOST_SYSCALL_PROBE_H
#define DSH_HOST_SYSCALL_PROBE_H

#include <stdbool.h>
#include <stdio.h>

// HarmonyOS can deliver a fatal SIGSYS for a blocked system call. The
// native tools are optional, so only probe from an unfiltered host thread.
static inline bool DshHostCanProbeNativeTools(void)
{
    FILE *status = fopen("/proc/thread-self/status", "r");
    if (!status) return false;

    char line[128];
    unsigned mode = 0;
    bool found = false;
    while (fgets(line, sizeof(line), status)) {
        if (sscanf(line, "Seccomp:%u", &mode) == 1) {
            found = true;
            break;
        }
    }
    fclose(status);
    return found && mode == 0;
}

#endif
