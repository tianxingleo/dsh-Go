# 鸿蒙原生工具

DSH 使用独立的鸿蒙原生子进程运行 Guncat 工具。每个作业从现有 DSH 审批流程接收工作区和读写模式。鸿蒙子进程需要独立 UID，且必须通过工作区访问检查、文件访问规则和系统调用过滤，之后才确认启动。传入的文件描述符仅承载本次授权、输入输出和关闭控制。Node 使用系统进程句柄确认退出。

原生工具当前使用离线隔离。需要联网或创建外部进程的工具应走 Linux。普通 Node 工具脚本和 DSH 引擎使用现有的 Node 运行时。逻辑工作区和设备拒绝的物理工作区不授予原生任务访问权。执行过的作业不会换后端重试。

## 构建

`stage_iec.py` 从固定的 Guncat Git 提交提取构建源码。`build-iec-commands.sh` 构建 mksh、toybox 及其他原生命令候选库。`build-cpython-base.sh` 用同一版本的宿主 CPython 为 ARM64 编译原生解释器和标准库。

```sh
export OHOS_SDK=/path/to/ohos-sdk
bash runtime/ohos/native-tools/build-iec-commands.sh /path/to/guncat /path/to/iec
bash runtime/ohos/native-tools/build-cpython-base.sh /path/to/guncat /path/to/python3.12 /path/to/cpython
python3 -B runtime/ohos/native-tools/build.py \
  --sdk-native "$OHOS_SDK/native" --node-headers /path/to/node/include/node \
  --libnode /path/to/libnode.so --iec /path/to/iec --python /path/to/cpython \
  --patchelf /path/to/patchelf --out /path/to/dsh-native-tools
```

`build.py` 检查 ARM64 ELF 和 Node-API 符号边界。Python 的 OpenSSL、SQLite、压缩库及解释器使用 DSH 专用共享库名称，避免与 Flutter、Node 或系统的库发生 ABI 冲突。Git 的 HTTPS 扩展在和 GPLv2 兼容的 TLS 配置验证前不会进入这一构建。 [GNU 许可兼容性说明](https://www.gnu.org/licenses/license-list.html)

`prepare-extensions.py` 从固定提交读取 Guncat 的 ARM64 OHOS 扩展及其 Python 数据，核对依赖闭包，将扩展重命名为独立的 HAP 原生库，再生成映射。Guncat 的开源许可、源码位置、构建脚本和版本引用随产物留存。分发时应提供与实际产物对应的源码。 [固定 Guncat 源码](https://github.com/zhubowen-bot/Guncat-Work-for-hmos/tree/58d90582fa9f9af9e9b58b3b84d6a5495c078b7f)

```sh
python3 -B runtime/ohos/native-tools/prepare-extensions.py \
  --guncat /path/to/guncat --base /path/to/dsh-native-tools \
  --sdk-native "$OHOS_SDK/native" --patchelf /path/to/patchelf \
  --out /path/to/dsh-native-tools-with-extensions
```

## 验证

在一次性 Linux 测试环境运行 `python3 -B runtime/tests/ohos/iec-native-host.py`，可以验证不同 UID 的作业、只读授权、二进制标准输入与双输出、取消、禁止访问授权目录之外的文件及禁止创建套接字和新进程。该测试使用 Linux 内核和 AbilityKit ABI 夹具。HarmonyOS 设备仍需验证应用沙盒路径、授权目录、应用签名与原生库装载。
