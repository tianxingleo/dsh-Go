#include "python_job.h"
#include "python_job_policy.h"
#include "workspace_snapshot.h"
#include <Python.h>
#include <errno.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static PyStatus Configure(PyConfig *config, const DshPythonJob *job)
{
    config->use_environment = 0;
    config->user_site_directory = 0;
    config->site_import = 0;
    config->write_bytecode = 0;
    config->buffered_stdio = 0;
    config->module_search_paths_set = 1;
    PyStatus status = PyConfig_SetBytesString(config, &config->home, job->python_home);
    if (!PyStatus_Exception(status)) status = PyConfig_SetBytesArgv(config, job->argc, job->argv);
    for (size_t i = 0; !PyStatus_Exception(status) && i < job->module_path_count; i++) {
        wchar_t *path = Py_DecodeLocale(job->module_paths[i], NULL);
        if (!path) return PyStatus_Error("invalid Python module path");
        status = PyWideStringList_Append(&config->module_search_paths, path);
        PyMem_RawFree(path);
    }
    return status;
}

static int InstallRequestsChannel(int fd)
{
    PyObject *network = PyImport_ImportModule("tool_network");
    PyObject *installed = network ? PyObject_CallMethod(network, "configure_requests", "i", fd) : NULL;
    Py_XDECREF(network);
    if (!installed) return -1;
    Py_DECREF(installed);
    return 0;
}

static int InstallNativeExtensions(const char *python_home)
{
    const char suffix[] = "/native-extensions.json";
    size_t length = strlen(python_home);
    char *manifest = malloc(length + sizeof(suffix));
    if (!manifest) { PyErr_NoMemory(); return -1; }
    memcpy(manifest, python_home, length);
    memcpy(manifest + length, suffix, sizeof(suffix));
    struct stat existing;
    int state = stat(manifest, &existing);
    int reason = errno;
    free(manifest);
    if (state && reason == ENOENT) return 0;
    if (state || !S_ISREG(existing.st_mode)) {
        PyErr_SetString(PyExc_OSError, "invalid native extension manifest");
        return -1;
    }
    char *libraries = DshPythonLibraryDirectory(DshRunPythonJob);
    if (!libraries) {
        PyErr_SetString(PyExc_OSError, "cannot locate native extension directory");
        return -1;
    }
    PyObject *module = PyImport_ImportModule("native_extensions");
    PyObject *result = module ? PyObject_CallMethod(module, "install", "ss", python_home, libraries) : NULL;
    free(libraries);
    Py_XDECREF(module);
    if (!result) return -1;
    Py_DECREF(result);
    return 0;
}

static int MountUserPackages(const char *python_home)
{
    char path[PATH_MAX];
    int length = snprintf(path, sizeof(path), "%s/.dsh-packages", python_home);
    if (length < 0 || (size_t)length >= sizeof(path)) {
        PyErr_SetString(PyExc_ValueError, "invalid package asset path");
        return -1;
    }
    if (access(path, F_OK) && errno == ENOENT) return 0;
    PyObject *module = PyImport_ImportModule("install_pure");
    PyObject *root = module ? PyObject_CallMethod(module, "Path", "s", path) : NULL;
    PyObject *result = root ? PyObject_CallMethod(module, "mount_python_packages", "O", root) : NULL;
    Py_XDECREF(root);
    Py_XDECREF(module);
    if (!result) return -1;
    Py_DECREF(result);
    return 0;
}

int DshRunPythonJob(const DshPythonJob *job)
{
    int workspace = job->workspace_fd;
    int imported = workspace > STDERR_FILENO
        ? DshImportWorkspaceAt(job->snapshot_fd, workspace, job->relative_cwd)
        : DshImportWorkspaceWithRoot(job->snapshot_fd, job->private_job_parent, job->relative_cwd, &workspace);
    close(job->snapshot_fd);
    if (imported) {
        if (job->workspace_fd > STDERR_FILENO) close(job->workspace_fd);
        fputs("ERR_OHOS_PYTHON_WORKSPACE: 无法载入授权工作区\n", stderr);
        return 125;
    }
    const int scratch = job->scratch_fd > STDERR_FILENO ? job->scratch_fd : -1;
    int restricted = job->enforce_confinement
        ? DshRestrictPythonJob(workspace, scratch, job->python_home, DshRunPythonJob, job->writable_workspace) : 0;
    close(workspace);
    if (scratch >= 0) close(scratch);
    if (restricted) {
        fputs("ERR_OHOS_BACKEND_CONFINEMENT: 原生 Python 无法建立独立文件与进程限制\n", stderr);
        return 125;
    }
    PyConfig config;
    PyConfig_InitPythonConfig(&config);
    PyStatus status = Configure(&config, job);
    if (!PyStatus_Exception(status)) status = Py_InitializeFromConfig(&config);
    PyConfig_Clear(&config);
    if (PyStatus_Exception(status) && !PyStatus_IsExit(status)) {
        fprintf(stderr, "ERR_OHOS_PYTHON_INIT: %s\n", status.err_msg ? status.err_msg : "unknown");
        return 125;
    }
    if (!PyStatus_IsExit(status) && (InstallNativeExtensions(job->python_home)
        || (job->https_fd > STDERR_FILENO && InstallRequestsChannel(job->https_fd))
        || MountUserPackages(job->python_home))) {
        fputs("ERR_OHOS_PYTHON_INIT: 无法载入 Python 原生模块或联网代理\n", stderr);
        PyErr_Print();
        (void)Py_FinalizeEx();
        return 125;
    }
    if (job->ready_fd > STDERR_FILENO) {
        ssize_t sent;
        do { sent = write(job->ready_fd, "R", 1); } while (sent < 0 && errno == EINTR);
        close(job->ready_fd);
        if (sent != 1) {
            if (!PyStatus_IsExit(status)) (void)Py_FinalizeEx();
            return 125;
        }
    }

    return PyStatus_IsExit(status) ? status.exitcode : Py_RunMain();
}
