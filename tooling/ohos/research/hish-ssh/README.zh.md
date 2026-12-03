# 鸿蒙 ARM64 客体执行验证

本目录在 Linux 主机上用两种传输验证同一份 DSH Guest Agent。外部 HiSH 通过 SSH 转发代理的标准输入输出。桌面 QEMU 使用专用的 virtio 串口，系统盘和用户盘分别接入。两种方式均验证 ARM64、二进制流、退出码、超时取消和正常关闭。关闭时，代理报告根文件系统同步，宿主随后等待 SSH 会话或 QEMU 进程退出。

## 准备客体

准备一台专用测试客体，使用带 PID 命名空间的 ARM64 Linux 内核和 Python 3.11 或更新版本。将 [Guest Agent](../../../../runtime/ohos/linux/guest-agent.py) 安装为仅 root 可写的 `/usr/local/lib/dsh/guest-agent.py`。创建 `/workspace`，赋予客体内 UID 和 GID `60081` 读写权限。可以将第二块磁盘格式化并挂载到 `/workspace`；格式化前在客体内确认目标设备。两种传输均关闭应用目录导出。测试作业只应在测试客体内运行。

## 外部 HiSH

在测试客体内启动 SSH 服务，使用只用于该客体的密钥和有权启动 Guest Agent 的客体账号。核对客体的主机公钥后，将其加入宿主的 `known_hosts`。若 HiSH 使用端口转发，将 SSH 端口转发到能从测试机访问的本机地址。宿主 SSH 禁用交互式身份验证、代理转发和自动接受未知主机公钥。

```sh
python3 -B tooling/ohos/research/hish-ssh/run.py \
  --node /path/to/node --process-prefix /path/to/dsh-process-prefix \
  ssh --port 2222 root@127.0.0.1
```

`--process-prefix` 使用包含 `node_modules/@deepseek-ai/dsh-subprocess-local` 的现有 DSH 构建目录。SSH 关闭只确认代理和 SSH 会话退出，客体继续运行。

## 桌面 QEMU

将 [guest-virtio.sh](guest-virtio.sh) 安装到客体，由发行版的 init 在 `/proc`、`/sys` 和工作区可用后以 root 启动。它从专用 virtio 串口读写控制帧，在代理确认正常关闭后调用客体的 `/sbin/poweroff`。此测试入口以 `root=/dev/vda` 直接启动，因此系统镜像须为整盘根文件系统，内核须内置根文件系统、virtio 块设备和 virtio 控制台驱动。将独立用户盘 `/dev/vdb` 格式化后挂载到 `/workspace`。验证程序会写入一个随机命名的测试文件，重启虚拟机、读回内容并删除该文件。

```sh
python3 -B tooling/ohos/research/hish-ssh/qcow2.py create /path/to/user.qcow2 8
python3 -B tooling/ohos/research/hish-ssh/run.py \
  --node /path/to/node --process-prefix /path/to/dsh-process-prefix \
  qemu --qemu /usr/bin/qemu-system-aarch64 --kernel /path/to/Image \
  --system-disk /path/to/system.qcow2 --user-disk /path/to/user.qcow2
```

可用 `--root-device /dev/vda1` 指定系统盘上的分区，按需传入 `--initrd`。默认断网。`--network nat` 接入 QEMU 用户态网络，客体需要自行配置 DHCP，`--forward-tcp 2222:22` 只在主机本地回环地址监听。虚拟机关机后，`qcow2.py` 可以检查、复制或扩大独立镜像。`copy` 将镜像复制到新路径，可用于离线导入及备份。`grow` 只扩大虚拟块设备，分区和文件系统按客体配置单独扩展。镜像须来自可信来源，关机后使用，且不能带后备文件、外部数据或加密。异常退出后，先复制需保留的原始镜像，再在恢复环境检查磁盘和客体文件系统。

## 鸿蒙软件包集成边界

本目录的桌面驱动直接启动 `qemu-system-aarch64`。HAP 内需要由鸿蒙宿主在独立进程加载预编译的 `libqemu-system-aarch64-tci.so`，建立专用传输并验证异常退出后的磁盘状态。HiSH 的 `qemu_system_entry` 和 `qemu_img_entry` 是可对接的库入口。当前 DSH Node 构建参数 `--v8-options=--jitless`、宿主 `host_core.cpp` 启动参数和 `node_runner.cpp` 入口校验同时限制 V8 即时编译。V8 和 QEMU 应独立判断授权与运行能力。华为的可写代码内存权限面向平板、电脑和二合一设备，要求适配安全守护模式。默认路径继续使用 V8 无 JIT 模式，QEMU 的兼容包使用解释器。 [华为受限权限](https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/restricted-permissions/)

核对的上游源码版本为 HiSH `4c0e7f2b21eb977144ffa7e7d472a27a0192f84c`、QEMU OHOS `50ce7096eb6b338bee88a0960c543f93f1b16959`、Guncat `58d90582fa9f9af9e9b58b3b84d6a5495c078b7f`。本目录未携带这些源码或预编译库。随包分发前，要固定实际依赖归档及补丁，校对动态库名称和 ABI，保留许可证与署名，并按所选组件的条款提供对应源码。 [HiSH](https://github.com/harmoninux/HiSH/tree/4c0e7f2b21eb977144ffa7e7d472a27a0192f84c) · [QEMU OHOS](https://github.com/harmoninux/qemu/tree/50ce7096eb6b338bee88a0960c543f93f1b16959) · [Guncat](https://github.com/zhubowen-bot/Guncat-Work-for-hmos/tree/58d90582fa9f9af9e9b58b3b84d6a5495c078b7f)
