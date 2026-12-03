# 鸿蒙原生工具执行后端实施计划

## 基线与范围

以 DSH Go 鸿蒙发布标签 `v1.5.0-harmony.1`（`95f38e017ec549f95480b02540e21ce56c64fc7b`）为产品基线。`v1.5.0`（`f1e83213f41564decb1d544be84cc0ffd20db632`）是它的上游发布基线。计划文档在最新 `origin/main`（`25a869721be33bf3083c3f260550819ab388deca`）的独立工作树编写。主线与鸿蒙发布标签已分叉，实际实施分支需要保留鸿蒙发布标签上的 Linux 存储、网络和控制行为，并对照主线核对已有实现。Flutter UI、DeepSeek Harness 引擎及其 Node、插件、Skill、模型配置、远程连接和会话协议沿用现有实现。移植范围为执行服务、工具构建配方及运行时资源。 [鸿蒙标签](https://github.com/tianxingleo/dsh-go-for-harmonyos/tree/v1.5.0-harmony.1) · [本机引擎架构](../../architecture.md)

## 当前候选构建

应用接续已合并的 `ohos/linux-enhanced-layered`，基线为 `eb31609d`，应用版本沿用 `1.6.1`。兼容 HAP 保留 TinyEMU。以下接口由当前候选构建提供，后文记录上游分析、分阶段计划和各次验证。

- 在会话中授权目录后，直接使用 `python3` 或 `iec -c '…'`。原生 Shell 在独立 UID 和受限目录中执行 mksh、toybox 及签名包中的命令，由监管进程回收整组子进程。原生作业成功退出后按文件观察值写回新建、覆盖、移动和删除。移动先发布目标，再移除来源。发现冲突时停止提交并报告已经写回的路径。多个文件按顺序写回，外部编辑器可与单文件提交竞争。 [路由](../../../runtime/ohos/process/command-router.mjs) · [工作区写回](../../../runtime/ohos/process/python-native-owner.mjs)
- Bash 工具的 `network_origins` 接受明确的 `https://主机` 或 `ssh://主机:端口`。每次调用单独审批，HTTPS 使用随包 CA，SSH 使用工作区内提供的主机公钥。两种转发都使用鸿蒙宿主 DNS 并固定校验过的公网地址。支持批量 `curl -fsSL URL`、`git ls-remote URL`、`git clone --depth 1 URL` 和 `ssh -i 密钥 --known-hosts 主机公钥文件 user@host 命令`。SSH 使用 Dropbear 格式的客户端密钥，主机记录使用 Dropbear 识别的裸主机名格式。联网命令从 DSH 的 Bash 作业调用，`iec -c` 内的 Shell 管道保持离线。 [网络审批](../../../runtime/ohos/net/native-tool-approval.mjs) · [网络转发](../../../runtime/ohos/net/native-tool-broker.mjs) · [命令入口](../../../runtime/ohos/process/iec-native.mjs)
- `dsh-package python 包名 install 版本 SHA256 --wheel 文件名` 安装纯 Python wheel。审批来源包含 PyPI 以及实际分发文件所在的固定仓库。重启后，原生 Python 从该授权工作区对应的持久化包里导入模块。`npm install 包名@版本 --sha256 摘要` 安装纯 JS 包，`npm export 包名` 将当前版本复制到获准目录的 `node_modules`。依赖逐个安装，生命周期脚本保持关闭。通过 `dsh-package python 包名 rollback` 或 `npm rollback 包名` 恢复上一代。包存放在 `files/dsh-native-packages`，内置运行库更新不会覆盖它。 [持久化存储](../../../runtime/ohos/process/native-package-store.mjs) · [纯包安装器](../../../runtime/ohos/native-tools/install-pure.py)
- Git HTTPS 克隆接受单个目标分支、当前目录下的新文件夹以及完整或深度为 1 的历史。传输经过审批，Git 对象校验、写入和检出由隔离子进程里的原生 Git 完成。原生转发保留固定直连策略。需要自定义代理、完整 npm 解析、原生扩展安装或其他 Git 网络操作时使用已有兼容环境。 [IEC 网络命令](../../../runtime/ohos/process/iec-https.mjs)

未签名的兼容 HAP 使用构建号 `12031327`。严格 ArkTS 编译、原生库依赖检查和 HAP 全量审计通过，SDK 为 OpenHarmony API 26.0.0.38，HMS 接口使用类型存根。HAP SHA-256 为 `362f291c434f85fb0d0b4a52d104a00fb6e9a40864ac5046a8251780dc9d06e3`。兼容归档 `ohos-3fbc397e227d83f035f095ad` 的 12,729 个负载文件通过校验。无 TinyEMU 资源归档 `ohos-4732e9ea8fd72d96cc7814b2` 的 12,723 个负载文件通过 ZIP 往返校验。无 TinyEMU 构建目标沿用专门的 Flutter AOT 参数，设备签名、覆盖安装及真机验收留在最后。

宿主测试通过原生路由、工作区快照、包存储、取消、权限和原有 Node 插件回归。真实 HTTPS 转发取得 npm 元数据与 GitHub 仓库引用，并下载公开仓库的 Git 对象包。ARM64 仿真通过原生 Git 检出和文件读回、Dropbear 的主机密钥验证、标准流及退出状态。复测 PyPI 直连在构建环境中超时，PyPI 的元数据和分发地址转发由协议回归覆盖，真机需实际复测。

ARM64 CPython 安装测试 wheel 后，另一个新作业成功导入该包。原生安装器经受控 HTTPS 安装 npm 的 `is-number@7.0.0`，Node 成功导入。运行时归档、上次可用版本与恢复测试合计 100 项通过。Android 补丁目标、摘要和文件逐项与合并基线的 234 条记录一致，该分支与 `origin/main` 的既有差异沿用原分支。

## 源码核对

| 来源 | 已核对的版本或提交 | 对接结论 |
| --- | --- | --- |
| Guncat | `58d90582fa9f9af9e9b58b3b84d6a5495c078b7f`，根许可证 Apache-2.0 | 候选移植快照。IEC 会话接口、shell 封装和 Python runner 都以这一提交定位。 [源码](https://github.com/zhubowen-bot/Guncat-Work-for-hmos/tree/58d90582fa9f9af9e9b58b3b84d6a5495c078b7f) · [许可声明](https://github.com/zhubowen-bot/Guncat-Work-for-hmos/blob/58d90582fa9f9af9e9b58b3b84d6a5495c078b7f/THIRD_PARTY_NOTICES.md) |
| Guncat 内置 BetterSH / IEC | 来源记录列出 BetterSH `27d2440`、IEC `b1b89fa43b847167424420c33ff9b1b56cc43f08`，附 MIT 文本 | `exec_session.*`、会话终止和对应 Node-API（N-API）是内置副本的改动。移植以完整 Guncat 提交锁定这些文件，并逐文件核对许可证和版权声明。 [来源与修改](https://github.com/zhubowen-bot/Guncat-Work-for-hmos/blob/58d90582fa9f9af9e9b58b3b84d6a5495c078b7f/third_party/bettersh/VENDOR.md) · [IEC 基线提交](https://github.com/panedioic/iec/commit/b1b89fa43b847167424420c33ff9b1b56cc43f08) · [内置 IEC 许可证](https://github.com/zhubowen-bot/Guncat-Work-for-hmos/blob/58d90582fa9f9af9e9b58b3b84d6a5495c078b7f/third_party/bettersh/iec/LICENSE) |
| IEC 公开仓库 | `7b843cc680e0c735ef1ba4b4e61de42f2369e0d7`，该快照未找到整库许可证 | 该提交用来比对执行与加载架构。公开接口与 Guncat 内置版本不同，公开实现选择普通原生子进程模式，后续提交的分发权需要单独确认。 [源码树](https://github.com/panedioic/iec/tree/7b843cc680e0c735ef1ba4b4e61de42f2369e0d7) · [N-API 导出](https://github.com/panedioic/iec/blob/7b843cc680e0c735ef1ba4b4e61de42f2369e0d7/platform/ohos/har/src/main/cpp/napi_init.cpp#L934) · [子进程选项](https://github.com/panedioic/iec/blob/7b843cc680e0c735ef1ba4b4e61de42f2369e0d7/exec/exec_ncp.cpp#L194-L203) |
| DSH Go | Node `24.22.1`，已有 Python 构建目标 CPython `3.14.7` | `process/index.mjs` 生产装配注入 Linux。`CommandRouter` 预留 `nativePython`，同进程 Python 明确声明 `trustedOnly`，限制模式要求后端提供相应 `prepare` 能力。虚拟 shell 的转发按语句缓冲，插件 Node 与标准输入输出 MCP（stdio MCP）已有单独路径。 [路由](../../../runtime/ohos/process/command-router.mjs) · [Linux 路由](../../../runtime/ohos/linux/ROUTING.zh.md) · [Python 构建](../../../runtime/ohos/python/BUILD-OHOS.md) |

**Python。** Guncat 有两条路径。`guncat_py.cpp` 在应用进程中加载解释器，通过文件收发输入输出，并修改进程级工作目录和环境。`libpycmd.so` 的客户端 `python_entry.c` 通过 Unix 域套接字把请求交给 `py_runner.cpp`，后者派生作业进程，加载 `libpython3.12.so` 并调用 `Py_BytesMain`。客户端对管道输入先读完再发送，限 64 MiB，普通文件传路径。它可参考命令行语义，交互 stdin 和会话级权限需要 DSH 自己实现。`build-cpython-ohos.sh` 默认 `3.12.15`，IEC 的可选 Python 脚本默认 `3.12.14`。分别锁定实际选用的一条构建链。 [应用内执行](https://github.com/zhubowen-bot/Guncat-Work-for-hmos/blob/58d90582fa9f9af9e9b58b3b84d6a5495c078b7f/entry/src/main/cpp/python/guncat_py.cpp#L1220) · [客户端](https://github.com/zhubowen-bot/Guncat-Work-for-hmos/blob/58d90582fa9f9af9e9b58b3b84d6a5495c078b7f/third_party/bettersh/iec/scripts/optional/python_entry.c) · [runner](https://github.com/zhubowen-bot/Guncat-Work-for-hmos/blob/58d90582fa9f9af9e9b58b3b84d6a5495c078b7f/third_party/bettersh/iec/exec/py_runner.cpp) · [CPython 构建](https://github.com/zhubowen-bot/Guncat-Work-for-hmos/blob/58d90582fa9f9af9e9b58b3b84d6a5495c078b7f/tooling/python/build-cpython-ohos.sh)

**Shell。** 内置 IEC 的 `execStart` 返回作业句柄，`execPoll` 分开读两路输出，`execWrite` 和 `execCloseStdin` 处理输入，`execTerminate` 请求按作业终止，`execWait` 和 `execRelease` 处理回收。原 API 默认继承环境，并允许读到上限后丢弃后续输出。`IecRuntime.ets` 做启动器安装、并发排队、轮询、文本聚合，并记录了原生子进程路径的 cwd 和输入结束问题。`IecShellService.ets` 提供会话目录、CA 和工具结果格式。DSH 对接底层作业 API，自行处理字节流、显式环境、按实际退出结算与授权。 [会话接口](https://github.com/zhubowen-bot/Guncat-Work-for-hmos/blob/58d90582fa9f9af9e9b58b3b84d6a5495c078b7f/third_party/bettersh/iec/docs/exec-session.md) · [运行时封装](https://github.com/zhubowen-bot/Guncat-Work-for-hmos/blob/58d90582fa9f9af9e9b58b3b84d6a5495c078b7f/entry/src/main/ets/service/IecRuntime.ets#L844-L1085) · [Shell 服务](https://github.com/zhubowen-bot/Guncat-Work-for-hmos/blob/58d90582fa9f9af9e9b58b3b84d6a5495c078b7f/entry/src/main/ets/service/IecShellService.ets)

**构建输入。** Guncat 的 Python 构建及声明给出 NumPy `2.1.3`、pandas `2.2.3`、SciPy `1.14.1`、OpenBLAS `0.3.28`、matplotlib `3.9.2`、Pillow `11.0.0`、lxml `5.3.0`、reportlab `4.2.5`、openpyxl `3.1.5`、python-docx `1.2.0`、python-pptx `1.0.2`、requests `2.34.2`、sympy `1.14.0` 和思源黑体。依赖还包括 libxml2 `2.13.5`、libxslt `1.1.42`、FreeType `2.13.3` 和 SciPy 的 Fortran 运行时适配。第三方声明同时保留了早期缺失 SSL、SQLite 的说明和后期构建条目，目标包要以实际动态库依赖和 import 结果为准。以上是参考快照版本，实际发布锁需要校验源码、补丁、构建输入和产物。 [Python 构建脚本](https://github.com/zhubowen-bot/Guncat-Work-for-hmos/tree/58d90582fa9f9af9e9b58b3b84d6a5495c078b7f/tooling/python) · [第三方声明](https://github.com/zhubowen-bot/Guncat-Work-for-hmos/blob/58d90582fa9f9af9e9b58b3b84d6a5495c078b7f/THIRD_PARTY_NOTICES.md#2-原生-pythonrun_python-与-shell-里的-python3)

**命令构建。** Guncat 构建脚本与许可声明提供 toybox `0.8.14`（0BSD）、mksh（MirOS）、libarchive `3.7.7`（BSD-2-Clause）、Git `2.56.0`（GPL-2.0）、curl `8.22.0`（curl 许可）、jq `1.7.1`（MIT，Oniguruma `6.9.9`）、Dropbear（MIT/BSD 声明按实际文件核对）、zlib `1.3.1`、OpenSSL `3.0.22`、PCRE2 10.x。mksh、Dropbear、PCRE2 在参考资料中缺少可直接用于复现的完整源码锁，发布前补齐。toybox 的构建版本宏也需要与源码提交对齐。总构建入口未直接调用 mksh 与 toybox 的构建脚本，这两项需要独立接入。Guncat 可选 Node `22.19.0` / npm `10.9.3` 只用于比对，现有 DSH Node 继续作为唯一 Node 运行库。 [IEC 构建入口](https://github.com/zhubowen-bot/Guncat-Work-for-hmos/blob/58d90582fa9f9af9e9b58b3b84d6a5495c078b7f/tools/build-iec-runtime.sh) · [命令构建源码](https://github.com/zhubowen-bot/Guncat-Work-for-hmos/tree/58d90582fa9f9af9e9b58b3b84d6a5495c078b7f/third_party/bettersh/iec/scripts) · [许可声明](https://github.com/zhubowen-bot/Guncat-Work-for-hmos/blob/58d90582fa9f9af9e9b58b3b84d6a5495c078b7f/THIRD_PARTY_NOTICES.md)

## 分阶段实施

### 1. 先验证鸿蒙隔离与作业回收

用最小签名 HAP 验证 `OH_Ability_StartNativeChildProcess` 的启动、进程身份、文件描述符（FD）交接、作业取消和应用崩溃后的回收。优先验证独立沙箱和 UID 隔离模式，并核对系统对子进程再派生及 FD 传递数量的限制。使用测试凭据和两个会话的测试工作区，要求子进程只能访问本作业授权的文件，且只读授权无法写入。覆盖 App 私有配置、会话记录、密钥存储、未授权工作区、继承的 FD、并发授予和撤销。fork、每会话 HOME、路径校验和 IEC_JOB 都只提供各自的执行语义。文件限制与回收以设备观察到的结果为准。 [鸿蒙原生子进程 API](https://developer.huawei.com/consumer/cn/doc/doccenter-references/api/capi-native-child-process-h/) · [子进程隔离选项](https://developer.huawei.com/consumer/en/doc/harmonyos-references/js-apis-app-ability-childprocessoptions/)

华为文档说明独立沙箱模式下子进程无法访问网络。若真机证实这个组合，先验证受控网络代理或其他系统支持的隔离方式能否同时满足授权和工具网络要求。代理应由宿主按作业授权管理，明确可访问目标及代理策略，并隔离引擎内部服务和凭据。直接 DNS/TCP/HTTPS 与受控代理分别验收。无法满足权限或网络要求的作业选用经验证且用户启用的 TinyEMU，或者以稳定错误码拒绝。此阶段通过前，原生实验入口限使用自有测试夹具。

### 2. 单独交付原生 Python

复用 `process/python-backend.mjs` 的命令识别、provider 接口、双流、输出收集和关闭屏障，通过可信 owner 注入 `nativePython`。将面向 Agent 和插件的实现接到阶段 1 验证过的原生进程内，保持策略直到原生桥完成授权。现有同进程 CPython 留作可信探针。首个 ABI 候选用 Guncat `3.12.15` 复现 C/Fortran 扩展链，再与 DSH 已有 `3.14.7` 方案比较；首个产品包只选一套解释器、标准库和匹配的扩展。以目标机 import、崩溃回收、依赖构建复现和安全结果定版。同一真机用同一输入对比 TinyEMU，记录首次启动、热启动、数据任务耗时、内存峰值和 HAP 增量。 [现有适配器](../../../runtime/ohos/process/python-backend.mjs) · [已有 Python 生产说明](../../../runtime/ohos/python/PRODUCTION.md)

先打通脚本、`-c`、`-m`、二进制 stdin/stdout/stderr、显式 env、工作目录、退出码、超时和取消。验证交互式读取可在 EOF 前产生响应，再交付 NumPy、pandas、SciPy、matplotlib、Pillow、lxml 与上述文档和数学包。交叉编译扩展和依赖后随 HAP 安装，只读发布目录承载标准库、预装包和字体。重点验证 SciPy 的 BLAS/Fortran 算法、中文字符和字体嵌入、lxml 与 Office 文档读回、requests 的证书信任与失败行为。

### 3. 用 IEC 增加 Shell 后端

在 `runtime/ohos/process/iec-backend.mjs` 提供现有作业句柄契约，由 `CommandRouter` 的可信 owner 注入，原生桥接入已验证的子进程边界。`prepare` 消费原审批票据，文件能力和网络策略与具体会话、作业绑定。区分直接 argv、虚拟 shell、原生 `sh -c` 和显式 Linux 启动。Shell 脚本整体交给同一后端执行，保留管道、重定向、复合命令的作用域和退出值。初期命令集用 mksh、toybox、libarchive、curl、jq，再接入 Dropbear 客户端和完成许可核验后的 Git。现有虚拟 Git、Node 和标准输入输出 MCP 继续处理原有入口。Git/SSH 保留主机密钥校验。 [命令路由文档](../../../runtime/ohos/process/COMMAND-ROUTER.md)

复用现有 `started`、`done`、`terminate`、`waitForExit` 和输出收集接口。同步封闭准入后取消排队和运行中的作业，回收子孙进程、排空两个输出流并释放工作区租约，随后完成关闭。明确区分启动失败、非零退出、信号、超时、取消和桥断开。原生桥传输字节，输入流和输出流分别限流，输出上限沿用 DSH 现有收集策略或显式报告丢失。验证队列超时、取消、父进程提前退出、后台恢复、并发流量，以及引擎重启后无遗留作业。回退只能在作业准入前发生，避免有副作用的命令跨后端重跑。

HAP 构建延续现有原生库白名单。审计 ARM64、共享库名称（SONAME）、依赖闭包、导出符号、C/C++ 运行时与 N-API 命名，保持 DSH `libnode.so` 原字节和符号边界。先审查 Git 与整个链接闭包的许可。GPL-2.0、Apache-2.0 OpenSSL 及 AGPL-3.0 主程序的分发条件需要按选定的实际链接方式核对，独立文件名不足以证明合规。满足许可前保留现有 Git 路径。所有随包组件按精确源码归档或完整提交、补丁、SHA-256、构建参数和许可证原文记录，随 HAP 附署名与修改说明，按适用条款提供对应源码。 [HAP 审计](../../../tooling/ohos/audit-hap.py) · [运行时许可证校验](../../../runtime/ohos/licenses/verify.py) · [GPL-2.0](https://www.gnu.org/licenses/old-licenses/gpl-2.0.en.html) · [GNU 许可兼容性说明](https://www.gnu.org/licenses/license-list.html)

### 4. 网络、软件包与更新

复用鸿蒙现有系统解析器和代理配置入口，统一生成每作业的网络策略。验证系统 DNS、网络切换、CA 来源与更新、系统或手动代理、直连、绕过列表和重定向。保持现有证书和主机校验强度，明确拒绝作业覆盖受保护的 CA、解析和代理配置。按工具注入 `SSL_CERT_FILE`、`REQUESTS_CA_BUNDLE`、`CURL_CA_BUNDLE`、`GIT_SSL_CAINFO` 和 npm `cafile` 等对应配置。验证 HTTPS 证书错误能正常失败，代理凭据与模型密钥不进入作业环境或日志。直接网络权限在真机确认后才纳入对应能力。 [现有鸿蒙网络实现](../../../runtime/ohos/net/README.md) · [Linux 代理语义](../../../runtime/ohos/linux/PROXY.zh.md)

持久化目录区分只读、按版本发布的内置运行库，按授权范围隔离的 Python/JS 用户软件包，现有用户工作区，用户配置和可清除缓存。纯 Python 安装仅接受完整依赖图的纯 Python wheel，校验归档完整性和内容，并拒绝原生二进制和安装期执行。纯 JS 工具包沿用 DSH Node 及可复用的注册表、完整性校验和安全归档逻辑，在工具包存储安装，限制生命周期脚本和原生扩展。已安装纯包仍以普通不可信代码执行。运行时包安装按会话授权发布到独立目录，不修改 DSH 插件注册表。启用原生扩展的 Python 包在构建期交叉编译并随 HAP 交付。验收覆盖 npm 注册表、npm 支持的工具包安装入口与实际 import，区分注册表兼容与完整 npm CLI 兼容。 [现有 npm 注册表安装器](../../../runtime/ohos/plugins/installer.mjs)

复用鸿蒙运行时归档验证、分阶段安装和恢复逻辑。启动前验证运行库、桥协议和解释器 ABI；先写目标版本暂存目录，再原子切换生效版本。更新前备份会被迁移的元数据和配置，异常时恢复可兼容的上一代。旧用户工作区和既有 TinyEMU 数据独立保留。若 HAP 已换掉原生库，资源回滚只允许选择与当前原生库兼容的版本，否则进入恢复并保留用户数据。覆盖安装测试使用发布签名与真实上一版数据布局。 [归档规范](runtime-archive.md) · [恢复实现](../../../app/ohos/entry/src/main/ets/runtime/RuntimeLastKnownGood.ets)

### 5. 双后端发布，随后提供无虚拟机构建

首版采用原生与可选 TinyEMU 同包。按照实际能力优先使用原生，现有显式 Linux 入口继续服务兼容任务。原生路径缺少隔离、权限、包或所需功能时，在准入前选用经验证的后端或返回可辨认的错误。完成真机验收后，另提供无虚拟机构建目标，从构建输入、HAP、启动装配和能力声明移除 TinyEMU 引擎、客体资产及其下载/启动入口；升级时保留旧数据，并验证旧数据在重新选择兼容构建后可用。对照原有 `origin/main` Android 构建输入和版本树，确认鸿蒙改动没有改变 Android 产物。

## 真机验收

| 范围 | 通过标准 |
| --- | --- |
| Python 与文件 | NumPy/pandas 数据处理、SciPy 计算、中文 matplotlib、Pillow 图像、lxml XML、Word/Excel/PPT/PDF 生成与读回；生成物经现有文件共享流程导出。脚本、`-c`、`-m`、stdin、cwd、env、双流、退出码均有可观察结果。 |
| Shell 与生命周期 | 管道、重定向、命令组合、二进制输出、长输入和信号行为符合契约；排队、执行中取消、超时、进程树回收、崩溃恢复和后台恢复有设备证据。确认真实末段输出、退出状态和权限释放。 |
| 网络与安装 | 真机验证 requests、curl、Git HTTPS、PyPI 和 npm 注册表。覆盖受信与错误证书、DNS 与网络切换、直连或批准的代理、纯包安装后重启和覆盖更新。Dropbear 客户端验证主机密钥接受与拒绝。 |
| 隔离 | 用测试文件和假凭据逐项验证跨会话、模型密钥、App 私有配置、未授权目录与只读写入均被拒绝。覆盖符号链接、并发撤权、子进程继承以及经原生扩展进行的文件访问。原生、虚拟和 TinyEMU 各自按声明能力测。 |
| 覆盖更新 | 以同签名覆盖鸿蒙发布 HAP，验证工作区、配置、已装包和 Linux 数据；模拟更新中断和不兼容资源，确认启动可恢复、用户数据保留。 |
| 构建 | 运行严格 ArkTS 编译、鸿蒙全量门禁、HAP 依赖与许可审计及 Android 对照。设备报告记录 HAP 哈希、系统版本、ABI、运行时版本、测试结果及未覆盖能力。 |

上述研究结论来自固定源码。当前实现与验证边界见下一节。

## 当前实现与构建入口

继续实现以 `ohos/linux-enhanced-layered` 的 `eb31609d` 为基线，沿用已合并的应用路由与隔离 Python。后续变更复用了独立工作树验证过的 IEC 作业库、受限程序目录和 Mbed TLS 构建输入。

可选的 `libdsh_iec_job.so` 将现有 IEC Shell 路由接入专用进程组。已授权的物理工作区作业只可通过签名附带的程序目录启动原生命令，作业临时文件单独存放。现有权限过滤器限制工作目录与文件访问，终止时由监管进程回收作业根进程和后代。Linux 测试覆盖正常退出、取消、目录外读取拒绝、阻止后台进程另建会话、临时文件及资源清理。ARM64 仿真通过实际 mksh 与 toybox 的管道和重定向。 [应用执行入口](../../../runtime/ohos/native-tools/iec-child.c) · [隔离进程测试](../../../runtime/tests/ohos/iec-native-host.py)

Git HTTPS 辅助程序和 curl 已改用固定的 Mbed TLS 3.6.8。ARM64 curl 通过公开 npm 注册表访问、证书校验和错误主机名拒绝，Git 辅助程序通过本地 Git 智能 HTTP 服务的 HTTPS 引用查询。应用中的 IEC 命令仍是离线作业。纯包安装器支持通过已审批的描述符下载，并可在当前版本目录缺失时回滚。应用安装入口及跨版本数据迁移仍待完成。 [HTTPS 回归](../../../tooling/ohos/research/native-tool-runtime/test-iec-git-https.sh) · [纯包存储测试](../../../runtime/tests/ohos/native-pure-packages.test.py)

- 命令路由接受可信宿主注入的 IEC 后端及隔离 Python 适配器。IEC 消费原入口签发的一次性工作区票据，作业适配层支持二进制双流、排队取消、超时和退出后输出收尾。逻辑授权工作区的原生 Shell 接入和手机系统上的隔离、回收验证仍待完成。 [IEC 后端](../../../runtime/ohos/process/iec-backend.mjs) · [路由回归](../../../runtime/tests/ohos/iec-backend.test.mjs)
- `python3 tooling/ohos/research/native-tool-runtime/stage-iec.py --guncat <checkout> --out <new-dir>` 从固定的 Git 对象提取 IEC 和 Python 构建参考源及许可。脚本排除随包的预编译库、归档和上游 Node。此输出仅供构建和研究，发布仍需逐个核对工具及其依赖的构建来源和许可证。 [提取脚本](../../../tooling/ohos/research/native-tool-runtime/stage-iec.py)
- `tooling/ohos/build-hap.sh --debug --probe-native-runtime` 在调试版中加入隔离探针。首次启动本机引擎时探针尝试启动使用独立 UID 的子进程，从只读文件描述符读入自建标记，检查子进程能否直接打开对应私有路径，记录只读描述符写入及网络套接字创建的结果。设备日志标签为 `DSHNativeProbe`。探针只生成和清理自建夹具。此诊断无法确认整棵进程树回收或验证直接联网。 [探针源码](../../../tooling/ohos/research/native-tool-runtime/probe.c)
- 实验性无虚拟机构建在 `compose-runtime.py` 和 `build-hap.sh` 两端都传 `--without-linux`。组合器写入固定标记，打包拒绝标记和构建参数不一致及任何 TinyEMU 库或客体资产。运行时标记禁止创建 Linux 控制器，因此不会启用或下载客体。无虚拟机构建在原生执行通过验收后才进入发布范围。 [运行时组合器](../../../runtime/ohos/package/compose-runtime.py) · [打包检查](../../../runtime/ohos/package/linux-assets.py)

待完成的产品接线包括逻辑授权工作区的原生 Shell、原生作业对既有路径的更新与删除、用户包安装与作业导入、运行时数据迁移，以及命令行联网转发。实验探针和无虚拟机构建需要通过完整鸿蒙构建验证与设备验收。

WSL 上使用固定 Node 24.22.1 运行命令路由、授权、工作区快照和作业桥接回归，29 项通过。固定 IEC 源码在 Linux 主机上编译并通过其会话自测的 24 项断言。OpenHarmony API 26 严格 ArkTS 检查通过，HMS 接口使用类型存根。隔离探针和 Python 宿主绑定已用目标 SDK 交叉编译。完整 HAP 构建和设备验证尚未进行。

## 纯包存储和交叉构建入口

`install-pure.py` 作为鸿蒙运行时资源随组合器打包。由宿主为每个获准的持久化范围指定私有根目录，包内容存入 `packages/v1/<类型>/<包名>/<SHA-256>`，工作区和配置仍由现有宿主管理。安装依照固定版本、指定的 wheel 文件名和 SHA-256 核验输入。下载只从 PyPI 或 npm 的固定 HTTPS 主机取包，支持显式 CA 和代理。归档拒绝越界路径、链接、原生扩展及 Python 自动加载入口，npm 生命周期函数不执行。依赖包需单独安装，版本筛选和导入路径由调用方管理。 [安装器](../../../runtime/ohos/native-tools/install-pure.py)

每个包以独占锁串行提交。新版本完整写入后，原子更新 `selection.json`，并将被替换版本保留为上一个版本。失败保留原选择，中断留下的临时提取目录在下一次安装时清理。`rollback` 交换当前和上一个版本。已激活的版本目录使用内容哈希寻址，因此旧作业可以继续使用已经打开的版本。应用覆盖更新只替换内置运行时资源，包目录由独立生命周期管理。生产执行桥仍需把被批准的包目录映射为作业的只读输入。 [安装及恢复测试](../../../runtime/tests/ohos/native-pure-packages.test.py)

交叉构建脚本使用 Linux 版 OpenHarmony API 26 SDK。传入包含固定 Guncat 提交的 Git 仓库、一个未占用的输出目录和可选的源码缓存。缓存中的仓库及压缩包逐项核验 Git 提交或 SHA-256。`build-iec-commands.sh` 的 `shell` 模式构建 mksh 和 toybox，`all` 模式尝试构建额外的工具。Git 候选库用于本地验证，待许可证与分发方式确认后才可加进发布包。`build-cpython-base.sh` 还需要宿主 CPython 3.12.15，负责解释器、标准库及基础 C 依赖。NumPy、SciPy 及文档库仍需在其基础上完成交叉构建。两个入口把产物、许可证、来源及 ELF 信息放在独立目录，供后续 HAP 准入检查。 [IEC 脚本](../../../tooling/ohos/research/native-tool-runtime/build-iec-commands.sh) · [CPython 脚本](../../../tooling/ohos/research/native-tool-runtime/build-cpython-base.sh)

`build-pure-bundle.py` 用 15 个锁定的纯 Python wheel 生成预装目录，保留 wheel 许可和包元数据。SymPy 的系统手册和 XlsxWriter 的额外启动脚本省略，库本身可按 Python 模块导入。组合器的 `--native-pure-bundle` 会核验输入目录和清单，并把该目录放入既有运行时归档。Word、PPT 和 PDF 所需的 lxml 与 Pillow 仍是独立原生构建输入。 [版本和摘要锁](../../../tooling/ohos/research/native-tool-runtime/python-wheels.lock) · [纯包构建器](../../../tooling/ohos/research/native-tool-runtime/build-pure-bundle.py)

已用华为云官方镜像的 API 26 `26.0.0.38` SDK 交叉编译 ARM64 隔离探针、`libiec_server.so`、`libncploader.so` 和 `libpycmd.so`。宿主端 Python runner 协议自测 18 项通过。ArkTS 检查通过，构建使用非官方 HMS 声明桩。纯包、归档准入和 Python 通道客户端的 8 项检查通过，实际纯包归档核验 2,522 个文件，在宿主完成了 Excel 写入和 SymPy 运算。 [官方 SDK 目录](https://repo.huaweicloud.com/harmonyos/os/7.0-Release/)

CPython 3.12.15 的交叉构建显式链接锁定的目标 OpenSSL，已核验 56 个 ARM64 扩展中的 `_ssl`、`_hashlib`、`_socket`、`_sqlite3`、`_bz2`、`_lzma` 和 `zlib`。NumPy 2.1.3 用同一目标解释器交叉编译，QEMU 内通过导入、求和和 FFT 验证。NumPy 构建的 QEMU 工具和 C++ 运行库仅用于构建验证，发布需再核对应用已有 C++ 运行库是否能满足符号依赖。 [CPython 构建](../../../tooling/ohos/research/native-tool-runtime/build-cpython-base.sh) · [NumPy 构建](../../../tooling/ohos/research/native-tool-runtime/build-numpy.sh)

IEC 构建完成 14 个 ARM64 库的源码编译和摘要校验，覆盖 mksh、toybox、libarchive、curl、jq、Dropbear、Git 及 IEC 服务。候选库未引入对 `libnode.so` 的依赖，Git 的分发条件仍需确认。lxml 5.3.0 和 Pillow 11.0.0 也已交叉编译。使用 ARM64 CPython 在 QEMU 生成 PNG、中文 Word、Excel、PPT 和 PDF，并重新读出 Word 与 PPT 中的中文文本。 [命令构建](../../../tooling/ohos/research/native-tool-runtime/build-iec-commands.sh) · [文档扩展构建](../../../tooling/ohos/research/native-tool-runtime/build-document-extensions.sh)

## 已确认同一 HAP 内采用受控转发

宿主按作业持有 HTTPS 授权，使用明确批准的来源、系统 DNS 和固定校验后的地址建立连接。转发层校验 TLS，拒绝私有地址和混入私有地址的 DNS 结果，屏蔽凭据与代理头，对跳转重新授权，并限制并发、响应长度和时限。作业终止时撤销能力。Python `requests` 可通过作业专用文件描述符发起请求。宿主已拒绝未授权的 PyPI 域名，宿主 Python 和 QEMU 中的 ARM64 CPython 均经该通道访问真实 npm 注册表并收到 200。隔离探针还会检查鸿蒙原生子进程是否能双向使用宿主交接的描述符。 [转发层](../../../runtime/ohos/net/native-tool-broker.mjs) · [Python 客户端](../../../runtime/ohos/native-tools/tool_network.py) · [鸿蒙隔离选项](https://developer.huawei.com/consumer/en/doc/harmonyos-references/js-apis-app-ability-childprocessoptions/)

鸿蒙专用引擎补丁通过 Bash 工具的 `network_origins` 参数请求现有 DSH 逐次审批。宿主把批准名单和原工作区授权代次绑定到本次调用，Python 子进程只获得私有转发描述符。审批拒绝、取消或授权代次不同都会拒绝转发。合并构建使用锁定的 CA 数据文件。宿主实际 HTTPS 测试中 npm 注册表和 GitHub 仓库发现请求返回 200，另一次 PyPI 请求在 WSL 中超时。curl、Git、npm 命令行接入和代理配置仍未完成。 [审批接入](../../../runtime/ohos/net/native-tool-approval.mjs) · [鸿蒙补丁](../../../runtime/patches/zzzzzzzzzzz-ohos-native-network-approval.diff)

用锁定的 Node 24.22.1 和 npm 11.9.0 实际生成了实验性无 TinyEMU 运行时归档 `ohos-d9e135fa3fc63890abfc2f89`，15,159 个有效载荷文件通过清单和 ZIP 往返校验。归档包含禁用标记、纯包预装清单和 Python 通道客户端，未包含 TinyEMU 客体资产或 `libdsh_linux.so`。本次没有将该归档装成完整的原生执行 HAP。路由与取消回归 24 项、HTTPS 转发 7 项、纯包与客户端 8 项、实验构建打包验证 17 项均通过。

## 原生 Python 入口与授权工作区导入

宿主从现有目录授权取得只读租约，按作业发送目录名和文件字节。传输不交出宿主根目录描述符、地址或租约票据。宿主用精确文件元数据检查传输期间的变更，并在流完成、取消或失败时释放租约。导入限制为 8,192 个普通文件和目录、64 MiB 文件内容，拒绝符号链接、特殊文件和越界目录。原生端在当前作业唯一的私有目录内按描述符逐层创建文件，保留普通文件的用户执行位，拒绝特殊权限位。未收到完整结束记录时清除暂存内容。 [宿主导出](../../../runtime/ohos/process/files/native-workspace-snapshot.mjs) · [原生导入](../../../runtime/ohos/native-tools/workspace_snapshot.c)

`libdsh_python_job.so` 先导入授权工作区并切换到作业内工作目录，再以显式标准库和扩展搜索路径初始化 CPython 3.12。它使用 Python 自己的命令行解释器处理脚本、`-c`、`-m` 和退出状态。宿主选择解释器路径，并在启动进程时设置标准流和授权环境。对目标库的 OpenHarmony API 26 ARM64 交叉编译通过。在 QEMU 中使用同一解释器执行了脚本、退出码、模块执行、NumPy、拒绝越界 cwd，并验证了关闭 stdin 前即可收到二进制 stdout。 [Python 执行入口](../../../runtime/ohos/native-tools/python_job.c) · [工作区回归测试](../../../runtime/tests/ohos/native-workspace-snapshot.test.mjs)

`DshStartIsolatedPython` 使用 API 26 的独立沙箱和独立 UID 选项，交接配置、工作区、标准流、控制通道及可选 HTTPS 描述符。隔离子进程先等待宿主确认，再启动单独的 Python 作业进程。作业仅能访问本次工作区快照和只读运行库。Landlock ABI 3 与 seccomp 安装失败时，作业入口拒绝执行。控制通道由监管进程持有，由它回收作业进程、清理快照并报告退出结果。宿主另外持有监管进程的内核句柄，避免依据可复用的进程编号判断退出。已用真实 SDK 交叉编译子进程和 Node 宿主绑定，绑定链接现有 `libnode.so`，不引入另一份 Node。Linux 上的 AbilityKit 接口替身覆盖了只读与可写快照、会话外文件读取拒绝、网络套接字和额外进程拒绝、退出状态、取消和清理。Node 端覆盖了入参编码、取消和进程句柄回收。 [宿主绑定](../../../runtime/ohos/native-tools/python_ncp_binding.c) · [原生子进程入口](../../../runtime/ohos/native-tools/python_ncp.c) · [宿主桥](../../../runtime/ohos/process/python-native-bridge.mjs)

ARM64 CPython 仿真中，`requests.get()` 经批准通道访问实际 npm 注册表获得 200，未批准的 PyPI 来源被拒绝。Windows 宿主执行相同的 HTTPS 转发模块，使用候选包的 CA 分别访问 PyPI 和 npm 注册表，两者返回 200。监管层的 Linux 测试使用模拟解释器入口，实际鸿蒙子进程能否建立可写的私有缓存、应用内核限制及完成退出握手仍需设备验证。 [Python 请求适配](../../../runtime/ohos/native-tools/tool_network.py) · [监管层测试](../../../runtime/tests/ohos/native-python-supervisor.test.py)

候选构建用 `stage-native-python.py` 汇总 CPython、NumPy、pandas、SciPy、matplotlib、Pillow、lxml 及纯包，给 272 个 ARM64 库建立独立的共享库名称或固定模块名称。每个扩展显式链接同一份 CPython，避免依赖宿主的全局符号表。构建保留版本、来源及许可证。运行时组合器和 HAP 构建的 `--native-python-bundle` 选项校对同一输入清单。该组合与现有 Node、宿主库及新增宿主绑定一起通过 280 个库的 ELF 依赖和符号检查。不含 TinyEMU 的资源归档 `ohos-00ff7f1d1cf14d84ee24d5a7` 中 12,691 项通过往返校验，含 TinyEMU 的兼容归档 `ohos-fae304634d11560aac831196` 中 12,697 项通过。两者均是原始资源归档，HAP 文件仍待构建。 [构建器](../../../tooling/ohos/research/native-tool-runtime/stage-native-python.py) · [构建输入检查](../../../runtime/ohos/package/native-python-bundle.py)

带候选资源的运行时由可信预加载模块安装宿主绑定，直达命令和虚拟 Shell 中的 `python`、`python3` 均使用现有的受限执行路由。快照重新核对当前会话的授权代次。Python 内置包只读，作业缓存独立且在回收时清理。拥有写权限的作业成功退出后，宿主核对原始文件内容和授权代次，经已有的文件编辑接口排他创建新的文件和目录。对既有路径的覆盖、移动或删除会在发布前被拒绝。发生并发冲突时，结果明确报告已发布的路径数量。 [宿主接入](../../../runtime/ohos/process/python-native-owner.mjs) · [流程入口](../../../runtime/ohos/process/index.mjs)

`build-pandas.sh` 复用 CPython 3.12.15 和 NumPy 2.1.3 的配套产物，重新交叉编译 pandas 2.2.3、libffi 3.4.6 和 `_ctypes`。构建使用同一 NumPy 源码中的 Cython 定义，防止生成代码使用旧版 NumPy 内部布局。ARM64 仿真通过含中文字段的分组求和与 `ctypes` 类型检查。 [pandas 构建](../../../tooling/ohos/research/native-tool-runtime/build-pandas.sh)

`build-matplotlib.sh` 交叉编译 Matplotlib 3.9.2、ContourPy、Kiwisolver、FreeType 和 Qhull，预装固定的思源黑体。ARM64 仿真创建三维坐标轴，绘制中文等高线图，并用 Pillow 读回生成的 PNG。绘图检查将缺字警告当作失败。 [Matplotlib 构建](../../../tooling/ohos/research/native-tool-runtime/build-matplotlib.sh)

SciPy 1.14.1 和 OpenBLAS 0.3.28 已从固定源码交叉编译。运行库采用经过摘要校验的 musl Fortran 工具链，并保留 GCC 运行时例外许可证。ARM64 仿真用重定位后的同一份候选包导入了全部预装库，通过 LAPACK 线性方程、数值积分、求根、快速傅里叶变换卷积和 pandas 中文字段求和。OpenBLAS 的独立脚本已从干净目录完成构建，并在 ARM64 仿真中复验 LAPACK 线性方程。 [统一构建](../../../tooling/ohos/research/native-tool-runtime/build-python-runtime.sh) · [OpenBLAS 构建](../../../tooling/ohos/research/native-tool-runtime/build-openblas.sh) · [SciPy 构建](../../../tooling/ohos/research/native-tool-runtime/build-scipy.sh)

实验性无 TinyEMU HAP 的构建参数会同步传给 Flutter。该版本的设置、设置搜索与页面链接会省略 Linux 环境入口，启动时跳过恢复旧 Linux 开关和代理的步骤。既有设置值与虚拟机数据由原持久层保管，用户回到兼容构建时可继续使用。Flutter 3.47.7 宿主设置索引测试在两种构建参数下各通过 9 项，涉及的 Dart 文件通过静态分析。 [HAP 打包](../../../tooling/ohos/build-hap.sh) · [设置索引](../../../app/lib/ui/settings/index/spots.dart)

IEC 的 ARM64 命令验收夹具验证了 mksh 管道和重定向、toybox 读文件、curl HTTPS 访问 npm 注册表、jq 解析响应及 Git 本地初始化和状态查询。直接运行 Git HTTPS 辅助程序访问测试仓库时，宿主 HTTPS 发现请求成功，ARM64 辅助程序出现 TLS 提前断开或未返回引用。Git HTTPS 与各命令的生产作业转发仍待接通和验证。

IEC 的继承通道补丁保留上游作业协议。客户端为每次调用创建匿名套接字对，通过当前作业继承的描述符送达本作业服务，免去按路径连接全局 Unix 套接字的权限。Linux 主机在禁用 `socket` 和 `connect` 的条件下验证了真实服务启动共享库命令，传递 stdin 和两路输出并回报退出码。生产集成仍要把服务放进独立鸿蒙沙箱，并确保整组子进程回收及对联网请求按现有审批办理。 [IEC 通道补丁](../../../tooling/ohos/research/native-tool-runtime/iec-private-transport.patch) · [可复现测试](../../../tooling/ohos/research/native-tool-runtime/test-iec-transport.sh)

已运行的宿主回归命令如下。Flutter 检查使用 Linux x64 测试引擎，原生 Python 和命令验证使用 OpenHarmony ARM64 交叉编译产物与 QEMU。兼容构建的 Flutter 鸿蒙 AOT 来自合并基线 `eb31609d` 的 macOS 构建，新增执行后端未更改 Dart 源码。 [AOT 构建](https://github.com/tianxingleo/dsh-go-for-harmonyos/actions/runs/47025163370) · [鸿蒙构建输入](../../../app/ohos/README.md)

兼容构建的 `check-arkts.sh --full --hms-stubs --distribution device` 完成了全量打包及 HAP 审计。未签名 HAP 的 SHA-256 为 `2234a29165188189f2adb215ebad4c3c7de35d7e89ecc85c267cc95b01878576`。该产物沿用基线的应用版本 `1.6.1` 与构建号 `1`，HMS 检查使用类型存根，设备签名与安装未执行。兼容归档 `ohos-f76e093e9ca33cf1f1763123` 核验 12,723 项，无 TinyEMU 资源归档 `ohos-646656cfe7c1ef3b86f86b43` 核验 12,717 项。两种归档均通过 ZIP 往返检查。

```bash
node --test runtime/tests/ohos/{native-workspace-snapshot,native-tool-broker,iec-backend}.test.mjs
python3 -B runtime/tests/ohos/linux-assets-package.test.py
python3 -B runtime/tests/ohos/native-pure-packages.test.py
cd app
flutter test --no-pub test/settings/index/spots_test.dart
flutter test --no-pub --dart-define=DSH_OHOS_WITHOUT_LINUX=true test/settings/index/spots_test.dart
flutter analyze --no-pub lib/runtime/ohos_linux_runtime.dart lib/ui/settings/settings_screen.dart lib/ui/settings/index/spots.dart lib/ui/shell/root_gate.dart test/settings/index/spots_test.dart
```
