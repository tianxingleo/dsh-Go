# QEMU ARM64 客体构建

`tooling/ohos/build-qemu.py` 用 API 26 的 ARM64 工具链编译 HiSH 的 QEMU 分支。主机需要 Python 3.12 或以上版本及其虚拟环境、Git、curl、Make、CMake、Ninja、Meson、pkg-config、flex 和 bison。Git 提交和依赖归档校验值见 `source-lock.json`。构建依赖静态链接到 QEMU 动态库中。解释器和即时编译两种动态库有不同的 ELF SONAME。

```sh
python3 -B tooling/ohos/build-qemu.py \
  --sdk-native /path/to/ohos-sdk/native --cache /path/to/qemu-source-cache \
  --out /path/to/qemu-output
```

构建输出包含 `lib/` 下的三种动态库、`notices/` 下的署名和许可证，以及 `qemu-corresponding-source.tar.gz`。按 `native/build.py --help` 编译 DSH 客体宿主和独立子进程，随后把这两个动态库和 QEMU 的三种动态库放入 HAP 构建的同一原生输入目录。

在能保留客体文件 UID/GID 的 Linux 构建环境生成启动资产。需要主机可执行的 `apk.static`、`mke2fs` 和 `qemu-img`。Alpine 根文件系统、软件包和 ARM64 内核以 `guest-source-lock.json` 固定。客体第一次启动只在显式收到新盘初始化参数并确认盘面无文件系统或分区签名时创建 ext4。以后的启动先做文件系统检查，并将已扩展的盘扩大到可用容量。

```sh
python3 -B tooling/ohos/build-qemu-guest.py \
  --cache /path/to/guest-source-cache --out /path/to/qemu-assets
```

运行时组合器接收 `--qemu-assets /path/to/qemu-assets --qemu-notices /path/to/qemu-output/notices`。HAP 构建与审计要求 ARM64 客体资产、完整动态库和许可证一起提供。可在同一 HAP 中继续传入已有的 TinyEMU 资产与动态库。

Debian 12 和 Ubuntu 24.04 可用 `tooling/ohos/prepare-qemu-system.py` 准备。输入是已完成配置的 ARM64 根文件树，包含 systemd、Python 3.11 或更新版本、iproute2、util-linux 和 e2fsprogs。构建器加入客体代理和维护服务，输出整盘 ext4 QCOW2；如果作为预装资产，保存为 `system-debian-12.qcow2` 或 `system-ubuntu-24.04.qcow2`，并把构建器输出的文件摘要写进资产清单相应的 `systems` 条目。也可通过虚拟机管理页导入镜像。导入后使用虚拟机私有工作区。

具备华为许可及匹配的签名权限配置时，构建调用可设置 `DSH_OHOS_RUNTIME_JIT_ACL=1` 以声明可写代码内存权限。应用会核对设备类型和系统授予状态，并在 V8、QEMU 各自启动时探测内存权限。兼容构建使用 V8 的 `--jitless` 和 QEMU 解释器。 [华为受限权限](https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/restricted-permissions/)

未签名 HAP 的完整构建还需要针对当前应用源码的鸿蒙 Dart AOT。仓库固定的 `3.47.9-ohos-1.0.0` 发布包内，`gen_snapshot` 为 macOS ARM64 Mach-O，Windows 发布包提供对应的 Dart SDK 和前端运行时。Google 的 Linux Android ARM64 快照生成器与这个鸿蒙嵌入引擎的快照版本不同。 [固定的 OH Flutter 发布](https://gitcode.com/oh-flutter/flutter_flutter/releases/tag/3.47.9-ohos-1.0.0) · [仓库 HAP 构建说明](../../../../app/ohos/README.md)

许可证和对应源码见 [第三方声明](THIRD-PARTY-NOTICES.md)。

## 桌面网络验证

在 Windows 的 WSL Linux 环境用 QEMU 系统模拟启动 ARM64 Alpine，使用应用的 QEMU 参数、客体代理和独立 QCOW2 磁盘。已验证 NAT 下的 IPv4 和 IPv6 可访问宿主测试服务、DNS A/AAAA 解析、HTTP 代理、校验证书的 HTTPS CONNECT 代理、仅监听宿主回环地址的端口转发，以及离线模式下撤除网卡、路由和端口转发。HTTPS 测试覆盖了系统信任的公有证书、显式提供的测试 CA 和拒绝不受信任的证书。测试宿主没有可用的公网 IPv6 路由，公网 IPv6 和鸿蒙真机网络待验证。

curl 访问 Alpine 公共仓库返回 HTTP 200，Git 成功读取 GitHub 仓库的 HEAD。在最终预装工具的 Alpine 客体中，pip 通过经过证书校验的 HTTPS 从清华镜像下载了 idna 的 wheel，npm 以 IPv4 优先从官方 npm 仓库读取了预期版本，两条命令均正常退出。宿主直连官方 PyPI 的 IPv4 连接超时。Debian 12 的维护模式运行 `apt-get update` 和 `apt-get upgrade` 均成功，客体通过 HTTPS 从 Debian 官方仓库下载了约 6.1 MB 索引，当次没有要升级的软件包。
