"use client";

import { useState } from "react";
import { Download } from "lucide-react";
import { programNameById } from "@/lib/programs";
import { downloadBlob } from "@/lib/download";
import {
  rawRecordingCsv,
  rawRecordingFilename,
  type RawExportInfo,
} from "@/lib/mind/raw-csv";
import { useHasRawData, useRawCloudStatus } from "@/store/useRawDataStore";
import { RawCloudError, loadRawRecording } from "@/lib/sync/raw-data";
import { RawCloudFormatError } from "@/lib/mind/raw-cloud";
import { translator, useLocale, useT, type Locale, type TFunction } from "@/lib/i18n";

/** 書き出すときの記録の情報（表示言語で。節目の名前は部品が引く）。 */
export type RawExportDetails = Omit<RawExportInfo, "programName">;

/**
 * 脳波測定・10秒チェックの生データ（1秒ごとの値、lib/mind/raw-recording.ts）を CSV で
 * 書き出すボタン。生データがあるのは、測った端末と（取り込んだ測定なら）アカウント。
 * どちらにも無い記録には出さない（`explainMissing` の置き場所だけ、無い理由を1行で書く）。
 * アカウントにだけある生データは、押したときに読み込んでから書き出す。
 *
 * - `block`：幅いっぱい・文字つき（測り終えたダイアログ・記録のカード・レポート）
 * - `compact`：「CSV」だけ（10秒チェックの一覧の行）
 *
 * 保存の仕方は音声の書き出しと同じ downloadBlob（ブラウザのダウンロード／Android は
 * 「ダウンロード」フォルダ／Windows アプリは「名前を付けて保存」）。
 */
export default function RawDataExportButton({
  rawKey,
  details,
  variant = "block",
  explainMissing = false,
}: {
  rawKey: string;
  /** 押したときに呼ぶ（メモ・施術のタイミングは書き出す時点の値にしたいので）。 */
  details: (locale: Locale) => RawExportDetails;
  variant?: "block" | "compact";
  explainMissing?: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const has = useHasRawData(rawKey);
  const cloudStatus = useRawCloudStatus();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (has === null) return null;
  if (!has) {
    if (!explainMissing) return null;
    return (
      <p className="text-xs text-text-muted">
        {cloudStatus === "ready"
          ? t(
              "この記録の生データ（1秒ごとの値）は、アカウントにもこの端末にもありません。生データは、測った端末で新しい版のアプリにログインしていると、その端末からアカウントへ保存されます。生データを残す機能より前の測定には残っていません。",
              "This record's raw data (per-second values) isn't in your account or on this device. Raw data is saved to your account from the device that took the measurement while it's logged in to the latest app. Measurements from before raw data was kept have none."
            )
          : t(
              "この記録の生データ（1秒ごとの値）は、この端末にありません。アカウントに保存された生データは、いまは確かめられません（通信できないときなど）。",
              "This record's raw data (per-second values) isn't on this device. Raw data saved in your account can't be checked right now (for example, when you're offline)."
            )}
      </p>
    );
  }

  const run = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const tr = translator(locale);
    try {
      const rec = await loadRawRecording(rawKey);
      const info: RawExportInfo = {
        ...details(locale),
        programName: (id, recorded) =>
          programNameById(id, recorded, locale) || tr("名前のないプログラム", "Untitled program"),
      };
      const csv = rawRecordingCsv(rec, info, locale);
      await downloadBlob(new Blob([csv], { type: "text/csv" }), rawRecordingFilename(rec, info, locale));
    } catch (err) {
      console.error("[raw-data] export failed:", err);
      if (err instanceof RawCloudError || err instanceof RawCloudFormatError) {
        setError(cloudErrorText(err, tr));
        return;
      }
      // Android の保存の失敗（空き容量など）は、lib/native/downloads.ts が表示言語の文にしてある。
      const reason = err instanceof Error ? err.message : "";
      setError(
        reason
          ? tr(`エクスポートできませんでした（${reason}）`, `Couldn't export (${reason})`)
          : tr("エクスポートできませんでした", "Couldn't export")
      );
    } finally {
      setBusy(false);
    }
  };

  if (variant === "compact") {
    return (
      <div className="flex flex-col items-end gap-1">
        <button
          type="button"
          onClick={run}
          disabled={busy}
          aria-label={t("生データ（CSV）をエクスポート", "Export raw data (CSV)")}
          className="shrink-0 min-h-12 px-3 rounded-xl bg-navy text-text-primary text-sm font-bold neu-raised-sm neu-press flex items-center gap-1.5 disabled:opacity-60"
        >
          <Download size={16} strokeWidth={2} />
          CSV
        </button>
        {error && <p className="text-xs text-danger text-right">{error}</p>}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1">
      <button
        type="button"
        onClick={run}
        disabled={busy}
        className="w-full min-h-12 px-4 rounded-2xl bg-navy text-text-primary text-sm font-bold neu-raised-sm neu-press transition-transform flex items-center justify-center gap-2 disabled:opacity-60"
      >
        <Download size={16} strokeWidth={2} />
        {busy
          ? t("エクスポート中…", "Exporting…")
          : t("生データをエクスポート（CSV）", "Export raw data (CSV)")}
      </button>
      <p className="text-xs text-text-muted text-center">
        {t("1秒ごとの脳波の値。Excel などで開けます", "Brainwave values for each second. Opens in Excel and similar apps")}
      </p>
      {error && <p className="text-xs text-danger text-center">{error}</p>}
    </div>
  );
}

/** アカウントから読めなかったときの言葉（表示言語で）。 */
function cloudErrorText(err: RawCloudError | RawCloudFormatError, tr: TFunction): string {
  if (err instanceof RawCloudFormatError) {
    return err.code === "unsupported"
      ? tr(
          "このブラウザでは生データを開けませんでした。ブラウザを新しい版にするか、別の端末でお試しください",
          "This browser couldn't open the raw data. Please update the browser or try another device"
        )
      : tr("生データのファイルが壊れていて、読み込めませんでした", "The raw data file is damaged and couldn't be read");
  }
  switch (err.kind) {
    case "not_found":
      return tr("生データが見つかりませんでした", "Couldn't find the raw data");
    case "network":
      return tr(
        "生データを読み込めませんでした。通信環境をご確認のうえ、もう一度お試しください",
        "Couldn't load the raw data. Please check your internet connection and try again"
      );
    default:
      return tr("生データを読み込めませんでした", "Couldn't load the raw data");
  }
}
