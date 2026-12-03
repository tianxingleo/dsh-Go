#ifndef DSH_NATIVE_PYTHON_NCP_H
#define DSH_NATIVE_PYTHON_NCP_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* The parent retains ownership of all its descriptors. config and workspace
 * are readable streams, input/output/error are the child's stdio endpoints.
 * https is an optional duplex job channel (-1 when no origin was approved).
 * assets optionally delivers signed Python assets for an isolated mount.
 * result optionally returns the private workspace of a successful write job.
 * control is reserved for the trusted supervisor. Send 'S' to activate and
 * 'K' or EOF to cancel. Frames are little-endian (int32 event, int32 value):
 * 1/0 ready, 2/exit code or negative signal, 3/errno startup failure.
 * config is a sequence of UTF-8, NUL-terminated fields: dsh-python-job-2,
 * Python home, isolated scratch parent, workspace-relative cwd, mode
 * (read-only or workspace-write), then three
 * vectors (decimal count followed by entries) for import paths, argv and env. */
enum { CONFIG, WORKSPACE, INPUT, OUTPUT, ERROR, CONTROL, HTTPS, ASSETS, RESULT, CHANNEL_COUNT };
static const char *const DshPythonChannelNames[CHANNEL_COUNT] = {
    "config", "workspace", "stdin", "stdout", "stderr", "control", "https", "assets", "result",
};

int DshStartIsolatedPython(const int descriptors[CHANNEL_COUNT], int32_t *pid);

#ifdef __cplusplus
}
#endif

#endif
