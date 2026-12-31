import { supabase } from "@/lib/supabase";
import { useAuthStore } from "@/store/useAuthStore";
import { useBrainProfileStore } from "@/store/useBrainProfileStore";
import {
  NO_RAW_CLOUD,
  addRawCloudKeys,
  dropRawCloudKeys,
  getRawRecording,
  loadRawKeys,
  setRawCloud,
  useRawDataStore,
} from "@/store/useRawDataStore";
import { rawMeasurementKey, uploadedAtOfRawKey } from "@/lib/mind/raw-recording";
import { RawCloudError, listRawCloudKeys, removeRawCloud, uploadRawRecording } from "./raw-data";

/**
 * 測定の生データ（1秒ごと）をアカウントへ送る係（AuthProvider が起動。旧 /desktop では動かない）。
 *
 * 送るのは「この端末にあって、いまログインしている人のアカウントに記録がある測定」の生データ
 * ——取り込んだ測定は、何もしなくても生データまでアカウントに残る。取り込む前の測定・別の人の
 * 測定（共用の端末）は送らない。この機能より前に取り込んだ測定も、生データがまだこの端末に
 * あれば送る（端末に残すのは新しい方から 100 件・20 時間まで）。
 *
 * 1本の流れで順に：まずアカウントの一覧を読み（どれがもう置いてあるか）、置いていないものを
 * 新しい方から1件ずつ送る。一覧の読み直し（refreshRawCloudKeys）も同じ流れに並ぶので、送って
 * いる最中の一覧で「置いた」を消してしまわない。
 *
 * - 通信・サーバーの一時的な失敗：5秒→15秒→30秒→1分→以後5分おき。オンライン復帰ですぐ
 * - 保存先がまだ無い（009 を流していない）・権限が無い：30分おきに確かめ直す（画面を開き直す・
 *   ログインし直す・オンライン復帰でもすぐ）。その間も生データは端末に残っていて、書き出せる
 * - 大きすぎる（バケットの上限 50MB）：その1件はこの起動のあいだ諦める（端末には残る）
 */

const REFRESH_MIN_INTERVAL_MS = 15_000;
const BACKOFF_MS = [5_000, 15_000, 30_000, 60_000, 300_000];
const UNAVAILABLE_RETRY_MS = 30 * 60_000;
const KICK_DELAY_MS = 500;

let working = false;
let again = false;
let attempt = 0;
/** 失敗の後、この時刻までは何もしない（やり直しは retryTimer）。オンライン復帰・人の切り替えで解く。 */
let blockedUntil = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let kickTimer: ReturnType<typeof setTimeout> | null = null;
/** 一覧を読み直したい（refreshRawCloudKeys）。force なら間引かない。 */
let listWanted: { force: boolean } | null = null;
let lastList: { userId: string; at: number } | null = null;
/** この起動のあいだ送らないもの（`userId\u0000key`）：大きすぎる・送れない形。 */
const skipped = new Set<string>();

function clearRetry(): void {
  if (retryTimer !== null) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function scheduleRetry(delay: number): void {
  clearRetry();
  blockedUntil = Date.now() + delay;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    blockedUntil = 0;
    void work();
  }, delay);
}

/** 待たずにやり直す（オンライン復帰・人の切り替え）。 */
function unblock(): void {
  attempt = 0;
  blockedUntil = 0;
  clearRetry();
}

function backoff(): void {
  scheduleRetry(BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]);
  attempt += 1;
}

function kick(): void {
  if (kickTimer !== null) clearTimeout(kickTimer);
  kickTimer = setTimeout(() => {
    kickTimer = null;
    void work();
  }, KICK_DELAY_MS);
}

function currentUserId(): string | null {
  return supabase ? (useAuthStore.getState().user?.id ?? null) : null;
}

function accountKeys(userId: string): Set<string> | null {
  const bp = useBrainProfileStore.getState();
  if (bp.cloudUserId !== userId) return null;
  return new Set(bp.measurements.map((m) => rawMeasurementKey(m.uploadedAt)));
}

/** 次に送るもの（新しい測定から）。 */
function nextPending(userId: string): string | null {
  const local = useRawDataStore.getState().keys;
  const { cloud } = useRawDataStore.getState();
  const inAccount = accountKeys(userId);
  if (!local || !inAccount || cloud.userId !== userId || cloud.status !== "ready") return null;
  let next: string | null = null;
  for (const key of local) {
    if (!key.startsWith("m:") || !inAccount.has(key) || cloud.keys.has(key)) continue;
    if (skipped.has(`${userId}\u0000${key}`)) continue;
    // キーは toISOString の時刻なので、文字列の大きい方が新しい。
    if (next === null || key > next) next = key;
  }
  return next;
}

function needsList(userId: string): boolean {
  const { cloud } = useRawDataStore.getState();
  // まだ読めていない（初めて・前回は読めなかった）ならいつでも。
  if (cloud.userId !== userId || cloud.status !== "ready") return true;
  if (!listWanted) return false;
  if (listWanted.force) return true;
  return !(lastList?.userId === userId && Date.now() - lastList.at < REFRESH_MIN_INTERVAL_MS);
}

