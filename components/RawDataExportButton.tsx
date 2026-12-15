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
import { getRawRecording, useHasRawData } from "@/store/useRawDataStore";
import { translator, useLocale, useT, type Locale } from "@/lib/i18n";

/** 書き出すときの記録の情報（表示言語で。節目の名前は部品が引く）。 */
export type RawExportDetails = Omit<RawExportInfo, "programName">;

/**
 * 脳波測定・10秒チェックの生データ（1秒ごとの値、lib/mind/raw-recording.ts）を CSV で
 * 書き出すボタン。生データは測った端末にだけあるので、この端末に無い記録には出さない
 * （`explainMissing` の置き場所だけ、無い理由を1行で書く）。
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (has === null) return null;
  if (!has) {
    return explainMissing ? (
      <p className="text-xs text-text-muted">
        {t(
          "この記録の生データ（1秒ごとの値）は、この端末にありません。生データは測った端末にだけ、アプリを更新した後の最近の測定の分が残ります。",
          "This record's raw data (per-second values) isn't on this device. Raw data is kept only on the device that took the measurement, for recent measurements made after the app update."
        )}
      </p>
    ) : null;
  }

  const run = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const tr = translator(locale);
    try {
      const rec = await getRawRecording(rawKey);
      if (!rec) {
        setError(tr("この端末に生データが見つかりませんでした", "Couldn't find the raw data on this device"));
        return;
      }
      const info: RawExportInfo = {
        ...details(locale),
        programName: (id, recorded) =>
          programNameById(id, recorded, locale) || tr("名前のないプログラム", "Untitled program"),
      };
      const csv = rawRecordingCsv(rec, info, locale);
      await downloadBlob(new Blob([csv], { type: "text/csv" }), rawRecordingFilename(rec, info, locale));
    } catch (err) {
      console.error("[raw-data] export failed:", err);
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
