const nativeScope = 'Isolated native jobs require a read-only or workspace-write grant that the backend accepts. In a danger-full-access session, HarmonyOS Bash uses workspace-write confinement for the current authorized workspace, so eligible commands can still use native isolation. The session setting does not grant access outside that workspace or authorize networking. A bare command may be routed to a different backend.';

const nativeFirst = 'Prefer approved HarmonyOS native tools for supported tasks in Automatic and Native only. In Automatic, use the Linux VM only for Linux-specific software, packages, or command behavior, or when no approved local tool can complete the task and the VM is allowed for this workspace. Follow the current execution strategy shown in the HarmonyOS context.';

function nativeGuidance({ nativeCommands, pluginProcesses }) {
  const lines = [];
  if (nativeCommands.includes('python3') || pluginProcesses?.nativePython) {
    lines.push('In Automatic or Native only, run native Python directly with `python3` if the workspace grant supports it.');
  }
  if (nativeCommands.includes('iec')) {
    lines.push("Use `iec -c '…'` for a command that needs the isolated native mksh shell.");
  }
  return lines;
}

export function renderBashRuntimeDescription(capabilities, nativeNetworkApproval = false) {
  return [
    '',
    'On local HarmonyOS, use the built-in shell commands for basic workspace file operations.',
    nativeFirst,
    ...nativeGuidance(capabilities),
    nativeScope,
    ...(nativeNetworkApproval ? ['For supported native HTTPS or SSH jobs, pass the exact origins in `network_origins` and wait for approval.'] : []),
    "When the current context allows guest commands, use `linux <command>` to select the VM explicitly and `linux sh -c '…'` for guest pipelines and redirection.",
    'Each outer statement emits output on completion. Forwarded statements and pipelines buffer their result. The current tool approval and file scope apply to every backend.',
  ].join('\n');
}

export const agentExecutionPolicy = [
  '## HarmonyOS execution policy',
  'Start with workspace file tools and built-in shell commands for basic file operations.',
  nativeFirst,
  nativeScope,
  'For an environment overview, report the embedded HarmonyOS Node runtime, the built-in shell, the detected native toolkit, and the Linux VM separately. Read the current capability context first. Do not start or probe the VM when the user only asks about the local environment. The spelling, exit status, or version of a bare command does not establish its backend. Mark unverified capabilities as unverified.',
  'Report the configured VM networking mode separately from observed connectivity. A timeout or missing DNS configuration alone does not establish an allowlist. A missing Python package on one interpreter says nothing about other interpreters. Python running in the local ARM64 VM is still guest execution. Check imports on the backend that will run the script.',
  'Use the current tool approval and workspace grant. If a tool reports a policy denial, explain the restriction and request the appropriate approval. Do not retry on another backend to evade it.',
].join('\n');

