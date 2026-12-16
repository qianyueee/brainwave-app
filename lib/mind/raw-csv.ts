/**
 * 生データ（lib/mind/raw-recording.ts）の CSV。1行＝1秒、Excel でそのまま開ける形：
 *
 * - UTF-8（BOM 付き——無いと Excel が日本語を化けさせる）、改行は CRLF。
 * - 先頭に `#` で始まる行で測定の情報と列の説明（表示言語で）。pandas は
 *   `read_csv(path, comment="#")`、R は `read.csv(path, comment.char = "#")` で読み飛ばせる。
 * - 列の名前と、列の中の決まった値（playing / paused、open / closed）は言語に関係なく英語
 *   ——どちらの言語で書き出したファイルも同じ手順で読めるように。
 * - 値は脳波計が出したそのまま（8つの帯域は ThinkGear の生の値、スペクトルは 1Hz ごとの振幅）。
 *   どの行も1つも無い列（古いブリッジの raw_per_sec など）は列ごと出さない。
 *
 * 型以外 import しない（node が直接読める純関数。`pnpm check:rawdata`）。
 */
import type { EegSample } from "./types";
import type { RawRecording, RawSecond } from "./raw-recording";

type Lang = "ja" | "en";

/** 書き出すときに画面側が渡す、記録の情報（どれも表示言語で）。 */
export interface RawExportInfo {
  /** 測定者（表示名）。 */
  subject?: string | null;
  /** 施術のタイミング（表示名）。選んでいなければ空。 */
  phase?: string | null;
  note?: string | null;
  /** 「プログラム」欄の文（describePlayback）。 */
  program?: string | null;
  /** 誘導周波数（Hz）。測定だけ。undefined＝既定の 40Hz で判定した回。 */
  targetHz?: number | null;
  /** 既定の誘導周波数（targetHz が無いときに書く値）。測定だけ。 */
  defaultTargetHz?: number;
  /**
   * 節目の表示名。`recorded` は測ったときに写した名前（カスタム節目・配信プログラムは
   * これを使う）。
   */
  programName: (id: string, recorded: string) => string;
}

export const CSV_BOM = "﻿";
const EOL = "\r\n";

/**
 * 1つのセル。数は有限のときだけ（NaN・Infinity は空欄）。文字は、区切り・引用符・改行を
 * 含めば引用符で囲む。`=` `+` `-` `@` などで始まる文字は先頭に `'` を足す——Excel が式として
 * 実行しないように（メモやカスタム節目の名前は人が書いた文なので）。
 */
