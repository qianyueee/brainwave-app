/**
 * `pnpm check:rawdata`：脳波の生データ（1秒ごと）の CSV（lib/mind/raw-csv.ts）と、端末に
 * 残す決めごと（lib/mind/raw-recording.ts）の自己点検。
 *
 * - セル：数・空欄・引用符で囲む文字・Excel に式として読まれる文字（= + - @）
 * - 列：測定と10秒チェック（eyes）、どの行にも無い列は出さない、スペクトルの本数の違い
 *   （古い記録 45 本といま 64 本が混ざっても、どの行も見出しと同じ数のセル）
 * - 本文：BOM・CRLF・`#` の行・見出しの行・行の数、書いた値を読み戻すと元の値に戻ること
 * - ファイル名：使えない文字・空白
 * - 端末に残す量：件数・合計秒・いちばん新しい1件は残す・10秒チェックの件数
 * - 保存する項目：診断の文字・見知らぬ項目は持たない、合成データの印は true のときだけ
 * - アカウントに置く形（lib/mind/raw-cloud.ts）：記録のキー ⇔ ファイルの名前、JSON の
 *   読み戻し（readRawRecording が形の違うものを通さない）、gzip（ブラウザの
 *   CompressionStream と、それが無いときの圧縮しない gzip を node の zlib と突き合わせる）、
 *   009 の SQL（バケット名・形式・上書きの policy が無いこと）
 *
 * 時刻はローカル時刻で書くので、最後に TZ を替えてもう一度全部を通す。
 * node 22 は .ts をそのまま import できる（check-records.mjs と同じ）。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  CSV_BOM,
  csvCell,
  localDateTime,
  rawCsvColumns,
  rawRecordingCsv,
  rawRecordingFilename,
  utcOffsetLabel,
} from "../lib/mind/raw-csv.ts";
import {
  RAW_LIMITS,
  pickSample,
  programNamesOf,
  rawCheckKey,
  rawKeysToEvict,
  rawMeasurementKey,
  rawSecond,
  readRawRecording,
  uploadedAtOfRawKey,
} from "../lib/mind/raw-recording.ts";
import {
  RAW_CLOUD_BUCKET,
  RAW_CLOUD_CONTENT_TYPE,
  RawCloudFormatError,
  crc32,
  gunzipBytes,
  gunzipStored,
  gzipBytes,
  gzipStored,
  isGzip,
  rawCloudFolder,
  rawCloudJson,
  rawCloudObjectName,
  rawCloudPath,
  rawCloudRecordingOf,
  uploadedAtOfRawCloudObject,
} from "../lib/mind/raw-cloud.ts";

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (err) {
    console.error(`✗ [${process.env.TZ ?? "local"}] ${name}`);
    throw err;
  }
}

/** RFC 4180 の CSV を行ごとのセルに（引用符の中の , と改行と "" を扱う）。 */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" && text[i + 1] === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i++;
    } else cell += ch;
  }
  assert.equal(quoted, false, "引用符が閉じていない");
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

const T0 = new Date(2026, 11, 15, 9, 5, 7).getTime(); // ローカル 2026-12-15 09:05:07

function sample(i, extra = {}) {
  return {
    attention: 40 + i,
    meditation: 60 - i,
    delta: 123456 + i,
    theta: 23456,
    lowAlpha: 3456,
    highAlpha: 2345,
    lowBeta: 3000,
    highBeta: 2000,
    lowGamma: 1000,
    highGamma: 500,
    signal: i === 2 ? 200 : 0,
    battery: 80,
    spectrum: Array.from({ length: 64 }, (_, k) => Math.round((k + 1) * 1.234 * 1000) / 1000),
    rawPerSec: 512,
    specRate: 511.8,
    skipRows: "",
    parseErr: "",
    ts: T0 + 1000 + i * 1000 + (i === 3 ? 37 : 0),
    ...extra,
  };
}

const PLAYING = { programId: "clarity-focus", paused: false };
const PAUSED = { programId: "clarity-focus", paused: true };
const NONE = { programId: null, paused: false };

