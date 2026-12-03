import common from '@ohos.app.ability.common';
import fs from '@ohos.file.fs';
import picker from '@ohos.file.picker';
import util from '@ohos.util';
import { RuntimeChannelError } from './RuntimeCore';

type Transfer = (id: string, initrd: boolean) => Promise<string>;

export class QemuFiles {
  private picking = false;

  async run(context: common.Context, operation: string, transfer: Transfer): Promise<string | null> {
    if (this.picking) throw new RuntimeChannelError('ohos_qemu_picker_busy', '已有虚拟机文件操作。');
    this.picking = true;
    const id = util.generateRandomUUID(false);
    const directory = context.filesDir + '/qemu-transfers/' + id;
    const local = directory + '/disk';
    let created = false;
    let requested = false;
    let transferred = false;
    let backupDelivered = false;
    try {
      const pickerView = new picker.DocumentViewPicker(context);
      const exportFile = operation.startsWith('export') || operation.startsWith('repair');
      const select = new picker.DocumentSelectOptions();
      select.maxSelectNumber = 1;
      let selected: string[];
      if (exportFile) {
        const role = operation.endsWith('System') ? 'system' : 'user';
        selected = await pickerView.save({ newFileNames: ['dsh-' + role + '.qcow2'] });
      } else {
        selected = await pickerView.select(select);
      }
      if (selected.length !== 1) return null;
      await fs.mkdir(directory, true);
      created = true;
      let hasInitrd = false;
      if (!exportFile) {
        await this.copy(selected[0], local, true);
        if (operation === 'kernel') {
          const initrd = await pickerView.select(select);
          if (initrd.length === 1) {
            await this.copy(initrd[0], directory + '/initrd', true);
            hasInitrd = true;
          }
        }
      }
      requested = true;
      const result = await transfer(id, hasInitrd);
      transferred = true;
      if (exportFile) {
        await this.copy(local, selected[0], false);
        backupDelivered = true;
      }
      return result;
    } finally {
      this.picking = false;
      // An interrupted server call may still use the staging files. In
      // particular a recovery backup survives a destination write failure.
      if (created && (!requested || transferred && (!operation.startsWith('repair') || backupDelivered))) {
        await fs.rmdir(directory).catch(() => {});
      }
    }
  }

  private async copy(source: string, target: string, create: boolean): Promise<void> {
    const input = await fs.open(source, fs.OpenMode.READ_ONLY);
    try {
      const output = await fs.open(target, fs.OpenMode.READ_WRITE | fs.OpenMode.TRUNC |
        (create ? fs.OpenMode.CREATE : 0));
      try {
        await fs.copyFile(input.fd, output.fd);
        await fs.fsync(output.fd);
      } finally { await fs.close(output); }
    } finally { await fs.close(input); }
  }
}
