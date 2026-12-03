#define _GNU_SOURCE
#include "workspace_snapshot.h"
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/socket.h>
#include <unistd.h>

enum { DIRECTORY_FLAGS = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC };

static int ReadExact(int fd, void *buffer, size_t size)
{
    for (size_t offset = 0; offset < size;) {
        ssize_t count = read(fd, (char *)buffer + offset, size - offset);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return -1;
        offset += (size_t)count;
    }
    return 0;
}

static int CopyFile(int input, int output, uint32_t size)
{
    char buffer[32768];
    while (size) {
        size_t length = size < sizeof(buffer) ? size : sizeof(buffer);
        if (ReadExact(input, buffer, length)) return -1;
        for (size_t written = 0; written < length;) {
            ssize_t count = write(output, buffer + written, length - written);
            if (count < 0 && errno == EINTR) continue;
            if (count <= 0) return -1;
            written += (size_t)count;
        }
        size -= (uint32_t)length;
    }
    return 0;
}

static int NameIsValid(const char *name, size_t size)
{
    if (!size || size > 255 || (size == 1 && name[0] == '.')
        || (size == 2 && !memcmp(name, "..", 2))) return 0;
    for (size_t i = 0; i < size; i++) {
        unsigned char byte = (unsigned char)name[i];
        if (byte < 32 || byte == 127 || byte == '\\') return 0;
        if (byte < 128) continue;
        size_t continuations = byte < 0xe0 ? 1 : byte < 0xf0 ? 2 : 3;
        if (byte < 0xc2 || byte > 0xf4 || i + continuations >= size) return 0;
        unsigned char next = (unsigned char)name[i + 1];
        if ((byte == 0xe0 && next < 0xa0) || (byte == 0xed && next >= 0xa0)
            || (byte == 0xf0 && next < 0x90) || (byte == 0xf4 && next >= 0x90)) return 0;
        for (size_t j = 0; j < continuations; j++) {
            if (((unsigned char)name[++i] & 0xc0) != 0x80) return 0;
        }
    }
    return 1;
}

// Split a mutable relative path, opening each parent without following links.
// If leaf is NULL the result is the directory named by the whole path.
static int OpenParent(int root, char *path, char **leaf)
{
    int current = fcntl(root, F_DUPFD_CLOEXEC, 3);
    if (!*path || current < 0) return current;
    for (size_t depth = 0;; depth++) {
        char *slash = strchr(path, '/');
        size_t size = slash ? (size_t)(slash - path) : strlen(path);
        if (depth > 64 || !NameIsValid(path, size)) {
            close(current);
            return -1;
        }
        if (!slash && leaf) {
            *leaf = path;
            return current;
        }
        if (slash) *slash = 0;
        int next = openat(current, path, DIRECTORY_FLAGS);
        close(current);
        if (next < 0 || !slash) return next;
        current = next;
        path = slash + 1;
    }
}

static int Extract(int source, int root, uint32_t remaining, size_t max_entries)
{
    char signature[7];
    if (ReadExact(source, signature, sizeof(signature)) || memcmp(signature, "DSHWS1\n", sizeof(signature))) {
        return -1;
    }
    for (size_t entries = 0; entries <= max_entries; entries++) {
        unsigned char header[7];
        if (ReadExact(source, header, sizeof(header))) return -1;
        uint32_t length = ((uint32_t)header[1] << 8) | header[2];
        uint32_t size = ((uint32_t)header[3] << 24) | ((uint32_t)header[4] << 16)
            | ((uint32_t)header[5] << 8) | header[6];
        if (!header[0] && !length && !size) {
            char extra;
            ssize_t count;
            do { count = read(source, &extra, 1); } while (count < 0 && errno == EINTR);
            return count == 0 ? 0 : -1;
        }
        if (!header[0] || header[0] > 3 || !length || length > 4094
            || size > remaining || (header[0] == 1 && size) || entries == max_entries) return -1;
        char path[4095];
        if (ReadExact(source, path, length) || memchr(path, 0, length)) return -1;
        path[length] = 0;
        char *leaf = NULL;
        int parent = OpenParent(root, path, &leaf);
        if (parent < 0) return -1;
        int result;
        if (header[0] == 1) {
            result = mkdirat(parent, leaf, 0700);
        } else {
            int file = openat(parent, leaf, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC,
                header[0] == 3 ? 0700 : 0600);
            result = file < 0 ? -1 : CopyFile(source, file, size);
            if (file >= 0 && close(file)) result = -1;
            remaining -= size;
        }
        close(parent);
        if (result) return -1;
    }
    return -1;
}

static int RemoveContents(int root, size_t depth)
{
    if (depth > 128) return -1;
    int copy = openat(root, ".", DIRECTORY_FLAGS);
    if (copy < 0) return -1;
    DIR *dir = fdopendir(copy);
    if (!dir) {
        close(copy);
        return -1;
    }
    int result = 0;
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir(dir);
        if (!entry) {
            if (errno) result = -1;
            break;
        }
        if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..")) continue;
        int subdir = openat(root, entry->d_name, DIRECTORY_FLAGS);
        if (subdir >= 0) {
            if (RemoveContents(subdir, depth + 1)) result = -1;
            close(subdir);
        }
        if (unlinkat(root, entry->d_name, subdir >= 0 ? AT_REMOVEDIR : 0)) result = -1;
    }
    if (closedir(dir)) result = -1;
    return result;
}

