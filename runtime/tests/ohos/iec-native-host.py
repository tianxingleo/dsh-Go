#!/usr/bin/env python3
"""Verify the native worker's real Linux confinement with a minimal AbilityKit ABI stub."""

import ctypes
import os
from pathlib import Path
import socket
import struct
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[3]
CONTRACT = '''
typedef struct NativeChildProcess_Fd {
    char *fdName;
    int fd;
    struct NativeChildProcess_Fd *next;
} NativeChildProcess_Fd;
typedef struct {
    char *entryParams;
    struct { NativeChildProcess_Fd *head; } fdList;
} NativeChildProcess_Args;
'''
TOOL = r'''
#include <errno.h>
#include <fcntl.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>
int bsh_toybox_main(int argc, char **argv) {
    if (argc != 3) return 1;
    if (!strcmp(argv[1], "wait")) for (;;) pause();
    int authorized = open("authorized", O_RDONLY);
    if (authorized < 0) return 2;
    close(authorized);
    int writing = open("authorized", O_WRONLY);
    if (!strcmp(argv[1], "write")) {
        if (writing < 0 || write(writing, "ok", 2) != 2) return 3;
        close(writing);
    } else if (writing != -1 || errno != EACCES) return 3;
    if (open(argv[2], O_RDONLY) != -1 || errno != EACCES) return 4;
    if (socket(AF_INET, SOCK_STREAM, 0) != -1 || errno != EPERM) return 5;
    if (fork() != -1 || errno != EPERM) return 6;
    char bytes[4];
    if (read(0, bytes, sizeof(bytes)) != sizeof(bytes) || write(1, bytes, sizeof(bytes)) != sizeof(bytes)) return 8;
    if (write(2, "end", 3) != 3) return 9;
    return 7;
}
'''


class Desc(ctypes.Structure):
    pass


Desc._fields_ = [('name', ctypes.c_char_p), ('fd', ctypes.c_int), ('next', ctypes.POINTER(Desc))]


class Params(ctypes.Structure):
    _fields_ = [('entry', ctypes.c_char_p), ('fds', ctypes.POINTER(Desc))]


def exercise(entry, workspace, outside, action='check'):
    channels = [socket.socketpair() for _ in range(4)]
    scope = os.open(workspace, os.O_RDONLY | os.O_DIRECTORY)
    working = os.dup(scope)
    child = os.fork()
    if child == 0:
        try:
            for parent, _ in channels:
                parent.close()
            command = ('toybox', action, str(outside))
            mode = b'w' if action == 'write' else b'r'
            arguments = b'0\n' + mode + b'\n' + b'\n'.join(part.encode().hex().encode() for part in command)
            keys = [b'stdin', b'stdout', b'stderr', b'control', b'scope', b'cwd']
            fds = [other.fileno() for _, other in channels] + [scope, working]
            entries = (Desc * len(keys))()
            for index, (name, fd) in enumerate(zip(keys, fds)):
                entries[index].name, entries[index].fd = name, fd
                if index + 1 < len(keys):
                    entries[index].next = ctypes.pointer(entries[index + 1])
            os.setgid(65534)
            os.setuid(65534)
            entry(Params(arguments, ctypes.pointer(entries[0])))
            os._exit(0)
        finally:
            os._exit(1)
    os.close(scope)
    os.close(working)
    incoming, outgoing, errors, control = [parent for parent, _ in channels]
    for parent, other in channels:
        other.close()
        parent.settimeout(5)
    try:
        control.sendall(b'S')
        assert struct.unpack('<ii', control.recv(8, socket.MSG_WAITALL)) == (1, 0)
        if action == 'wait':
            control.sendall(b'K')
        else:
            incoming.sendall(b'\0\xff\x80\x0a')
            assert outgoing.recv(4, socket.MSG_WAITALL) == b'\0\xff\x80\x0a'
            assert errors.recv(3, socket.MSG_WAITALL) == b'end'
        assert struct.unpack('<ii', control.recv(8, socket.MSG_WAITALL)) == (2, -9 if action == 'wait' else 7)
    finally:
        for parent, _ in channels:
            parent.close()
        _, status = os.waitpid(child, 0)
        assert status == 0


def main():
    if os.geteuid() != 0:
        raise SystemExit('Run in a disposable Linux test environment with root to simulate an independent child UID')
    if ctypes.CDLL(None).syscall(444, 0, 0, 1) < 3:
        raise SystemExit('This Linux test requires Landlock ABI 3')
    with tempfile.TemporaryDirectory(prefix='dsh-iec-host-') as temporary:
        directory = Path(temporary)
        directory.chmod(0o755)
        workspace = directory / 'workspace'
        workspace.mkdir(mode=0o755)
        os.chown(workspace, 65534, 65534)
        (workspace / 'authorized').write_text('authorized')
        (workspace / 'authorized').chmod(0o666)
        outside = directory / 'outside'
        outside.write_text('outside')
        # The worker allows its library directory. The outside file must be
        # outside both that directory and the granted workspace.
        libraries = directory / 'libraries'
        libraries.mkdir(mode=0o755)
        include = directory / 'AbilityKit'
        include.mkdir()
        (include / 'native_child_process.h').write_text(CONTRACT)
        tool = directory / 'tool.c'
        tool.write_text(TOOL)
        subprocess.run(['cc', '-shared', '-fPIC', '-Wl,-soname,libtoybox.so',
                        tool, '-o', libraries / 'libtoybox.so'], check=True)
        library = libraries / 'libdsh_iec_child.so'
        subprocess.run(['cc', '-shared', '-fPIC', '-DDSH_IEC_HOST_TEST', '-Werror', '-Wall', '-Wextra',
                        '-I', directory, ROOT / 'runtime/ohos/native-tools/iec-child.c',
                        '-ldl', '-o', library], check=True)
        # ctypes on Linux searches LD_LIBRARY_PATH only at process start. A
        # same-name preload supplies the ordinary dlopen lookup in this fixture.
        preload = ctypes.CDLL(str(libraries / 'libtoybox.so'), mode=ctypes.RTLD_GLOBAL)
        entry = ctypes.CDLL(str(library)).DshIecChild
        entry.argtypes = [Params]
        entry.restype = None
        exercise(entry, workspace, outside)
        exercise(entry, workspace, outside, action='write')
        assert (workspace / 'authorized').read_text().startswith('ok')
        exercise(entry, workspace, outside, action='wait')
        assert preload
    print('IEC native worker passed binary streams, independent UID, workspace modes, denied socket/fork, and cancellation')


if __name__ == '__main__':
    main()
