// PreviewKit import-shape probe (diagnostic, runs once per process).
// Each import shape gets a real canPreview call in its own try/catch:
// true/false means the shape works, threw:<message> carries the failure.
// (The Kit has no default export: the compiler rejects such an import.)
import { filePreview as kitNamed } from '@kit.PreviewKit';
import ohosDefault from '@ohos.file.preview';
import common from '@ohos.app.ability.common';

async function attempt(label: string, work: () => Promise<boolean>): Promise<string> {
  try {
    return label + '=' + String(await work());
  } catch (error) {
    return label + '=threw:' + ((error as Error).message ?? 'error');
  }
}

export async function probePreviewKit(context: common.UIAbilityContext, uri: string): Promise<string> {
  const parts: string[] = [];
  parts.push(await attempt('kitNamed', async (): Promise<boolean> => {
    return await kitNamed.canPreview(context, uri);
  }));
  parts.push(await attempt('ohosDefault', async (): Promise<boolean> => {
    return await ohosDefault.canPreview(context, uri);
  }));
  return parts.join(' ');
}
