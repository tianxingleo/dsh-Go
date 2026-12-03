#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include "python_job_policy.h"
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/sched.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdint.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>

// Landlock filesystem ABI 3 covers rename/refer and truncation. The OHOS
// public SDK exposes the syscalls but does not ship every Linux UAPI header.
enum {
    EXECUTE = 1, READ_FILE = 1 << 2, READ_DIR = 1 << 3,
    MAKE_CHAR = 1 << 6, MAKE_SOCKET = 1 << 9, MAKE_FIFO = 1 << 10,
    MAKE_BLOCK = 1 << 11, FILESYSTEM_ABI3 = (1 << 15) - 1,
};
struct ruleset_attr { uint64_t handled_access_fs; };
struct path_beneath_attr { uint64_t allowed_access; int32_t parent_fd; } __attribute__((packed));

static int AddPath(int ruleset, int fd, uint64_t permitted)
{
    struct path_beneath_attr rule = { .allowed_access = permitted, .parent_fd = fd };
    return syscall(SYS_landlock_add_rule, ruleset, 1, &rule, 0);
}

static int RestrictFiles(int workspace, int scratch, int python, int libraries, bool writable)
{
    const uint64_t read = READ_FILE | READ_DIR;
    const uint64_t write = FILESYSTEM_ABI3 & ~(EXECUTE | MAKE_CHAR | MAKE_SOCKET | MAKE_FIFO | MAKE_BLOCK);
    struct ruleset_attr attributes = { .handled_access_fs = FILESYSTEM_ABI3 };
    int ruleset = (int)syscall(SYS_landlock_create_ruleset, &attributes, sizeof(attributes), 0);
    if (ruleset < 0) return -1;
    int failed = AddPath(ruleset, workspace, writable ? write : read)
        || (scratch >= 0 && AddPath(ruleset, scratch, write))
        || (python >= 0 && AddPath(ruleset, python, read)) || AddPath(ruleset, libraries, read)
        || syscall(SYS_landlock_restrict_self, ruleset, 0);
    int reason = errno;
    close(ruleset);
    if (failed) errno = reason;
    return failed ? -1 : 0;
}

#define REJECT_SYSCALL(name, reason) \
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_##name, 0, 1), \
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | reason)

#if defined(__aarch64__)
#define JOB_AUDIT_ARCH AUDIT_ARCH_AARCH64
#elif defined(__x86_64__) && !defined(__ILP32__)
#define JOB_AUDIT_ARCH AUDIT_ARCH_X86_64
#else
#error Unsupported Python job architecture
#endif

static int RestrictProcess(bool descendants)
{
    const uint32_t forbidden_clone = CLONE_PARENT | CLONE_PTRACE | CLONE_UNTRACED
        | CLONE_NEWNS | CLONE_NEWCGROUP | CLONE_NEWUTS | CLONE_NEWIPC
        | CLONE_NEWUSER | CLONE_NEWPID | CLONE_NEWNET;
    struct sock_filter instructions[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, JOB_AUDIT_ARCH, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
#if defined(__x86_64__)
        BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, 0x40000000, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_fork, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, descendants ? SECCOMP_RET_ALLOW : SECCOMP_RET_ERRNO | EPERM),
#endif
        // libc can retry thread creation via clone when clone3 is unavailable.
        REJECT_SYSCALL(clone3, ENOSYS),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_clone, 0, 7),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
        BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, forbidden_clone, 3, 0),
        BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, CLONE_THREAD, 3, 0),
        BPF_STMT(BPF_ALU | BPF_AND | BPF_K, 0xff),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, descendants ? SIGCHLD : UINT32_MAX, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
#ifdef SYS_vfork
        REJECT_SYSCALL(vfork, EPERM),
