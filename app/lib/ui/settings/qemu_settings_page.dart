import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../l10n/l10n.dart';
import '../../state/ohos_linux_state.dart';
import '../common/app_dialog.dart';
import '../shell/page_frame.dart';
import '../workspace/text_prompt.dart';
import 'settings_widgets.dart';

class QemuSettingsPage extends ConsumerWidget {
  const QemuSettingsPage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = context.l10n;
    final view = ref.watch(ohosLinuxProvider);
    final linux = ref.read(ohosLinuxProvider.notifier);
    final status = view.snapshot;
    final profile = status?.qemuProfile ?? const <String, Object?>{};
    final editable =
        status?.qemuAvailable == true &&
        status?.enabled == false &&
        !view.busy &&
        !view.moving;

    SettingsTile choice(
      String title,
      String key,
      String fallback,
      Map<String, String> choices, {
      Future<void> Function(String)? save,
    }) {
      final value = profile[key] as String? ?? fallback;
      return SettingsTile(
        title: title,
        value: Text(choices[value] ?? value),
        onTap: editable
            ? () async {
                final changed = await _choose(context, title, choices);
                if (changed != null && context.mounted) {
                  await (save?.call(changed) ??
                      linux.configureQemu({key: changed}));
                }
              }
            : null,
      );
    }

    SettingsTile number(
      String title,
      String key,
      int fallback,
      int min,
      int max, {
      Future<void> Function(int)? save,
    }) {
      final value = profile[key] as int? ?? fallback;
      return SettingsTile(
        title: title,
        value: Text('$value'),
        onTap: editable
            ? () async {
                final text = await showTextPrompt(
                  context,
                  title: title,
                  initial: '$value',
                  keyboardType: TextInputType.number,
                  validate: (value) {
                    final parsed = int.tryParse(value);
                    return parsed == null || parsed < min || parsed > max
                        ? l10n.qemuInvalidValue
                        : null;
                  },
                );
                if (text != null && context.mounted) {
                  final updated = int.parse(text);
                  await (save?.call(updated) ??
                      linux.configureQemu({key: updated}));
                }
              }
            : null,
      );
    }

    return AppPage.list(
      title: l10n.qemuTitle,
      children: [
        SettingsSection(
          children: [
            choice(
              l10n.qemuBackend,
              'backend',
              view.backendChoice,
              {
                'auto': l10n.qemuAuto,
                'qemu': 'QEMU ARM64',
                'tinyemu': 'TinyEMU',
              },
              save: linux.selectBackend,
            ),
            choice(l10n.qemuDistro, 'distro', 'alpine', {
              'alpine': 'Alpine',
              'ubuntu-24.04': 'Ubuntu 24.04',
              'debian-12': 'Debian 12',
              'custom': l10n.qemuCustom,
            }),
            choice(l10n.qemuJit, 'jit', 'auto', {
              'auto': l10n.qemuAuto,
              'tci': l10n.qemuCompatibility,
              'jit': l10n.qemuJitPreferred,
            }),
            if (status?.qemuMode case final mode?)
              SettingsTile(
                title: l10n.qemuActualMode,
                value: Text(mode.toUpperCase()),
                chevron: false,
              ),
            number(l10n.qemuCpu, 'cpus', 2, 1, 8),
            number(l10n.qemuMemory, 'memoryMiB', 1024, 256, 8192),
            number(
              l10n.qemuDisk,
              'sizeGiB',
              8,
              1,
              1024,
              save: linux.resizeQemuUser,
            ),
            SettingsSwitchTile(
              title: l10n.qemuOnDemand,
              value: profile['onDemand'] == true,
              onChanged: editable
                  ? (value) =>
                        unawaited(linux.configureQemu({'onDemand': value}))
                  : null,
            ),
            SettingsSwitchTile(
              title: l10n.qemuShareWorkspace,
              value: profile['shareWorkspace'] != false,
              onChanged: editable
                  ? (value) => unawaited(
                      linux.configureQemu({'shareWorkspace': value}),
                    )
                  : null,
            ),
          ],
        ),
        SettingsSection(
          title: l10n.qemuNetwork,
          children: [
            choice(
              l10n.qemuNetwork,
              'network',
              'offline',
              {'offline': l10n.qemuOffline, 'nat': 'NAT'},
              save: (value) => linux.configureQemu({
                'network': value,
                if (value == 'offline') 'forwards': [],
              }),
            ),
            SettingsTile(
              title: l10n.qemuForwards,
              onTap: editable && profile['network'] == 'nat'
                  ? () => _forwards(context, linux, profile['forwards'])
                  : null,
            ),
          ],
        ),
        SettingsSection(
          title: l10n.qemuImages,
          children: [
            for (final (operation, label) in [
              ('importSystem', l10n.qemuImportSystem),
              ('importUser', l10n.qemuImportUser),
              ('exportSystem', l10n.qemuExportSystem),
              ('exportUser', l10n.qemuExportUser),
              ('repairUser', l10n.qemuRepairUser),
              ('kernel', l10n.qemuUpdateKernel),
            ])
              SettingsTile(
                title: label,
                onTap: editable
                    ? () => _manageFile(context, linux, operation, label)
                    : null,
              ),
            SettingsTile(
              title: l10n.qemuRootDevice,
              value: Text(profile['rootDevice'] as String? ?? '/dev/vda'),
              onTap: editable
                  ? () async {
                      final value = await showTextPrompt(
                        context,
                        title: l10n.qemuRootDevice,
                        initial: profile['rootDevice'] as String? ?? '/dev/vda',
                        validate: (value) =>
                            RegExp(
                              r'^/dev/vda([1-9][0-9]{0,2})?$',
                            ).hasMatch(value)
                            ? null
                            : l10n.qemuInvalidValue,
                      );
                      if (value != null && context.mounted) {
                        await linux.configureQemu({'rootDevice': value});
                      }
                    }
                  : null,
            ),
          ],
        ),
        SettingsSection(
          children: [
            SettingsTile(
              title: l10n.qemuUpdatePackages,
              onTap: editable && profile['network'] == 'nat'
                  ? () async {
                      final confirmed = await showAppDialog<bool>(
                        context: context,
                        builder: (dialog) => AlertDialog(
                          title: Text(l10n.qemuUpdatePackages),
                          content: Text(l10n.qemuUpdatePackagesBody),
                          actions: [
                            TextButton(
                              onPressed: () => Navigator.pop(dialog, false),
                              child: Text(l10n.commonCancel),
                            ),
                            FilledButton(
                              onPressed: () => Navigator.pop(dialog, true),
                              child: Text(l10n.commonConfirm),
                            ),
                          ],
                        ),
                      );
                      if (confirmed == true && context.mounted) {
                        await linux.updateQemuPackages();
                      }
                    }
                  : null,
            ),
          ],
        ),
        if (view.error != null)
          Padding(
            padding: const EdgeInsets.all(16),
            child: Text(
              l10n.linuxRequestFailed,
              style: TextStyle(color: Theme.of(context).colorScheme.error),
            ),
          ),
        if (view.busy) const LinearProgressIndicator(),
      ],
    );
  }
}

