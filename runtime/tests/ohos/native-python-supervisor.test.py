"""Exercise the isolated child entry with an AbilityKit ABI fixture on Linux."""

import argparse
import os
from pathlib import Path
import socket
import struct
import subprocess
import tempfile
import unittest


TEST_ROOT = Path(__file__).resolve().parents[2]
SOURCE = TEST_ROOT / 'ohos/native-tools'
WORKER = r'''
#define _GNU_SOURCE
#include <stdbool.h>
#include <AbilityKit/native_child_process.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/shm.h>
#include <sys/syscall.h>
#include <unistd.h>
#include "python_job.h"
#include "python_job_policy.h"
#include "workspace_snapshot.h"

void DshIsolatedPythonMain(NativeChildProcess_Args arguments);
Ability_ChildProcessConfigs *OH_Ability_CreateChildProcessConfigs(void) { return NULL; }
Ability_NativeChildProcess_ErrCode OH_Ability_DestroyChildProcessConfigs(Ability_ChildProcessConfigs *c)
{ (void)c; return NCP_ERR_NOT_SUPPORTED; }
Ability_NativeChildProcess_ErrCode OH_Ability_ChildProcessConfigs_SetIsolationMode(
    Ability_ChildProcessConfigs *c, NativeChildProcess_IsolationMode mode)
{ (void)c; (void)mode; return NCP_ERR_NOT_SUPPORTED; }
Ability_NativeChildProcess_ErrCode OH_Ability_ChildProcessConfigs_SetIsolationUid(
    Ability_ChildProcessConfigs *c, bool enabled)
{ (void)c; (void)enabled; return NCP_ERR_NOT_SUPPORTED; }
Ability_NativeChildProcess_ErrCode OH_Ability_StartNativeChildProcessWithConfigs(
    const char *entry, NativeChildProcess_Args args, Ability_ChildProcessConfigs *c, int32_t *pid)
{ (void)entry; (void)args; (void)c; (void)pid; return NCP_ERR_NOT_SUPPORTED; }

static void *RunThread(void *marker) { return marker; }

int DshRunPythonJob(const DshPythonJob *job)
{
    bool tree = !strncmp(job->argv[0], "tree-", 5);
    if (!job->enforce_confinement || DshImportWorkspaceAt(job->snapshot_fd, job->workspace_fd, job->relative_cwd)) return 101;
    close(job->snapshot_fd);
    if (DshRestrictNativeJob(job->workspace_fd, job->scratch_fd, job->python_home,
            DshRunPythonJob, job->writable_workspace, tree)) return 102;
    close(job->workspace_fd);
    if (getenv("DSH_AMBIENT_FIXTURE") || strcmp(getenv("EXPLICIT_FIXTURE"), "accepted")) return 103;
    int file = open("input.bin", O_RDONLY);
    char byte;
    if (file < 0 || read(file, &byte, 1) != 1 || byte != 'D') return 104;
    close(file);
    if (open(job->argv[1], O_RDONLY) != -1 || errno != EACCES) return 105;
    file = open("output.bin", O_WRONLY | O_CREAT | O_EXCL, 0600);
    if (job->writable_workspace != (file >= 0)) return 106;
    if (file >= 0) close(file);
    if (!tree && (fork() != -1 || errno != EPERM)) return 107;
    if (socket(AF_INET, SOCK_STREAM, 0) != -1 || errno != EPERM) return 108;
    if (kill(getppid(), 0) != -1 || errno != EPERM) return 109;
    if (setresuid(getuid(), geteuid(), getuid()) != -1 || errno != EPERM) return 120;
    if (shmget(IPC_PRIVATE, 4096, IPC_CREAT | 0600) != -1 || errno != EPERM) return 113;
    pthread_t thread;
    void *thread_result;
    if (pthread_create(&thread, NULL, RunThread, &byte) || pthread_join(thread, &thread_result)
        || thread_result != &byte) return 119;
    file = openat(job->scratch_fd, "job-scratch.bin", O_WRONLY | O_CREAT | O_EXCL, 0600);
    if (file < 0) return 112;
    close(job->scratch_fd);
    close(file);
    if (tree) {
        int pair[2];
        if (socketpair(AF_UNIX, SOCK_SEQPACKET, 0, pair)) return 114;
        if (syscall(SYS_clone, CLONE_PARENT | SIGCHLD, 0, 0, 0, 0) != -1 || errno != EPERM) return 115;
        pid_t child = fork();
        if (child == 0) {
            close(pair[0]);
            int still_confined = getpgrp() == getpgid(getppid())
                && setsid() == -1 && errno == EPERM && setpgid(0, 0) == -1 && errno == EPERM
                && open(job->argv[1], O_RDONLY) == -1 && errno == EACCES;
            if (write(pair[1], still_confined ? "Y" : "N", 1) != 1) _exit(116);
            pause();
            _exit(117);
        }
        close(pair[1]);
        if (child < 0 || read(pair[0], &byte, 1) != 1 || byte != 'Y') return 118;
        close(pair[0]);
    }
    if (write(job->ready_fd, "R", 1) != 1 || close(job->ready_fd)) return 110;
    if (!strcmp(job->argv[0], "tree-cancel")) pause();
    if (!strcmp(job->argv[0], "tree-exit")) return 23;
    if (!strcmp(job->argv[0], "blocked")) pause();
    if (!strcmp(job->argv[0], "output")) return 0;
    char input[4];
    if (read(0, input, sizeof(input)) != sizeof(input) || write(1, input, sizeof(input)) != sizeof(input)
        || write(2, "separate\n", 9) != 9) return 111;
    return 17;
}

int main(int argc, char *argv[])
{
    if (argc != 5 && argc != 6) return 127;
    if (setenv("DSH_AMBIENT_FIXTURE", "secret", 1)) return 127;
    int descriptors[] = {open(argv[1], O_RDONLY), open(argv[2], O_RDONLY), dup(0), dup(1), dup(2), atoi(argv[3]),
        argc == 6 ? atoi(argv[5]) : -1};
    char *names[] = {"config", "workspace", "stdin", "stdout", "stderr", "control", "result"};
    NativeChildProcess_Fd fds[7], *head = NULL;
    for (int index = 0; index < argc + 1; index++) {
        if (descriptors[index] < 3) return 127;
        fds[index] = (NativeChildProcess_Fd){.fdName = names[index], .fd = descriptors[index], .next = head};
        head = &fds[index];
    }
    NativeChildProcess_Args arguments = {.entryParams = argv[4], .fdList = {.head = head}};
    DshIsolatedPythonMain(arguments);
    return 127;
}
'''

