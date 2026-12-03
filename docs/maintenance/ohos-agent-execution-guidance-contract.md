# 鸿蒙本机执行提示

- 系统提示和 Bash 工具都从 `runtime/ohos/process/agent-guidance.mjs` 取执行规则。自动和仅原生模式优先使用当前文件授权允许的原生工具。Linux 优先模式仍按用户设置路由外部命令。
- 执行上下文在组装和刷新时读取设备的后端能力、执行策略和 Linux 状态。仅展示当前检测到的原生 Python 与 IEC Shell。检查本机环境时读取这份上下文，不为列举命令主动启动虚拟机。
- 当前上下文分别列出安装包中的 IEC 命令、原生 Python 模块文件和设备可执行状态。模块文件只说明随包交付，导入结果以实际选中的解释器为准。
- 裸命令的名称和版本不能证明实际后端。原生隔离命令接受适用的 `read-only` 或 `workspace-write` 授权。`danger-full-access` 会话的鸿蒙 Bash 按当前会话授权根签发 `workspace-write` 作业票据，仍可使用原生隔离；文件权限和联网审批继续各自校验。按原审批执行，拒绝后不可改用其它后端绕过。
- 鸿蒙 Office 技能首先在选定后端检查依赖。一个解释器缺少依赖，只能说明该解释器的状态。依赖 Linux 的转换任务必须先确认虚拟机与工作区授权。
- `ohos-agent-execution-guidance.diff` 仅加入鸿蒙目标。`runtime/tests/ohos/agent-guidance.test.mjs` 通过实际提示词组装和工具注册覆盖能力有无、策略切换、Office 技能和非鸿蒙对照。
