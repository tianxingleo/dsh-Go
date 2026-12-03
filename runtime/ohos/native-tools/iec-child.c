#define _GNU_SOURCE
#include "python_job_policy.h"
#include "workspace_snapshot.h"
#include <stdbool.h>
#include <AbilityKit/native_child_process.h>

#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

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

static int close_inherited(int control, int scope, int runtime, int assets, int scratch)
{
    DIR *dir = opendir("/proc/self/fd");
    if (!dir) return -1;
    int directory = dirfd(dir);
    struct dirent *entry;
    while ((entry = readdir(dir)) != NULL) {
        char *end;
        long fd = strtol(entry->d_name, &end, 10);
        if (fd > 2 && !*end && fd != directory && fd != control &&
            fd != scope && fd != runtime && fd != assets && fd != scratch) close((int)fd);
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

typedef int (*PrivateJob)(const char *const *, size_t, int, char *const *, int);

typedef struct {
    const char *name;
    const char *library;
    const char *entry;
} IecLauncher;

static const IecLauncher launchers[] = {
    {"sh", "libmksh.so", "main"}, {"mksh", "libmksh.so", "main"},
    {"toybox", "libtoybox.so", "bsh_toybox_main"}, {"cat", "libtoybox.so", "bsh_toybox_main"},
    {"tr", "libtoybox.so", "bsh_toybox_main"}, {"head", "libtoybox.so", "bsh_toybox_main"},
    {"tail", "libtoybox.so", "bsh_toybox_main"}, {"sort", "libtoybox.so", "bsh_toybox_main"},
    {"grep", "libtoybox.so", "bsh_toybox_main"}, {"wc", "libtoybox.so", "bsh_toybox_main"},
    {"cut", "libtoybox.so", "bsh_toybox_main"}, {"tee", "libtoybox.so", "bsh_toybox_main"},
    {"ls", "libtoybox.so", "bsh_toybox_main"}, {"mkdir", "libtoybox.so", "bsh_toybox_main"},
    {"cp", "libtoybox.so", "bsh_toybox_main"}, {"mv", "libtoybox.so", "bsh_toybox_main"},
    {"rm", "libtoybox.so", "bsh_toybox_main"}, {"printf", "libtoybox.so", "bsh_toybox_main"},
    {"jq", "libjqcmd.so", "iec_jq_main"}, {"tar", "libbsdtar.so", "iec_bsdtar_main"},
    {"cpio", "libbsdcpio.so", "iec_bsdcpio_main"}, {"unzip", "libbsdunzip.so", "iec_bsdunzip_main"},
    {"zip", "libzipcmd.so", "iec_zip_main"}, {"git", "libgit.so", "iec_git_main"},
    {"curl", "libcurlcmd.so", "iec_curl_main"}, {"ssh", "libdropbear.so", "cli_main"},
};
enum { LAUNCHER_COUNT = sizeof(launchers) / sizeof(launchers[0]) };

static int install_catalog(int root, int runtime, const char *native_path, const char *cwd,
    char *path, size_t capacity, char *entry_paths[], size_t *count)
{
    if (fchdir(root) || !getcwd(path, capacity) || chdir(cwd)) return -1;
    for (size_t i = 0; i < LAUNCHER_COUNT; i++) {
        const IecLauncher *item = &launchers[i];
        if (i >= 2 && faccessat(runtime, item->library, R_OK, 0)) continue;
        int fd = openat(root, item->name, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0700);
        if (fd < 0) return -1;
        int written = dprintf(fd, "#IECSOv2\n%s/%s\n%s\n2\n1\n", native_path, item->library, item->entry);
        if (close(fd) || written < 0) return -1;
        if (asprintf(&entry_paths[*count], "%s/%s", path, item->name) < 0) return -1;
        (*count)++;
    }
    return 0;
}

static bool catalog_outside_scope(const char *catalog, int scope)
{
    char descriptor[32], path[PATH_MAX];
    snprintf(descriptor, sizeof(descriptor), "/proc/self/fd/%d", scope);
    ssize_t length = readlink(descriptor, path, sizeof(path) - 1);
    if (length <= 0 || length == (ssize_t)sizeof(path) - 1) return false;
    path[length] = '\0';
    return strcmp(path, "/") != 0 && (strncmp(catalog, path, (size_t)length) ||
        (catalog[length] != '/' && catalog[length] != '\0'));
}

static int run_private_job(int scope, int scratch, int catalog_root, bool writable,
    int argc, char *argv[], int ready)
{
    char *native_path = DshPythonLibraryDirectory(run_private_job);
    char *paths[LAUNCHER_COUNT] = {0};
    char catalog[PATH_MAX], cwd[PATH_MAX], scratch_path[PATH_MAX];
    size_t count = 0;
    if (!native_path) return 125;
    int runtime = open(native_path, O_PATH | O_CLOEXEC | O_DIRECTORY);
    void *handle = dlopen("libdsh_iec_job.so", RTLD_NOW | RTLD_LOCAL);
    PrivateJob run = handle ? (PrivateJob)dlsym(handle, "DshRunIecCommand") : NULL;
    bool installed = runtime >= 0 && run && getcwd(cwd, sizeof(cwd)) &&
        !install_catalog(catalog_root, runtime, native_path, cwd, catalog, sizeof(catalog), paths, &count);
    free(native_path);
    if (!installed || !catalog_outside_scope(catalog, scope) ||
        fchdir(scratch) || !getcwd(scratch_path, sizeof(scratch_path)) || chdir(cwd) ||
        setenv("PATH", catalog, 1) || setenv("HOME", scratch_path, 1) ||
        setenv("TMPDIR", scratch_path, 1)) return 125;
    char *name = !strcmp(argv[0], "iec-git") ? "git" : argv[0];
    for (size_t i = 0; i < count; i++) {
        if (!strcmp(strrchr(paths[i], '/') + 1, name)) {
            argv[0] = paths[i];
            if (DshRestrictNativePaths(scope, scratch, catalog_root, runtime, writable, true)) return 125;
            close(scope);
            close(scratch);
            close(catalog_root);
            close(runtime);
            int result = run((const char *const *)paths, count, argc, argv, ready);
            return result < 0 ? 128 - result : result;
        }
    }
    return 127;
}

static int stage_known_hosts(int scratch, const char *path)
{
    int source = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (source < 0) return -1;
    struct stat info;
    int target = -1, result = -1;
    if (fstat(source, &info) || !S_ISREG(info.st_mode) || info.st_size < 1 || info.st_size > 1024 * 1024 ||
        mkdirat(scratch, ".ssh", 0700)) goto done;
    target = openat(scratch, ".ssh/known_hosts", O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (target < 0) goto done;
    for (off_t copied = 0; copied < info.st_size;) {
        char bytes[4096];
        ssize_t count = read(source, bytes, sizeof(bytes));
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0 || copied + count > info.st_size) goto done;
        for (ssize_t offset = 0; offset < count;) {
            ssize_t written = write(target, bytes + offset, (size_t)(count - offset));
            if (written < 0 && errno == EINTR) continue;
            if (written <= 0) goto done;
            offset += written;
        }
        copied += count;
    }
    result = 0;
done:
    close(source);
    if (target >= 0 && close(target)) result = -1;
    return result;
}

static int run_ssh(int scope, int scratch, int catalog, int argc, char *argv[], int ready, int network)
{
    if (argc < 5 || argc > 512 || strcmp(argv[0], "ssh") || network > 1023 ||
        (argc > 5 && argv[5][0] == '-') ||
        stage_known_hosts(scratch, argv[1])) return 125;
    char *path = DshPythonLibraryDirectory(run_ssh);
    if (!path) return 125;
    int runtime = open(path, O_PATH | O_DIRECTORY | O_CLOEXEC);
    free(path);
    void *handle = dlopen("libdropbear.so", RTLD_NOW | RTLD_LOCAL);
    void *symbol = handle ? dlsym(handle, "cli_main") : NULL;
    if (runtime < 0 || !symbol ||
        DshRestrictNativePaths(scope, scratch, -1, runtime, false, false)) return 125;
    close(scope);
    close(scratch);
    close(catalog);
    close(runtime);
    char descriptor[32];
    snprintf(descriptor, sizeof(descriptor), "ProxyCommand=&%d", network);
    char identity[PATH_MAX];
    if (snprintf(identity, sizeof(identity), "./%s", argv[2]) >= (int)sizeof(identity)) return 125;
    char *arguments[532] = {"ssh", "-T", "-o", "BatchMode=yes", "-o", "PasswordAuthentication=no",
        "-o", "StrictHostKeyChecking=yes", "-o", descriptor, "-p", argv[3], "-i", identity};
    int count = 14;
    for (int i = 4; i < argc; i++) arguments[count++] = argv[i];
    ssize_t sent;
    do { sent = write(ready, "R", 1); } while (sent < 0 && errno == EINTR);
    close(ready);
    if (sent != 1) return 125;
    return ((int (*)(int, char **))symbol)(count, arguments);
}

// The snapshot supervisor has already closed all inherited App descriptors,
// imported the authorized bytes and put this worker in its reaped group.
__attribute__((visibility("default")))
int DshRunIecSnapshot(int scope, int scratch, int catalog, bool writable,
    int argc, char *argv[], int ready, int network)
{
    if (network >= 0) return run_ssh(scope, scratch, catalog, argc, argv, ready, network);
    return run_private_job(scope, scratch, catalog, writable, argc, argv, ready);
}

static void run_command(int fds[], char *args, unsigned long owner, int catalog_root)
{
    const int control = fds[3], scope = fds[4], cwd = fds[5];
    char *mode = strsep(&args, "\n"), *argv[513];
    int argc = 0;
    void *handle = NULL;
    int (*entry)(int, char **) = NULL;
    PrivateJob private_job = NULL;
    char catalog[PATH_MAX];
    char scratch_path[PATH_MAX];
    int scratch = -1;
    char *paths[LAUNCHER_COUNT] = {0};
    size_t count = 0;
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
    else for (size_t i = 0; i < LAUNCHER_COUNT; i++) {
        if (!strcmp(argv[0], launchers[i].name)) {
            library = launchers[i].library;
            symbol = launchers[i].entry;
            break;
        }
    }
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
    if (catalog_root >= 0) {
        char cwd_path[PATH_MAX];
        if (!getcwd(cwd_path, sizeof(cwd_path)) ||
            install_catalog(catalog_root, runtime, native_path, cwd_path, catalog, sizeof(catalog), paths, &count)) {
            reason = errno;
            goto reject;
        }
        if (!catalog_outside_scope(catalog, scope)) { reason = EACCES; goto reject; }
        if (snprintf(scratch_path, sizeof(scratch_path), "%s/tmp", catalog) >= (int)sizeof(scratch_path)) {
            reason = ENAMETOOLONG;
            goto reject;
        }
        if (mkdirat(catalog_root, "tmp", 0700) ||
            (scratch = openat(catalog_root, "tmp", O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)) < 0) {
            reason = errno;
            goto reject;
        }
        handle = dlopen("libdsh_iec_job.so", RTLD_NOW | RTLD_LOCAL);
        if (handle) private_job = (PrivateJob)dlsym(handle, "DshRunIecCommand");
        if (!private_job) { reason = ENOENT; goto reject; }
        argv[0] = !strcmp(argv[0], "mksh") ? paths[1] : paths[0];
    }
    if (clearenv() != 0 || setenv("LANG", "C.UTF-8", 1) != 0 || setenv("HOME", ".", 1) != 0 ||
        setenv("PATH", private_job ? catalog : "/bin:/usr/bin", 1) != 0 ||
        setenv("TMPDIR", private_job ? scratch_path : ".", 1) != 0 ||
        (python >= 0 && python_environment(python, native_path) != 0)) {
        reason = errno;
        free(native_path);
        close(runtime);
        goto reject;
    }
    free(native_path);
    if (!private_job) {
        handle = dlopen(library, RTLD_NOW | (is_python ? RTLD_GLOBAL : RTLD_LOCAL));
        if (handle) entry = (int (*)(int, char **))dlsym(handle, symbol);
        if (!entry) { reason = ENOENT; close(runtime); goto reject; }
    }
    for (int stream = 0; stream < 3; ++stream) {
        if (dup2(fds[stream], stream) < 0) { reason = errno; goto reject; }
    }
    // Enumerate and close descriptors before installing the file policy; it
    // denies /proc with the command's authorized scope.
    int assets = private_job ? catalog_root : python;
    if (close_inherited(control, scope, runtime, assets, scratch) != 0 ||
        DshRestrictNativePaths(scope, scratch, assets, runtime, !strcmp(mode, "w"), private_job != NULL) != 0) {
        reason = errno;
        goto reject;
    }
    close(scope);
    close(runtime);
    if (assets >= 0) close(assets);
    if (scratch >= 0) close(scratch);
    frame(control, READY, 0);
    close(control);
    if (private_job) {
        int result = private_job((const char *const *)paths, count, argc, argv, -1);
        exit(result < 0 ? 128 - result : result);
    }
    exit(entry(argc, argv));

reject:
    frame(control, SETUP_FAILED, reason);
    _exit(125);
}

static bool private_shell_available(const char *entry)
{
    const char *command = strchr(entry, '\n');
    if (!command) return false;
    command++;
    size_t length = strcspn(command, "\n");
    if (!((length == 4 && !strncmp(command, "7368", 4)) ||
          (length == 8 && !strncmp(command, "6d6b7368", 8)))) return false;
    char *directory = DshPythonLibraryDirectory(private_shell_available);
    if (!directory) return false;
    int root = open(directory, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    free(directory);
    if (root < 0) return false;
    bool available = faccessat(root, "libdsh_iec_job.so", R_OK, 0) == 0;
    close(root);
    return available;
}

static int retire_group(pid_t worker, int *status)
{
    // Keep the root's PID allocated until the whole job has been signaled.
    if (kill(-worker, SIGKILL) != 0 && errno != ESRCH) return -1;
    for (;;) {
        int current;
        pid_t child = waitpid(-1, &current, 0);
        if (child == worker) *status = current;
        if (child < 0 && errno != EINTR) return errno == ECHILD && *status != -1 ? 0 : -1;
    }
}

static const char *catalog_parent(void)
{
#ifdef DSH_IEC_HOST_TEST
    return getenv("DSH_IEC_TEST_CACHE");
#else
    return "/data/storage/el2/base/cache";
#endif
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
    const bool private_shell = private_shell_available(entry);
    DshWorkspace catalog = {.root = -1};
    if (signal(SIGCHLD, SIG_DFL) == SIG_ERR || (private_shell &&
        (prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) || DshCreateWorkspace(catalog_parent(), &catalog)))) {
        frame(control, SETUP_FAILED, errno);
        return;
    }
    pid_t worker = fork();
    if (worker == 0) {
        if ((private_shell && setpgid(0, 0)) || prctl(PR_SET_PDEATHSIG, SIGKILL) != 0
            || getppid() != supervisor || prctl(PR_SET_DUMPABLE, 0)) _exit(125);
        run_command(fds, entry, owner, catalog.root);
    }
    if (worker < 0) {
        int reason = errno;
        if (private_shell) (void)DshRemoveWorkspace(&catalog);
        frame(control, SETUP_FAILED, reason);
        return;
    }
    if (private_shell && setpgid(worker, worker) && errno != ESRCH) {
        int reason = errno, status = -1;
        (void)kill(worker, SIGKILL);
        (void)retire_group(worker, &status);
        (void)DshRemoveWorkspace(&catalog);
        frame(control, SETUP_FAILED, reason);
        return;
    }
    for (int i = 0; i < 7; ++i) if (i != 3 && fds[i] >= 0) close(fds[i]);
    int handle = (int)syscall(SYS_pidfd_open, worker, 0);
    if (handle < 0) kill(private_shell ? -worker : worker, SIGKILL);
    else {
        struct pollfd events[] = {{.fd = control, .events = POLLIN}, {.fd = handle, .events = POLLIN}};
        int status;
        do { status = poll(events, 2, -1); } while (status < 0 && errno == EINTR);
        if (status < 0 || events[0].revents) kill(private_shell ? -worker : worker, SIGKILL);
        close(handle);
    }
    int status = -1;
    if (private_shell) {
        int reason = retire_group(worker, &status) ? errno : 0;
        if (DshRemoveWorkspace(&catalog) && !reason) reason = errno;
        if (reason) { frame(control, SETUP_FAILED, reason); return; }
    } else {
        pid_t result;
        do { result = waitpid(worker, &status, 0); } while (result < 0 && errno == EINTR);
        if (result < 0) { frame(control, SETUP_FAILED, errno); return; }
    }
    frame(control, COMPLETED, WIFEXITED(status) ? WEXITSTATUS(status) : -WTERMSIG(status));
}
