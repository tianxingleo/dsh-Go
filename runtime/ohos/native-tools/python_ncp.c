#define _GNU_SOURCE
#include "python_ncp.h"
#include "python_job.h"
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
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

enum { MAX_CONFIG_BYTES = 128 * 1024, MAX_PATHS = 16, MAX_ARGUMENTS = 512, MAX_ENV = 128 };

static bool IndependentUid(const char *value)
{
    if (!value || !*value) return false;
    char *end;
    errno = 0;
    unsigned long host = strtoul(value, &end, 10);
    return !errno && !*end && host <= UINT32_MAX && host != (unsigned long)getuid();
}

static bool GetChannels(NativeChildProcess_Fd *head, int fd[CHANNEL_COUNT])
{
    for (int i = 0; i < CHANNEL_COUNT; i++) fd[i] = -1;
    for (NativeChildProcess_Fd *item = head; item; item = item->next) {
        if (!item->fdName || item->fd <= STDERR_FILENO) return false;
        int i = 0;
        while (i < CHANNEL_COUNT && strcmp(item->fdName, DshPythonChannelNames[i])) i++;
        if (i == CHANNEL_COUNT || fd[i] >= 0) return false;
        for (int j = 0; j < CHANNEL_COUNT; j++) if (fd[j] == item->fd) return false;
        fd[i] = item->fd;
    }
    for (int i = 0; i < HTTPS; i++) if (fd[i] < 0) return false;
    return true;
}

static bool CloseOtherDescriptors(int snapshot, int workspace, int https, int ready, int package, int assets, int scratch)
{
    DIR *directory = opendir("/proc/self/fd");
    if (!directory) return false;
    int listed = dirfd(directory);
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir(directory);
        if (!entry) break;
        char *end;
        long fd = strtol(entry->d_name, &end, 10);
        if (!*end && fd > STDERR_FILENO && fd != listed && fd != snapshot && fd != workspace
            && fd != https && fd != ready && fd != package && fd != assets && fd != scratch) {
            (void)close((int)fd);
        }
    }
    int failed = errno;
    closedir(directory);
    return !failed;
}

static bool ReadConfig(int descriptor, char *bytes, size_t capacity, size_t *length)
{
    *length = 0;
    while (*length < capacity) {
        ssize_t count = read(descriptor, bytes + *length, capacity - *length);
        if (count < 0 && errno == EINTR) continue;
        if (count < 0) return false;
        if (count == 0) return *length > 0;
        *length += (size_t)count;
    }
    return false;
}

static char *Field(char **cursor, const char *end)
{
    char *field = *cursor;
    char *terminator = memchr(field, 0, (size_t)(end - field));
    if (!terminator) return NULL;
    *cursor = terminator + 1;
    return field;
}

static int Vector(char **cursor, const char *end, char *values[], int max)
{
    char *count = Field(cursor, end), *tail;
    if (!count || *count < '0' || *count > '9') return -1;
    errno = 0;
    long length = strtol(count, &tail, 10);
    if (errno || *tail || length > max) return -1;
    for (int i = 0; i < length; i++) {
        values[i] = Field(cursor, end);
        if (!values[i]) return -1;
    }
    return (int)length;
}

static bool SetJobEnvironment(char *values[], int count, int https)
{
    if (clearenv()) return false;
    for (int i = 0; i < count; i++) {
        char *value = values[i], *separator = strchr(value, '=');
        if (!separator || separator == value || !strncmp(value, "LD_", 3)
            || !strncmp(value, "DSH_NATIVE_", 11) || putenv(value)) return false;
    }
    if (https >= 0) {
        char descriptor[16];
        snprintf(descriptor, sizeof(descriptor), "%d", https);
        if (fcntl(https, F_SETFD, FD_CLOEXEC) || setenv("DSH_NATIVE_HTTPS_FD", descriptor, 1)) return false;
    }
    return true;
}

