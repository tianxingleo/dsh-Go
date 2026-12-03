#define _GNU_SOURCE
#include <elf.h>
#include <errno.h>
#include <stdlib.h>
#include <sys/auxv.h>
#include <unistd.h>

/* The SDK libc exports getauxval and getenv, but not musl's secure_getenv.
 * Preserve its privilege-aware behavior for the real Fortran runtime. */
__attribute__((visibility("default")))
char *dsh_fortran_secure_getenv(const char *name)
{
    int saved = errno;
    errno = 0;
    unsigned long secure = getauxval(AT_SECURE);
    int unavailable = errno;
    errno = saved;
    if (unavailable || secure || getuid() != geteuid() || getgid() != getegid()) return NULL;
    return getenv(name);
}
