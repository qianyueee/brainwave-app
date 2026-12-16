import { IS_ANDROID_APP } from "./platform";

/**
 * ファイルとして保存する（ブラウザのダウンロード）。音声の書き出し（lib/audio-export.ts）と
 * 脳波の生データの CSV（components/RawDataExportButton.tsx）が使う。
 *
 * Android アプリの WebView は blob: の <a download> を保存できないので、端末の
 * 「ダウンロード」フォルダへネイティブで書く（lib/native/downloads.ts）——保存し終えてから
 * resolve する。
 *
 * blob: の URL は1分置いてから捨てる。Windows アプリ（WebView2）はダウンロードの
 * 始まりで「名前を付けて保存」を開いて待つ——Chromium は読み始めた blob を URL と
 * 別に握っているので捨てても保存できるはずだが、確かめられない実機の都合に賭けない。
 */
export async function downloadBlob(blob: Blob, filename: string): Promise<void> {
  if (IS_ANDROID_APP) {
    const native = await import("./native/downloads");
    if (native.canSaveToDownloads()) {
      await native.saveBlobToDownloads(blob, filename);
      return;
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
