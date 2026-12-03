import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../l10n/l10n.dart';
import '../../runtime/ohos_linux_runtime.dart';
import '../../state/ohos_linux_state.dart';
import '../common/app_dialog.dart';
import '../shell/page_frame.dart';
import '../workspace/text_prompt.dart';
import 'settings_widgets.dart';

class LinuxManagementPage extends ConsumerStatefulWidget {
  const LinuxManagementPage({super.key});

  @override
  ConsumerState<LinuxManagementPage> createState() =>
      _LinuxManagementPageState();
}

class _LinuxManagementPageState extends ConsumerState<LinuxManagementPage> {
  OhosLinuxController get _linux => ref.read(ohosLinuxProvider.notifier);
  int _memory = 512;
  int? _disk;

  @override
  void initState() {
    super.initState();
    unawaited(_loadResources());
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) unawaited(_linux.manage('refreshVault'));
    });
  }

  Future<void> _loadResources() async {
    final prefs = await SharedPreferences.getInstance();
    if (!mounted) return;
    setState(() {
      _memory = prefs.getInt(OhosLinuxController.memoryKey) ?? 512;
      _disk = prefs.getInt(OhosLinuxController.diskKey);
    });
  }

  Future<bool> _confirm(String title, String message) async {
    final l10n = context.l10n;
    return await showAppDialog<bool>(
              context: context,
              builder: (dialog) => AlertDialog(
                title: Text(title),
                content: Text(message),
                actions: [
                  TextButton(
                    onPressed: () => Navigator.pop(dialog),
                    child: Text(l10n.commonCancel),
                  ),
                  FilledButton(
                    onPressed: () => Navigator.pop(dialog, true),
                    child: Text(l10n.commonConfirm),
                  ),
                ],
              ),
            ) ==
            true &&
        mounted;
  }

  Future<void> _capacity(bool memory) async {
    final l10n = context.l10n;
    final choices = memory
        ? [256, 384, 512, 768, 1024]
        : [0, 512, 1024, 2048, 4096];
    final value = await showAppDialog<int>(
      context: context,
      builder: (dialog) => SimpleDialog(
        title: Text(memory ? l10n.linuxMemoryCapacity : l10n.linuxDiskCapacity),
        children: [
          for (final size in choices)
            SimpleDialogOption(
              onPressed: () => Navigator.pop(dialog, size),
              child: Text(size == 0 ? l10n.linuxDiskCurrent : '$size MiB'),
            ),
        ],
      ),
    );
    if (value == null || !mounted) return;
    await _linux.setResources(
      memory ? value : _memory,
      memory ? _disk : (value == 0 ? null : value),
    );
    if (mounted) await _loadResources();
  }

  Future<void> _import() async {
    final l10n = context.l10n;
    final name = await showTextPrompt(
      context,
      title: l10n.linuxImportPackage,
      caption: l10n.linuxImportPackageHint,
      validate: (text) =>
          RegExp(
            r'^(?:[A-Za-z0-9][A-Za-z0-9._+-]{0,150}\.(whl|apk)|dsh-toolbox-node\.zip)$',
          ).hasMatch(text.trim())
          ? null
          : l10n.linuxPackageInvalid,
    );
    if (name == null || !mounted) return;
    final digest = await showTextPrompt(
      context,
      title: l10n.linuxPackageDigest,
      mono: true,
      validate: (text) => RegExp(r'^[a-fA-F0-9]{64}$').hasMatch(text.trim())
          ? null
          : l10n.linuxPackageInvalid,
    );
    if (digest == null || !mounted) return;
    await _linux.manage('importPackage', {
      'name': name.trim(),
      'sha256': digest.trim().toLowerCase(),
    });
  }

  Future<void> _openBackup(OhosLinuxDiskBackup backup, bool offline) async {
    final l10n = context.l10n;
    final action = await showAppDialog<String>(
      context: context,
      builder: (dialog) => SimpleDialog(
        title: Text(l10n.linuxBackupTitle),
        children: [
          SimpleDialogOption(
            onPressed: () => Navigator.pop(dialog, 'exportBackup'),
            child: Text(l10n.linuxExportBackup),
          ),
          if (offline)
            SimpleDialogOption(
              onPressed: () => Navigator.pop(dialog, 'restoreBackup'),
              child: Text(l10n.linuxRestoreBackup),
            ),
        ],
      ),
    );
    if (action == null || !mounted) return;
    final confirmed = action == 'restoreBackup'
        ? await _confirm(l10n.linuxRestoreBackup, l10n.linuxRestoreConfirm)
        : await _confirm(l10n.linuxExportBackup, l10n.linuxExportBackupHint);
    if (confirmed) await _linux.manage(action, {'backupId': backup.id});
  }

  @override
  Widget build(BuildContext context) {
    final l10n = context.l10n;
    final view = ref.watch(ohosLinuxProvider);
    final snapshot = view.snapshot;
    final ready = snapshot != null && !view.busy && !view.moving;
    final offline =
        ready &&
        snapshot.nativeMemoryRelease == null &&
        (view.state == OhosLinuxState.disabled ||
            view.state == OhosLinuxState.failed);
    final backupItems = snapshot?.diskBackups ?? const [];
    final packages = snapshot?.packages ?? const [];
    return AppPage.list(
      title: l10n.linuxManagementTitle,
      subtitle: view.error == null ? null : Text(l10n.linuxManagementFailed),
      children: [
        SettingsSection(
          title: l10n.linuxCapacityTitle,
          footer: Text(l10n.linuxCapacityHint),
          children: [
            SettingsTile(
              title: l10n.linuxMemoryCapacity,
              value: Text('$_memory MiB'),
              onTap: ready ? () => _capacity(true) : null,
            ),
            SettingsTile(
              title: l10n.linuxDiskCapacity,
              value: Text(_disk == null ? l10n.linuxDiskCurrent : '$_disk MiB'),
              onTap: ready ? () => _capacity(false) : null,
            ),
          ],
        ),
        SettingsSection(
          title: l10n.linuxBackupTitle,
          footer: Text(l10n.linuxBackupHint),
          children: [
            SettingsTile(
              title: l10n.linuxCreateBackup,
              onTap: offline ? () => _linux.manage('backup') : null,
            ),
            SettingsTile(
              title: l10n.linuxDiskCheck,
              onTap: offline
                  ? () async {
                      if (await _confirm(
                        l10n.linuxDiskCheck,
                        l10n.linuxRecoverConfirm,
                      )) {
                        await _linux.manage('recover');
                      }
                    }
                  : null,
            ),
            for (final backup in backupItems)
              SettingsTile(
                title: MaterialLocalizations.of(
                  context,
                ).formatMediumDate(backup.created),
                subtitle: '${backup.bytes ~/ 1048576} MiB · ${backup.id}',
                onTap: ready ? () => _openBackup(backup, offline) : null,
              ),
          ],
        ),
        SettingsSection(
          title: l10n.linuxPackagesTitle,
          footer: Text(
            snapshot?.packageState == 'ready'
                ? l10n.linuxPackagesReady
                : (snapshot?.packageState ?? l10n.linuxPackagesHint),
          ),
          children: [
            SettingsTile(
              title: l10n.linuxImportPackage,
              onTap: ready ? _import : null,
            ),
            SettingsTile(
              title: l10n.linuxApplyPackages,
              onTap: ready && snapshot.admission
                  ? () => _linux.manage('applyPackages')
                  : null,
            ),
            for (final package in packages)
              SettingsTile(
                title: package.name,
                subtitle: l10n.linuxPackageRemove,
                onTap: ready
                    ? () async {
                        if (await _confirm(
                          l10n.linuxPackageRemove,
                          package.name,
                        )) {
                          await _linux.manage('removePackage', {
                            'name': package.name,
                          });
                        }
                      }
                    : null,
              ),
          ],
        ),
      ],
    );
  }
}