IEC_WORKER = r'''
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

int DshRunIecCommand(const char *const catalog[], size_t count, int argc, char *const argv[], int ready)
{
    if (count < 2 || argc != 3 || strcmp(catalog[0], argv[0]) || getenv("DSH_AMBIENT_FIXTURE")) return 101;
    int input = open("input.bin", O_RDONLY);
    char byte;
    if (input < 0 || read(input, &byte, 1) != 1 || byte != 'D') return 102;
    close(input);
    if (open(argv[2], O_RDONLY) != -1 || errno != EACCES ||
        open(catalog[0], O_WRONLY) != -1 || errno != EACCES ||
        socket(AF_INET, SOCK_STREAM, 0) != -1 || errno != EPERM) return 103;
    if (write(ready, "R", 1) != 1 || close(ready)) return 104;
    pid_t descendant = fork();
    if (descendant < 0) return 105;
    if (descendant == 0 || !strcmp(argv[1], "blocked")) {
        for (;;) pause();
    }
    char payload[4];
    if (read(0, payload, sizeof(payload)) != sizeof(payload) || write(1, payload, sizeof(payload)) != sizeof(payload)
        || write(2, "separate\n", 9) != 9) return 106;
    return 17;
}
'''


def read_frame(channel):
    frame = b''
    while len(frame) < 8:
        part = channel.recv(8 - len(frame))
        if not part:
            raise EOFError(f'closed after {len(frame)} frame bytes')
        frame += part
    return struct.unpack('<ii', frame)


