import { useEffect } from "react";
import { create } from "zustand";
import type { RawKind, RawRecording } from "@/lib/mind/raw-recording";
import { deleteRaw, getRaw, listRawMetas, putRaw } from "@/lib/mind/raw-db";

/**
 * 生データ（1秒ごとのサンプル、lib/mind/raw-recording.ts）の目録：この端末にあるキーと、
 * アカウントにあるキー。記録のカードが「生データをエクスポート」を出すか、「ありません」と
 * 書くかを描画中に決められるように。
 *
 * - 端末（`keys`）：中身は IndexedDB（lib/mind/raw-db.ts）。開いたときに1回読む。直前に
 *   保存した2件はメモリにも控える——IndexedDB に書けない環境（古いブラウザのプライベート
 *   モードなど）でも、測り終えたダイアログからはその場で書き出せるように。
 * - アカウント（`cloud`）：取り込んだ測定の生データ（lib/mind/raw-cloud.ts）。一覧を読むのも
 *   送るのも lib/sync/raw-sender.ts、消すのは lib/sync/raw-data.ts。ここは結果を持つだけ。
 *
 * どちらも persist しない（正は IndexedDB とアカウント）。
 */
export type RawCloudStatus = "off" | "loading" | "ready" | "unavailable";

export interface RawCloudState {
  /**
   * off＝ログインしていない（Supabase が無いときも）／loading＝その人のアカウントの一覧を
   * 初めて読んでいる／ready＝読めた／unavailable＝読めなかった（保存先がまだ無い・通信
   * できない）。読み直しに失敗しても ready のまま（前に読めた一覧を使う）。
   */
  status: RawCloudStatus;
  userId: string | null;
  /** アカウントに生データがある測定のキー（`m:<uploadedAt>`）。 */
  keys: ReadonlySet<string>;
}

interface RawDataState {
  /** 端末にある生データのキー。null＝まだ読んでいない。 */
  keys: ReadonlySet<string> | null;
  cloud: RawCloudState;
}

export const NO_RAW_CLOUD: RawCloudState = { status: "off", userId: null, keys: new Set() };

export const useRawDataStore = create<RawDataState>()(() => ({ keys: null, cloud: NO_RAW_CLOUD }));

const RECENT_MAX = 2;
const recent = new Map<string, RawRecording>();

function remember(rec: RawRecording): void {
  recent.delete(rec.key);
  recent.set(rec.key, rec);
  while (recent.size > RECENT_MAX) {
    const oldest = recent.keys().next().value;
    if (oldest === undefined) break;
    recent.delete(oldest);
  }
}

function addKeys(keys: readonly string[]): void {
  useRawDataStore.setState((s) => (s.keys ? { keys: new Set([...s.keys, ...keys]) } : s));
}

function dropKeys(keys: readonly string[]): void {
  if (keys.length === 0) return;
  const gone = new Set(keys);
  useRawDataStore.setState((s) =>
    s.keys ? { keys: new Set([...s.keys].filter((k) => !gone.has(k))) } : s
  );
}

let loading: Promise<void> | null = null;

/** 目録を読む（1回だけ。2回目からは同じ約束を返す）。 */
export function loadRawKeys(): Promise<void> {
  if (!loading) {
    loading = listRawMetas()
      .then((metas) => metas.map((m) => m.key))
      .catch((err) => {
        console.warn("[raw-data] couldn't list the raw data on this device:", err);
        return [] as string[];
      })
      .then((stored) => {
        // 読んでいる間に保存・削除されたもの（メモリの控え・済んだ addKeys）も重ねる。
        useRawDataStore.setState((s) => ({
          keys: new Set([...(s.keys ?? []), ...stored, ...recent.keys()]),
        }));
      });
  }
  return loading;
}

/**
 * 保存する（測り終えたとき・10秒チェックを保存したとき）。失敗してもメモリの控えは残る
 * ——このタブを閉じるまでは書き出せる。
 */
export async function saveRawRecording(rec: RawRecording): Promise<void> {
  remember(rec);
  addKeys([rec.key]);
  try {
    const evicted = await putRaw(rec);
    for (const key of evicted) recent.delete(key);
    dropKeys(evicted);
  } catch (err) {
    console.warn("[raw-data] couldn't keep the raw data on this device:", err);
  }
}

/** この端末にある1回ぶんを読む（無ければ null）。アカウントからも読むのは lib/sync/raw-data.ts。 */
export async function getRawRecording(key: string): Promise<RawRecording | null> {
  const mem = recent.get(key);
  if (mem) return mem;
  try {
    return await getRaw(key);
  } catch (err) {
    console.warn("[raw-data] couldn't read the raw data:", err);
    return null;
  }
}

/** この端末から消す（記録を消したとき。アカウントの分も消すのは lib/sync/raw-data.ts）。 */
export async function removeRawRecordings(keys: readonly string[]): Promise<void> {
  for (const key of keys) recent.delete(key);
  dropKeys(keys);
  try {
    await deleteRaw(keys);
  } catch (err) {
    console.warn("[raw-data] couldn't delete the raw data:", err);
  }
}

/** ある種類の生データをこの端末から全部消す（「すべての記録を削除」）。 */
export async function removeRawRecordingsOfKind(kind: RawKind): Promise<void> {
  const prefix = kind === "measurement" ? "m:" : "c:";
  const keys = new Set([...recent.keys()].filter((k) => k.startsWith(prefix)));
  try {
    for (const m of await listRawMetas()) if (m.kind === kind) keys.add(m.key);
  } catch (err) {
    console.warn("[raw-data] couldn't list the raw data on this device:", err);
  }
  await removeRawRecordings([...keys]);
}

// ── アカウントの目録（lib/sync/raw-sender.ts・lib/sync/raw-data.ts が書く） ──

export function setRawCloud(cloud: RawCloudState): void {
  useRawDataStore.setState({ cloud });
}

export function addRawCloudKeys(userId: string, keys: readonly string[]): void {
  useRawDataStore.setState((s) =>
    s.cloud.userId === userId
      ? { cloud: { ...s.cloud, keys: new Set([...s.cloud.keys, ...keys]) } }
      : s
  );
}

export function dropRawCloudKeys(userId: string, keys: readonly string[] | "all"): void {
  useRawDataStore.setState((s) => {
    if (s.cloud.userId !== userId) return s;
    if (keys === "all") return { cloud: { ...s.cloud, keys: new Set() } };
    const gone = new Set(keys);
    return { cloud: { ...s.cloud, keys: new Set([...s.cloud.keys].filter((k) => !gone.has(k))) } };
  });
}

/**
 * その記録の生データを書き出せるか（この端末か、アカウントにある）。null＝まだ分からない
 * （読み込み中）——その間はボタンも「ありません」も出さない。
 */
export function useHasRawData(key: string | null): boolean | null {
  const has = useRawDataStore((s) => {
    if (key === null) return false;
    if (s.keys === null) return null;
    if (s.keys.has(key) || s.cloud.keys.has(key)) return true;
    // アカウントに置くのは測定だけ（10秒チェックは端末だけ）。
    if (s.cloud.status === "loading" && key.startsWith("m:")) return null;
    return false;
  });
  useEffect(() => {
    void loadRawKeys();
  }, []);
  return has;
}

/** アカウントの目録を読めているか（「ありません」の言い方を選ぶ）。 */
export function useRawCloudStatus(): RawCloudStatus {
  return useRawDataStore((s) => s.cloud.status);
}