typedef struct {
    char bytes[MAX_CONFIG_BYTES];
    char asset_home[PATH_MAX];
    char asset_zip[PATH_MAX];
    char asset_site[PATH_MAX];
    char *asset_libraries;
    char *modules[MAX_PATHS];
    char *argv[MAX_ARGUMENTS];
    char *env[MAX_ENV];
    int keys;
    bool shell;
    DshPythonJob job;
} JobManifest;

static bool InstallAssets(JobManifest *manifest, int package, int assets)
{
    int result = DshImportPythonAssets(package, assets);
    close(package);
    if (!result && (fchdir(assets) || !getcwd(manifest->asset_home, sizeof(manifest->asset_home)))) result = -1;
    close(assets);
    if (result) return false;
    int zip_length = snprintf(manifest->asset_zip, sizeof(manifest->asset_zip), "%s/python312.zip", manifest->asset_home);
    int site_length = snprintf(manifest->asset_site, sizeof(manifest->asset_site), "%s/site-packages", manifest->asset_home);
    if (zip_length < 0 || (size_t)zip_length >= sizeof(manifest->asset_zip)
        || site_length < 0 || (size_t)site_length >= sizeof(manifest->asset_site)) return false;
    manifest->asset_libraries = DshPythonLibraryDirectory(DshRunPythonJob);
    if (!manifest->asset_libraries) return false;
    manifest->modules[0] = manifest->asset_zip;
    manifest->modules[1] = manifest->asset_libraries;
    manifest->modules[2] = manifest->asset_home;
    manifest->modules[3] = manifest->asset_site;
    manifest->job.python_home = manifest->asset_home;
    manifest->job.module_path_count = 4;
    return true;
}

static bool ReadJobManifest(int fd[CHANNEL_COUNT], JobManifest *manifest)
{
    size_t length;
    bool read = ReadConfig(fd[CONFIG], manifest->bytes, sizeof(manifest->bytes), &length);
    close(fd[CONFIG]);
    fd[CONFIG] = -1;
    if (!read) return false;

    char *cursor = manifest->bytes;
    const char *end = cursor + length;
    char *magic = Field(&cursor, end);
    DshPythonJob *job = &manifest->job;
    *job = (DshPythonJob){ .snapshot_fd = fd[WORKSPACE], .https_fd = fd[HTTPS], .enforce_confinement = true };
    job->python_home = Field(&cursor, end);
    job->private_job_parent = Field(&cursor, end);
    job->relative_cwd = Field(&cursor, end);
    const char *mode = Field(&cursor, end);
    int paths = Vector(&cursor, end, manifest->modules, MAX_PATHS);
    job->argc = Vector(&cursor, end, manifest->argv, MAX_ARGUMENTS);
    manifest->keys = Vector(&cursor, end, manifest->env, MAX_ENV);
    manifest->shell = magic && !strcmp(magic, "dsh-iec-job-1");
    if (!magic || (!manifest->shell && strcmp(magic, "dsh-python-job-2")) || !job->relative_cwd || !mode
        || (strcmp(mode, "read-only") && strcmp(mode, "workspace-write"))
        || !job->python_home || *job->python_home != '/' || !job->private_job_parent || *job->private_job_parent != '/'
        || paths <= 0 || job->argc <= 0 || manifest->keys < 0 || cursor != end
        || (manifest->shell && (fd[ASSETS] >= 0 || (fd[HTTPS] >= 0 && strcmp(manifest->argv[0], "ssh"))))) return false;
    job->argv = manifest->argv;
    job->module_paths = (const char *const *)manifest->modules;
    job->module_path_count = (size_t)paths;
    job->writable_workspace = !strcmp(mode, "workspace-write");
    return true;
}

