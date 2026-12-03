# ARM64 Linux 运行时来源

DSH Go 的 ARM64 运行时参考 HiSH 的鸿蒙移植和两种 TCG 构建，使用了 `harmoninux/qemu` 的鸿蒙分支。HiSH 的参考提交为 `4c0e7f2b21eb977144ffa7e7d472a27a0192f84c`，许可证为 MIT。QEMU 分支及静态依赖的实际构建版本见 `source-lock.json`。构建脚本调整解释版共享库名称及其 ELF SONAME，使它可以与即时编译版同时打包。 [HiSH](https://github.com/harmoninux/HiSH) · [QEMU 鸿蒙分支](https://github.com/harmoninux/qemu)

QEMU 的整体分发条款为 GPL-2.0，部分源码有独立许可证。附带的 QEMU、GLib、GVDB、proxy-libintl、libslirp、libffi、libfdt、keycodemapdb、PCRE2、pixman、zlib 和 zstd 许可证与源码一同保留。发布二进制时应提供同一构建对应的完整源码、补丁和构建脚本。

内置客体使用 GPL-2.0 的 Linux 6.12.60 内核和 Alpine Linux 3.23.2 的 ARM64 最小文件系统。客体数据锁记录发行物和用于引入 Python、文件系统检查工具及其依赖的包。Alpine 软件包继续遵守其各自许可证。发布客体镜像时应同时提供该内核的源码和构建配置，以及镜像所含软件包的对应源码和构建配方。 [Linux 源码](https://git.kernel.org/pub/scm/linux/kernel/git/stable/linux.git/tag/?h=v6.12.60) · [HiSH 内核与配置](https://github.com/harmoninux/linux-config/releases/tag/kernel-20260228) · [Alpine aports](https://gitlab.alpinelinux.org/alpine/aports)
