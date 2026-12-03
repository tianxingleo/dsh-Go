#define _GNU_SOURCE
#include <errno.h>
#include <pthread.h>
#include <sched.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

/* The pinned OpenBLAS uses this Linux pthread API, which the OHOS SDK lacks.
 * Support its calling thread without depending on private pthread layouts. */
__attribute__((visibility("default")))
int pthread_getaffinity_np(pthread_t thread, size_t size, cpu_set_t *mask)
{
    if (!pthread_equal(thread, pthread_self())) {
        return ENOTSUP;
    }
    const long written = syscall(SYS_sched_getaffinity, 0, size, mask);
    if (written < 0) {
        return errno;
    }
    memset((char *)mask + written, 0, size - (size_t)written);
    return 0;
}

__attribute__((visibility("default")))
int pthread_setaffinity_np(pthread_t thread, size_t size, const cpu_set_t *mask)
{
    if (!pthread_equal(thread, pthread_self())) {
        return ENOTSUP;
    }
    return syscall(SYS_sched_setaffinity, 0, size, mask) < 0 ? errno : 0;
}