function measurement(seconds, extra = {}) {
  return {
    key: rawMeasurementKey(new Date(T0).toISOString()),
    kind: "measurement",
    id: "sess-1",
    startedAt: T0,
    endedAt: T0 + seconds.length * 1000,
    durationSec: seconds.length,
    usableSec: seconds.length - 1,
    demo: false,
    programNames: { "clarity-focus": "クラリティ・フォーカス", "custom-abc": "わたしの音, \"夜\"" },
    seconds,
    ...extra,
  };
}

const INFO = {
  subject: "山田",
  phase: "施術前",
  note: '朝いちばん, "会議"のあと\n2行目',
  program: "クラリティ・フォーカス（再生中）",
  targetHz: 40,
  defaultTargetHz: 40,
  programName: (id, recorded) => (id === "clarity-focus" ? "Clarity Focus" : recorded),
};

function run() {
  check("csvCell：数・空欄・囲み・式の文字", () => {
    assert.equal(csvCell(12), "12");
    assert.equal(csvCell(-3.5), "-3.5");
    assert.equal(csvCell(0), "0");
    assert.equal(csvCell(Number.NaN), "");
    assert.equal(csvCell(Number.POSITIVE_INFINITY), "");
    assert.equal(csvCell(null), "");
    assert.equal(csvCell(undefined), "");
    assert.equal(csvCell("abc"), "abc");
    assert.equal(csvCell("a,b"), '"a,b"');
    assert.equal(csvCell('a"b'), '"a""b"');
    assert.equal(csvCell("a\nb"), '"a\nb"');
    assert.equal(csvCell("=SUM(A1)"), "'=SUM(A1)");
    assert.equal(csvCell("+81"), "'+81");
    assert.equal(csvCell("-x"), "'-x");
    assert.equal(csvCell("@who"), "'@who");
    assert.equal(csvCell("=a,b"), "\"'=a,b\"");
    assert.equal(csvCell("# 測定開始"), "# 測定開始");
  });

  check("時刻：ローカルの書式と UTC からのずれ", () => {
    assert.equal(localDateTime(T0), "2026-12-15 09:05:07");
    assert.match(utcOffsetLabel(T0), /^UTC[+-]\d\d:\d\d$/);
    const east = -new Date(T0).getTimezoneOffset();
    if (east === 0) assert.equal(utcOffsetLabel(T0), "UTC+00:00");
  });

  check("保存する項目：診断の文字・見知らぬ項目は持たない", () => {
    const s = pickSample({ ...sample(0), synthetic: false, mystery: 1 });
    assert.equal("skipRows" in s, false);
    assert.equal("parseErr" in s, false);
    assert.equal("mystery" in s, false);
    assert.equal("synthetic" in s, false);
    assert.equal(s.spectrum.length, 64);
    assert.equal(pickSample({ ...sample(0), synthetic: true }).synthetic, true);
    const bare = pickSample({ ...sample(0), signal: undefined, battery: undefined, spectrum: [] });
    assert.equal("signal" in bare, false);
    assert.equal("battery" in bare, false);
    assert.equal("spectrum" in bare, false);
    // 元の配列と切り離して持つ（後から書き換えられても保存した値は変わらない）。
    const orig = sample(0);
    const copy = pickSample(orig);
    orig.spectrum[0] = 999;
    assert.notEqual(copy.spectrum[0], 999);
  });

  check("1秒ぶん：一時停止は節目があるときだけ、開眼・閉眼", () => {
    assert.deepEqual(Object.keys(rawSecond(sample(0), PLAYING)).sort(), ["program", "sample"]);
    assert.equal(rawSecond(sample(0), PAUSED).paused, true);
    assert.equal(rawSecond(sample(0), { programId: null, paused: true }).paused, undefined);
    assert.equal(rawSecond(sample(0), NONE, "closed").eyes, "closed");
    assert.deepEqual(programNamesOf([{ id: "a", name: "A" }]), { a: "A" });
    assert.deepEqual(programNamesOf(undefined), {});
  });

  check("キー：測定は記録の uploadedAt、10秒チェックは id", () => {
    assert.equal(rawMeasurementKey("2026-12-15T00:05:07.000Z"), "m:2026-12-15T00:05:07.000Z");
    assert.equal(rawCheckKey("abc"), "c:abc");
  });

  check("列：測定（スペクトル 64 本・電池・診断の列あり）", () => {
    const rec = measurement([rawSecond(sample(0), PLAYING), rawSecond(sample(1), NONE)]);
    const cols = rawCsvColumns(rec);
    assert.deepEqual(cols.slice(0, 16), [
      "time",
      "unix_ms",
      "elapsed_s",
      "signal",
      "attention",
      "meditation",
      "delta",
      "theta",
      "low_alpha",
      "high_alpha",
      "low_beta",
      "high_beta",
      "low_gamma",
      "mid_gamma",
      "program",
      "program_state",
    ]);
    assert.deepEqual(cols.slice(16, 19), ["battery", "raw_per_sec", "spec_rate_hz"]);
    assert.equal(cols[19], "spectrum_1Hz");
    assert.equal(cols[cols.length - 1], "spectrum_64Hz");
    assert.equal(cols.length, 19 + 64);
    assert.equal(cols.includes("eyes"), false);
  });

  check("列：どの行にも無い列は出さない（デモ・古いブリッジ）", () => {
    const old = (i) => {
      const s = sample(i);
      delete s.rawPerSec;
      delete s.specRate;
      delete s.spectrum;
      delete s.battery;
      return s;
    };
    const rec = measurement([rawSecond(old(0), NONE), rawSecond(old(1), NONE)]);
    const cols = rawCsvColumns(rec);
    assert.equal(cols[cols.length - 1], "program_state");
    const body = rawRecordingCsv(rec, INFO, "ja");
    assert.equal(body.includes("spectrum_"), false);
    assert.equal(body.includes("raw_per_sec"), false);
  });

  check("列：10秒チェックは eyes を持つ", () => {
    const rec = measurement(
      [rawSecond(sample(0), NONE, "open"), rawSecond(sample(1), NONE, "closed")],
      { kind: "check", key: rawCheckKey("c1") }
    );
    const cols = rawCsvColumns(rec);
    assert.deepEqual(cols.slice(0, 4), ["time", "unix_ms", "elapsed_s", "eyes"]);
  });

  for (const lang of ["ja", "en"]) {
    check(`本文（${lang}）：BOM・CRLF・# の行・見出し・値の読み戻し`, () => {
      const seconds = [
        rawSecond(sample(0), NONE),
        rawSecond(sample(1), PLAYING),
        rawSecond(sample(2), PAUSED),
        rawSecond(sample(3), { programId: "custom-abc", paused: false }),
      ];
      const rec = measurement(seconds);
      const text = rawRecordingCsv(rec, INFO, lang);
      assert.ok(text.startsWith(CSV_BOM), "BOM がない");
      assert.ok(text.endsWith("\r\n"));
      assert.equal(/[^\r]\n/.test(text.replace(/"[^"]*"/g, "")), false, "引用符の外に LF だけの改行がある");

      const rows = parseCsv(text.slice(CSV_BOM.length));
      const comments = rows.filter((r) => r[0].startsWith("#"));
      const table = rows.filter((r) => !r[0].startsWith("#"));
      // # の行が先頭にまとまっている（表の途中に挟まらない）。
      assert.ok(rows.slice(0, comments.length).every((r) => r[0].startsWith("#")));
      assert.equal(table.length, 1 + seconds.length);
      const cols = rawCsvColumns(rec);
      assert.deepEqual(table[0], cols);
      for (const r of table) assert.equal(r.length, cols.length, "見出しとセルの数が違う");

      const metaOf = (label) => comments.find((r) => r[0] === `# ${label}`);
      const L =
        lang === "ja"
          ? { started: "測定開始", subject: "測定者", note: "メモ", target: "誘導周波数（Hz）", data: "データ" }
          : { started: "Started", subject: "Person", note: "Note", target: "Target frequency (Hz)", data: "Data" };
      assert.equal(metaOf(L.started)[1], "2026-12-15 09:05:07");
      assert.equal(metaOf(L.subject)[1], "山田");
      assert.equal(metaOf(L.note)[1], INFO.note, "メモの , \" 改行がそのまま戻らない");
      assert.equal(metaOf(L.target)[1], "40");
      assert.equal(metaOf(L.data)[1], lang === "ja" ? "実測" : "Measured");

      const col = (name) => cols.indexOf(name);
      const [r0, r1, r2, r3] = table.slice(1);
      assert.equal(r0[col("time")], localDateTime(seconds[0].sample.ts));
      assert.equal(r0[col("unix_ms")], String(seconds[0].sample.ts));
      assert.equal(r0[col("elapsed_s")], "0");
      assert.equal(r1[col("elapsed_s")], "1");
      assert.equal(r3[col("elapsed_s")], "3"); // 37ms のずれは 0.1 秒に丸めて 3.0
      assert.equal(r2[col("signal")], "200");
      assert.equal(r1[col("attention")], "41");
      assert.equal(r1[col("mid_gamma")], "500");
      assert.equal(r0[col("program")], "");
      assert.equal(r0[col("program_state")], "");
      assert.equal(r1[col("program")], "Clarity Focus");
      assert.equal(r1[col("program_state")], "playing");
      assert.equal(r2[col("program_state")], "paused");
      // カスタム節目は測ったときの名前（, と " を含んでも1つのセルに戻る）。
      assert.equal(r3[col("program")], 'わたしの音, "夜"');
      assert.equal(r1[col("spec_rate_hz")], "511.8");
      assert.equal(r1[col("spectrum_1Hz")], "1.234");
      assert.equal(r1[col("spectrum_64Hz")], String(Math.round(64 * 1.234 * 1000) / 1000));
    });
  }

  check("本文：スペクトルの本数が混ざっても、短い行は空欄で埋める", () => {
    const short = sample(1, { spectrum: Array.from({ length: 45 }, () => 1) });
    const none = sample(2);
    delete none.spectrum;
    const rec = measurement([rawSecond(sample(0), NONE), rawSecond(short, NONE), rawSecond(none, NONE)]);
    const rows = parseCsv(rawRecordingCsv(rec, INFO, "ja").slice(1)).filter((r) => !r[0].startsWith("#"));
    const cols = rows[0];
    assert.equal(cols[cols.length - 1], "spectrum_64Hz");
    const at = (r, name) => r[cols.indexOf(name)];
    assert.equal(at(rows[2], "spectrum_45Hz"), "1");
    assert.equal(at(rows[2], "spectrum_46Hz"), "");
    assert.equal(at(rows[3], "spectrum_1Hz"), "");
    for (const r of rows) assert.equal(r.length, cols.length);
  });

  check("本文：既定の誘導周波数・デモ・書かない欄", () => {
    const rec = measurement([rawSecond(sample(0), NONE)], { demo: true });
    const text = rawRecordingCsv(
      rec,
      { programName: (id, r) => r, targetHz: undefined, defaultTargetHz: 40 },
      "ja"
    );
    const rows = parseCsv(text.slice(1));
    const target = rows.find((r) => r[0] === "# 誘導周波数（Hz）");
    assert.deepEqual(target.slice(1), ["40", "（既定）"]);
    assert.ok(rows.find((r) => r[0] === "# データ")[1].startsWith("デモ"));
    for (const label of ["# 測定者", "# 施術のタイミング", "# メモ", "# プログラム"]) {
      assert.equal(rows.some((r) => r[0] === label), false, `${label} は書かない`);
    }
    // 10秒チェックには誘導周波数の行が無い。
    const check = measurement([rawSecond(sample(0), NONE, "open")], { kind: "check", key: "c:x" });
    const checkRows = parseCsv(rawRecordingCsv(check, INFO, "ja").slice(1));
    assert.equal(checkRows.some((r) => r[0] === "# 誘導周波数（Hz）"), false);
    assert.ok(checkRows[0][0].includes("10秒チェック"));
  });

  check("本文：メモが式の文字で始まっても、Excel で式にならない", () => {
    const rec = measurement([rawSecond(sample(0), NONE)]);
    const rows = parseCsv(
      rawRecordingCsv(rec, { ...INFO, note: "=HYPERLINK(\"x\")", subject: "+山田" }, "ja").slice(1)
    );
    assert.equal(rows.find((r) => r[0] === "# メモ")[1], "'=HYPERLINK(\"x\")");
    assert.equal(rows.find((r) => r[0] === "# 測定者")[1], "'+山田");
  });

  check("ファイル名：種類・日時・測定者、使えない文字は _", () => {
    const rec = measurement([rawSecond(sample(0), NONE)]);
    assert.equal(rawRecordingFilename(rec, INFO, "ja"), "NeuroSync_脳波測定_20261215_0905_山田.csv");
    assert.equal(
      rawRecordingFilename(rec, { ...INFO, subject: 'A/B: "C"  D' }, "en"),
      "NeuroSync_measurement_20261215_0905_A_B_C_D.csv"
    );
    assert.equal(
      rawRecordingFilename(rec, { ...INFO, subject: null }, "ja"),
      "NeuroSync_脳波測定_20261215_0905.csv"
    );
    const check = { ...rec, kind: "check" };
    assert.equal(rawRecordingFilename(check, { ...INFO, subject: "" }, "en"), "NeuroSync_10s-check_20261215_0905.csv");
    assert.equal(rawRecordingFilename(check, INFO, "ja"), "NeuroSync_10秒チェック_20261215_0905_山田.csv");
    const long = rawRecordingFilename(rec, { ...INFO, subject: "あ".repeat(80) }, "ja");
    assert.equal(long, `NeuroSync_脳波測定_20261215_0905_${"あ".repeat(30)}.csv`);
  });

  check("端末に残す量：件数・合計秒・新しい1件は残す・10秒チェック", () => {
    const m = (i, seconds) => ({ key: `m:${i}`, kind: "measurement", startedAt: i * 1000, seconds });
    const c = (i) => ({ key: `c:${i}`, kind: "check", startedAt: i * 1000, seconds: 10 });
    const limits = { measurementCount: 3, measurementSeconds: 1000, checkCount: 2 };
    // 件数：新しい3件まで。
    assert.deepEqual(rawKeysToEvict([m(1, 10), m(2, 10), m(3, 10), m(4, 10), m(5, 10)], limits).sort(), [
      "m:1",
      "m:2",
    ]);
    // 合計秒：新しい方から 1000 秒まで（超えた回から先を消す）。
    assert.deepEqual(rawKeysToEvict([m(1, 300), m(2, 400), m(3, 500)], limits), ["m:1"]);
    // いちばん新しい1件は長くても残す。
    assert.deepEqual(rawKeysToEvict([m(1, 10), m(2, 5000)], limits), ["m:1"]);
    assert.deepEqual(rawKeysToEvict([m(2, 5000)], limits), []);
    // 10秒チェックは測定と別に数える。
    assert.deepEqual(rawKeysToEvict([c(1), c(2), c(3), m(1, 10)], limits), ["c:1"]);
    // 既定の上限：20 時間・100 件・60 件。
    assert.equal(RAW_LIMITS.measurementSeconds, 72000);
    assert.equal(RAW_LIMITS.measurementCount, 100);
    assert.equal(RAW_LIMITS.checkCount, 60);
    assert.deepEqual(rawKeysToEvict([]), []);
  });
}

async function checkAsync(name, fn) {
  try {
    await fn();
    passed += 1;
  } catch (err) {
    console.error(`✗ [${process.env.TZ ?? "local"}] ${name}`);
    throw err;
  }
}

/** アカウントに置く形（lib/mind/raw-cloud.ts）と、読み戻し（readRawRecording）。 */
async function runCloud() {
  const rec = measurement([
    rawSecond(sample(0), PLAYING),
    rawSecond(sample(1), PAUSED),
    rawSecond(sample(2, { spectrum: undefined }), NONE),
    rawSecond(sample(3, { synthetic: true }), PLAYING),
  ]);
  const check10 = {
    ...measurement([rawSecond(sample(0), NONE, "open"), rawSecond(sample(1), NONE, "closed")]),
    key: rawCheckKey("chk-1"),
    kind: "check",
    id: "chk-1",
  };

  check("ファイルの名前：記録のキー ⇔ 名前、toISOString の形でなければ置かない", () => {
    const at = "2026-12-31T14:11:00.000Z";
    assert.equal(rawCloudObjectName(at), "20261231T141100.000Z.json.gz");
    assert.equal(uploadedAtOfRawCloudObject("20261231T141100.000Z.json.gz"), at);
    for (const ms of [0, 1, 999, 1765843200123, Date.UTC(2030, 0, 1, 23, 59, 59, 999)]) {
      const iso = new Date(ms).toISOString();
      assert.equal(uploadedAtOfRawCloudObject(rawCloudObjectName(iso)), iso);
    }
    // 名前は時刻の順に並ぶ（一覧を名前で並べると古い順）。
    const a = rawCloudObjectName("2026-01-02T03:04:05.006Z");
    const b = rawCloudObjectName("2026-01-02T03:04:05.007Z");
    assert.ok(a < b);
    for (const bad of ["2026-12-31T14:11:00Z", "2026-12-31 14:11:00.000Z", "+275760-09-13T00:00:00.000Z", "", "abc"]) {
      assert.equal(rawCloudObjectName(bad), null, bad);
    }
    for (const bad of ["20261231T141100.000Z.json", "x20261231T141100.000Z.json.gz", "20261231T141100Z.json.gz", ".emptyFolderPlaceholder"]) {
      assert.equal(uploadedAtOfRawCloudObject(bad), null, bad);
    }
    const uid = "11111111-1111-4111-8111-111111111111";
    assert.equal(rawCloudFolder(uid), `${uid}/m`);
    assert.equal(rawCloudPath(uid, at), `${uid}/m/20261231T141100.000Z.json.gz`);
    assert.equal(rawCloudPath(uid, "not-a-time"), null);
    assert.equal(uploadedAtOfRawKey(rawMeasurementKey(at)), at);
    assert.equal(uploadedAtOfRawKey(rawCheckKey("x")), null);
  });

  check("中身：JSON に書いて読み戻すと同じ（測定・10秒チェック）", () => {
    for (const r of [rec, check10]) {
      const back = readRawRecording(rawCloudRecordingOf(rawCloudJson(r)));
      assert.deepEqual(back, r);
    }
    const doc = JSON.parse(rawCloudJson(rec));
    assert.equal(doc.format, "neurosync-raw-eeg");
    assert.equal(doc.v, 1);
    // 一時停止の印は節目が入っている秒にだけ、eyes は 10秒チェックの秒にだけ。
    assert.equal(rec.seconds[1].paused, true);
    assert.equal("paused" in rec.seconds[2], false);
  });

  check("中身：知らない形式・版・壊れた JSON は読まない", () => {
    const doc = JSON.parse(rawCloudJson(rec));
    assert.equal(rawCloudRecordingOf("{"), null);
    assert.equal(rawCloudRecordingOf("null"), null);
    assert.equal(rawCloudRecordingOf(JSON.stringify({ ...doc, v: 2 })), null);
    assert.equal(rawCloudRecordingOf(JSON.stringify({ ...doc, format: "other" })), null);
    assert.equal(rawCloudRecordingOf(JSON.stringify(rec)), null); // 包みの無い中身
  });

  check("読み戻し：形の違うものは通さない、知らない項目は持ち込まない", () => {
    const ok = JSON.parse(JSON.stringify(rec));
    assert.notEqual(readRawRecording(ok), null);
    const broken = [
      null,
      [],
      { ...ok, key: 1 },
      { ...ok, kind: "other" },
      { ...ok, id: undefined },
      { ...ok, startedAt: "1" },
      { ...ok, durationSec: null },
      { ...ok, usableSec: Infinity },
      { ...ok, seconds: {} },
      { ...ok, seconds: [{ program: null }] },
      { ...ok, seconds: [{ sample: { ...ok.seconds[0].sample, attention: "40" }, program: null }] },
      { ...ok, seconds: [{ sample: { ...ok.seconds[0].sample, ts: undefined }, program: null }] },
      { ...ok, seconds: [{ sample: { ...ok.seconds[0].sample, spectrum: [1, "2"] }, program: null }] },
      { ...ok, seconds: [{ sample: { ...ok.seconds[0].sample, signal: "0" }, program: null }] },
      { ...ok, seconds: [{ sample: ok.seconds[0].sample, program: 3 }] },
    ];
    for (const b of broken) assert.equal(readRawRecording(b), null, JSON.stringify(b)?.slice(0, 80));
    const extra = JSON.parse(JSON.stringify(rec));
    extra.unknownTop = 1;
    extra.programNames.bad = 5;
    extra.seconds[0].sample.skipRows = "x/1:2";
    extra.seconds[0].sample.parseErr = "chk";
    extra.seconds[0].sample.future = 1;
    extra.seconds[0].eyes = "sideways";
    extra.seconds[2].paused = true; // 何も入っていない秒の一時停止は意味が無い
    extra.demo = "yes";
    const back = readRawRecording(extra);
    assert.equal("unknownTop" in back, false);
    assert.equal("bad" in back.programNames, false);
    assert.equal("skipRows" in back.seconds[0].sample, false);
    assert.equal("future" in back.seconds[0].sample, false);
    assert.equal("eyes" in back.seconds[0], false);
    assert.equal("paused" in back.seconds[2], false);
    assert.equal(back.demo, false);
    assert.equal(back.seconds[3].sample.synthetic, true);
  });

  const enc = new TextEncoder();
  const sizes = [0, 1, 100, 65535, 65536, 65537, 200_000];
  const bytesOf = (n) => {
    const b = new Uint8Array(n);
    for (let i = 0; i < n; i++) b[i] = (i * 31 + (i >> 7)) & 0xff;
    return b;
  };

  check("gzip：CRC32・圧縮しない gzip を zlib が読める・zlib の stored を自前で読める", () => {
    assert.equal(crc32(enc.encode("123456789")), 0xcbf43926);
    assert.equal(crc32(new Uint8Array(0)), 0);
    for (const n of sizes) {
      const data = bytesOf(n);
      const gz = gzipStored(data);
      assert.ok(isGzip(gz), `isGzip ${n}`);
      assert.deepEqual(new Uint8Array(gunzipSync(gz)), data, `zlib reads stored ${n}`);
      assert.deepEqual(gunzipStored(gz), data, `own reader ${n}`);
      const zlibStored = gzipSync(data, { level: 0 });
      assert.deepEqual(gunzipStored(new Uint8Array(zlibStored)), data, `zlib level 0 ${n}`);
    }
    // 圧縮されたブロックは自前では読めない（DecompressionStream が要る）。
    assert.equal(gunzipStored(new Uint8Array(gzipSync(enc.encode("a".repeat(1000))))), "compressed");
    // 壊れたもの：CRC・長さ・途中で切れた・gzip でない。
    const gz = gzipStored(bytesOf(1000));
    const badCrc = gz.slice();
    badCrc[badCrc.length - 8] ^= 1;
    assert.equal(gunzipStored(badCrc), null);
    const badSize = gz.slice();
    badSize[badSize.length - 1] ^= 1;
    assert.equal(gunzipStored(badSize), null);
    assert.equal(gunzipStored(gz.subarray(0, gz.length - 3)), null);
    assert.equal(gunzipStored(gz.subarray(0, 40)), null);
    assert.equal(gunzipStored(enc.encode('{"format":"x"}')), null);
    // ヘッダにファイル名・コメントが付いた gzip（FNAME・FCOMMENT）も読める。
    const named = gzipStored(enc.encode("hello"));
    const withName = new Uint8Array([...named.subarray(0, 3), 8 | 16, ...named.subarray(4, 10), ...enc.encode("raw.json"), 0, ...enc.encode("c"), 0, ...named.subarray(10)]);
    assert.deepEqual(new Uint8Array(gunzipSync(withName)), enc.encode("hello"));
    assert.deepEqual(gunzipStored(withName), enc.encode("hello"));
  });

  await checkAsync("gzip：ブラウザの CompressionStream で作ったものを zlib が読め、どちらの gzip も展開できる", async () => {
    assert.equal(typeof CompressionStream, "function", "node 22 には CompressionStream がある");
    const json = enc.encode(rawCloudJson(rec));
    const gz = await gzipBytes(json);
    assert.ok(isGzip(gz));
    assert.deepEqual(new Uint8Array(gunzipSync(gz)), json);
    assert.deepEqual(await gunzipBytes(gz), json);
    assert.deepEqual(await gunzipBytes(new Uint8Array(gzipSync(json))), json);
    assert.deepEqual(await gunzipBytes(gzipStored(json)), json);
    await assert.rejects(gunzipBytes(enc.encode("not gzip at all, but long enough")), (e) => e instanceof RawCloudFormatError && e.code === "broken");
    const broken = gz.slice();
    broken[broken.length - 8] ^= 0xff; // CRC
    await assert.rejects(gunzipBytes(broken), (e) => e instanceof RawCloudFormatError && e.code === "broken");
  });

  await checkAsync("gzip：CompressionStream の無いブラウザ（圧縮しない gzip を書き、圧縮されたものは読めないと言う）", async () => {
    const saved = { c: globalThis.CompressionStream, d: globalThis.DecompressionStream };
    try {
      delete globalThis.CompressionStream;
      delete globalThis.DecompressionStream;
      const json = enc.encode(rawCloudJson(rec));
      const gz = await gzipBytes(json);
      assert.equal(gz.length, json.length + 10 + 5 * Math.max(1, Math.ceil(json.length / 65535)) + 8);
      assert.deepEqual(new Uint8Array(gunzipSync(gz)), json);
      assert.deepEqual(await gunzipBytes(gz), json);
      await assert.rejects(gunzipBytes(new Uint8Array(gzipSync(json))), (e) => e instanceof RawCloudFormatError && e.code === "unsupported");
    } finally {
      globalThis.CompressionStream = saved.c;
      globalThis.DecompressionStream = saved.d;
    }
  });

  await checkAsync("大きさ：10分の測定（スペクトル 64 本）で gzip が JSON の 4 割未満・200KB 未満", async () => {
    const seconds = Array.from({ length: 600 }, (_, i) =>
      rawSecond(
        sample(i % 50, {
          attention: (i * 7) % 100,
          meditation: (i * 13) % 100,
          delta: 100000 + ((i * 7919) % 50000),
          spectrum: Array.from({ length: 64 }, (_, k) => Math.round((((i + 1) * (k + 3)) % 997) * 0.731 * 1000) / 1000),
          ts: T0 + i * 1000,
        }),
        i < 300 ? PLAYING : NONE
      )
    );
    const json = enc.encode(rawCloudJson(measurement(seconds)));
    const gz = await gzipBytes(json);
    assert.ok(gz.length < json.length * 0.4, `${gz.length} / ${json.length}`);
    assert.ok(gz.length < 200_000, `${gz.length}`);
  });

  check("009 の SQL：バケット名・形式がアプリと同じ、本人のフォルダだけ、上書きの policy は無い", () => {
    const sql = readFileSync(fileURLToPath(new URL("../supabase/migrations/009_eeg_raw.sql", import.meta.url)), "utf8");
    const code = sql.replace(/--.*$/gm, "");
    assert.ok(code.includes(`'${RAW_CLOUD_BUCKET}'`), "bucket");
    assert.ok(code.includes(`ARRAY['${RAW_CLOUD_CONTENT_TYPE}']`), "mime");
    assert.match(code, /false,\s*52428800/, "非公開・50MB");
    for (const op of ["SELECT", "INSERT", "DELETE"]) {
      assert.match(code, new RegExp(`FOR ${op}[\\s\\S]*?\\(storage\\.foldername\\(name\\)\\)\\[1\\]`), op);
    }
    assert.doesNotMatch(code, /FOR UPDATE/, "上書きの policy は作らない");
    assert.doesNotMatch(code, /FOR ALL/);
  });
}

run();
await runCloud();

// 別のタイムゾーンでも同じ結果になるか（ローカル時刻で書く列があるので）。
if (!process.env.CHECK_RAW_TZ_CHILD) {
  for (const tz of ["America/New_York", "Asia/Tokyo", "Pacific/Chatham"]) {
    const child = spawnSync(
      process.execPath,
      ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", fileURLToPath(import.meta.url)],
      { env: { ...process.env, TZ: tz, CHECK_RAW_TZ_CHILD: "1" }, stdio: "inherit" }
    );
    assert.equal(child.status, 0, `TZ=${tz} で失敗`);
  }
  console.log(`✓ check:rawdata — ${passed} checks passed (+ 3 time zones)`);
}
