import { useEffect } from "react";
import { create } from "zustand";
import type { RawKind, RawRecording } from "@/lib/mind/raw-recording";
import { deleteRaw, getRaw, listRawMetas, putRaw } from "@/lib/mind/raw-db";

/**
 * この端末にある生データ（1秒ごとのサンプル、lib/mind/raw-recording.ts）の目録。
 *
 * 中身は IndexedDB（lib/mind/raw-db.ts）にあり、ここが持つのは「どのキーがあるか」だけ——
 * 記録のカードが「生データをエクスポート」を出すか、「この端末にはありません」と書くかを
 * 描画中に決められるように。persist しない（正は IndexedDB。開いたときに1回読む）。
 *
 * 直前に保存した2件はメモリにも控える：IndexedDB に書けない環境（古いブラウザの
 * プライベートモードなど）でも、測り終えたダイアログからはその場で書き出せるように。
 */
interface RawDataState {
  /** 端末にある生データのキー。null＝まだ読んでいない。 */
  keys: ReadonlySet<string> | null;
}

export const useRawDataStore = create<RawDataState>()(() => ({ keys: null }));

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

/** 1回ぶんを読む（無ければ null）。 */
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

/** 記録を消したとき、その生データも端末から消す。 */
export async function removeRawRecordings(keys: readonly string[]): Promise<void> {
  for (const key of keys) recent.delete(key);
  dropKeys(keys);
  try {
    await deleteRaw(keys);
  } catch (err) {
    console.warn("[raw-data] couldn't delete the raw data:", err);
  }
}

/** ある種類の生データを全部消す（「すべての記録を削除」）。 */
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

/**
 * この端末にそのキーの生データがあるか。null＝まだ分からない（読み込み中）——その間は
 * ボタンも「ありません」も出さない。
 */
export function useHasRawData(key: string | null): boolean | null {
  const has = useRawDataStore((s) => (key === null ? false : s.keys === null ? null : s.keys.has(key)));
  useEffect(() => {
    void loadRawKeys();
  }, []);
  return has;
}
