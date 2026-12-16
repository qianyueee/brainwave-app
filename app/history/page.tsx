"use client";

import { useState, useEffect } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { usePlaybackHistory } from "@/store/usePlaybackHistoryStore";
import { useBrainProfileStore } from "@/store/useBrainProfileStore";
import { useAuthStore } from "@/store/useAuthStore";
import { useSubjectStore, activeSubject } from "@/store/useSubjectStore";
import { useHistorySelectionStore } from "@/store/useHistorySelectionStore";
import { useRefreshAccountViewsOnMount } from "@/lib/sync/account-views";
import type { BrainProfile } from "@/lib/brain-profile";
import { compositeScore, scoreColor, measurementLabel } from "@/lib/brain-measurements";
import {
  NO_SUBJECT,
  NO_SUBJECT_NAME,
  matchesSubject,
  resolveSubjectKey,
  subjectDisplayName,
  subjectGroups,
} from "@/lib/subject-groups";
import { sessionTagLabel } from "@/lib/brain-measurements";
import { describePlayback } from "@/lib/mind/playback-label";
import { intlLocale, useLocale, useT, type Locale } from "@/lib/i18n";
import SimpleCalendar from "@/components/SimpleCalendar";
import BrainTrendChart from "@/components/BrainTrendChart";
import BrainRadarChart from "@/components/BrainRadarChart";
import Fullscreenable from "@/components/Fullscreenable";
import EegUploader from "@/components/EegUploader";
import SignalQualityBadge from "@/components/SignalQualityBadge";
import BaselineCheckList from "@/components/BaselineCheckList";
import { syncNoteFromMeasurement, syncPhaseFromMeasurement } from "@/lib/mind/note-sync";
import { readTreatmentPhase } from "@/lib/before-after";
import { treatmentPhaseTag } from "@/lib/treatment-phase-label";
import TreatmentPhasePicker from "@/components/TreatmentPhasePicker";
import RawDataExportButton from "@/components/RawDataExportButton";
import { rawMeasurementKey } from "@/lib/mind/raw-recording";
import { DEFAULT_TARGET_HZ } from "@/lib/mind/resonance";
import { removeRawRecordings } from "@/store/useRawDataStore";
import { formatTreeDate } from "@/lib/sync-tree";
import { useSyncTreeView } from "@/store/useSyncTreeStore";
import { Trash2, BrainCircuit, Lock, BarChart3, Pencil, StickyNote, TreeDeciduous, ChevronRight } from "lucide-react";
import PageColumn from "@/components/PageColumn";
import PageHeader from "@/components/PageHeader";
import AccountSaveBanner from "@/components/AccountSaveBanner";

/** Max length of a measurement memo (matches the mind-map list). */
const NOTE_MAX = 200;

/**
 * 木の完成日（ローカルの YYYY-MM-DD）。日本語は従来どおり「7/2」、英語は
 * 月名で「Jul 2」——数字だけの月/日は英語圏でも読み順が割れる。
 */
function treeDateLabel(iso: string, locale: Locale): string {
  if (locale !== "en") return formatTreeDate(iso);
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(intlLocale(locale), {
    month: "short",
    day: "numeric",
  });
}

/** Element id of the measurement card — the calendar scrolls here after a pick. */
const RECORD_CARD_ID = "history-brain-record";

/**
 * The measurement picked on the calendar, shown in full. Not collapsible — the
 * calendar already answers "which one", so there is exactly one card and it is
 * always open.
 */