int DshCreateWorkspace(const char *private_job_parent, DshWorkspace *workspace)
{
    int parent = open(private_job_parent, DIRECTORY_FLAGS);
    if (parent < 0) return -1;
    struct stat info;
    if (fstat(parent, &info) || info.st_uid != getuid() || (info.st_mode & 0777) != 0700) {
        close(parent);
        errno = EACCES;
        return -1;
    }
    strcpy(workspace->name, "workspace-XXXXXX");
    if (fchdir(parent) || !mkdtemp(workspace->name)) {
        close(parent);
        return -1;
    }
    int root = openat(parent, workspace->name, DIRECTORY_FLAGS);
    if (root < 0) {
        int reason = errno;
        unlinkat(parent, workspace->name, AT_REMOVEDIR);
        close(parent);
        errno = reason;
        return -1;
    }
    workspace->parent = parent;
    workspace->root = root;
    return 0;
}

int DshImportWorkspaceAt(int snapshot, int root, const char *cwd)
{
    char relative[4096];
    if (strlen(cwd) >= sizeof(relative) || Extract(snapshot, root, 64 * 1024 * 1024, 8192)) return -1;
    strcpy(relative, cwd);
    int directory = OpenParent(root, relative, NULL);
    int result = directory < 0 ? -1 : fchdir(directory);
    if (directory >= 0) close(directory);
    return result;
}

int DshImportPythonAssets(int snapshot, int root)
{
    return Extract(snapshot, root, 256 * 1024 * 1024, 32768);
}

static int SendBytes(int fd, const void *data, size_t length)
{
    for (size_t offset = 0; offset < length;) {
        ssize_t count = send(fd, (const char *)data + offset, length - offset, MSG_NOSIGNAL);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return -1;
        offset += (size_t)count;
    }
    return 0;
}

static int SendEntry(int fd, unsigned char type, const char *path, uint32_t size)
{
    size_t length = strlen(path);
    unsigned char header[] = {type, length >> 8, length, size >> 24, size >> 16, size >> 8, size};
    return SendBytes(fd, header, sizeof(header)) || SendBytes(fd, path, length) ? -1 : 0;
}

static int SendFile(int channel, int file, uint32_t remaining)
{
    char buffer[32768];
    while (remaining) {
        size_t bytes = remaining < sizeof(buffer) ? remaining : sizeof(buffer);
        if (ReadExact(file, buffer, bytes) || SendBytes(channel, buffer, bytes)) return -1;
        remaining -= (uint32_t)bytes;
    }
    return 0;
}

static int ExportDirectory(int channel, int root, char path[4095], size_t length,
    size_t depth, size_t *entries, uint32_t *remaining)
{
    if (depth > 64) return -1;
    int source = openat(root, ".", DIRECTORY_FLAGS);
    if (source < 0) return -1;
    DIR *directory = fdopendir(source);
    if (!directory) { close(source); return -1; }
    int result = 0;
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir(directory);
        if (!entry) {
            result = errno ? -1 : 0;
            break;
        }
        const char *name = entry->d_name;
        if (!strcmp(name, ".") || !strcmp(name, "..")) continue;
        size_t size = strlen(name), start = length + (length != 0);
        if (++*entries > 8192 || !NameIsValid(name, size) || start + size > 4094) {
            result = -1;
            break;
        }
        if (length) path[length] = '/';
        memcpy(path + start, name, size + 1);
        struct stat info;
        if (fstatat(root, name, &info, AT_SYMLINK_NOFOLLOW)) { result = -1; break; }
        if (S_ISDIR(info.st_mode)) {
            int subdir = openat(root, name, DIRECTORY_FLAGS);
            result = subdir < 0 || SendEntry(channel, 1, path, 0)
                || ExportDirectory(channel, subdir, path, start + size, depth + 1, entries, remaining);
            if (subdir >= 0) close(subdir);
        } else if (S_ISREG(info.st_mode) && info.st_size >= 0 && (uint64_t)info.st_size <= *remaining) {
            int file = openat(root, name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
            uint32_t bytes = (uint32_t)info.st_size;
            result = file < 0 || SendEntry(channel, info.st_mode & 0100 ? 3 : 2, path, bytes)
                || SendFile(channel, file, bytes);
            if (file >= 0) close(file);
            *remaining -= bytes;
        } else result = -1;
        if (result) break;
        path[length] = '\0';
    }
    if (closedir(directory)) result = -1;
    return result;
}

int DshExportWorkspace(int channel, int root)
{
    char path[4095] = "";
    uint32_t remaining = 64 * 1024 * 1024;
    size_t entries = 0;
    return SendBytes(channel, "DSHWS1\n", 7) || ExportDirectory(channel, root, path, 0, 0, &entries, &remaining)
        || SendEntry(channel, 0, "", 0) ? -1 : 0;
}

int DshRemoveWorkspace(DshWorkspace *workspace)
{
    int result = RemoveContents(workspace->root, 0);
    close(workspace->root);
    if (unlinkat(workspace->parent, workspace->name, AT_REMOVEDIR)) result = -1;
    close(workspace->parent);
    return result;
}

int DshImportWorkspaceWithRoot(int snapshot, const char *private_job_parent, const char *cwd, int *root)
{
    if (strlen(cwd) >= 4096) return -1;
    DshWorkspace workspace;
    if (DshCreateWorkspace(private_job_parent, &workspace)) return -1;
    int result = DshImportWorkspaceAt(snapshot, workspace.root, cwd);
    if (result) (void)DshRemoveWorkspace(&workspace);
    else {
        close(workspace.parent);
        if (root) *root = workspace.root;
        else close(workspace.root);
    }
    return result;
}

int DshImportWorkspace(int snapshot, const char *private_job_parent, const char *cwd)
{
    return DshImportWorkspaceWithRoot(snapshot, private_job_parent, cwd, NULL);
}
