#ifndef DSH_WORKSPACE_SNAPSHOT_H
#define DSH_WORKSPACE_SNAPSHOT_H

typedef struct {
    int parent;
    int root;
    char name[sizeof("workspace-XXXXXX")];
} DshWorkspace;

int DshCreateWorkspace(const char *private_job_parent, DshWorkspace *workspace);
int DshImportWorkspaceAt(int snapshot, int root, const char *cwd);
int DshImportPythonAssets(int snapshot, int root);
/* The trusted supervisor calls this after the job has been reaped. */
int DshExportWorkspace(int channel, int root);
int DshRemoveWorkspace(DshWorkspace *workspace);

/* Read a single snapshot to EOF and enter its private workspace directory.
 * The caller owns snapshot. The launcher removes the job directory after exit. */
int DshImportWorkspace(int snapshot, const char *private_job_parent, const char *cwd);

/* Same import, returning a descriptor for the top of the private workspace,
 * even when cwd is a nested directory. The caller owns it on success. */
int DshImportWorkspaceWithRoot(int snapshot, const char *private_job_parent, const char *cwd, int *workspace);

#endif
