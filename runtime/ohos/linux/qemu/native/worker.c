/* SPDX-License-Identifier: MIT */
#include <stdbool.h>
#include <AbilityKit/native_child_process.h>

#include <dlfcn.h>
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <unistd.h>

static int fd_for(NativeChildProcess_Args args, const char *name) {
    for (NativeChildProcess_Fd *fd = args.fdList.head; fd != NULL; fd = fd->next) {
        if (strcmp(fd->fdName, name) == 0) return fd->fd;
    }
    return -1;
}

static void *watch_parent(void *argument) {
    int fd = *(int *)argument;
    char byte;
    while (recv(fd, &byte, 1, 0) < 0 && errno == EINTR) {}
    // The parent never writes to this socket. A closed peer means the VM's
    // owner disappeared, including when the app process crashes.
    _exit(125);
}

static void finish(int fd, char code) {
    if (fd >= 0) (void)send(fd, &code, 1, MSG_NOSIGNAL);
}

typedef int (*QemuEntry)(int, char **);

__attribute__((visibility("default")))
void RunQemuWorker(NativeChildProcess_Args args) {
    int status = fd_for(args, "status"), data = fd_for(args, "data");
    if (data < 3 || status < 3 || data == status || args.entryParams == NULL) {
        finish(status, 'E');
        return;
    }
    pthread_t watcher;
    if (pthread_create(&watcher, NULL, watch_parent, &status) != 0) {
        finish(status, 'E');
        return;
    }
    pthread_detach(watcher);

    char *cursor = strdup(args.entryParams);
    if (cursor == NULL) _exit(125);
    const char *mode = strsep(&cursor, "\n");
    const int is_image = strcmp(mode, "image") == 0;
    const int jit = strcmp(mode, "jit") == 0;
    if (!is_image && !jit && strcmp(mode, "tci") != 0) {
        finish(status, 'E');
        _exit(125);
    }
    if (jit) {
        // Check the OS-granted executable-memory capability inside the
        // expendable process before QEMU can acquire any writable disk.
        const size_t size = (size_t)sysconf(_SC_PAGESIZE);
        void *page = mmap(NULL, size, PROT_READ | PROT_WRITE | PROT_EXEC,
                          MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
        if (page == MAP_FAILED) {
            finish(status, 'J');
            _exit(125);
        }
        munmap(page, size);
    }
    const char *library = is_image ? "libqemu-img.so" :
        jit ? "libqemu-system-aarch64.so" : "libqemu-system-aarch64-tci.so";
    void *handle = dlopen(library, RTLD_NOW | RTLD_LOCAL);
    QemuEntry entry = handle == NULL ? NULL : (QemuEntry)dlsym(handle, is_image ? "qemu_img_entry" : "qemu_system_entry");
    if (entry == NULL) {
        finish(status, 'L');
        _exit(125);
    }

    char transport[80];
    snprintf(transport, sizeof(transport), "socket,id=dsh,fd=%d", data);
    char *argv[128] = {is_image ? "qemu-img" : "qemu-system-aarch64"};
    size_t argc = 1;
    char *argument;
    while ((argument = strsep(&cursor, "\n")) != NULL) {
        if (argc == sizeof(argv) / sizeof(argv[0]) - 1) {
            finish(status, 'E');
            _exit(125);
        }
        argv[argc++] = strcmp(argument, "@dsh-guest-socket@") == 0 ? transport : argument;
    }
    if (is_image && dup2(data, STDOUT_FILENO) < 0) {
        finish(status, 'E');
        _exit(125);
    }
    int code = entry((int)argc, argv);
    if (is_image && fflush(stdout) != 0) code = 1;
    // Only emit success after the QEMU entry point returned from cleanup.
    finish(status, code == 0 ? '0' : 'E');
    _exit(code == 0 ? 0 : 1);
}