def run_case(test, program, data, mode, *, cancel=False, malformed=False, same_uid=False, outputs=False, tree=False,
             shell=False):
    with tempfile.TemporaryDirectory(prefix='dsh-python-supervisor-') as temporary:
        root = Path(temporary)
        pool = root / 'scratch'
        pool.mkdir(mode=0o700)
        secret = root / 'other-session.txt'
        secret.write_bytes(b'synthetic')
        config = root / 'config'
        name = 'blocked' if cancel else 'output' if outputs else 'python3'
        if tree:
            name = 'tree-cancel' if cancel else 'tree-exit'
        fields = ['dsh-python-job-2', str(data), str(pool), '', mode, '1', str(data),
                  '2', name, str(secret), '1', 'EXPLICIT_FIXTURE=accepted']
        if shell:
            fields[0] = 'dsh-iec-job-1'
            fields[7:9] = ['3', 'sh', name]
        config.write_bytes(('\0'.join(fields) + '\0').encode() if not malformed else b'invalid')
        work = root / 'snapshot'
        work.write_bytes(b'DSHWS1\n' + struct.pack('>BHI', 2, 9, 1) + b'input.binD' + bytes(7))
        owner, child = socket.socketpair()
        receiver, sender = socket.socketpair()
        with owner, child, receiver, sender:
            owner.settimeout(5)
            receiver.settimeout(5)
            uid = os.getuid() + (0 if same_uid else 1)
            command = [program, config, work, str(child.fileno()), str(uid)]
            channels = (child.fileno(),)
            if outputs:
                command.append(str(sender.fileno()))
                channels += (sender.fileno(),)
            with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  pass_fds=channels, env={**os.environ, 'LD_LIBRARY_PATH': str(data)}) as process:
                child.close()
                sender.close()
                try:
                    if same_uid:
                        test.assertEqual(process.communicate(timeout=5), (b'', b''))
                        test.assertEqual(process.returncode, 125)
                    else:
                        owner.sendall(b'S')
                        if malformed:
                            test.assertEqual(read_frame(owner), (3, 22))
                            test.assertEqual(process.communicate(timeout=5), (b'', b''))
                            test.assertEqual(process.returncode, 125)
                        else:
                            test.assertEqual(read_frame(owner), (1, 0))
                            if cancel:
                                owner.sendall(b'K')
                                test.assertEqual(read_frame(owner), (2, -9))
                                test.assertEqual(process.communicate(timeout=5), (b'', b''))
                            elif tree:
                                test.assertEqual(read_frame(owner), (2, 23))
                                test.assertEqual(process.communicate(timeout=5), (b'', b''))
                            elif outputs:
                                result = b''
                                while part := receiver.recv(4096):
                                    result += part
                                test.assertTrue(result.startswith(b'DSHWS1\n'))
                                test.assertTrue(result.endswith(bytes(7)))
                                test.assertIn(b'input.binD', result)
                                test.assertIn(b'output.bin', result)
                                test.assertEqual(read_frame(owner), (2, 0))
                                test.assertEqual(process.communicate(timeout=5), (b'', b''))
                            else:
                                output = process.communicate(b'\0\xff42', timeout=5)
                                test.assertEqual(read_frame(owner), (2, 17))
                                test.assertEqual(output, (b'\0\xff42', b'separate\n'))
                            test.assertEqual(process.returncode, 0)
                finally:
                    if process.poll() is None:
                        owner.close()
                        process.kill()
                        process.wait(timeout=5)
        test.assertEqual(list(pool.iterdir()), [])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--sdk-native', required=True, type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='dsh-python-compile-') as working:
        working = Path(working)
        sdk_header = working / 'includes/AbilityKit'
        sdk_header.mkdir(parents=True)
        (sdk_header / 'native_child_process.h').symlink_to(
            args.sdk_native.resolve() / 'sysroot/usr/include/AbilityKit/native_child_process.h')
        source_file = working / 'test.c'
        source_file.write_text(WORKER)
        executable = working / 'supervise'
        target = subprocess.check_output(['cc', '-dumpmachine'], text=True).strip()
        subprocess.run([args.sdk_native.resolve() / 'llvm/bin/clang', '--target=' + target,
                        '-std=c11', '-Wall', '-Wextra', '-Werror', '-Wl,--export-dynamic',
                        '-I', SOURCE, '-I', sdk_header.parent,
                        '-idirafter', args.sdk_native.resolve() / 'sysroot/usr/include', source_file,
                        SOURCE / 'python_job_policy.c', SOURCE / 'python_ncp.c',
                        SOURCE / 'workspace_snapshot.c', '-ldl', '-pthread', '-o', executable], check=True)
        mock = working / 'iec.c'
        mock.write_text(IEC_WORKER)
        subprocess.run(['cc', '-std=gnu11', '-Wall', '-Wextra', '-Werror', '-fPIC', '-shared', mock,
                        '-o', working / 'libdsh_iec_job.so'], check=True)
        subprocess.run([args.sdk_native.resolve() / 'llvm/bin/clang', '--target=' + target,
                        '-std=gnu11', '-Wall', '-Wextra', '-Werror', '-fPIC', '-shared',
                        '-I', sdk_header.parent, '-idirafter', args.sdk_native.resolve() / 'sysroot/usr/include',
                        SOURCE / 'iec-child.c', SOURCE / 'python_job_policy.c', SOURCE / 'workspace_snapshot.c',
                        '-ldl', '-o', working / 'libdsh_iec_child.so'], check=True)
        suite = unittest.TestSuite()
        for mode, flags in [('read-only', {}), ('workspace-write', {}), ('workspace-write', {'outputs': True}),
                            ('workspace-write', {'cancel': True}),
                            ('read-only', {'tree': True}), ('read-only', {'tree': True, 'cancel': True}),
                            ('read-only', {'malformed': True}), ('read-only', {'same_uid': True}),
                            ('read-only', {'shell': True}), ('workspace-write', {'shell': True, 'cancel': True})]:
            suite.addTest(unittest.FunctionTestCase(
                lambda mode=mode, flags=flags: run_case(unittest.TestCase(), executable, working, mode, **flags),
                description=str((mode, flags))))
        return 0 if unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful() else 1


if __name__ == '__main__':
    raise SystemExit(main())
