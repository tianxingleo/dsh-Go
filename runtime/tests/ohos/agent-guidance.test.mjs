import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

globalThis[Symbol.for('dsh.go.ohos.sim')] = true;
const base = join(resolve(process.env.DSH_PREFIX), 'node_modules/@deepseek-ai');
const load = name => import(pathToFileURL(join(base, name, 'lib/index.js')));
const { Context } = await load('cordis');
const { SystemPrompt, renderContextSnapshot, renderPrompt } = await load('dsh-system-prompt');
const { apply: bash } = await load('dsh-tool-bash');
const { apply: office } = await load('dsh-skill-office');
const { default: OhSubprocessRuntime } = await import('../../ohos/process/index.mjs');

test('the real prompt registry refreshes required execution guidance without starting a VM', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-harmony-guidance-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(SystemPrompt, {});
  await ctx.plugin(OhSubprocessRuntime, { workspaceRoots: [directory] });
  ctx.systemPrompt.suppressRuntimeContext();
  const assembly = await ctx.systemPrompt.assemble();
  assert.match(renderPrompt(assembly), /HarmonyOS execution policy/);
  assert.match(renderPrompt(assembly), /Prefer approved HarmonyOS native tools/);
  assert.match(renderPrompt(assembly), /Linux-specific software, packages, or command behavior/);
  assert.match(renderPrompt(assembly), /Do not retry on another backend/);
  assert.match(renderPrompt(assembly), /Do not start or probe the VM when the user only asks about the local environment/);
  assert.match(renderPrompt(assembly), /does not establish its backend/);
  assert.match(renderPrompt(assembly), /does not establish an allowlist/);
  assert.match(renderContextSnapshot(assembly), /Local execution on HarmonyOS/);
  assert.match(renderContextSnapshot(assembly), /native toolkit is unavailable/);
  assert.match(renderContextSnapshot(assembly), /unavailable for command dispatch/);
  assert.equal(ctx.subprocess.linux.status().attemptId, null);
  t.mock.method(ctx.subprocess.linux, 'agentExecutionStatus', () => ({
    backend: 'QEMU ARM64', routable: true, ready: false, sharing: null, network: 'offline',
  }));
  const refresh = () => renderContextSnapshot(ctx.systemPrompt.refreshContext(assembly));
  assert.match(refresh(), /QEMU ARM64: can be started/);
  assert.doesNotMatch(refresh(), /run native Python|`iec -c/);
  const status = t.mock.method(ctx.subprocess, 'nativeToolStatus', () => ({
    installed: true, available: false, commands: ['iec', 'python3', 'curl', 'ssh'],
    unavailableReason: 'isolation-probe-failed', bundledPythonModules: ['numpy', 'openpyxl'],
  }));
  assert.match(refresh(), /IEC tools found in the installed app: iec, python3, curl, ssh/);
  assert.match(refresh(), /did not pass the IEC isolation probe/);
  assert.match(refresh(), /installed but unavailable/);
  assert.match(refresh(), /can also report Linux in sys\.platform/);
  assert.match(refresh(), /Do not use a Python probe for an inventory-only question/);
  assert.match(refresh(), /bundled with the native Python only: numpy, openpyxl/);
  assert.doesNotMatch(refresh(), /run native Python directly|Use `iec -c/);
  status.mock.restore();
  const baseCapabilities = ctx.subprocess.capabilities;
  ctx.subprocess.capabilities = { ...baseCapabilities, nativeCommands: ['iec'],
    pluginProcesses: { ...baseCapabilities.pluginProcesses, nativePython: true } };
  assert.match(refresh(), /run native Python directly with `python3`/);
  assert.match(refresh(), /`iec -c/);
  t.mock.method(ctx.subprocess.linux, 'executionStrategy', () => 'linux-first');
  assert.match(refresh(), /Linux first. Ordinary external commands may be routed to the VM/);
  assert.match(refresh(), /linux cat \/etc\/os-release/);
  assert.match(refresh(), /networking is offline/);
  t.mock.method(ctx.subprocess.linux, 'agentExecutionStatus', () => ({
    backend: 'QEMU ARM64', routable: true, ready: true, sharing: false, network: 'nat',
  }));
  assert.match(refresh(), /Bash tool needs for guest dispatch/);
  t.mock.method(ctx.subprocess.linux, 'executionStrategy', () => 'native-only');
  assert.match(refresh(), /VM dispatch is disabled by the native-only policy/);
  assert.doesNotMatch(refresh(), /linux cat/);
  assert.equal(ctx.subprocess.linux.status().attemptId, null);
  let definition;
  const registerBash = () => bash({
    shell: {},
    get: key => ctx.get(key),
    systemPrompt: { section() {}, getSectionOrder: () => 0 },
    tools: { register: tool => { definition = tool; } },
  }, { enableRunInBackground: false });
  registerBash();
  assert.match(definition.description, /Prefer approved HarmonyOS native tools/);
  assert.match(definition.description, /`python3`/);
  assert.match(definition.description, /`iec -c/);
  assert.match(definition.description, /linux <command>/);
  assert.match(definition.description, /read-only or workspace-write grant/);
  assert.match(definition.description, /danger-full-access session, HarmonyOS Bash uses workspace-write confinement/);
  assert.doesNotMatch(definition.description, /没有系统进程/);
  ctx.subprocess.capabilities = baseCapabilities;
  registerBash();
  assert.doesNotMatch(definition.description, /`python3`|`iec -c/);
  globalThis[Symbol.for('dsh.go.ohos.sim')] = false;
  try {
    registerBash();
    assert.doesNotMatch(definition.description, /local HarmonyOS/);
  } finally {
    globalThis[Symbol.for('dsh.go.ohos.sim')] = true;
  }
});

test('the bundled Office provider serves HarmonyOS workflows and preserves desktop content', async () => {
  let provider;
  const ctx = {
    skills: { registerProvider: register => { provider = register(); } },
    get: key => key === 'subprocess' ? OhSubprocessRuntime.prototype : undefined,
  };
  office(ctx, { cli: false });
  const candidates = await provider.list();
  const read = async name => (await provider.get(candidates.find(item => item.name === name), {})).content;
  for (const [name, module] of [['docx', 'docx'], ['xlsx', 'openpyxl'], ['pptx', 'pptx']]) {
    const content = await read('office-' + name);
    assert.ok(content.includes(`python3 -c "import ${module}"`));
    assert.ok(content.includes(`linux python3 -c "import ${module}"`));
    assert.doesNotMatch(content, /load_workspace_dependencies/);
  }
  assert.match(await read('office-export-pdf'), /linux libreoffice --headless --convert-to pdf/);
  assert.match(await read('office-render'), /linux pdftoppm/);
  assert.match(await read('office-recalculate'), /refreshed cached values/);
  globalThis[Symbol.for('dsh.go.ohos.sim')] = false;
  try {
    assert.match(await read('office-docx'), /load_workspace_dependencies/);
    assert.match(await read('office-render'), /LibreOffice Kit is disabled/);
  } finally {
    globalThis[Symbol.for('dsh.go.ohos.sim')] = true;
  }
});
