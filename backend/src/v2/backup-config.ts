/// <reference types="@cloudflare/workers-types" />
import type { Env } from "../types";

// ============================================================================
// 备份配置持久化
//
// 配置存在 D1 的 _backup_config 单行表里（json 列），优先于 wrangler.toml 的
// BACKUP_* 变量——这样管理员可以直接在「设置 → 备份数据」里改，不必重新部署。
// 密码 / Secret Key 用 AES-GCM 加密后落库（密钥由 JWT_SECRET 派生），接口
// 只返回「是否已设置」，永不回传明文。
// ============================================================================

const CONFIG_TABLE = "_backup_config";
const SECRET_PREFIX = "enc:v1:";

/** 单个备份位置（一个 WebDAV 或 S3 目标） */
export interface StoredBackupTarget {
  /** 稳定标识，用于设置页回传与凭据保留 */
  id: string;
  name?: string;
  provider: "webdav" | "s3";
  enabled?: boolean;
  /** 文件名前缀；留空继承全局 prefix */
  prefix?: string;
  /**
   * 备份目录（相对存储根，可多级，如 "memos/backup"）。留空 = 根目录。
   * WebDAV 表现为 baseUrl 下的子目录；S3 表现为对象 key 前缀。
   */
  directory?: string;

  webdavUrl?: string;
  webdavUsername?: string;
  /** 加密存储 */
  webdavPassword?: string;

  s3Endpoint?: string;
  s3Region?: string;
  s3Bucket?: string;
  s3Prefix?: string;
  s3PathStyle?: boolean;
  /** 加密存储 */
  s3AccessKeyId?: string;
  /** 加密存储 */
  s3SecretAccessKey?: string;
}

export interface StoredBackupConfig {
  /** 2 = 多备份位置；缺省为旧版单目标结构 */
  version?: number;
  enabled?: boolean;
  prefix?: string;
  keep?: number;
  includeAssets?: boolean;
  maxAssets?: number;
  tzOffsetMinutes?: number;
  /** 每天触发的小时（0-23，按 tzOffsetMinutes 的本地时间） */
  scheduleHour?: number;
  /** 多备份位置（存在即以此为准） */
  targets?: StoredBackupTarget[];

  // ---- 以下为旧版单目标字段，仅用于兼容读取 ----
  provider?: "webdav" | "s3" | "none";

  webdavUrl?: string;
  webdavUsername?: string;
  /** 加密存储 */
  webdavPassword?: string;

  s3Endpoint?: string;
  s3Region?: string;
  s3Bucket?: string;
  s3Prefix?: string;
  s3PathStyle?: boolean;
  /** 加密存储 */
  s3AccessKeyId?: string;
  /** 加密存储 */
  s3SecretAccessKey?: string;

  updatedTs?: number;
  updatedBy?: string;
}

// ---------------------------- 加解密 ----------------------------

const enc = new TextEncoder();
const dec = new TextDecoder();

const toBase64 = (bytes: Uint8Array): string => {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};

const fromBase64 = (value: string): Uint8Array => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));

const deriveKey = async (env: Env): Promise<CryptoKey> => {
  const material = `memos-backup-config:${env.JWT_SECRET || "insecure-default"}`;
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(material));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
};

/** 加密敏感值；空值原样返回空串 */
export const sealSecret = async (env: Env, plain: string): Promise<string> => {
  if (!plain) return "";
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await deriveKey(env), enc.encode(plain));
  return `${SECRET_PREFIX}${toBase64(iv)}:${toBase64(new Uint8Array(cipher))}`;
};

/** 解密；兼容历史明文；密钥不匹配（如换了 JWT_SECRET）时返回空串 */
export const openSecret = async (env: Env, stored: string | undefined): Promise<string> => {
  if (!stored) return "";
  if (!stored.startsWith(SECRET_PREFIX)) return stored;
  try {
    const [ivB64, dataB64] = stored.slice(SECRET_PREFIX.length).split(":");
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(ivB64) as unknown as BufferSource },
      await deriveKey(env),
      fromBase64(dataB64) as unknown as BufferSource,
    );
    return dec.decode(plain);
  } catch {
    console.warn("[backup] 无法解密已保存的凭据（JWT_SECRET 可能已更换），请重新填写");
    return "";
  }
};

// ---------------------------- 读写 ----------------------------

const ensureTable = async (env: Env): Promise<void> => {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS ${CONFIG_TABLE} (
       id         INTEGER PRIMARY KEY CHECK (id = 1),
       json       TEXT NOT NULL,
       updated_ts BIGINT NOT NULL DEFAULT (strftime('%s','now')),
       updated_by TEXT
     )`,
  ).run();
};

export const hasStoredConfig = (cfg: StoredBackupConfig): boolean => Object.keys(cfg).length > 0;

/** 读取落库配置；不存在或异常时返回空对象 */
export const loadStoredConfig = async (env: Env): Promise<StoredBackupConfig> => {
  try {
    await ensureTable(env);
    const row = await env.DB.prepare(`SELECT json, updated_ts, updated_by FROM ${CONFIG_TABLE} WHERE id = 1`).first<{
      json: string;
      updated_ts: number;
      updated_by: string | null;
    }>();
    if (!row?.json) return {};
    const parsed = JSON.parse(row.json) as StoredBackupConfig;
    return { ...parsed, updatedTs: Number(row.updated_ts) || undefined, updatedBy: row.updated_by ?? undefined };
  } catch (e) {
    console.error("[backup] 读取备份配置失败", (e as Error)?.message);
    return {};
  }
};

export const saveStoredConfig = async (env: Env, cfg: StoredBackupConfig, by: string): Promise<void> => {
  await ensureTable(env);
  const payload: StoredBackupConfig = { ...cfg };
  delete payload.updatedTs;
  delete payload.updatedBy;
  await env.DB.prepare(
    `INSERT INTO ${CONFIG_TABLE} (id, json, updated_ts, updated_by) VALUES (1, ?, strftime('%s','now'), ?)
     ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_ts = excluded.updated_ts, updated_by = excluded.updated_by`,
  )
    .bind(JSON.stringify(payload), by)
    .run();
};

/** 只显示尾部若干位，用于「已设置」提示 */
export const maskTail = (value: string, tail = 4): string => {
  if (!value) return "";
  if (value.length <= tail) return "****";
  return `****${value.slice(-tail)}`;
};

/** 备份位置数量上限（子请求配额与设置页可读性综合考虑） */
export const MAX_BACKUP_TARGETS = 10;

/** 生成备份位置 id */
export const newTargetId = (): string => {
  try {
    return crypto.randomUUID();
  } catch {
    return `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  }
};
