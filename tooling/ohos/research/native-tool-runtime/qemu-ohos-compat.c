/* Build-time-only support for running OHOS code on the Alpine QEMU root. */
#include <stddef.h>
#include <stdlib.h>
#include <sys/select.h>

int backtrace(void **buffers, int size)
{
    (void)buffers;
    (void)size;
    return 0;
}

char **backtrace_symbols(void *const *buffers, int size)
{
    (void)buffers;
    (void)size;
    return NULL;
}

void backtrace_symbols_fd(void *const *buffers, int size, int fd)
{
    (void)buffers;
    (void)size;
    (void)fd;
}

void __fd_chk(int fd)
{
    if (fd < 0 || fd >= FD_SETSIZE) abort();
}
