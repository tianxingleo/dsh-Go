# DSH Go for HarmonyOS

简体中文 · [English](README.en.md)

基于 [DSH Go v1.5.0](https://github.com/ccch1mneyyy/dsh-Go/releases/tag/v1.5.0) 的社区派生版本，面向 HarmonyOS 原生环境，重点改善平板横屏和本地 Linux 的联网、存储及离线使用。

[查看发布与补丁](https://github.com/tianxingleo/dsh-go-for-harmonyos/releases/latest) · [鸿蒙构建说明](app/ohos/README.md) · [上游鸿蒙使用指南](docs/guide/harmony/README.md)

## 改进内容

| 场景 | 改进 |
| --- | --- |
| 平板横屏 | 正确处理顶部居中的屏幕开孔，避免全屏启动时侧边留白挤掉正文。 |
| Linux 域名解析 | 补齐客体 DNS 配置。TinyEMU 优先使用鸿蒙默认网络的 IPv4 DNS。 |
| 软件包下载 | 可主动开启宿主转发，通过受限代理访问 PyPI、GitHub 和指定 Alpine 软件源。 |
| 磁盘管理 | 支持扩容至 4 GiB、磁盘备份和导出、离线检查及从备份恢复启动。 |
| 离线软件包 | 缓存并导入 Python wheel、已签名的 Alpine 软件包和经过校验的 Node 工具包。 |

## 获取与构建

1. 在[发布页](https://github.com/tianxingleo/dsh-go-for-harmonyos/releases/latest)下载对应源码或补丁。当前发布提供源码，供自行构建和测试。
2. 按[鸿蒙构建说明](app/ohos/README.md)准备 `oh-flutter`、API 26 工具链及 ARM64 原生依赖。HAP 需要使用自己的证书和设备调试描述文件签名后才能侧载。
3. 安装后进入「设置 → 能力 → Linux 环境」。在「磁盘与软件包」管理备份、容量和离线导入。更新前先导出重要数据，覆盖安装时沿用原有签名。

已在 MatePad Pro（WEB-W10）上签名并安装测试包。磁盘扩容、备份恢复、离线安装及代理请求已在同版 TinyEMU 环境验证。真机切换网络和系统强制结束后的恢复仍待复测。

## 反馈与来源

- 派生版本的问题可提交到[本仓库议题](https://github.com/tianxingleo/dsh-go-for-harmonyos/issues)，请附设备型号、系统版本、复现步骤及脱敏后的错误输出。
- 上游项目为 [ccch1mneyyy/dsh-Go](https://github.com/ccch1mneyyy/dsh-Go)，原版及其他平台的发布见[上游发布页](https://github.com/ccch1mneyyy/dsh-Go/releases)。本项目由社区维护。
- 源码遵循 [AGPL-3.0](LICENSE)。上游品牌与吉祥物的使用条件见[素材说明](ASSETS.md)，第三方组件见[许可声明](THIRD_PARTY_NOTICES.md)。
