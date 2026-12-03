#ifndef DSH_NATIVE_PYTHON_JOB_POLICY_H
#define DSH_NATIVE_PYTHON_JOB_POLICY_H

#include <stdbool.h>

/* Caller frees the absolute directory containing the trusted entry point. */
char *DshPythonLibraryDirectory(const void *library_symbol);

/* Installs irreversible restrictions in the disposable interpreter process.
 * Sets errno on failure. The caller must exit without running Python code if
 * either kernel policy is unavailable. */
int DshRestrictPythonJob(int workspace, int scratch, const char *python_home, const void *library_symbol, bool writable);

/* Descendants inherit the restrictions and remain in the group established by
 * the trusted supervisor. That supervisor must retire the group before reaping
 * the root. Only anonymous Unix socket pairs are available inside the group. */
int DshRestrictNativeJob(int workspace, int scratch, const char *assets, const void *library_symbol,
    bool writable, bool descendants);

int DshRestrictNativePaths(int workspace, int scratch, int assets, int libraries,
    bool writable, bool descendants);

#endif