class NativeToolsPage extends ConsumerWidget {
  const NativeToolsPage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = context.l10n;
    final view = ref.watch(ohosLinuxProvider);
    final status = view.snapshot;
    final tools = status?.nativeTools;
    final commands = tools?['commands'];
    final settings = ref.read(ohosLinuxProvider.notifier);
    final modes = {
      'auto': l10n.qemuAuto,
      'native-only': l10n.nativeToolsOnly,
      'linux-first': l10n.nativeToolsLinuxFirst,
    };
    final strategy =
        status?.qemuProfile?['executionStrategy'] as String? ?? 'auto';
    return AppPage.list(
      title: l10n.nativeToolsTitle,
      children: [
        SettingsSection(
          children: [
            SettingsTile(
              title: l10n.linuxStatus,
              value: Text(
                tools?['available'] == true
                    ? l10n.linuxStateOn
                    : l10n.linuxStateUnavailable,
              ),
              chevron: false,
            ),
            SettingsTile(
              title: l10n.nativeToolsStrategy,
              value: Text(modes[strategy] ?? modes['auto']!),
              onTap:
                  status?.qemuAvailable == true &&
                      status?.enabled == false &&
                      !view.busy
                  ? () async {
                      final selected = await _choose(
                        context,
                        l10n.nativeToolsStrategy,
                        modes,
                      );
                      if (selected != null && context.mounted) {
                        await settings.configureQemu({
                          'executionStrategy': selected,
                        });
                      }
                    }
                  : null,
            ),
            if (commands is List)
              for (final command in commands.whereType<String>())
                SettingsTile(title: command, chevron: false),
          ],
        ),
      ],
    );
  }
}

Future<String?> _choose(
  BuildContext context,
  String title,
  Map<String, String> choices,
) => showAppDialog<String>(
  context: context,
  builder: (dialog) => SimpleDialog(
    title: Text(title),
    children: [
      for (final entry in choices.entries)
        SimpleDialogOption(
          onPressed: () => Navigator.pop(dialog, entry.key),
          child: Text(entry.value),
        ),
    ],
  ),
);

Future<void> _forwards(
  BuildContext context,
  OhosLinuxController linux,
  Object? current,
) async {
  final l10n = context.l10n;
  final initial = current is List
      ? current
            .whereType<Map>()
            .map((rule) => '${rule['hostPort']}:${rule['guestPort']}')
            .join(',')
      : '';
  final text = await showTextPrompt(
    context,
    title: l10n.qemuForwards,
    initial: initial,
    hint: '2222:22,8080:80',
    validate: (value) {
      if (value.trim().isEmpty) return null;
      final rules = value.split(',');
      final ports = <int>{};
      for (final rule in rules) {
        final parts = rule.trim().split(':');
        final host = parts.length == 2 ? int.tryParse(parts.first) : null;
        final guest = parts.length == 2 ? int.tryParse(parts.last) : null;
        if (host == null ||
            guest == null ||
            host < 1 ||
            host > 65535 ||
            guest < 1 ||
            guest > 65535 ||
            !ports.add(host)) {
          return l10n.qemuInvalidValue;
        }
      }
      return rules.length <= 16 ? null : l10n.qemuInvalidValue;
    },
  );
  if (text == null || !context.mounted) return;
  final parts = text.trim().isEmpty ? <String>[] : text.split(',');
  await linux.configureQemu({
    'forwards': [
      for (final item in parts)
        {
          'hostPort': int.parse(item.trim().split(':').first),
          'guestPort': int.parse(item.trim().split(':').last),
        },
    ],
  });
}

Future<void> _manageFile(
  BuildContext context,
  OhosLinuxController linux,
  String operation,
  String label,
) async {
  if (operation.startsWith('import') || operation.startsWith('repair')) {
    final l10n = context.l10n;
    final confirmed = await showAppDialog<bool>(
      context: context,
      builder: (dialog) => AlertDialog(
        title: Text(label),
        content: Text(l10n.qemuReplaceConfirm),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(dialog, false),
            child: Text(l10n.commonCancel),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(dialog, true),
            child: Text(l10n.commonConfirm),
          ),
        ],
      ),
    );
    if (confirmed != true || !context.mounted) return;
  }
  await linux.manageQemuFile(operation);
}
