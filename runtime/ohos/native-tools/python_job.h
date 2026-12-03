#ifndef DSH_NATIVE_PYTHON_JOB_H
#define DSH_NATIVE_PYTHON_JOB_H

#include <stdbool.h>
#include <stddef.h>

typedef struct {
    int argc;
    char *const *argv;
    const char *const *module_paths;
    size_t module_path_count;
    const char *python_home;
    const char *private_job_parent;
    const char *relative_cwd;
    int snapshot_fd;
    int https_fd;
    int ready_fd;
    int workspace_fd;
    int scratch_fd;
    bool enforce_confinement;
    bool writable_workspace;
} DshPythonJob;

/* Called once in a disposable process after the owner installs its job stdio
 * and environment. Takes ownership of snapshot_fd. All paths except the
 * workspace-relative cwd are chosen by the trusted launcher. */
int DshRunPythonJob(const DshPythonJob *job);

#endif
