#define _GNU_SOURCE
#include <stdbool.h>
#include <AbilityKit/native_child_process.h>

#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/sched.h>
#include <linux/seccomp.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

// Linux UAPI ABI 3. Some OHOS sysroots omit the userspace header.
enum { EXECUTE = 1, READ_DIR = 8, READ_FILE = 4, IO_SCOPE_V3 = (1 << 15) - 1 };
struct ruleset { uint64_t handled_access_fs; };
struct path_rule { uint64_t allowed_access; int32_t parent_fd; } __attribute__((packed));

enum { READY = 1, COMPLETED = 2, SETUP_FAILED = 3 };
static void frame(int control, int32_t event, int32_t status)
{
    int32_t bytes[2] = {event, status};
    size_t sent = 0;
    while (sent < sizeof(bytes)) {
        ssize_t count = send(control, (const char *)bytes + sent, sizeof(bytes) - sent, MSG_NOSIGNAL);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) break;
        sent += (size_t)count;
    }
}

static int restrict_files(int scope, int runtime, int python, int writable)
{
    const uint64_t read = READ_DIR | READ_FILE;
    struct ruleset rules = {.handled_access_fs = IO_SCOPE_V3};
    int fd = (int)syscall(SYS_landlock_create_ruleset, &rules, sizeof(rules), 0);
    if (fd < 0) return -1;
    struct path_rule workspace = {.allowed_access = writable ? IO_SCOPE_V3 & ~EXECUTE : read, .parent_fd = scope};
    struct path_rule tools = {.allowed_access = read, .parent_fd = runtime};
    struct path_rule data = {.allowed_access = read, .parent_fd = python};
    int result = 0;
    if (syscall(SYS_landlock_add_rule, fd, 1, &workspace, 0) != 0 ||
        syscall(SYS_landlock_add_rule, fd, 1, &tools, 0) != 0 ||
        (python >= 0 && syscall(SYS_landlock_add_rule, fd, 1, &data, 0) != 0) ||
        prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 ||
        syscall(SYS_landlock_restrict_self, fd, 0) != 0) result = -1;
    int reason = errno;
    close(fd);
    errno = reason;
    return result;
}

// Once a command starts, only threads are allowed. The AbilityKit worker can
// retire the complete job by collecting this process and its threads.
#define DENY_SYSCALL(name) \
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_##name, 0, 1), \
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)

#if defined(__aarch64__)
#define DSH_AUDIT_ARCH AUDIT_ARCH_AARCH64
#elif defined(DSH_IEC_HOST_TEST) && defined(__x86_64__)
#define DSH_AUDIT_ARCH AUDIT_ARCH_X86_64
#else
#error unsupported IEC worker architecture
#endif

static int restrict_process(void)
{
    struct sock_filter instructions[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, DSH_AUDIT_ARCH, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        // libc probes clone3 before falling back to clone for pthread creation.
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_clone3, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_clone, 0, 3),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
        BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, CLONE_THREAD, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
        DENY_SYSCALL(execve),
        DENY_SYSCALL(execveat),
        DENY_SYSCALL(socket),
        DENY_SYSCALL(socketpair),
        DENY_SYSCALL(io_uring_setup),
        DENY_SYSCALL(ptrace),
        DENY_SYSCALL(process_vm_readv),
        DENY_SYSCALL(process_vm_writev),
        DENY_SYSCALL(unshare),
        DENY_SYSCALL(setns),
        DENY_SYSCALL(bpf),
        DENY_SYSCALL(perf_event_open),
        DENY_SYSCALL(userfaultfd),
        DENY_SYSCALL(kill),
        DENY_SYSCALL(pidfd_send_signal),
        DENY_SYSCALL(prctl),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    };
    struct sock_fprog program = {
        .len = sizeof(instructions) / sizeof(instructions[0]),
        .filter = instructions,
    };
    return prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program);
}

static int hex_digit(char value)
{
    if (value >= '0' && value <= '9') return value - '0';
    if (value >= 'a' && value <= 'f') return value - 'a' + 10;
    return -1;
}

static int decode(char *field)
{
    size_t size = strlen(field);
    if (size % 2) return -1;
    for (size_t i = 0; i < size; i += 2) {
        int high = hex_digit(field[i]), low = hex_digit(field[i + 1]);
        if (high < 0 || low < 0 || (high == 0 && low == 0)) return -1;
        field[i / 2] = (char)((high << 4) | low);
    }
    field[size / 2] = '\0';
    return 0;
}