static _Noreturn void RunWorker(int fd[CHANNEL_COUNT], int assets, JobManifest *manifest, pid_t supervisor)
{
    if (setpgid(0, 0) || prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0) || getppid() != supervisor
        || prctl(PR_SET_DUMPABLE, 0, 0, 0, 0)) _Exit(125);
    for (int i = 0; i < 3; i++) if (dup2(fd[INPUT + i], i) < 0) _Exit(125);
    if (!CloseOtherDescriptors(fd[WORKSPACE], manifest->job.workspace_fd, fd[HTTPS],
            manifest->job.ready_fd, fd[ASSETS], assets, manifest->job.scratch_fd)
        || !SetJobEnvironment(manifest->env, manifest->keys, manifest->shell ? -1 : fd[HTTPS])) _Exit(125);
    char scratch[PATH_MAX];
    if (fchdir(manifest->job.scratch_fd) || !getcwd(scratch, sizeof(scratch))
        || setenv("TMPDIR", scratch, 1) || setenv("HOME", scratch, 1)
        || setenv("MPLCONFIGDIR", scratch, 1)) _Exit(125);
    if (manifest->shell) {
        typedef int (*IecSnapshot)(int, int, int, bool, int, char **, int, int);
        void *library = dlopen("libdsh_iec_child.so", RTLD_NOW | RTLD_LOCAL);
        IecSnapshot run = library ? (IecSnapshot)dlsym(library, "DshRunIecSnapshot") : NULL;
        DshPythonJob *job = &manifest->job;
        if (!run || DshImportWorkspaceAt(fd[WORKSPACE], job->workspace_fd, job->relative_cwd)) _Exit(125);
        close(fd[WORKSPACE]);
        int result = run(job->workspace_fd, job->scratch_fd, assets, job->writable_workspace,
            job->argc, manifest->argv, job->ready_fd, fd[HTTPS]);
        (void)fflush(stdout);
        (void)fflush(stderr);
        _Exit(result);
    }
    if (assets >= 0 && !InstallAssets(manifest, fd[ASSETS], assets)) {
        fputs("ERR_OHOS_PYTHON_INIT: 无法载入签名运行库资源\n", stderr);
        _Exit(125);
    }
    // putenv borrows the manifest strings until this disposable worker exits.
    int result = DshRunPythonJob(&manifest->job);
    (void)fflush(stdout);
    (void)fflush(stderr);
    _Exit(result);
}

static int ReadByte(int fd, char *byte)
{
    ssize_t result;
    do { result = read(fd, byte, 1); } while (result < 0 && errno == EINTR);
    return result == 1 ? 0 : -1;
}

static void SendFrame(int fd, int32_t event, int32_t value)
{
    int32_t message[2] = {event, value};
    for (size_t offset = 0; offset < sizeof(message);) {
        ssize_t count = send(fd, (const char *)message + offset, sizeof(message) - offset, MSG_NOSIGNAL);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return;
        offset += (size_t)count;
    }
}

static int CleanResources(DshWorkspace directories[], size_t count)
{
    int failed = 0;
    for (size_t i = 0; i < count; i++) {
        if (directories[i].root >= 0 && DshRemoveWorkspace(&directories[i])) failed = -1;
    }
    return failed;
}

static int RetireGroup(pid_t worker, int *status)
{
    // Keep the root unreaped until signaling the group so its group ID
    // cannot be recycled. A child that became an orphan is reparented here.
    if (kill(-worker, SIGKILL) && errno != ESRCH) return -1;
    for (;;) {
        int current;
        pid_t reaped = waitpid(-1, &current, 0);
        if (reaped == worker) *status = current;
        else if (reaped < 0 && errno != EINTR) return errno == ECHILD ? 0 : -1;
    }
}

