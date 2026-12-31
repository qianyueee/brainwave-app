/**
 * 脳波測定の生データ（1秒ごと、lib/mind/raw-recording.ts）をアカウント（Supabase Storage）に
 * 置くときの名前と中身の決めごと。送る・読む・消すのは lib/sync/raw-data.ts、いつ送るかは
 * lib/sync/raw-sender.ts。
 *
 * - 置き場所：バケット `user-eeg-raw`（supabase/migrations/009_eeg_raw.sql）の
 *   `<user_id>/m/<開始時刻>.json.gz`。開始時刻は記録のキー（uploadedAt＝toISOString の
 *   `2026-12-31T14:11:00.000Z`）から区切りの `-` と `:` を抜いた `20261231T141100.000Z`。
 *   名前から記録のキーへ戻せるので、フォルダを一覧すればどの記録に生データがあるか分かる。
 * - 中身：`{ format, v, recording }` の JSON を gzip したもの。1秒が JSON で約 590 バイト、
 *   gzip すると約 170 バイト（10分の測定で約 100KB）。形の確かめは readRawRecording。
 * - gzip はブラウザの CompressionStream で作る。無いブラウザ（iOS 16.3 以前など）では
 *   圧縮しない gzip（deflate の stored ブロック）を自前で書く——どちらも同じ形式なので、
 *   読む側は1通り。読む側も DecompressionStream が無ければ、stored のものだけ自前で読む。
 *
 * 型以外 import しない（node が直接読める純関数。`pnpm check:rawdata`）。
 */
import type { RawRecording } from "./raw-recording";

export const RAW_CLOUD_BUCKET = "user-eeg-raw";
export const RAW_CLOUD_CONTENT_TYPE = "application/gzip";
export const RAW_CLOUD_FORMAT = "neurosync-raw-eeg";
export const RAW_CLOUD_VERSION = 1;

const ISO_KEY = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})Z$/;
const OBJECT_NAME = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})\.(\d{3})Z\.json\.gz$/;

/** 記録のキー（uploadedAt）→ オブジェクトの名前。toISOString の形でなければ null（送らない）。 */
export function rawCloudObjectName(uploadedAt: string): string | null {
  const m = ISO_KEY.exec(uploadedAt);
  if (!m) return null;
  return `${m[1]}${m[2]}${m[3]}T${m[4]}${m[5]}${m[6]}.${m[7]}Z.json.gz`;
}