static int close_inherited(int control, int scope, int runtime, int python)
{
    DIR *dir = opendir("/proc/self/fd");
    if (!dir) return -1;
    int directory = dirfd(dir);
    struct dirent *entry;
    while ((entry = readdir(dir)) != NULL) {
        char *end;
        long fd = strtol(entry->d_name, &end, 10);
        if (fd > 2 && !*end && fd != directory && fd != control &&
            fd != scope && fd != runtime && fd != python) close((int)fd);
    }
    return closedir(dir);
}

static int python_environment(int python, const char *library_directory)
{
    char link[64], path[PATH_MAX], ca[PATH_MAX], search[3 * PATH_MAX];
    snprintf(link, sizeof(link), "/proc/self/fd/%d", python);
    ssize_t size = readlink(link, path, sizeof(path) - 1);
    if (size < 0) return -1;
    path[size] = '\0';
    if (snprintf(ca, sizeof(ca), "%s/cacert.pem", path) >= (int)sizeof(ca) ||
        snprintf(search, sizeof(search), "%s/python312.zip:%s/site-packages:%s", path, path, library_directory) >= (int)sizeof(search)) {
        errno = ENAMETOOLONG;
        return -1;
    }
    if (setenv("PYTHONHOME", path, 1) != 0 || setenv("PYTHONPATH", search, 1) != 0 ||
        setenv("PYTHONNOUSERSITE", "1", 1) != 0 || setenv("PYTHONDONTWRITEBYTECODE", "1", 1) != 0 ||
        setenv("SSL_CERT_FILE", ca, 1) != 0 || setenv("DSH_IEC_LIBRARY_DIR", library_directory, 1) != 0) return -1;
    return 0;
}

static void run_command(int fds[], char *args, unsigned long owner)
{
    const int control = fds[3], scope = fds[4], cwd = fds[5];
    char *mode = strsep(&args, "\n"), *argv[513];
    int argc = 0;
    void *handle = NULL;
    int (*entry)(int, char **) = NULL;
    int reason = EINVAL;
    if ((unsigned long)geteuid() == owner || !mode || (strcmp(mode, "w") && strcmp(mode, "r"))) goto reject;
    char *field;
    while ((field = strsep(&args, "\n")) != NULL) {
        if (argc == 512 || decode(field) < 0) goto reject;
        argv[argc++] = field;
    }
    argv[argc] = NULL;
    if (!argc) goto reject;
    const char *library = NULL, *symbol = "main";
    const bool is_python = !strcmp(argv[0], "python3");
    int python = is_python ? fds[6] : -1;
    if (!strcmp(argv[0], "mksh") || !strcmp(argv[0], "sh")) library = "libmksh.so";
    else if (!strcmp(argv[0], "toybox")) { library = "libtoybox.so"; symbol = "bsh_toybox_main"; }
    else if (!strcmp(argv[0], "git")) { library = "libgit.so"; symbol = "iec_git_main"; }
    else if (!strcmp(argv[0], "curl")) { library = "libcurlcmd.so"; symbol = "iec_curl_main"; }
    else if (!strcmp(argv[0], "ssh")) { library = "libdropbear.so"; symbol = "cli_main"; }
    else if (is_python && python >= 0) { library = "libdsh_iec_python.so"; symbol = "Py_BytesMain"; }
    if (!library) goto reject;

    unsigned mode_flags = R_OK | X_OK;
    if (!strcmp(mode, "w")) mode_flags |= W_OK;
    // A transferred directory fd is a capability, but may still be inaccessible
    // to this device's app-defined child UID. Check before executing commands.
    if (faccessat(scope, ".", mode_flags, AT_EACCESS) != 0 || faccessat(cwd, ".", X_OK, AT_EACCESS) != 0 ||
        fchdir(cwd) != 0) { reason = errno; goto reject; }
    Dl_info location;
    if (!dladdr((void *)run_command, &location) || !location.dli_fname) goto reject;
    char *native_path = strdup(location.dli_fname);
    if (!native_path) { reason = ENOMEM; goto reject; }
    char *slash = strrchr(native_path, '/');
    if (!slash) { free(native_path); goto reject; }
    *slash = '\0';
    int runtime = open(native_path, O_PATH | O_CLOEXEC | O_DIRECTORY);
    if (runtime < 0) { reason = errno; free(native_path); goto reject; }
    if (clearenv() != 0 || setenv("LANG", "C.UTF-8", 1) != 0 || setenv("HOME", ".", 1) != 0 ||
        setenv("PATH", "/bin:/usr/bin", 1) != 0 || setenv("TMPDIR", ".", 1) != 0 ||
        (python >= 0 && python_environment(python, native_path) != 0)) {
        reason = errno;
        free(native_path);
        close(runtime);
        goto reject;
    }
    free(native_path);
    handle = dlopen(library, RTLD_NOW | (is_python ? RTLD_GLOBAL : RTLD_LOCAL));
    if (handle) entry = (int (*)(int, char **))dlsym(handle, symbol);
    if (!entry) { reason = ENOENT; close(runtime); goto reject; }
    for (int stream = 0; stream < 3; ++stream) {
        if (dup2(fds[stream], stream) < 0) { reason = errno; goto reject; }
    }
    // Enumerate and close descriptors before installing the file policy; it
    // denies /proc with the command's authorized scope.
    if (close_inherited(control, scope, runtime, python) != 0 ||
        restrict_files(scope, runtime, python, !strcmp(mode, "w")) != 0) { reason = errno; goto reject; }
    close(scope);
    close(runtime);
    if (python >= 0) close(python);
    if (restrict_process() != 0) { reason = errno; goto reject; }
    frame(control, READY, 0);
    close(control);
    exit(entry(argc, argv));

reject:
    frame(control, SETUP_FAILED, reason);
    _exit(125);
}