static void Supervise(int control, int ready, int result, int workspace, pid_t worker,
    DshWorkspace directories[], size_t count)
{
    int handle = (int)syscall(SYS_pidfd_open, worker, 0);
    int reason = handle < 0 ? errno : 0;
    struct pollfd events[] = {
        { .fd = control, .events = POLLIN }, { .fd = ready, .events = POLLIN }, { .fd = handle, .events = POLLIN },
    };
    while (!reason) {
        int observed = poll(events, sizeof(events) / sizeof(events[0]), -1);
        if (observed < 0 && errno == EINTR) continue;
        if (observed < 0) { reason = errno; break; }
        if (events[1].revents) {
            char byte;
            if (!ReadByte(ready, &byte) && byte == 'R') SendFrame(control, 1, 0);
            close(ready);
            ready = events[1].fd = -1;
        }
        if (events[2].revents & POLLIN) break;
        // A second request after admission, EOF, or transport failure cancels
        // the worker. Its PID cannot be recycled before this parent's waitpid.
        if (events[0].revents || events[2].revents) break;
    }
    if (handle >= 0) close(handle);
    if (ready >= 0) close(ready);
    int status = -1;
    if (RetireGroup(worker, &status) && !reason) reason = errno;
    if (status == -1 && !reason) reason = ECHILD;
    if (result >= 0) {
        if (!reason && WIFEXITED(status) && WEXITSTATUS(status) == 0
            && DshExportWorkspace(result, workspace)) reason = EIO;
        close(result);
    }
    if (CleanResources(directories, count) && !reason) reason = EIO;
    if (reason) SendFrame(control, 3, reason);
    else SendFrame(control, 2, WIFEXITED(status) ? WEXITSTATUS(status) : -WTERMSIG(status));
}

__attribute__((visibility("default")))
void DshIsolatedPythonMain(NativeChildProcess_Args arguments)
{
    int fd[CHANNEL_COUNT], ready[2];
    if (!IndependentUid(arguments.entryParams) || !GetChannels(arguments.fdList.head, fd)) _Exit(125);
    int control = fd[CONTROL];
    char action;
    if (ReadByte(control, &action) || action != 'S') _Exit(125);
    JobManifest *manifest = malloc(sizeof(*manifest));
    if (!manifest || !ReadJobManifest(fd, manifest) || (fd[RESULT] >= 0 && !manifest->job.writable_workspace)) {
        SendFrame(control, 3, manifest ? EINVAL : ENOMEM);
        _Exit(125);
    }
    struct sigaction child_signal = { .sa_handler = SIG_DFL };
    sigemptyset(&child_signal.sa_mask);
    if (sigaction(SIGCHLD, &child_signal, NULL) || prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)
        || pipe2(ready, O_CLOEXEC)) {
        SendFrame(control, 3, errno);
        _Exit(125);
    }
    enum { JOB_WORKSPACE, JOB_SCRATCH, JOB_ASSETS, JOB_DIRECTORIES };
    DshWorkspace directories[JOB_DIRECTORIES];
    size_t count = fd[ASSETS] >= 0 || manifest->shell ? JOB_DIRECTORIES : JOB_ASSETS;
    for (size_t i = 0; i < count; i++) {
        if (!DshCreateWorkspace(manifest->job.private_job_parent, &directories[i])) continue;
        int reason = errno;
        (void)CleanResources(directories, i);
        SendFrame(control, 3, reason);
        _Exit(125);
    }
    manifest->job.ready_fd = ready[1];
    manifest->job.workspace_fd = directories[JOB_WORKSPACE].root;
    manifest->job.scratch_fd = directories[JOB_SCRATCH].root;
    pid_t supervisor = getpid();
    pid_t worker = fork();
    if (worker == 0) {
        close(ready[0]);
        RunWorker(fd, count == JOB_DIRECTORIES ? directories[JOB_ASSETS].root : -1, manifest, supervisor);
    }
    if (worker < 0) {
        int reason = errno;
        (void)CleanResources(directories, count);
        SendFrame(control, 3, reason);
        _Exit(125);
    }
    // Also establish the group in the parent before the control channel can
    // cancel a child that has not reached its own setpgid yet.
    if (setpgid(worker, worker) && errno != ESRCH) {
        int reason = errno;
        (void)kill(worker, SIGKILL);
        int status;
        (void)RetireGroup(worker, &status);
        (void)CleanResources(directories, count);
        SendFrame(control, 3, reason);
        _Exit(125);
    }
    free(manifest);
    close(ready[1]);
    for (int i = 0; i < CHANNEL_COUNT; i++) if (i != CONTROL && i != RESULT && fd[i] >= 0) close(fd[i]);
    Supervise(control, ready[0], fd[RESULT], directories[JOB_WORKSPACE].root, worker, directories, count);
    _Exit(0);
}
