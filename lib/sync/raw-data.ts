import { supabase } from "@/lib/supabase";
import {
  RAW_CLOUD_BUCKET,
  RAW_CLOUD_CONTENT_TYPE,
  RawCloudFormatError,
  gunzipBytes,
  gzipBytes,
  isGzip,
  rawCloudFolder,
  rawCloudJson,
  rawCloudPath,
  rawCloudRecordingOf,
  uploadedAtOfRawCloudObject,
} from "@/lib/mind/raw-cloud";
import {
  rawMeasurementKey,
  readRawRecording,
  uploadedAtOfRawKey,
  type RawRecording,
} from "@/lib/mind/raw-recording";
import {
  dropRawCloudKeys,
  getRawRecording,
  removeRawRecordings,
  removeRawRecordingsOfKind,
  useRawDataStore,
} from "@/store/useRawDataStore";

/**
 * 測定の生データ（1秒ごと）をアカウントの Storage（バケット user-eeg-raw、
 * supabase/migrations/009_eeg_raw.sql）に置く・読む・消す。名前と中身の決めごとは
 * lib/mind/raw-cloud.ts、いつ送るかは lib/sync/raw-sender.ts。
 *
 * 置いた生データは書き換えない（上書きの権限を誰にも渡していない）：同じ測定は同じ
 * 中身なので、もう置いてあれば「置けた」と同じに扱う。
 */

/**
 * 失敗の見分け：missing＝保存先（バケット）がまだ無い（009 を流していない）／denied＝権限が
 * 無い（policy が無い・ログインが切れた）／too_large／not_found／network＝届かなかった・
 * サーバーの一時的な失敗／invalid＝送れない形（記録のキーが toISOString の形でない）／other。
 */
export type RawCloudErrorKind =
  | "missing"
  | "denied"
  | "too_large"
  | "not_found"
  | "network"
  | "invalid"
  | "other";

