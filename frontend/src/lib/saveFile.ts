import { Capacitor } from '@capacitor/core';

/**
 * Hands a generated file (CSV export and the like) to the person.
 *
 * Browsers: a temporary link with `download`. The object URL is revoked a minute
 * later, not straight after the click, because some browsers start the download
 * asynchronously and a revoked URL cancels it.
 *
 * Android app: a WebView ignores `download` links to blobs, so the file is written
 * to the app's cache and opened in the system share sheet (Save to Files, Drive,
 * Gmail, …).
 */
export async function saveFile(blob: Blob, filename: string): Promise<void> {
  if (Capacitor.isNativePlatform()) {
    const [{ Filesystem, Directory }, { Share }] = await Promise.all([import('@capacitor/filesystem'), import('@capacitor/share')]);
    const written = await Filesystem.writeFile({ path: filename, data: await toBase64(blob), directory: Directory.Cache });
    await Share.share({ title: filename, files: [written.uri], dialogTitle: `Save ${filename}` });
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function toBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the file'));
    reader.readAsDataURL(blob);
  });
}
