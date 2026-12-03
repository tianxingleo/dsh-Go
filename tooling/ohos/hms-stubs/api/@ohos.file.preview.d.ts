// 非官方，只为检查调用方逻辑。无 Preview Kit 实现。
import type common from './@ohos.app.ability.common';

declare namespace filePreview {
  interface PreviewInfo {
    title?: string;
    uri: string;
    mimeType: string;
  }

  function canPreview(context: common.UIAbilityContext, uri: string): Promise<boolean>;
  function openPreview(context: common.UIAbilityContext, file: PreviewInfo): Promise<void>;
}

export default filePreview;
