-- Memos 26.11.2 兼容性迁移（Cloudflare D1 / SQLite）
-- 原则：只新增表/列/索引，不删除、不重建任何现有表，确保现有 33 条备忘录、
-- 4 个附件、_backup_config / _backup_log 原样保留。
-- 执行：wrangler d1 execute memos --remote --file=./migrations/26.11.2-additive.sql

CREATE TABLE IF NOT EXISTS space (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  uid         TEXT NOT NULL UNIQUE,
  title       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  payload     TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS space_member (
  space_id INTEGER NOT NULL,
  user_id  INTEGER NOT NULL,
  status   TEXT NOT NULL,
  role     TEXT NOT NULL CHECK (role IN ('ADMIN', 'USER')),
  PRIMARY KEY (space_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_space_member_user_id ON space_member(user_id, space_id);

-- 26.11.2 的 Memo.space / Attachment.blob 所需列。现有行的新列为 NULL，
-- 与上游默认语义一致（space_id = NULL 表示不属于任何空间）。
ALTER TABLE memo ADD COLUMN space_id INTEGER DEFAULT NULL;
ALTER TABLE attachment ADD COLUMN blob BLOB DEFAULT NULL;

CREATE INDEX IF NOT EXISTS idx_memo_space_id ON memo(space_id, row_status, created_ts DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_attachment_memo_id_type ON attachment(memo_id, type);
