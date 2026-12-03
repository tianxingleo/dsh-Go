import { existsSync } from 'node:fs';
import { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess';
import { OutputCollector } from '@deepseek-ai/dsh-subprocess-local/output';
import { CommandRouter, bindPluginCommands } from './command-router.mjs';
import { createChildProcessFacade } from './plugin-process.mjs';
import { createLinuxCommandBackend } from './linux-backend.mjs';
import { createIsolatedPythonBackend } from './python-backend.mjs';
import { openNativeNetworkGrant, openNativePythonOwner } from './python-native-owner.mjs';
import { createLinuxControl, registerLinuxControlRoutes } from '../linux/control.mjs';
import { createIecBackend } from './iec-backend.mjs';
import { loadNativeIecBridge, nativeToolStatus } from './iec-native.mjs';

import { adaptOfficeSkill, agentExecutionPolicy, renderBashRuntimeDescription, renderAgentExecutionContext } from './agent-guidance.mjs';

export default class OhSubprocessRuntime extends SubprocessRuntime {
  constructor(ctx, config = {}) {
    if (process.platform !== 'openharmony' && globalThis[Symbol.for('dsh.go.ohos.sim')] !== true) throw new Error('鸿蒙虚拟进程后端只能由鸿蒙 profile 或仿真显式启用');
    super(ctx);
    const onSpillFailure = error => ctx.logger.error('鸿蒙虚拟进程无法保留完整输出', error);
    this.linux = existsSync(new URL('../linux/disabled.json', import.meta.url)) ? undefined : createLinuxControl();
    const python = openNativePythonOwner(ctx.logger);
    const nativeTools = loadNativeIecBridge(commands => openNativePythonOwner(ctx.logger, commands),
      openNativeNetworkGrant());
    this.backend = new CommandRouter({ ...config, onSpillFailure }, {
      linux: this.linux && (roots => createLinuxCommandBackend({ control: this.linux, ...roots, onSpillFailure })),
      executionStrategy: () => this.linux?.executionStrategy?.() ?? 'auto',
      nativePython: python && (temporaryRoot => createIsolatedPythonBackend(createIecBackend({
          bridge: python, createNetworkGrant: python.createNetworkGrant,
          createCollector: (mode, label) => new OutputCollector(mode.maxBytes, label,
            mode.spill && { dir: temporaryRoot, maxBytes: mode.spill.maxBytes, onFailure: onSpillFailure }),
        }), { packages: true })),
      iec: nativeTools && (temporaryRoot => createIecBackend({
        bridge: nativeTools,
        createNetworkGrant: nativeTools.createNetworkGrant,
        createCollector: (mode, label) => new OutputCollector(mode.maxBytes, label, mode.spill && {
          maxBytes: mode.spill.maxBytes, dir: temporaryRoot, onFailure: onSpillFailure,
        }),
        concurrency: 1,
      })),
    });
    this.pluginProcess = createChildProcessFacade(spec => this.backend.spawnPlugin(spec));
    this.capabilities = this.backend.capabilities;
    ctx.inject(['systemPrompt'], promptCtx => {
      promptCtx.systemPrompt.section({
        name: 'app:harmony-execution-policy',
        order: 90,
        interpolate: false,
        text: agentExecutionPolicy,
      });
      promptCtx.systemPrompt.context({
        name: 'app:harmony-execution',
        order: 90,
        required: true,
        interpolate: false,
        text: () => renderAgentExecutionContext(
          this.capabilities, this.backend.executionStrategy(), this.linux?.agentExecutionStatus() ?? { routable: false },
          this.nativeToolStatus(), openNativeNetworkGrant() !== undefined),
      });
    });
    if (this.linux) {
      ctx.inject(['webServer'], webCtx => registerLinuxControlRoutes(webCtx, this.linux));
      ctx.effect(() => () => this.linux.shutdown(), 'ohos Linux joined shutdown');
    }
    ctx.effect(() => () => this.backend.dispose(), 'ohos subprocess teardown');
    ctx.effect(() => bindPluginCommands(this.backend), 'ohos plugin command binding');
  }
  nativeToolStatus() { return nativeToolStatus(); }
  get temporaryRoot() { return this.backend.temporaryRoot; }
  get bashRuntimeDescription() {
    return renderBashRuntimeDescription(this.capabilities, typeof globalThis[Symbol.for('dsh.go.ohos.native-network-approval')] === 'function');
  }
  adaptOfficeSkill(name, content) { return adaptOfficeSkill(name, content); }
  spawn(spec) { return this.backend.spawn(spec); }
  prepare(...args) { return this.backend.prepare(...args); }
  resolveExecutable(...args) { return this.backend.resolveExecutable(...args); }
  terminalEnvironment(...args) { return this.backend.terminalEnvironment(...args); }
  spawnTerminal(...args) { return this.backend.spawnTerminal(...args); }
}
