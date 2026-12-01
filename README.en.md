# DSH Go for HarmonyOS

[简体中文](README.md) · English

A community fork of [DSH Go v1.5.0](https://github.com/ccch1mneyyy/dsh-Go/releases/tag/v1.5.0) for native HarmonyOS, focused on tablet landscape layouts and local Linux networking, storage, and offline use.

[Releases and patches](https://github.com/tianxingleo/dsh-go-for-harmonyos/releases/latest) · [HarmonyOS build instructions](app/ohos/README.md) · [Upstream HarmonyOS guide](docs/guide/harmony/README.md)

## Changes

| Area | Improvement |
| --- | --- |
| Tablet landscape | Handles a top-center display cutout without letting side insets collapse the fullscreen content. |
| Linux DNS | Supplies guest DNS configuration and uses the HarmonyOS default network’s IPv4 DNS in TinyEMU. |
| Package downloads | Offers opt-in host forwarding through a restricted proxy for PyPI, GitHub, and selected Alpine sources. |
| Disk management | Supports expansion to 4 GiB, backup and export, offline checks, and startup from a backup. |
| Offline packages | Caches and imports Python wheels, signed Alpine packages, and checksum-verified Node tool bundles. |

## Get started

1. Download the source or patch from the [release page](https://github.com/tianxingleo/dsh-go-for-harmonyos/releases/latest). The current release provides source for local builds and testing.
2. Follow the [HarmonyOS build instructions](app/ohos/README.md) to prepare `oh-flutter`, the API 26 toolchain, and ARM64 native dependencies. Sign the HAP with your own certificate and device debug profile before sideloading.
3. Open **Settings → Capabilities → Linux Environment**. Use **Disk and Packages** for backups, capacity, and offline imports. Export important data before updating, and reuse the original signing identity for in-place upgrades.

A signed test build was installed on a MatePad Pro (WEB-W10). Disk expansion, backup recovery, offline installation, and proxied requests were tested in the matching TinyEMU runtime. Switching networks and recovery after a system force-stop still need a device retest.

## Feedback and credits

- Report fork-specific issues in the [issue tracker](https://github.com/tianxingleo/dsh-go-for-harmonyos/issues). Include the device, OS version, steps to reproduce, and redacted errors.
- [ccch1mneyyy/dsh-Go](https://github.com/ccch1mneyyy/dsh-Go) is the upstream project. See the [upstream releases](https://github.com/ccch1mneyyy/dsh-Go/releases) for its official builds and other platforms. This fork is community-maintained.
- Source code is licensed under [AGPL-3.0](LICENSE). See the [asset terms](ASSETS.md) for upstream branding and mascots and the [third-party notices](THIRD_PARTY_NOTICES.md) for bundled components.
