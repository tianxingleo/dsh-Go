import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import { CommandRouter } from '../../ohos/process/command-router.mjs';
import { createIecBackend } from '../../ohos/process/iec-backend.mjs';
import { createIsolatedPythonBackend } from '../../ohos/process/python-backend.mjs';

function session() {
  const ended = Promise.withResolvers();
  return {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    done: ended.promise, complete: ended.resolve, cancellations: [],
    terminate(graceMs) { this.cancellations.push(graceMs); },
  };
}

function fixture(confinement = ['workspace-write'], concurrency = 1, createNetworkGrant) {
  const jobs = [];
  const first = Promise.withResolvers();
  const bridge = {
    contract: 'dsh-iec-1', confinement, commands: ['sh', 'python3', 'curl'],
    async start(spec) {
      spec.signal.throwIfAborted();
      const job = session();
      jobs.push({ spec, job });
      first.resolve({ spec, job });
      return job;
    },
    async dispose() {},
  };
  return { jobs, first: first.promise, backend: createIecBackend({ bridge, concurrency, createNetworkGrant }) };
}

const stdio = { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' };
const spec = (argv, cwd, extra) => ({ argv, cwd, graceMs: 100, stdio, ...extra });

test('an approved IEC shell gets binary input/output, two streams and an actual exit status', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-iec-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { backend, jobs } = fixture();
  const router = new CommandRouter({ workspaceRoots: [root] }, { iec: backend });
  t.after(() => router.dispose());
  const policy = { mode: 'workspace-write', workspaceRoot: root };
  const argv = router.prepare(['iec', '-c', 'test -f input | wc -l'], policy);
  const handle = router.spawn(spec(argv, root, { env: { LANG: 'C.UTF-8' } }));
  await handle.started;
  assert.throws(() => router.spawn(spec(argv, root)), { code: 'ERR_OHOS_INVALID_CONFINEMENT' });
  const job = jobs[0].job;
  const stdin = buffer(job.stdin), stdout = buffer(handle.stdout), stderr = buffer(handle.stderr);
  const bytes = Buffer.from([0, 0xff, 0x80, 0x0a]);
  handle.stdin.end(bytes);
  assert.deepEqual(await stdin, bytes);
  assert.deepEqual(jobs[0].spec.argv, ['sh', '-c', 'test -f input | wc -l']);
  assert.deepEqual(jobs[0].spec.env, { LANG: 'C.UTF-8' });
  assert.equal(jobs[0].spec.policy.mode, 'workspace-write');
  assert.equal(jobs[0].spec.network, undefined);
  job.complete({ exitCode: 7 });
  job.stdout.end(bytes);
  job.stderr.end('error tail');
  assert.deepEqual(await handle.done, { exitCode: 7, signal: null });
  assert.deepEqual(await stdout, bytes);
  assert.equal((await stderr).toString(), 'error tail');
});

test('the owner may grant one job a network capability that is revoked as soon as it is cancelled', async () => {
  const revocation = new AbortController();
  const grant = { close() { revocation.abort(); } };
  const policy = { mode: 'workspace-write' };
  const { jobs, backend } = fixture(undefined, 1, approved => {
    assert.equal(approved, policy);
    return grant;
  });
  const argv = backend.prepare(['curl'], policy);
  const handle = backend.spawn(spec(argv, '/tmp'));
  await handle.started;
  assert.equal(jobs[0].spec.network, grant);
  assert.equal(revocation.signal.aborted, false);
  handle.terminate();
  assert.equal(revocation.signal.aborted, true);
  const { job } = jobs[0];
  job.stdout.end();
  job.stderr.end();
  job.complete({ signal: 15 });
  assert.deepEqual(await handle.done, { exitCode: null, signal: 'SIGTERM' });
  await backend.dispose();
});