export class RawCloudError extends Error {
  kind: RawCloudErrorKind;
  constructor(kind: RawCloudErrorKind, cause?: unknown) {
    super(`raw data in the account: ${kind}`);
    this.name = "RawCloudError";
    this.kind = kind;
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

function client() {
  if (!supabase) throw new RawCloudError("network");
  return supabase;
}

interface ErrorFacts {
  status?: number;
  code: string;
  message: string;
}

/**
 * storage-js の失敗から HTTP の状態と本文を取り出す。ふつうの失敗は StorageApiError（status と
 * 本文の statusCode）。ダウンロードの失敗だけは本文を読まずに Response ごと
 * StorageUnknownError に包まれる（originalError）。通信そのものの失敗は status が無い。
 */
async function errorFacts(err: unknown): Promise<ErrorFacts> {
  const facts: ErrorFacts = { code: "", message: "" };
  if (!err || typeof err !== "object") return facts;
  const e = err as { status?: unknown; statusCode?: unknown; message?: unknown; originalError?: unknown };
  if (typeof e.status === "number") facts.status = e.status;
  if (typeof e.statusCode === "string" || typeof e.statusCode === "number") facts.code = String(e.statusCode);
  if (typeof e.message === "string") facts.message = e.message;
  const res = e.originalError as { status?: unknown; json?: unknown } | undefined;
  if (res && typeof res === "object" && typeof res.status === "number" && typeof res.json === "function") {
    facts.status = res.status;
    try {
      const body = (await (res as Response).json()) as Record<string, unknown> | null;
      if (body && typeof body === "object") {
        facts.code = String(body.statusCode ?? body.code ?? facts.code);
        facts.message = String(body.message ?? body.error ?? facts.message);
      }
    } catch {
      // 本文が JSON でなければ状態だけで見分ける。
    }
  }
  return facts;
}

type Classified = RawCloudErrorKind | "exists";

async function classify(err: unknown): Promise<Classified> {
  const { status, code, message } = await errorFacts(err);
  if (status === undefined) return "network";
  const text = `${code} ${message}`.toLowerCase();
  if (text.includes("bucket not found")) return "missing";
  if (code === "409" || status === 409 || /already exists|duplicate/.test(text)) return "exists";
  if (code === "413" || status === 413 || /maximum allowed size|too large/.test(text)) return "too_large";
  if (code === "404" || status === 404 || text.includes("not found")) return "not_found";
  if (["401", "403"].includes(code) || status === 401 || status === 403 || /row-level security|unauthorized|jwt/.test(text)) {
    return "denied";
  }
  if (status >= 500 || status === 408 || status === 429) return "network";
  return "other";
}

async function toError(err: unknown): Promise<RawCloudError> {
  const kind = await classify(err);
  // 置こうとしたものがもうある（"exists"）は呼ぶ側で成功として扱う。ここに来るのはそれ以外。
  return new RawCloudError(kind === "exists" ? "other" : kind, err);
}

/** 1回ぶんを置く。もう置いてあれば何もしない（同じ測定は同じ中身）。 */
export async function uploadRawRecording(userId: string, rec: RawRecording): Promise<void> {
  const uploadedAt = uploadedAtOfRawKey(rec.key);
  const path = rec.kind === "measurement" && uploadedAt ? rawCloudPath(userId, uploadedAt) : null;
  if (!path) throw new RawCloudError("invalid");
  const body = await gzipBytes(new TextEncoder().encode(rawCloudJson(rec)));
  const { error } = await client()
    .storage.from(RAW_CLOUD_BUCKET)
    .upload(path, body, { contentType: RAW_CLOUD_CONTENT_TYPE, upsert: false });
  if (!error) return;
  if ((await classify(error)) === "exists") return;
  throw await toError(error);
}

/** 1回ぶんを読む。無ければ RawCloudError("not_found")、読めない中身は RawCloudFormatError。 */
export async function downloadRawRecording(userId: string, uploadedAt: string): Promise<RawRecording> {
  const path = rawCloudPath(userId, uploadedAt);
  if (!path) throw new RawCloudError("not_found");
  const { data, error } = await client().storage.from(RAW_CLOUD_BUCKET).download(path);
  if (error || !data) throw error ? await toError(error) : new RawCloudError("other");
  const bytes = new Uint8Array(await data.arrayBuffer());
  // 途中で誰かが展開して渡してきた（gzip の頭が無い）ときは、そのまま JSON として読む。
  const plain = isGzip(bytes) ? await gunzipBytes(bytes) : bytes;
  const rec = readRawRecording(rawCloudRecordingOf(new TextDecoder().decode(plain)));
  if (!rec || rec.key !== rawMeasurementKey(uploadedAt)) throw new RawCloudFormatError("broken");
  return rec;
}

const LIST_PAGE = 100;

/** アカウントに生データがある測定のキー（`m:<uploadedAt>`）。 */
export async function listRawCloudKeys(userId: string): Promise<Set<string>> {
  const bucket = client().storage.from(RAW_CLOUD_BUCKET);
  const folder = rawCloudFolder(userId);
  const keys = new Set<string>();
  for (let offset = 0; ; ) {
    const { data, error } = await bucket.list(folder, {
      limit: LIST_PAGE,
      offset,
      sortBy: { column: "name", order: "asc" },
    });
    if (error) throw await toError(error);
    const page = data ?? [];
    for (const f of page) {
      const at = uploadedAtOfRawCloudObject(f.name);
      if (at) keys.add(rawMeasurementKey(at));
    }
    if (page.length < LIST_PAGE) break;
    offset += page.length;
  }
  return keys;
}

const REMOVE_CHUNK = 100;

/** 消す（記録のキー uploadedAt で）。保存先がまだ無ければ消すものも無い。 */
export async function removeRawCloud(userId: string, uploadedAts: readonly string[]): Promise<void> {
  const paths = uploadedAts
    .map((at) => rawCloudPath(userId, at))
    .filter((p): p is string => p !== null);
  const bucket = client().storage.from(RAW_CLOUD_BUCKET);
  for (let i = 0; i < paths.length; i += REMOVE_CHUNK) {
    const { error } = await bucket.remove(paths.slice(i, i + REMOVE_CHUNK));
    if (!error) continue;
    const kind = await classify(error);
    if (kind === "missing" || kind === "not_found") return;
    throw new RawCloudError(kind === "exists" ? "other" : kind, error);
  }
}

/** その人の測定の生データを全部消す（「すべての記録を削除」）。 */
async function removeAllRawCloud(userId: string): Promise<void> {
  let keys: Set<string>;
  try {
    keys = await listRawCloudKeys(userId);
  } catch (err) {
    if (err instanceof RawCloudError && err.kind === "missing") return;
    throw err;
  }
  const uploadedAts = [...keys].map(uploadedAtOfRawKey).filter((at): at is string => at !== null);
  await removeRawCloud(userId, uploadedAts);
}

const DELETE_RETRY_MS = [2_000, 10_000, 60_000];

/** アカウントの削除は少し待ってやり直す（記録はもう消えているので、画面は待たせない）。 */
async function retryCloudDelete(op: () => Promise<void>): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await op();
      return;
    } catch (err) {
      const kind = err instanceof RawCloudError ? err.kind : "other";
      if (i >= DELETE_RETRY_MS.length || kind === "denied" || kind === "invalid") {
        console.warn("[raw-data] couldn't delete the raw data in the account:", err);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, DELETE_RETRY_MS[i]));
    }
  }
}

/**
 * 記録を消した後に、その生データ（この端末・アカウント）も消す。store/useBrainProfileStore.ts が
 * 記録の削除が通ってから呼ぶ——削除に失敗して記録を戻したとき、生データだけ消えないように。
 */
export async function deleteMeasurementRawData(userId: string | null, uploadedAt: string): Promise<void> {
  const key = rawMeasurementKey(uploadedAt);
  await removeRawRecordings([key]);
  if (!userId || !supabase) return;
  dropRawCloudKeys(userId, [key]);
  await retryCloudDelete(() => removeRawCloud(userId, [uploadedAt]));
}

/**
 * 「すべての記録を削除」の後に：測定の生データをこの端末から（取り込んでいない測定の分も）、
 * その人の分をアカウントから全部消す。
 */
export async function deleteAllMeasurementRawData(userId: string | null): Promise<void> {
  await removeRawRecordingsOfKind("measurement");
  if (!userId || !supabase) return;
  dropRawCloudKeys(userId, "all");
  await retryCloudDelete(() => removeAllRawCloud(userId));
}

/**
 * 書き出す1回ぶんを読む：まずこの端末、無ければアカウントから。見つからなければ
 * RawCloudError("not_found")、通信の失敗は RawCloudError("network")、読めない中身は
 * RawCloudFormatError。
 */
export async function loadRawRecording(key: string): Promise<RawRecording> {
  const local = await getRawRecording(key);
  if (local) return local;
  const { cloud } = useRawDataStore.getState();
  const uploadedAt = uploadedAtOfRawKey(key);
  if (!uploadedAt || !cloud.userId || !cloud.keys.has(key)) throw new RawCloudError("not_found");
  return downloadRawRecording(cloud.userId, uploadedAt);
}