#endif
        REJECT_SYSCALL(execve, EPERM),
        REJECT_SYSCALL(execveat, EPERM),
        REJECT_SYSCALL(socket, EPERM),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_socketpair, 0, 4),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, descendants ? AF_UNIX : UINT32_MAX, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
        REJECT_SYSCALL(connect, EPERM),
        REJECT_SYSCALL(setsid, EPERM),
        REJECT_SYSCALL(setpgid, EPERM),
        REJECT_SYSCALL(setuid, EPERM),
        REJECT_SYSCALL(setreuid, EPERM),
        REJECT_SYSCALL(setresuid, EPERM),
        REJECT_SYSCALL(setfsuid, EPERM),
        REJECT_SYSCALL(setgid, EPERM),
        REJECT_SYSCALL(setregid, EPERM),
        REJECT_SYSCALL(setresgid, EPERM),
        REJECT_SYSCALL(setfsgid, EPERM),
        REJECT_SYSCALL(setgroups, EPERM),
        REJECT_SYSCALL(capset, EPERM),
        REJECT_SYSCALL(io_uring_setup, EPERM),
        REJECT_SYSCALL(ptrace, EPERM),
        REJECT_SYSCALL(process_vm_readv, EPERM),
        REJECT_SYSCALL(process_vm_writev, EPERM),
        REJECT_SYSCALL(pidfd_getfd, EPERM),
        REJECT_SYSCALL(pidfd_send_signal, EPERM),
        REJECT_SYSCALL(shmget, EPERM),
        REJECT_SYSCALL(shmat, EPERM),
        REJECT_SYSCALL(shmctl, EPERM),
        REJECT_SYSCALL(semget, EPERM),
        REJECT_SYSCALL(semop, EPERM),
        REJECT_SYSCALL(semtimedop, EPERM),
        REJECT_SYSCALL(semctl, EPERM),
        REJECT_SYSCALL(msgget, EPERM),
        REJECT_SYSCALL(msgsnd, EPERM),
        REJECT_SYSCALL(msgrcv, EPERM),
        REJECT_SYSCALL(msgctl, EPERM),
        REJECT_SYSCALL(keyctl, EPERM),
        REJECT_SYSCALL(add_key, EPERM),
        REJECT_SYSCALL(request_key, EPERM),
        REJECT_SYSCALL(unshare, EPERM),
        REJECT_SYSCALL(setns, EPERM),
        REJECT_SYSCALL(bpf, EPERM),
        REJECT_SYSCALL(perf_event_open, EPERM),
        REJECT_SYSCALL(userfaultfd, EPERM),
        REJECT_SYSCALL(kill, EPERM),
        REJECT_SYSCALL(tkill, EPERM),
        REJECT_SYSCALL(rt_sigqueueinfo, EPERM),
        REJECT_SYSCALL(rt_tgsigqueueinfo, EPERM),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_tgkill, 0, 4),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (uint32_t)getpid(), 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
        REJECT_SYSCALL(prctl, EPERM),
        REJECT_SYSCALL(open_by_handle_at, EPERM),
#ifdef SYS_chmod
        REJECT_SYSCALL(chmod, EPERM),
#endif
        REJECT_SYSCALL(fchmod, EPERM),
        REJECT_SYSCALL(fchmodat, EPERM),
#ifdef SYS_fchmodat2
        REJECT_SYSCALL(fchmodat2, EPERM),
#endif
        REJECT_SYSCALL(setxattr, EPERM),
        REJECT_SYSCALL(lsetxattr, EPERM),
        REJECT_SYSCALL(fsetxattr, EPERM),
        REJECT_SYSCALL(removexattr, EPERM),
        REJECT_SYSCALL(lremovexattr, EPERM),
        REJECT_SYSCALL(fremovexattr, EPERM),
        REJECT_SYSCALL(utimensat, EPERM),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    };
    struct sock_fprog program = {
        .len = sizeof(instructions) / sizeof(instructions[0]),
        .filter = instructions,
    };
    // A positive result is the TID of a thread that prevented synchronization.
    long result = syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_TSYNC, &program);
    if (result > 0) errno = EBUSY;
    return result == 0 ? 0 : -1;
}

char *DshPythonLibraryDirectory(const void *library_symbol)
{
    Dl_info library;
    if (!dladdr(library_symbol, &library) || !library.dli_fname || library.dli_fname[0] != '/') {
        errno = EINVAL;
        return NULL;
    }
    char *library_directory = strdup(library.dli_fname);
    if (library_directory) *strrchr(library_directory, '/') = '\0';
    return library_directory;
}

int DshRestrictNativeJob(int workspace, int scratch, const char *assets, const void *library_symbol,
    bool writable, bool descendants)
{
    char *library_directory = DshPythonLibraryDirectory(library_symbol);
    if (!library_directory) return -1;
    int flags = O_PATH | O_DIRECTORY | O_CLOEXEC;
    int libraries = open(library_directory, flags);
    free(library_directory);
    if (libraries < 0) return -1;
    int python = open(assets, flags | O_NOFOLLOW);
    int failed = python < 0 || DshRestrictNativePaths(workspace, scratch, python, libraries, writable, descendants);
    int reason = errno;
    if (python >= 0) close(python);
    close(libraries);
    if (failed) errno = reason;
    return failed ? -1 : 0;
}

int DshRestrictNativePaths(int workspace, int scratch, int assets, int libraries,
    bool writable, bool descendants)
{
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)
        || RestrictFiles(workspace, scratch, assets, libraries, writable)) return -1;
    return RestrictProcess(descendants);
}

int DshRestrictPythonJob(int workspace, int scratch, const char *python_home, const void *library_symbol, bool writable)
{
    return DshRestrictNativeJob(workspace, scratch, python_home, library_symbol, writable, false);
}