/** false＝この流れはここで止める（やり直しは予約済み）。 */
async function list(userId: string): Promise<boolean> {
  listWanted = null;
  lastList = { userId, at: Date.now() };
  const before = useRawDataStore.getState().cloud;
  if (before.userId !== userId) setRawCloud({ status: "loading", userId, keys: new Set() });
  try {
    const keys = await listRawCloudKeys(userId);
    if (currentUserId() !== userId) return false;
    setRawCloud({ status: "ready", userId, keys });
    attempt = 0;
    return true;
  } catch (err) {
    if (currentUserId() !== userId) return false;
    const kind = err instanceof RawCloudError ? err.kind : "other";
    // 読み直しに失敗しても、前に読めた一覧は使い続ける。
    const now = useRawDataStore.getState().cloud;
    if (now.userId !== userId || now.status !== "ready") {
      setRawCloud({ status: "unavailable", userId, keys: new Set() });
    }
    if (kind === "network") {
      console.warn("[raw-sender] couldn't list the raw data in the account:", err);
      backoff();
    } else {
      // 保存先がまだ無い（009 を流していない）など。
      console.warn(`[raw-sender] raw data in the account is unavailable (${kind}):`, err);
      scheduleRetry(UNAVAILABLE_RETRY_MS);
    }
    return false;
  }
}

/** false＝この流れはここで止める（やり直しは予約済み、または人が替わった）。 */
async function upload(userId: string, key: string): Promise<boolean> {
  const rec = await getRawRecording(key);
  if (!rec) {
    // 読んでいる間に上限で消えた（端末に残すのは新しい方から）。
    skipped.add(`${userId}\u0000${key}`);
    return true;
  }
  try {
    await uploadRawRecording(userId, rec);
  } catch (err) {
    if (currentUserId() !== userId) return false;
    const kind = err instanceof RawCloudError ? err.kind : "other";
    if (kind === "too_large" || kind === "invalid") {
      console.warn(`[raw-sender] not saving this raw data to the account (${kind}):`, key);
      skipped.add(`${userId}\u0000${key}`);
      return true;
    }
    if (kind === "network") {
      console.warn("[raw-sender] upload failed:", err);
      backoff();
    } else {
      console.warn(`[raw-sender] upload refused (${kind}):`, err);
      scheduleRetry(UNAVAILABLE_RETRY_MS);
    }
    return false;
  }
  attempt = 0;
  addRawCloudKeys(userId, [key]);
  // 送っている間に記録が消された（この端末でも、別の端末でも）なら、置いたものも消す。
  const inAccount = accountKeys(userId);
  const uploadedAt = uploadedAtOfRawKey(key);
  if (inAccount && !inAccount.has(key) && uploadedAt) {
    dropRawCloudKeys(userId, [key]);
    await removeRawCloud(userId, [uploadedAt]).catch((err) =>
      console.warn("[raw-sender] couldn't remove raw data of a deleted record:", err)
    );
  }
  return true;
}

async function work(): Promise<void> {
  if (working) {
    again = true;
    return;
  }
  working = true;
  again = false;
  try {
    await loadRawKeys();
    for (;;) {
      const uid = currentUserId();
      if (!uid) {
        if (useRawDataStore.getState().cloud.status !== "off") setRawCloud(NO_RAW_CLOUD);
        listWanted = null;
        unblock();
        break;
      }
      if (Date.now() < blockedUntil) break;
      if (needsList(uid)) {
        if (!(await list(uid))) break;
        continue;
      }
      const key = nextPending(uid);
      if (!key) break;
      if (!(await upload(uid, key))) break;
    }
  } catch (err) {
    console.error("[raw-sender] failed:", err);
    backoff();
  } finally {
    working = false;
  }
  if (again) {
    again = false;
    void work();
  }
}

/**
 * アカウントの一覧を読み直す（refreshAccountViews から。別の端末が送った生データに気付く）。
 * 15 秒に1回に間引く（`force` で間引かない）。
 */
export function refreshRawCloudKeys(opts?: { force?: boolean }): void {
  if (!currentUserId()) return;
  listWanted = { force: (listWanted?.force ?? false) || opts?.force === true };
  void work();
}

/**
 * 常駐処理：ログインの切り替え・記録の一覧の変化（取り込んだ・別の端末で消した）・この端末の
 * 生データの変化（測り終えた）・オンライン復帰で、送るものが無いか見直す。
 */
export function startRawDataSync(): () => void {
  const unsubAuth = useAuthStore.subscribe((s, prev) => {
    if ((s.user?.id ?? null) !== (prev.user?.id ?? null)) {
      unblock();
      kick();
    }
  });
  const unsubRecords = useBrainProfileStore.subscribe((s, prev) => {
    if (s.measurements !== prev.measurements || s.cloudUserId !== prev.cloudUserId) kick();
  });
  const unsubRaw = useRawDataStore.subscribe((s, prev) => {
    if (s.keys !== prev.keys) kick();
  });
  const onOnline = () => {
    unblock();
    kick();
  };
  window.addEventListener("online", onOnline);
  kick();

  return () => {
    if (kickTimer !== null) {
      clearTimeout(kickTimer);
      kickTimer = null;
    }
    unblock();
    unsubAuth();
    unsubRecords();
    unsubRaw();
    window.removeEventListener("online", onOnline);
  };
}