export function csvCell(v: string | number | null | undefined): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  let s = v;
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csvLine(cells: readonly (string | number | null | undefined)[]): string {
  return cells.map(csvCell).join(",");
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** 端末のローカル時刻「2026-12-15 09:05:07」（Excel が日時として読む形）。 */
export function localDateTime(ms: number): string {
  const d = new Date(ms);
  return (
    `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
  );
}

/** その時刻の UTC からのずれ「UTC+09:00」。 */
export function utcOffsetLabel(ms: number): string {
  const east = -new Date(ms).getTimezoneOffset();
  const abs = Math.abs(east);
  return `UTC${east >= 0 ? "+" : "-"}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

/** 8つの帯域：記録の項目 → 列の名前（highGamma は脳波計の Mid-Gamma）。 */
const BAND_COLUMNS: readonly [keyof EegSample, string][] = [
  ["delta", "delta"],
  ["theta", "theta"],
  ["lowAlpha", "low_alpha"],
  ["highAlpha", "high_alpha"],
  ["lowBeta", "low_beta"],
  ["highBeta", "high_beta"],
  ["lowGamma", "low_gamma"],
  ["highGamma", "mid_gamma"],
];

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** いちばん長いスペクトルの本数（無ければ 0）。古い記録は 45 本、いまは 64 本。 */
function spectrumWidth(seconds: readonly RawSecond[]): number {
  let width = 0;
  for (const s of seconds) {
    const len = Array.isArray(s.sample.spectrum) ? s.sample.spectrum.length : 0;
    if (len > width) width = len;
  }
  return width;
}

function has(seconds: readonly RawSecond[], key: keyof EegSample): boolean {
  return seconds.some((s) => num(s.sample[key]) !== null);
}

/** 列の並び（どの記録にも同じ順。無い列は抜ける）。 */
export function rawCsvColumns(rec: RawRecording): string[] {
  const s = rec.seconds;
  const cols = ["time", "unix_ms", "elapsed_s"];
  if (rec.kind === "check") cols.push("eyes");
  cols.push("signal", "attention", "meditation", ...BAND_COLUMNS.map(([, name]) => name));
  cols.push("program", "program_state");
  if (has(s, "battery")) cols.push("battery");
  if (has(s, "rawPerSec")) cols.push("raw_per_sec");
  if (has(s, "specRate")) cols.push("spec_rate_hz");
  const width = spectrumWidth(s);
  for (let hz = 1; hz <= width; hz++) cols.push(`spectrum_${hz}Hz`);
  return cols;
}

function lines(lang: Lang) {
  const ja = lang === "ja";
  const T = (j: string, e: string) => (ja ? j : e);
  return {
    titleMeasurement: T("NeuroSync 脳波測定の生データ（1行＝1秒）", "NeuroSync brainwave measurement raw data (1 row = 1 second)"),
    titleCheck: T("NeuroSync 10秒チェックの生データ（1行＝1秒）", "NeuroSync 10-second check raw data (1 row = 1 second)"),
    started: T("測定開始", "Started"),
    duration: T("測定時間（秒）", "Duration (s)"),
    usable: T("脳波を読めた秒", "Seconds read"),
    subject: T("測定者", "Person"),
    phase: T("施術のタイミング", "Session timing"),
    note: T("メモ", "Note"),
    program: T("プログラム", "Program"),
    target: T("誘導周波数（Hz）", "Target frequency (Hz)"),
    targetDefault: T("（既定）", "(default)"),
    data: T("データ", "Data"),
    real: T("実測", "Measured"),
    demo: T("デモ（合成データ。脳波ではありません）", "Demo (synthetic, not brainwaves)"),
    columns: T("列の説明", "Columns"),
    legend: {
      time: T("サンプルの時刻（脳波計の値が届いた時刻）", "Time of the sample (when the headset's values arrived)"),
      unix_ms: T("同じ時刻の UNIX 時間（ミリ秒）", "The same time as UNIX time (milliseconds)"),
      elapsed_s: T("最初の行からの経過秒", "Seconds since the first row"),
      eyes: T("open＝開眼（前半5秒）、closed＝閉眼（後半5秒）", "open = eyes open (first 5 s), closed = eyes closed (last 5 s)"),
      signal: T(
        "信号の質（0＝良好〜200＝装着なし。50 を超える秒は脳波を読めていない）",
        "Signal quality (0 = good to 200 = not on the head; above 50 the second wasn't read)"
      ),
      attention: T("集中とリラックス（0〜100、脳波計が出す値）", "Focus and relaxation (0–100, from the headset)"),
      bands: T("8つの帯域のパワー（脳波計の生の値、単位なし）", "Power of the 8 bands (raw headset values, no unit)"),
      program: T(
        "その秒にプレーヤーに入っていたプログラムと状態（playing＝再生中、paused＝一時停止中、空欄＝なし）",
        "The program in the player during that second and its state (playing, paused, or blank for none)"
      ),
      battery: T("脳波計の電池（%）", "Headset battery (%)"),
      rate: T(
        "その1秒に届いた生の波形のサンプル数／スペクトルの計算に使ったサンプリング周波数（Hz）",
        "Raw waveform samples received in that second / sampling rate used for the spectrum (Hz)"
      ),
      spectrum: T("1Hz ごとの振幅（周波数スペクトル）", "Amplitude at each 1 Hz (frequency spectrum)"),
    },
  };
}

/** CSV の本文（BOM 付き）。 */
export function rawRecordingCsv(rec: RawRecording, info: RawExportInfo, lang: Lang): string {
  const L = lines(lang);
  const out: string[] = [];
  const meta = (label: string, ...values: (string | number | null | undefined)[]) =>
    out.push(csvLine([`# ${label}`, ...values]));

  out.push(csvLine([`# ${rec.kind === "check" ? L.titleCheck : L.titleMeasurement}`]));
  meta(L.started, localDateTime(rec.startedAt), utcOffsetLabel(rec.startedAt));
  meta(L.duration, rec.durationSec);
  meta(L.usable, rec.usableSec);
  if (info.subject) meta(L.subject, info.subject);
  if (info.phase) meta(L.phase, info.phase);
  if (info.note) meta(L.note, info.note);
  if (info.program) meta(L.program, info.program);
  if (rec.kind === "measurement") {
    if (typeof info.targetHz === "number") meta(L.target, info.targetHz);
    else if (typeof info.defaultTargetHz === "number")
      meta(L.target, info.defaultTargetHz, L.targetDefault);
  }
  meta(L.data, rec.demo ? L.demo : L.real);

  const columns = rawCsvColumns(rec);
  const present = new Set(columns);
  meta(L.columns);
  const legend: [string, string][] = [
    ["time", L.legend.time],
    ["unix_ms", L.legend.unix_ms],
    ["elapsed_s", L.legend.elapsed_s],
  ];
  if (present.has("eyes")) legend.push(["eyes", L.legend.eyes]);
  legend.push(["signal", L.legend.signal]);
  legend.push(["attention / meditation", L.legend.attention]);
  legend.push(["delta … mid_gamma", L.legend.bands]);
  legend.push(["program / program_state", L.legend.program]);
  if (present.has("battery")) legend.push(["battery", L.legend.battery]);
  if (present.has("raw_per_sec") || present.has("spec_rate_hz"))
    legend.push(["raw_per_sec / spec_rate_hz", L.legend.rate]);
  if (present.has("spectrum_1Hz")) legend.push(["spectrum_*Hz", L.legend.spectrum]);
  for (const [name, text] of legend) out.push(csvLine([`#   ${name}`, text]));

  out.push(csvLine(columns));

  const width = columns.filter((c) => c.startsWith("spectrum_")).length;
  const t0 = rec.seconds.length > 0 ? rec.seconds[0].sample.ts : 0;
  for (const sec of rec.seconds) {
    const s = sec.sample;
    const row: (string | number | null)[] = [
      localDateTime(s.ts),
      s.ts,
      Math.round((s.ts - t0) / 100) / 10,
    ];
    if (present.has("eyes")) row.push(sec.eyes ?? null);
    row.push(num(s.signal), num(s.attention), num(s.meditation));
    for (const [key] of BAND_COLUMNS) row.push(num(s[key]));
    if (sec.program !== null) {
      row.push(info.programName(sec.program, rec.programNames[sec.program] ?? ""));
      row.push(sec.paused ? "paused" : "playing");
    } else {
      row.push(null, null);
    }
    if (present.has("battery")) row.push(num(s.battery));
    if (present.has("raw_per_sec")) row.push(num(s.rawPerSec));
    if (present.has("spec_rate_hz")) row.push(num(s.specRate));
    for (let i = 0; i < width; i++) row.push(num(s.spectrum?.[i]));
    out.push(csvLine(row));
  }

  return CSV_BOM + out.join(EOL) + EOL;
}

/** ファイル名に使えない文字・空白を _ に、長すぎれば切る。 */
function filePart(s: string, max = 30): string {
  const cleaned = s.replace(/[\\/:*?"<>|\s\u0000-\u001f\u007f]+/g, "_").replace(/^_+|_+$/g, "");
  return Array.from(cleaned).slice(0, max).join("");
}

/** 「NeuroSync_脳波測定_20261215_0905_自分.csv」。 */
export function rawRecordingFilename(rec: RawRecording, info: RawExportInfo, lang: Lang): string {
  const d = new Date(rec.startedAt);
  const stamp =
    `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}_` +
    `${pad2(d.getHours())}${pad2(d.getMinutes())}`;
  const kind =
    rec.kind === "check"
      ? lang === "ja"
        ? "10秒チェック"
        : "10s-check"
      : lang === "ja"
        ? "脳波測定"
        : "measurement";
  const who = info.subject ? filePart(info.subject) : "";
  return ["NeuroSync", kind, stamp, who].filter(Boolean).join("_") + ".csv";
}