/** オブジェクトの名前 → 記録のキー（uploadedAt）。知らない名前は null。 */
export function uploadedAtOfRawCloudObject(name: string): string | null {
  const m = OBJECT_NAME.exec(name);
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}Z`;
}

/** その人の測定の生データを置くフォルダ（policy は先頭の <user_id> で本人を確かめる）。 */
export function rawCloudFolder(userId: string): string {
  return `${userId}/m`;
}

export function rawCloudPath(userId: string, uploadedAt: string): string | null {
  const name = rawCloudObjectName(uploadedAt);
  return name ? `${rawCloudFolder(userId)}/${name}` : null;
}

/** アカウントに置く JSON（gzip する前）。 */
export function rawCloudJson(rec: RawRecording): string {
  return JSON.stringify({ format: RAW_CLOUD_FORMAT, v: RAW_CLOUD_VERSION, recording: rec });
}

/**
 * 読んだ JSON → `recording`（まだ形を確かめていない。readRawRecording に通す）。
 * 知らない形式・版（新しいアプリが書いたもの）・壊れた JSON は null。
 */
export function rawCloudRecordingOf(text: string): unknown {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object") return null;
  const d = doc as { format?: unknown; v?: unknown; recording?: unknown };
  if (d.format !== RAW_CLOUD_FORMAT || d.v !== RAW_CLOUD_VERSION) return null;
  return d.recording ?? null;
}

// ── gzip（RFC 1952）──

/** 読めない理由：unsupported＝圧縮されていて、このブラウザには展開する手段が無い／broken＝壊れている。 */
export class RawCloudFormatError extends Error {
  code: "unsupported" | "broken";
  constructor(code: "unsupported" | "broken") {
    super(`raw data in the account: ${code}`);
    this.name = "RawCloudFormatError";
    this.code = code;
  }
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function writeU32LE(out: Uint8Array, at: number, value: number): void {
  out[at] = value & 0xff;
  out[at + 1] = (value >>> 8) & 0xff;
  out[at + 2] = (value >>> 16) & 0xff;
  out[at + 3] = (value >>> 24) & 0xff;
}

function readU32LE(bytes: Uint8Array, at: number): number {
  return (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
}

/** gzip の頭（ID1 ID2 と deflate）か。 */
export function isGzip(bytes: Uint8Array): boolean {
  return bytes.length >= 18 && bytes[0] === 0x1f && bytes[1] === 0x8b && bytes[2] === 8;
}

const STORED_BLOCK_MAX = 0xffff;

/** 圧縮しない gzip（deflate の stored ブロックだけ）。CompressionStream の無いブラウザ用。 */
export function gzipStored(data: Uint8Array): Uint8Array<ArrayBuffer> {
  const blocks = Math.max(1, Math.ceil(data.length / STORED_BLOCK_MAX));
  const out = new Uint8Array(10 + blocks * 5 + data.length + 8);
  // ID1 ID2 CM=deflate FLG=0 MTIME=0 XFL=0 OS=255（不明）
  out.set([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255], 0);
  let p = 10;
  for (let b = 0; b < blocks; b++) {
    const start = b * STORED_BLOCK_MAX;
    const len = Math.min(STORED_BLOCK_MAX, data.length - start);
    out[p++] = b === blocks - 1 ? 1 : 0; // BFINAL と BTYPE=00（stored）、残りのビットは 0
    out[p++] = len & 0xff;
    out[p++] = len >>> 8;
    out[p++] = ~len & 0xff;
    out[p++] = (~len >>> 8) & 0xff;
    out.set(data.subarray(start, start + len), p);
    p += len;
  }
  writeU32LE(out, p, crc32(data));
  writeU32LE(out, p + 4, data.length >>> 0);
  return out;
}

/**
 * stored ブロックだけの gzip を読む（DecompressionStream の無いブラウザ用）。圧縮された
 * ブロックがあれば "compressed"（このブラウザでは読めない）、壊れていれば null。
 */
export function gunzipStored(bytes: Uint8Array): Uint8Array<ArrayBuffer> | "compressed" | null {
  if (!isGzip(bytes)) return null;
  const flags = bytes[3];
  let p = 10;
  if (flags & 4) p += 2 + (bytes[p] | (bytes[p + 1] << 8)); // FEXTRA
  if (flags & 8) p = bytes.indexOf(0, p) + 1 || bytes.length + 1; // FNAME
  if (flags & 16) p = bytes.indexOf(0, p) + 1 || bytes.length + 1; // FCOMMENT
  if (flags & 2) p += 2; // FHCRC
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    if (p >= bytes.length) return null;
    const head = bytes[p++];
    if ((head >> 1) & 3) return "compressed";
    if (p + 4 > bytes.length) return null;
    const len = bytes[p] | (bytes[p + 1] << 8);
    const nlen = bytes[p + 2] | (bytes[p + 3] << 8);
    if ((len ^ 0xffff) !== nlen) return null;
    p += 4;
    if (p + len > bytes.length) return null;
    parts.push(bytes.subarray(p, p + len));
    total += len;
    p += len;
    if (head & 1) break;
  }
  if (p + 8 > bytes.length) return null;
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  if (readU32LE(bytes, p) !== crc32(out) || readU32LE(bytes, p + 4) !== total >>> 0) return null;
  return out;
}

async function throughStream(
  data: Uint8Array<ArrayBuffer>,
  transform: CompressionStream | DecompressionStream
): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([data]).stream().pipeThrough(transform);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** gzip する（CompressionStream が無ければ圧縮しない gzip）。 */
export async function gzipBytes(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof CompressionStream !== "function") return gzipStored(data);
  return throughStream(data, new CompressionStream("gzip"));
}

/** gzip を展開する。読めなければ RawCloudFormatError。 */
export async function gunzipBytes(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  if (!isGzip(data)) throw new RawCloudFormatError("broken");
  if (typeof DecompressionStream === "function") {
    try {
      return await throughStream(data, new DecompressionStream("gzip"));
    } catch {
      throw new RawCloudFormatError("broken");
    }
  }
  const plain = gunzipStored(data);
  if (plain === "compressed") throw new RawCloudFormatError("unsupported");
  if (plain === null) throw new RawCloudFormatError("broken");
  return plain;
}