export function renderAgentExecutionContext(capabilities, strategy, vm, toolkit, nativeNetworkApproval = false) {
  const native = [...new Set([...capabilities.nativeCommands, ...(capabilities.pluginProcesses?.nativePython ? ['python3'] : [])])];
  const strategyGuidance = {
    auto: 'Automatic. Prefer approved native tools. Start the VM only when needed.',
    'native-only': 'Native only. Use approved local tools.',
    'linux-first': 'Linux first. Ordinary external commands may be routed to the VM.',
  };
  const lines = [
    '## Local execution on HarmonyOS',
    `Execution strategy: ${strategyGuidance[strategy] ?? strategyGuidance.auto}`,
    native.length
      ? `Native tools available (subject to the current workspace grant): ${native.join(', ')}.`
      : 'The isolated native toolkit is unavailable on this device.',
    ...nativeGuidance(capabilities),
  ];
  if (toolkit?.installed && toolkit.commands.length) {
    lines.push(`IEC tools found in the installed app: ${toolkit.commands.join(', ')}.`);
    if (toolkit.unavailableReason === 'binding-load-failed') lines.push('The IEC binding could not load on this device.');
    if (toolkit.unavailableReason === 'isolation-probe-failed') {
      lines.push('The device did not pass the IEC isolation probe. These bundled commands are not currently runnable through IEC. Report them as installed but unavailable, even if a similarly named built-in or guest command succeeds.');
      if (toolkit.commands.includes('python3')) lines.push('A successful bare Python command can be a VM fallback. The native build can also report Linux in sys.platform. For a task that needs Python, check imports with the exact invocation that will run the script. Do not use a Python probe for an inventory-only question.');
    }
    if (toolkit.bundledPythonModules.length) {
      lines.push(`Modules bundled with the native Python only: ${toolkit.bundledPythonModules.join(', ')}. These files confirm packaging; check imports on the native interpreter before use.`);
    }
  }
  if (nativeNetworkApproval && native.includes('curl')) {
    lines.push('For HTTPS requests and Git HTTPS ref lookup, use `curl` or `iec-git ls-remote` and supply the exact HTTPS origins in `network_origins`. These requests can run through the host approval broker even when the native filesystem sandbox is unavailable.');
  }
  if (toolkit?.available && native.includes('iec-git')) lines.push('Use `iec-git` when the task needs native Git. Use bare `git` for ordinary workspace operations.');
  if (capabilities.nodeScripts !== 'none') {
    lines.push('Use bare `node` for local workspace scripts. If a task needs WebAssembly, verify it with `node -p "typeof WebAssembly"` before relying on it.');
  }
  if (strategy === 'native-only' || !vm.routable) {
    lines.push(strategy === 'native-only'
      ? 'VM dispatch is disabled by the native-only policy. Keep work local or explain the missing capability.'
      : `${vm.backend ?? 'The Linux VM'} is unavailable for command dispatch. If needed, ask the user to check the VM in Settings › Linux Environment.`);
  } else if (vm.sharing === false) {
    lines.push('This VM cannot share the App workspace, which the Bash tool needs for guest dispatch. Keep the task local or ask the user to choose a compatible workspace setup. The VM terminal has a separate private workspace.');
  } else {
    lines.push(`${vm.backend ?? 'The Linux VM'}: ${vm.ready ? 'ready' : 'can be started or is starting on demand'}. Use \`linux <command>\` for guest-only tools, and \`linux sh -c '…'\` for guest pipelines or redirection. Check the distribution with \`linux cat /etc/os-release\` before choosing a package manager. Use guest networking when a VM task needs network access.`);
    if (vm.network) lines.push(vm.network === 'nat'
      ? 'VM networking is set to NAT and follows the configured proxy policy. Confirm actual connectivity from the guest.'
      : 'VM networking is offline. If the task needs guest networking, ask the user to enable NAT.');
    if (vm.sharing === null) lines.push('Confirm workspace access from the guest before using local files.');
    lines.push('Probe guest dependencies on that same backend. Use `linux npm` or `linux python3 -m pip` for guest dependencies when available and approved. System package updates belong in VM management; guest installs do not change the app runtime.');
  }
  return lines.join('\n');
}

const officeImports = {
  'office-docx': ['docx', 'python-docx'],
  'office-xlsx': ['openpyxl', 'openpyxl'],
  'office-pptx': ['pptx', 'python-pptx'],
};

export function adaptOfficeSkill(name, content) {
  const dependency = officeImports[name];
  if (dependency) {
    const [module, library] = dependency;
    const setup = `### Python on local HarmonyOS

Use the approved session Bash tool and probe with \`python3 -c "import ${module}"\` in the task workdir. Run the workspace script with the same interpreter if the import succeeds. Prefer the approved native Python for ${library} in Automatic or Native only when the execution context lists it. In Linux first, a plain Python command can run in the guest. For a guest dependency, use \`linux python3 -c "import ${module}"\` and keep all steps on that guest interpreter. Confirm the VM can share the task workspace before passing it a local file. Use an existing environment first. If a dependency is missing, use a guest virtual environment only with the required approval and configured networking.`;
    return content.replace(/^[^\r\n]*load_workspace_dependencies[^\r\n]*$/m, setup);
  }
  if (name === 'office-render' || name === 'office-export-pdf' || name === 'office-recalculate') {
    const task = name === 'office-export-pdf'
      ? 'Export to PDF with the guest LibreOffice command: `linux libreoffice --headless --convert-to pdf --outdir <output-directory> <input-file>`. If the executable is named `soffice`, substitute that command. Verify the output exists, is nonempty and begins with `%PDF-`.'
      : name === 'office-recalculate'
        ? 'Recalculate in a new output directory with `linux libreoffice --headless --convert-to xlsx --outdir <output-directory> <input.xlsx>` (or `soffice`). Reopen the resulting workbook twice, with formulas enabled and in data-only mode, to check both formulas and their refreshed cached values. Preserve the original.'
        : 'Convert a copy to PDF with guest LibreOffice, then use an available guest renderer such as `linux pdftoppm` to generate the requested page images. Confirm the required renderer is installed and use an available image tool to view the outputs. State which pages were actually inspected. Use a task-private workspace directory for previews.';
    return `## Office operation on local HarmonyOS

The app has no bundled LibreOffice Kit. Use the currently authorized Linux VM only if it can access the task workspace. Check for the guest executable with \`linux sh -c 'command -v libreoffice || command -v soffice'\`. If conversion or viewing tools are absent, explain the missing dependency and use an authorized guest setup or a connected host if the user chooses. Do not run desktop sidecar installers in the app.

${task}

Pass paths as quoted arguments. Keep inputs and outputs within the authorized workspace, use a separate output directory and preserve the source. Deliver only the requested final files using the conversation's available file delivery mechanism.`;
  }
  return content;
}
