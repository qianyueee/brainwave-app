import { rawKeysToEvict, rawMetaOf, type RawMeta, type RawRecording } from "./raw-recording";

/**
 * 生データ（1秒ごとのサンプル、lib/mind/raw-recording.ts）を測った端末の IndexedDB に置く。
 * localStorage（5MB ほど）には入らない量なので別にする。2つのストア：
 * - `recordings`：キー → 1回ぶん全部（書き出すときにだけ読む）
 * - `meta`：キー → 種類・時刻・行数（ボタンを出すか・間引くかの判断に、中身を読まずに使う）
 *
 * IndexedDB が使えない環境（古いブラウザのプライベートモードなど）では失敗を返すだけ——
 * 呼ぶ側（store/useRawDataStore.ts）がメモリの控えで直前の1回だけは書き出せるようにする。
 */
const DB_NAME = "neurosync-raw-eeg";
const DB_VERSION = 1;
const RECORDINGS = "recordings";
const META = "meta";

let dbPromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB is not available"));
  }
  if (!dbPromise) {
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(RECORDINGS)) {
          db.createObjectStore(RECORDINGS, { keyPath: "key" });
        }
        if (!db.objectStoreNames.contains(META)) {
          db.createObjectStore(META, { keyPath: "key" });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        // 別のタブが版を上げようとしたら閉じて道を空ける（次に使うときに開き直す）。
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        dbPromise = null;
        reject(req.error ?? new Error("IndexedDB open failed"));
      };
    });
  }
  return dbPromise;
}

function finished(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function result<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

/** 端末にある生データの一覧（中身は読まない）。 */
export async function listRawMetas(): Promise<RawMeta[]> {
  const db = await openDB();
  const tx = db.transaction(META, "readonly");
  const metas = await result(tx.objectStore(META).getAll() as IDBRequest<RawMeta[]>);
  return metas;
}

export async function getRaw(key: string): Promise<RawRecording | null> {
  const db = await openDB();
  const tx = db.transaction(RECORDINGS, "readonly");
  const rec = await result(tx.objectStore(RECORDINGS).get(key) as IDBRequest<RawRecording | undefined>);
  return rec ?? null;
}

export async function deleteRaw(keys: readonly string[]): Promise<void> {
  if (keys.length === 0) return;
  const db = await openDB();
  const tx = db.transaction([RECORDINGS, META], "readwrite");
  for (const key of keys) {
    tx.objectStore(RECORDINGS).delete(key);
    tx.objectStore(META).delete(key);
  }
  await finished(tx);
}

/**
 * 保存して、上限（RAW_LIMITS）を超えた古い分を消す。消したキーを返す。
 * 同じキーの保存は上書き（測り直しではなく同じ回の保存し直し）。
 */
export async function putRaw(rec: RawRecording): Promise<string[]> {
  const db = await openDB();
  const tx = db.transaction([RECORDINGS, META], "readwrite");
  tx.objectStore(RECORDINGS).put(rec);
  tx.objectStore(META).put(rawMetaOf(rec));
  await finished(tx);
  const evict = rawKeysToEvict(await listRawMetas());
  await deleteRaw(evict);
  return evict;
}
