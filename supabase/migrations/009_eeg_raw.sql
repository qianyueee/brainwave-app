-- ============================================================
-- Migration: 脳波測定の生データ（1秒ごと）をアカウントに残す Storage の置き場所
-- ============================================================
--
-- 取り込んだ脳波測定（user_brain_measurements の1行）の生データ＝1秒ごとの値（注意・
-- リラックス・8種の脳波・信号・スペクトルなど）を、記録とは別のファイルとして置く。
-- 測った端末のアプリが取り込んだ後に自動で送り、記録を消すまで残る。どの端末からでも
-- CSV で書き出せる（lib/mind/raw-cloud.ts・lib/sync/raw-sender.ts・lib/sync/raw-data.ts）。
--
--   バケット user-eeg-raw（非公開） … <user_id>/m/<測定の開始時刻>.json.gz
--     開始時刻は記録のキー uploaded_at（2026-12-31T14:11:00.000Z）から - と : を抜いたもの
--     （20261231T141100.000Z）。中身は gzip した JSON、10分の測定でおよそ 100KB。
--     記録の表（DB）に入れないのは、無料枠の DB（500MB）を超えるとプロジェクト全体が
--     読み取り専用になるため——ファイルは Storage（1GB）に置く。
--
-- 権限：本人だけが自分のフォルダに置ける・読める・消せる。管理者は読める（測定の記録と
-- 同じ）。上書き（UPDATE）の policy は作らない＝一度置いた生データは誰も書き換えられない
-- （後から追えるように。アプリは同じ測定をもう一度置かない）。
-- 消すのはアプリ：ヒストリーで記録を消したとき・レポートの「すべての記録を削除」。
--
-- 適用順：このファイルを SQL Editor で実行 → Web をデプロイ → APK・exe を作り直す。
-- 先に Web が出ても、生データは測った端末に残ったままで、このファイルを流した後に
-- アプリを開いたとき送られる（記録は失われない）。
-- 何度実行しても安全（ON CONFLICT / DROP POLICY IF EXISTS）。

BEGIN;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'user-eeg-raw',
  'user-eeg-raw',
  false,
  52428800, -- 50 MB（10分でおよそ 100KB。圧縮できない古いブラウザでも 1 時間で 2MB ほど）
  ARRAY['application/gzip']
)
ON CONFLICT (id) DO UPDATE
  SET public = EXCLUDED.public,
      file_size_limit = EXCLUDED.file_size_limit,
      allowed_mime_types = EXCLUDED.allowed_mime_types;

-- パスの先頭のフォルダ（storage.foldername(name)[1]）が本人の id のものだけ。
DROP POLICY IF EXISTS "user-eeg-raw select own" ON storage.objects;
DROP POLICY IF EXISTS "user-eeg-raw insert own" ON storage.objects;
DROP POLICY IF EXISTS "user-eeg-raw delete own" ON storage.objects;

CREATE POLICY "user-eeg-raw select own"
  ON storage.objects FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'user-eeg-raw'
    AND (auth.uid()::text = (storage.foldername(name))[1] OR public.is_admin())
  );

CREATE POLICY "user-eeg-raw insert own"
  ON storage.objects FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'user-eeg-raw'
    AND auth.uid()::text = (storage.foldername(name))[1]
  );

CREATE POLICY "user-eeg-raw delete own"
  ON storage.objects FOR DELETE
  TO authenticated
  USING (
    bucket_id = 'user-eeg-raw'
    AND auth.uid()::text = (storage.foldername(name))[1]
  );

COMMIT;
