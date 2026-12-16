/**
 * 脳波測定・10秒チェックの「生データ」＝1秒ごとのサンプルを、測った端末に残すための
 * 形と決めごと（エクスポートは lib/mind/raw-csv.ts、端末への保存は lib/mind/raw-db.ts）。
 *
 * 記録（BrainProfile・BaselineCheck）が持つのは測り終えた時点の要約（6指標・脳波バランス・
 * 中央値のスペクトル・区間ごとの変化）だけで、1秒ごとの値は録音が終わると捨てていた。
 * 1回の測定（10分）で数百KB になり、記録の一覧と一緒にアカウントから読むには重すぎるので、
 * 記録とは別に、測った端末の IndexedDB にだけ置く。アカウントには載せない——別の端末では
 * エクスポートできない（記録のカードはそう案内する）。
 *
 * 型以外 import しない（node が直接読める純関数。`pnpm check:rawdata`）。
 */
import type { EegSample } from "./types";

export type RawKind = "measurement" | "check";

/** 10秒チェックの区間（開眼5秒 → 閉眼5秒）。 */
export type RawEyes = "open" | "closed";

/** 1秒ぶん：脳波計のサンプルと、その秒にプレーヤーに入っていた節目。 */
export interface RawSecond {
  /** 脳波計（ブリッジ・Bluetooth・デモ）が出した値そのまま（pickSample で写した項目だけ）。 */
  sample: EegSample;
  /** プレーヤーに入っていた節目の id（再生中・一時停止中）。null＝何も入っていない。 */
  program: string | null;
  /** その節目が一時停止中だった。 */
  paused?: boolean;
  /** 10秒チェックだけ：開眼・閉眼のどちらの秒か。 */
  eyes?: RawEyes;
}

export interface RawRecording {
  /** 保存のキー（rawMeasurementKey / rawCheckKey）。 */
  key: string;
  kind: RawKind;
  /** 測定セッションの id（MindSessionSummary.id）／10秒チェックの id。 */
  id: string;
  /** 録音を始めた時刻（epoch ms、端末の時計）。測定では記録のキー（uploadedAt）と同じ時刻。 */
  startedAt: number;
  endedAt: number;
  durationSec: number;
  /** 脳波計が読めた秒（記録の usableSec と同じ）。 */
  usableSec: number;
  /** 合成データ（デモ）が混ざった回。 */
  demo: boolean;
  /**
   * 節目の名前の写し（id → 測ったときの名前。MeasurementPlayback と同じもの）。組み込みの節目は
   * 書き出すときに表示言語で id から引き直す。合成器のカスタム節目・配信プログラムは後で改名・
   * 取り下げされても読めるよう、この名前を使う。
   */
  programNames: Record<string, string>;
  seconds: RawSecond[];
}

/** 一覧と間引きに使う小さな写し（IndexedDB の meta ストア）。 */
export interface RawMeta {
  key: string;
  kind: RawKind;
  startedAt: number;
  /** 行数（＝秒）。 */
  seconds: number;
}

/** 脳波測定のキー：記録（BrainProfile）の uploadedAt＝測定を始めた時刻の ISO。 */
export function rawMeasurementKey(uploadedAt: string): string {
  return `m:${uploadedAt}`;
}

/** 10秒チェックのキー：チェックの id。 */
export function rawCheckKey(checkId: string): string {
  return `c:${checkId}`;
}

export function rawMetaOf(rec: RawRecording): RawMeta {
  return { key: rec.key, kind: rec.kind, startedAt: rec.startedAt, seconds: rec.seconds.length };
}

/**
 * 端末に残す量。1秒は約 0.8KB（スペクトル 64 本が大半）なので、測定は新しい方から
 * 合わせて 20 時間（約 60MB）・100 件まで。いちばん新しい1件は長さに関わらず残す。
 * 10秒チェックは記録と同じ 60 件（1件 10 行なので量は気にしなくてよい）。
 */
export const RAW_LIMITS = {
  measurementCount: 100,
  measurementSeconds: 20 * 60 * 60,
  checkCount: 60,
} as const;

export interface RawLimits {
  measurementCount: number;
  measurementSeconds: number;
  checkCount: number;
}

/** 新しい順（同じ時刻ならキーの順）。 */
function newestFirst(a: RawMeta, b: RawMeta): number {
  if (a.startedAt !== b.startedAt) return b.startedAt - a.startedAt;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

/** 上限を超えた分（古いものから）のキー。 */
export function rawKeysToEvict(metas: readonly RawMeta[], limits: RawLimits = RAW_LIMITS): string[] {
  const evict: string[] = [];
  const measurements = metas.filter((m) => m.kind === "measurement").sort(newestFirst);
  let seconds = 0;
  measurements.forEach((m, i) => {
    seconds += m.seconds;
    if (i > 0 && (i >= limits.measurementCount || seconds > limits.measurementSeconds)) {
      evict.push(m.key);
    }
  });
  const checks = metas.filter((m) => m.kind === "check").sort(newestFirst);
  for (const m of checks.slice(limits.checkCount)) evict.push(m.key);
  return evict;
}

/**
 * 保存する項目だけを写す。ブリッジの読み取りの診断（skipRows・parseErr）は書き出さないので
 * 持たない。新しいブリッジが足した見知らぬ項目も持ち込まない。
 */
export function pickSample(s: EegSample): EegSample {
  const out: EegSample = {
    attention: s.attention,
    meditation: s.meditation,
    delta: s.delta,
    theta: s.theta,
    lowAlpha: s.lowAlpha,
    highAlpha: s.highAlpha,
    lowBeta: s.lowBeta,
    highBeta: s.highBeta,
    lowGamma: s.lowGamma,
    highGamma: s.highGamma,
    ts: s.ts,
  };
  if (typeof s.signal === "number") out.signal = s.signal;
  if (typeof s.battery === "number") out.battery = s.battery;
  if (Array.isArray(s.spectrum) && s.spectrum.length > 0) out.spectrum = s.spectrum.slice();
  if (typeof s.rawPerSec === "number") out.rawPerSec = s.rawPerSec;
  if (typeof s.specRate === "number") out.specRate = s.specRate;
  if (s.synthetic) out.synthetic = true;
  return out;
}

/** 1秒ぶんを組む（プレーヤーの状態は lib/mind/session-target.ts の playbackSecondOf の形）。 */
export function rawSecond(
  sample: EegSample,
  player: { programId: string | null; paused: boolean },
  eyes?: RawEyes
): RawSecond {
  const second: RawSecond = { sample: pickSample(sample), program: player.programId };
  if (player.programId !== null && player.paused) second.paused = true;
  if (eyes) second.eyes = eyes;
  return second;
}

/** 測定中に入っていた節目の名前の写し（MeasurementPlayback の programs から）。 */
export function programNamesOf(
  programs: readonly { id: string; name: string }[] | undefined
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of programs ?? []) out[p.id] = p.name;
  return out;
}