__attribute__((visibility("default")))
void DshIecChild(NativeChildProcess_Args args)
{
    const char *names[] = {"stdin", "stdout", "stderr", "control", "scope", "cwd", "python"};
    int fds[7] = {-1,-1,-1,-1,-1,-1,-1};
    for (NativeChildProcess_Fd *fd = args.fdList.head; fd; fd = fd->next) {
        for (int i = 0; i < 7; ++i) if (strcmp(names[i], fd->fdName) == 0) fds[i] = fd->fd;
    }
    for (int i = 0; i < 6; ++i) if (fds[i] < 3) return;
    const int control = fds[3];
    char *entry = args.entryParams;
    if (!entry || strlen(entry) > 65535) { frame(control, SETUP_FAILED, EINVAL); return; }
    char *configured_owner = strsep(&entry, "\n");
    char *end;
    unsigned long owner = strtoul(configured_owner, &end, 10);
    if (!configured_owner[0] || *end || !entry) { frame(control, SETUP_FAILED, EINVAL); return; }
    char action;
    ssize_t read_count;
    do { read_count = read(control, &action, 1); } while (read_count < 0 && errno == EINTR);
    if (read_count != 1 || action != 'S') return;

    const pid_t supervisor = getpid();
    if (signal(SIGCHLD, SIG_DFL) == SIG_ERR) { frame(control, SETUP_FAILED, errno); return; }
    pid_t worker = fork();
    if (worker == 0) {
        if (prctl(PR_SET_PDEATHSIG, SIGKILL) != 0 || getppid() != supervisor) _exit(125);
        run_command(fds, entry, owner);
    }
    if (worker < 0) { frame(control, SETUP_FAILED, errno); return; }
    for (int i = 0; i < 7; ++i) if (i != 3 && fds[i] >= 0) close(fds[i]);
    int handle = (int)syscall(SYS_pidfd_open, worker, 0);
    if (handle < 0) kill(worker, SIGKILL);
    else {
        struct pollfd events[] = {{.fd = control, .events = POLLIN}, {.fd = handle, .events = POLLIN}};
        int status;
        do { status = poll(events, 2, -1); } while (status < 0 && errno == EINTR);
        if (status < 0 || events[0].revents) kill(worker, SIGKILL);
        close(handle);
    }
    int status;
    pid_t result;
    do { result = waitpid(worker, &status, 0); } while (result < 0 && errno == EINTR);
    if (result < 0) { frame(control, SETUP_FAILED, errno); return; }
    frame(control, COMPLETED, WIFEXITED(status) ? WEXITSTATUS(status) : -WTERMSIG(status));
}
