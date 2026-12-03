#ifndef DSH_IEC_JOB_H
#define DSH_IEC_JOB_H

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Runs in a disposable group already confined by the trusted supervisor.
 * Catalog entries are absolute paths to immutable, signed launchers. argv[0]
 * selects a catalog entry, stdio is borrowed from the job, and ready_fd is
 * closed before the first command is admitted. The supervisor reaps the group.
 * Returns a command exit code, a negative signal, or 125 on setup failure. */
int DshRunIecCommand(const char *const catalog[], size_t catalog_size, int argc, char *const argv[], int ready_fd);

#ifdef __cplusplus
}
#endif

#endif