function MeasurementDetail({
  m,
  showSubject,
  onDelete,
  onView,
}: {
  m: BrainProfile;
  /** Whose record this is — worth showing once the history mixes people. */
  showSubject: boolean;
  onDelete: (uploadedAt: string) => void;
  /** Open this measurement on the Sync Report page (脳特性チャート). */
  onView: (uploadedAt: string) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const [editingNote, setEditingNote] = useState(false);
  const [draft, setDraft] = useState("");
  const total = compositeScore(m.indicators);
  const date = new Date(m.uploadedAt);
  // 測定中に流していたプログラム（再生中／一時停止中／なし）。分からない記録は null。
  const playbackText = describePlayback(m.playback, locale);

  return (
    <div
      id={RECORD_CARD_ID}
      className="bg-surface border border-surface-border rounded-3xl neu-raised p-4 flex flex-col gap-3 scroll-mt-28"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-base font-bold text-text-primary">
            {date.toLocaleDateString(intlLocale(locale), {
              year: "numeric",
              month: "long",
              day: "numeric",
            })}
          </p>
          {showSubject && m.subject && (
            <p className="text-sm font-bold text-primary truncate">
              {subjectDisplayName(m.subject, locale)}
            </p>
          )}
          <p className="text-sm text-text-secondary truncate">{sessionTagLabel(m, locale)}</p>
          {playbackText && (
            <p className="text-sm text-text-secondary break-words">
              {t("プログラム", "Program")}: {playbackText}
            </p>
          )}
          <SignalQualityBadge qualityPct={m.qualityPct} className="mt-1" />
        </div>
        <div className="text-right shrink-0">
          <p
            className="text-xl font-mono font-bold tabular-nums"
            style={{ color: scoreColor(total) }}
          >
            {total}
          </p>
          <p className="text-xs text-text-muted">{t("総合", "Overall")}</p>
        </div>
      </div>

      <Fullscreenable title={measurementLabel(m, locale)}>
        <BrainRadarChart indicators={m.indicators} size="small" showScores />
      </Fullscreenable>

      {/* 施術のタイミング。測り終えたときに選び忘れた・選び間違えた回、この項目より前の
          記録も、ここで選べる（AI 比較分析が使う。lib/before-after.ts）。 */}
      <TreatmentPhasePicker
        value={readTreatmentPhase(m.treatmentPhase)}
        onChange={(p) => syncPhaseFromMeasurement(m.uploadedAt, p)}
      />

      {/* Memo — kept in sync with the mind-map session's memo. */}
      {editingNote ? (
        <div className="flex flex-col gap-2">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={2}
            maxLength={NOTE_MAX}
            autoFocus
            placeholder={t(
              "メモを入力…（体調・気分・状況など）",
              "Write a note… (how you feel, your mood, what was going on)"
            )}
            className="w-full rounded-xl bg-navy neu-inset p-3 text-sm text-text-primary placeholder:text-text-muted resize-none outline-none focus:ring-1 focus:ring-primary"
          />
          <div className="flex items-center justify-between">
            <span className="text-xs text-text-muted tabular-nums">
              {draft.length}/{NOTE_MAX}
            </span>
            <div className="flex gap-2">
              <button
                onClick={() => setEditingNote(false)}
                className="min-h-12 px-4 py-2 rounded-xl bg-navy text-text-secondary text-sm font-medium neu-raised-sm neu-press transition-transform"
              >
                {t("キャンセル", "Cancel")}
              </button>
              <button
                onClick={() => {
                  syncNoteFromMeasurement(m.uploadedAt, draft);
                  setEditingNote(false);
                }}
                className="min-h-12 px-4 py-2 rounded-xl bg-primary text-on-primary text-sm font-bold neu-raised-sm neu-press transition-transform"
              >
                {t("保存", "Save")}
              </button>
            </div>
          </div>
        </div>
      ) : m.note ? (
        <button
          onClick={() => {
            setDraft(m.note ?? "");
            setEditingNote(true);
          }}
          className="w-full text-left flex items-start gap-2 rounded-xl bg-navy neu-inset p-3 active:opacity-70"
        >
          <StickyNote size={16} className="shrink-0 mt-0.5 text-text-muted" />
          <span className="flex-1 text-sm text-text-secondary whitespace-pre-wrap break-words">
            {m.note}
          </span>
          <Pencil size={14} className="shrink-0 mt-0.5 text-text-muted" />
        </button>
      ) : (
        <button
          onClick={() => {
            setDraft("");
            setEditingNote(true);
          }}
          className="self-start flex items-center gap-1.5 text-sm text-text-muted active:opacity-70"
        >
          <Pencil size={14} /> {t("メモを追加", "Add a note")}
        </button>
      )}

      {/* 1秒ごとの生データ（CSV）。測った端末にだけある。アプリで測った記録（読めた割合を
          持つ）で端末に無いときは、その理由を1行で——ファイルのアップロードには出さない。 */}
      <RawDataExportButton
        rawKey={rawMeasurementKey(m.uploadedAt)}
        explainMissing={m.qualityPct !== undefined}
        details={(loc) => ({
          subject: m.subject ? subjectDisplayName(m.subject, loc) : null,
          phase: treatmentPhaseTag(m.treatmentPhase, loc),
          note: m.note,
          program: describePlayback(m.playback, loc),
          targetHz: m.targetHz,
          defaultTargetHz: DEFAULT_TARGET_HZ,
        })}
      />

      <div className="flex items-center justify-between gap-2">
        <button
          onClick={() => onView(m.uploadedAt)}
          className="flex items-center gap-2 min-h-12 px-4 py-2 rounded-2xl bg-primary text-on-primary text-sm font-bold neu-raised-sm neu-press transition-transform"
        >
          <BarChart3 size={16} /> {t("レポートで見る", "View in Report")}
        </button>
        <button
          onClick={() => {
            if (window.confirm(t("この記録を削除しますか？", "Delete this record?"))) {
              onDelete(m.uploadedAt);
            }
          }}
          className="flex items-center gap-2 min-h-12 px-4 py-2 rounded-2xl bg-navy text-danger text-sm font-medium neu-raised-sm neu-press transition-transform"
        >
          <Trash2 size={16} /> {t("削除", "Delete")}
        </button>
      </div>
    </div>
  );
}

export default function HistoryPage() {
  const router = useRouter();
  const t = useT();
  const locale = useLocale();
  // 再生の記録（端末に残り、ログイン中はアカウントとも揃う。useAppStore.sessionLogs は
  // この起動のあいだだけの流れで、Sync Tree の積算用）。
  const sessionLogs = usePlaybackHistory();
  const measurements = useBrainProfileStore((s) => s.measurements);
  const deleteMeasurement = useBrainProfileStore((s) => s.deleteMeasurement);
  const setViewingMeasurement = useBrainProfileStore((s) => s.setViewingMeasurement);
  const user = useAuthStore((s) => s.user);
  const authLoading = useAuthStore((s) => s.loading);
  const openAuthModal = useAuthStore((s) => s.openAuthModal);
  const subject = useSubjectStore(activeSubject);
  // Pick up records measured on another device (the desktop app) since the
  // last read — navigating here inside the app fires no focus event.
  useRefreshAccountViewsOnMount();

  // Guard hydration mismatch from persisted measurements
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => {
    setHydrated(true);
  }, []);

  // 表示する測定はカレンダーで選ぶ（SimpleCalendar が書く）。選択はページの外
  // （ストア）に持つ——「レポートで見る」から戻ってきたとき、最新ではなく見ていた
  // 記録が開いたままであるように。
  const recordId = useHistorySelectionStore((s) => s.recordId);
  const setRecordId = useHistorySelectionStore((s) => s.setRecordId);

  // 再生の記録は端末に残る（persist 由来）ので、数えるのは mount 後。
  const totalSessions = hydrated ? sessionLogs.length : 0;
  const totalMinutes = hydrated
    ? Math.round(sessionLogs.reduce((sum, log) => sum + log.duration, 0) / 60)
    : 0;

  // Sync Tree（ログイン中だけ・アカウントにある）。統計タイルと記録カードは
  // ホームのカード・/tree と同じストアを読むので、数字が食い違わない。
  const tree = useSyncTreeView();
  const completedTrees = tree.view === "ready" ? tree.fold.completed : [];

  // Newest first (`measurements` is oldest→newest).
  const ordered = [...measurements].reverse();

  // ── カレンダーで選んだ測定 → 脳波の記録 ──
  // Grouped by the name stored on each record (a measurement keeps the name, not
  // an id, so it stays readable after a rename), most recently measured first.
  const groups = hydrated
    ? subjectGroups(ordered, (m) => ({ key: m.subject, name: m.subject }))
    : [];
  // Nothing picked yet (or the pick was deleted): the newest record of whoever is
  // being measured on Sync Brain, else the newest record of all.
  const defaultKey = resolveSubjectKey(null, groups, subject?.name);
  const selected = hydrated
    ? (measurements.find((m) => m.uploadedAt === recordId) ??
      (defaultKey
        ? ordered.find((m) => matchesSubject({ key: m.subject }, defaultKey))
        : undefined) ??
      ordered[0] ??
      null)
    : null;

  // Oldest→newest for the trend chart. Only the picked record's person feeds
  // the trend: a curve drawn through several people's measurements is not a trend.
  const selectedKey = selected ? selected.subject || NO_SUBJECT : null;
  const forSubject = selectedKey
    ? measurements.filter((m) => matchesSubject({ key: m.subject }, selectedKey))
    : [];

  const viewOnReport = (uploadedAt: string) => {
    // 「最新」のまま（recordId が null）だと、戻るまでに新しい測定が入れば
    // そちらへ移ってしまう——いま開いている1件をはっきり選び直してから行く。
    setRecordId(uploadedAt);
    setViewingMeasurement(uploadedAt);
    router.push("/report");
  };

  // カレンダーの明細で測定を選んだら、その記録のカードを見せる（モバイルでは
  // カレンダーの下の方にあって、選んでも画面の外で変わるだけになる）。
  const showRecordCard = () => {
    requestAnimationFrame(() =>
      document
        .getElementById(RECORD_CARD_ID)
        ?.scrollIntoView({ behavior: "smooth", block: "nearest" })
    );
  };

  return (
    <div style={{ animation: "fade-in 0.3s ease-out" }}>
      <PageHeader
        title="Sync History"
        subtitle={t("あなたのチューニング記録", "Your tuning records")}
      />

      <PageColumn>
      <AccountSaveBanner />

      {/* Mobile: single column. Desktop: stats+calendar | history side by side. */}
      <div className="flex flex-col gap-6 md:grid md:grid-cols-2 md:gap-6 md:items-start">
      <div className="flex flex-col gap-6">
      {/* Stats summary */}
      <div className="flex gap-3">
        <div className="flex-1 bg-surface border border-surface-border rounded-3xl p-4 text-center neu-raised">
          <p className="text-2xl font-bold text-primary">{totalSessions}</p>
          <p className="text-xs text-text-muted mt-1">{t("セッション", "Sessions")}</p>
        </div>
        <div className="flex-1 bg-surface border border-surface-border rounded-3xl p-4 text-center neu-raised">
          <p className="text-2xl font-bold text-accent">{totalMinutes}</p>
          <p className="text-xs text-text-muted mt-1">{t("合計（分）", "Total (min)")}</p>
        </div>
        {/* 育てた木 — /tree・ホームのカードと同じストアを読む（数字は同源）。
            未ログイン・読み込み中は数えようがないので「—」 */}
        <div className="flex-1 bg-surface border border-surface-border rounded-3xl p-4 text-center neu-raised">
          <p className="text-2xl font-bold text-accent">
            {tree.view === "ready" ? completedTrees.length : "—"}
          </p>
          <p className="text-xs text-text-muted mt-1">{t("育てた木", "Trees grown")}</p>
        </div>
      </div>

      <SimpleCalendar onPickMeasurement={showRecordCard} />

      {/* Sync Tree の記録 — 植え替えた木と完成日（202 に届いた日）が溜まっていく。 */}
      <Link
        href="/tree"
        className="bg-surface border border-surface-border rounded-3xl p-5 flex flex-col gap-2 neu-raised neu-press"
      >
        <div className="flex items-center gap-2">
          <TreeDeciduous size={20} strokeWidth={1.5} className="text-accent" />
          <h2 className="text-base font-bold text-text-primary">
            {t("Sync Tree の記録", "Sync Tree records")}
          </h2>
          <ChevronRight size={18} className="ml-auto text-text-muted" aria-hidden="true" />
        </div>
        <p className="text-sm text-text-secondary">
          {tree.view === "ready"
            ? completedTrees.length > 0
              ? completedTrees
                  .map((tr) =>
                    t(
                      `${tr.index}号木 ${formatTreeDate(tr.completedAt)}`,
                      `Tree ${tr.index} (${treeDateLabel(tr.completedAt, locale)})`
                    )
                  )
                  .join(t("　・　", " · "))
              : t(
                  "木が1本育つと、ここに完成日が記録されます",
                  "When a tree is fully grown, its completion date will be recorded here"
                )
            : tree.view === "logged-out"
              ? t(
                  "ログインすると、育てた木がここに記録されます",
                  "Log in and the trees you grow will be recorded here"
                )
              : tree.view === "error"
                ? t("木の記録を読み込めませんでした", "Couldn't load your tree records")
                : tree.view === "loading"
                  ? t("読み込み中…", "Loading…")
                  : "—"}
        </p>
      </Link>
      </div>

      <div className="flex flex-col gap-6">
      {/* Brainwave measurement history */}
      <div className="flex flex-col gap-3">
        <div>
          <h2 className="text-xl font-bold text-text-primary">
            {t("脳波の記録", "Brainwave records")}
          </h2>
          <p className="text-sm text-text-secondary mt-1">
            {t("測定ごとの6指標の推移", "Trend of the 6 indicators across your measurements")}
          </p>
          {measurements.length > 0 && (
            <p className="text-xs text-text-muted mt-1">
              {t(
                "カレンダーの日付をタップすると、その日の測定を表示します",
                "Tap a date on the calendar to show that day's measurement"
              )}
              {groups.length > 1 && selected && (
                <>
                  {t("（測定者：", " (person: ")}
                  {subjectDisplayName(selected.subject || NO_SUBJECT_NAME, locale)}
                  {t("）", ")")}
                </>
              )}
            </p>
          )}
        </div>

        {!hydrated ? null : !authLoading && !user ? (
          <div className="bg-surface border border-surface-border rounded-3xl p-8 text-center neu-raised flex flex-col items-center gap-4">
            <div className="w-16 h-16 rounded-full bg-navy flex items-center justify-center neu-inset">
              <Lock size={28} className="text-text-muted" strokeWidth={1.5} />
            </div>
            <p className="text-sm text-text-secondary">
              {t(
                "ログインすると脳波データを記録・同期できます",
                "Log in to record and sync your brainwave data"
              )}
            </p>
            <button
              onClick={() => openAuthModal("login")}
              className="h-12 px-8 rounded-2xl bg-primary text-on-primary text-base font-bold active:scale-95 transition-all neu-raised neu-press"
            >
              {t("ログイン", "Log in")}
            </button>
          </div>
        ) : measurements.length === 0 ? (
          <div className="bg-surface border border-surface-border rounded-3xl p-8 text-center neu-raised">
            <div className="flex justify-center mb-4">
              <BrainCircuit size={40} className="text-primary" strokeWidth={1.5} />
            </div>
            <p className="text-base font-bold text-text-primary mb-2">
              {t("まだ記録がありません", "No records yet")}
            </p>
            <p className="text-sm text-text-secondary mb-6">
              {t(
                "シンク・ブレインや PC の測定アプリ（ログインして測定）で測るか、脳波データをアップロードすると、ここに測定の履歴と推移が表示されます。",
                "Measure on Sync Brain or with the PC measurement app (log in before measuring), or upload brainwave data, and your measurement history and trend will appear here."
              )}
            </p>
            <EegUploader />
          </div>
        ) : (
          <>
            <BrainTrendChart measurements={forSubject} />

            {selected && (
              <MeasurementDetail
                // A memo half-written for one record must not carry over to the next.
                key={selected.uploadedAt}
                m={selected}
                showSubject={groups.length > 1}
                onDelete={(t) => {
                  deleteMeasurement(t).catch((err) => console.error(err));
                  // 記録を消したら、この端末に残っている生データ（1秒ごと）も一緒に消す。
                  void removeRawRecordings([rawMeasurementKey(t)]);
                  // Falls back to the newest record on its own.
                  setRecordId(null);
                }}
                onView={viewOnReport}
              />
            )}

            <EegUploader />
          </>
        )}
      </div>

      {/* 10秒チェックの記録 — 脳波の記録と並べて置く（同じ「測った結果を
          見返す」場所）。ただし認証ゲートの外：このストアは素の localStorage
          なので未ログインでも記録が貯まる。 */}
      <BaselineCheckList />
      </div>
      </div>
      </PageColumn>
    </div>
  );
}