test('native Python needs verified confinement and consumes only the original grant', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-iec-python-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { backend, jobs } = fixture();
  const linux = { capabilities: { confinement: ['read-only', 'workspace-write'] }, prepare: value => value, async dispose() {} };
  const python = createIsolatedPythonBackend(backend);
  const router = new CommandRouter({ workspaceRoots: [root] }, { iec: backend, nativePython: python, linux });
  t.after(() => router.dispose());
  assert.equal(router.select(['python3']), linux);
  assert.equal(router.select(['python3'], { mode: 'read-only' }), linux);
  assert.equal(router.select(['/untrusted/python3'], { mode: 'workspace-write' }), linux);
  assert.throws(() => router.select(['iec'], { mode: 'read-only' }), { code: 'ERR_OHOS_BACKEND_CONFINEMENT' });
  assert.throws(() => backend.spawn(spec(['curl'], root,
    { policy: { mode: 'workspace-write', workspaceRoot: root } })), { code: 'ERR_OHOS_BACKEND_CONFINEMENT' });
  const argv = router.prepare(['pip', 'list'], { mode: 'workspace-write', workspaceRoot: root });
  const handle = router.spawn(spec(argv, root));
  await handle.started;
  assert.deepEqual(jobs[0].spec.argv, ['python3', '-m', 'pip', 'list']);
  jobs[0].job.stdout.end();
  jobs[0].job.stderr.end();
  jobs[0].job.complete({ exitCode: 0 });
  assert.deepEqual(await handle.done, { exitCode: 0, signal: null });
});

test('queued cancellation never starts a job and active cancellation waits for the final output', async () => {
  const { backend, jobs } = fixture();
  const policy = { mode: 'workspace-write', workspaceRoot: '/fixture' };
  const run = extra => backend.spawn(spec(backend.prepare(['iec'], policy), '/fixture', extra));
  const first = run();
  await first.started;
  const queued = run();
  queued.terminate();
  await assert.rejects(queued.started, { code: 'ERR_OHOS_NOT_STARTED' });
  assert.deepEqual(await queued.done, { exitCode: null, signal: 'SIGTERM' });
  const expired = run({ timeoutMs: 10 });
  await assert.rejects(expired.done, { code: 'ERR_OHOS_IEC_TIMEOUT' });
  assert.equal(jobs.length, 1);
  const closed = backend.dispose();
  assert.deepEqual(jobs[0].job.cancellations, [100]);
  assert.equal(await first.waitForExit(AbortSignal.abort()), false);
  const settled = Promise.race([closed.then(() => true), Promise.resolve(false)]);
  assert.equal(await settled, false);
  jobs[0].job.complete({ exitCode: 143, signal: 15 });
  jobs[0].job.stdout.end();
  jobs[0].job.stderr.end();
  assert.deepEqual(await first.done, { exitCode: null, signal: 'SIGTERM' });
  await closed;
});

test('routing applies the current user strategy without starting an unapproved native job', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-iec-strategy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { backend } = fixture();
  let strategy = 'auto', available = true;
  const linux = {
    capabilities: { confinement: ['workspace-write'] },
    isAvailable: () => available,
    prepare: argv => argv,
    async dispose() {},
  };
  const router = new CommandRouter({ workspaceRoots: [root] }, { iec: backend, linux, executionStrategy: () => strategy });
  t.after(() => router.dispose());
  const argv = ['python3', '-V'], policy = { mode: 'workspace-write', workspaceRoot: root };
  assert.equal(router.select(argv), linux);
  assert.equal(router.select(argv, policy), backend);
  strategy = 'linux-first';
  assert.equal(router.select(argv, policy), linux);
  available = false;
  assert.equal(router.select(argv, policy), backend);
  strategy = 'native-only';
  assert.equal(router.select(['apt'], policy), undefined);
  assert.equal(router.select(argv, policy), backend);
});

test('an approved virtual shell forwards a native tool with the original workspace authority', { timeout: 10000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-iec-statement-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { backend, first } = fixture();
  const router = new CommandRouter({ workspaceRoots: [root] }, { iec: backend, executionStrategy: () => 'native-only' });
  t.after(() => router.dispose());
  const policy = { mode: 'workspace-write', workspaceRoot: root };
  const argv = router.prepare(['bash', '-c', 'python3 -V'], policy);
  const shell = router.spawn(spec(argv, root, { stdio: { ...stdio, stdin: 'ignore' } }));
  const stdout = buffer(shell.stdout), stderr = buffer(shell.stderr);
  const started = await first;
  assert.deepEqual(started.spec.argv, ['python3', '-V']);
  assert.deepEqual(started.spec.policy, policy);
  started.job.stdout.end('native interpreter\n');
  started.job.stderr.end();
  started.job.complete({ exitCode: 0 });
  assert.equal((await shell.done).exitCode, 0);
  assert.equal((await stdout).toString(), 'native interpreter\n');
  assert.equal((await stderr).length, 0);
});
