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
 *
 * 時刻はローカル時刻で書くので、最後に TZ を替えてもう一度全部を通す。
 * node 22 は .ts をそのまま import できる（check-records.mjs と同じ）。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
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
} from "../lib/mind/raw-recording.ts";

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

run();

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
