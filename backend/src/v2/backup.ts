/// <reference types="@cloudflare/workers-types" />
import type { Env } from "../types";
import {
  hasStoredConfig,
  loadStoredConfig,
  openSecret,
  type StoredBackupConfig,
  type StoredBackupTarget,
} from "./backup-config";

// ============================================================================
// 定时备份：D1 全库 SQL 转储 + R2 附件清单（可选上传附件）→ WebDAV / S3
//
// 触发方式：
//   1) Cron Trigger（每小时一次，命中「设置 → 备份数据」里的时间才真正执行）
//   2) 管理员手动：POST /api/backup/run
//
// 配置优先级：D1 (_backup_config，设置页保存) > wrangler.toml 的 BACKUP_* 变量。
// ============================================================================

const D1_PAGE_SIZE = 500;
const BACKUP_LOG_TABLE = "_backup_log";
export const BACKUP_DEFAULT_SCHEDULE_HOUR = 3;

// ---------------------------- 配置 ----------------------------

/** 一个待写入的备份位置（凭据已解密） */
export interface BackupTarget {
  id: string;
  name: string;
  provider: "webdav" | "s3";
  /** 停用的位置不参与定时备份，也不参与手动备份 */
  enabled: boolean;
  /** 文件名前缀（已解析，留空则继承全局） */
  prefix: string;
  /** 备份目录（已规范化，空串 = 存储根目录） */
  directory: string;
  webdav?: { baseUrl: string; username: string; password: string };
  s3?: {
    endpoint: string;
    region: string;
    bucket: string;
    prefix: string;
    pathStyle: boolean;
    accessKeyId: string;
    secretAccessKey: string;
  };
  /** 该位置单独的问题说明 */
  problems: string[];
}

export interface BackupConfig {
  enabled: boolean;
  keep: number;
  includeAssets: boolean;
  maxAssets: number;
  tzOffsetMinutes: number;
  /** 每天触发的小时（0-23，本地时间），与 cron 的小时判断配合 */
  scheduleHour: number;
  /** db：设置页保存过配置；env：只用 wrangler 变量 */
  source: "db" | "env";
  /** 全局默认文件名前缀 */
  prefix: string;
  /** 所有备份位置（可能为空） */
  targets: BackupTarget[];
  /** 全局问题（未添加位置、全部停用等） */
  problems: string[];
  /** 设置页保存时间（秒） */
  updatedTs?: number;
  updatedBy?: string;
}

const truthy = (v: string | undefined): boolean => {
  if (!v) return false;
  return ["1", "true", "yes", "on"].includes(v.trim().toLowerCase());
};

const intOr = (v: string | undefined, def: number): number => {
  const n = Number.parseInt((v ?? "").trim(), 10);
  return Number.isFinite(n) ? n : def;
};

const sanitizePrefix = (value: string | undefined, def = "memos-backup"): string => {
  const trimmed = (value ?? "").trim().replace(/^\/+|\/+$/g, "");
  return trimmed || def;
};

/**
 * 规范化「备份目录」：统一用 `/` 分隔，去掉首尾斜杠与空段，拒绝 `..`。
 * 空串表示存储根目录。
 */
export const normalizeDirectory = (input: string | undefined | null): { value: string; error?: string } => {
  const raw = (input ?? "").trim();
  if (!raw) return { value: "" };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) return { value: "", error: "不能包含控制字符" };
  const parts = raw
    .replace(/\\/g, "/")
    .split("/")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.some((part) => part === "." || part === "..")) {
    return { value: "", error: '不能包含 "." 或 ".."' };
  }
  const value = parts.join("/");
  if (value.length > 200) return { value: "", error: "最多 200 个字符" };
  return { value };
};

/** 把目录拼成 key 前缀："memos/backup" → "memos/backup/"；空目录 → "" */
const dirPrefix = (directory: string): string => (directory ? `${directory.replace(/\/+$/, "")}/` : "");

const pickStr = (dbValue: string | undefined, envValue: string | undefined): string =>
  (dbValue ?? "").trim() || (envValue ?? "").trim();

const isHttpUrl = (value: string): boolean => /^https?:\/\//i.test(value);

/** 由落库记录还原单个备份位置（解密凭据 + 校验） */
const hydrateTarget = async (
  env: Env,
  raw: StoredBackupTarget,
  index: number,
  defaultPrefix: string,
): Promise<BackupTarget | null> => {
  const provider = String(raw.provider ?? "").trim().toLowerCase();
  if (provider !== "webdav" && provider !== "s3") return null;

  const problems: string[] = [];
  const dir = normalizeDirectory(raw.directory ?? raw.s3Prefix);
  if (dir.error) problems.push(`备份目录不合法：${dir.error}`);
  const target: BackupTarget = {
    id: (raw.id ?? "").trim() || `target-${index + 1}`,
    name: (raw.name ?? "").trim() || `${provider === "webdav" ? "WebDAV" : "S3"} ${index + 1}`,
    provider,
    enabled: raw.enabled !== false,
    prefix: sanitizePrefix(raw.prefix, defaultPrefix),
    directory: dir.value,
    problems,
  };

  if (provider === "webdav") {
    const baseUrl = (raw.webdavUrl ?? "").trim().replace(/\/+$/, "");
    const username = (raw.webdavUsername ?? "").trim();
    const password = await openSecret(env, raw.webdavPassword);
    if (!baseUrl) problems.push("缺少 WebDAV 地址");
    else if (!isHttpUrl(baseUrl)) problems.push("WebDAV 地址必须以 http:// 或 https:// 开头");
    if (!username) problems.push("缺少 WebDAV 用户名");
    if (!password) problems.push("缺少 WebDAV 密码（或密钥已失效，请重新填写）");
    target.webdav = { baseUrl, username, password };
  } else {
    const endpoint = (raw.s3Endpoint ?? "").trim().replace(/\/+$/, "");
    const bucket = (raw.s3Bucket ?? "").trim();
    const accessKeyId = await openSecret(env, raw.s3AccessKeyId);
    const secretAccessKey = await openSecret(env, raw.s3SecretAccessKey);
    if (!endpoint) problems.push("缺少 S3 Endpoint");
    else if (!isHttpUrl(endpoint)) problems.push("S3 Endpoint 必须以 http:// 或 https:// 开头");
    if (!bucket) problems.push("缺少 S3 Bucket");
    if (!accessKeyId) problems.push("缺少 S3 Access Key ID");
    if (!secretAccessKey) problems.push("缺少 S3 Secret Access Key");
    target.s3 = {
      endpoint,
      region: (raw.s3Region ?? "").trim() || "auto",
      bucket,
      // 目录统一走 target.directory（旧字段 s3Prefix 已在上面迁移）
      prefix: "",
      pathStyle: typeof raw.s3PathStyle === "boolean" ? raw.s3PathStyle : true,
      accessKeyId,
      secretAccessKey,
    };
  }

  return target;
};

/** 旧版单目标结构（或纯 wrangler 变量）→ 一个备份位置 */
const legacyTarget = async (env: Env, stored: StoredBackupConfig, defaultPrefix: string): Promise<BackupTarget | null> => {
  const provider = String(stored.provider ?? env.BACKUP_PROVIDER ?? "none")
    .trim()
    .toLowerCase();
  if (provider !== "webdav" && provider !== "s3") return null;

  const problems: string[] = [];
  const target: BackupTarget = {
    id: "default",
    name: provider === "webdav" ? "WebDAV" : "S3",
    provider,
    enabled: true,
    prefix: defaultPrefix,
    directory: "",
    problems,
  };

  if (provider === "webdav") {
    const baseUrl = pickStr(stored.webdavUrl, env.BACKUP_WEBDAV_URL).replace(/\/+$/, "");
    const username = pickStr(stored.webdavUsername, env.BACKUP_WEBDAV_USERNAME);
    const password = (await openSecret(env, stored.webdavPassword)) || (env.BACKUP_WEBDAV_PASSWORD ?? "");
    if (!baseUrl) problems.push("缺少 WebDAV 地址");
    else if (!isHttpUrl(baseUrl)) problems.push("WebDAV 地址必须以 http:// 或 https:// 开头");
    if (!username) problems.push("缺少 WebDAV 用户名");
    if (!password) problems.push("缺少 WebDAV 密码");
    target.webdav = { baseUrl, username, password };
  } else {
    const endpoint = pickStr(stored.s3Endpoint, env.BACKUP_S3_ENDPOINT).replace(/\/+$/, "");
    const bucket = pickStr(stored.s3Bucket, env.BACKUP_S3_BUCKET);
    const accessKeyId = (await openSecret(env, stored.s3AccessKeyId)) || (env.BACKUP_S3_ACCESS_KEY_ID ?? "");
    const secretAccessKey = (await openSecret(env, stored.s3SecretAccessKey)) || (env.BACKUP_S3_SECRET_ACCESS_KEY ?? "");
    if (!endpoint) problems.push("缺少 S3 Endpoint");
    else if (!isHttpUrl(endpoint)) problems.push("S3 Endpoint 必须以 http:// 或 https:// 开头");
    if (!bucket) problems.push("缺少 S3 Bucket");
    if (!accessKeyId) problems.push("缺少 S3 Access Key ID");
    if (!secretAccessKey) problems.push("缺少 S3 Secret Access Key");
    // 旧版 s3Prefix 视为备份目录，保证迁移后落盘路径不变
    target.directory = normalizeDirectory(pickStr(stored.s3Prefix, env.BACKUP_S3_PREFIX)).value;
    target.s3 = {
      endpoint,
      region: pickStr(stored.s3Region, env.BACKUP_S3_REGION) || "auto",
      bucket,
      prefix: "",
      pathStyle:
        typeof stored.s3PathStyle === "boolean"
          ? stored.s3PathStyle
          : env.BACKUP_S3_PATH_STYLE === undefined
            ? true
            : truthy(env.BACKUP_S3_PATH_STYLE),
      accessKeyId,
      secretAccessKey,
    };
  }

  return target;
};

export const resolveBackupConfig = async (env: Env): Promise<BackupConfig> => {
  const stored = await loadStoredConfig(env);
  const fromDb = hasStoredConfig(stored);
  const problems: string[] = [];

  const num = (dbValue: number | undefined, envValue: string | undefined, def: number): number =>
    typeof dbValue === "number" && Number.isFinite(dbValue) ? dbValue : intOr(envValue, def);
  const bool = (dbValue: boolean | undefined, envValue: string | undefined): boolean =>
    typeof dbValue === "boolean" ? dbValue : truthy(envValue);

  const cfg: BackupConfig = {
    enabled: bool(stored.enabled, env.BACKUP_ENABLED),
    keep: Math.min(365, Math.max(1, num(stored.keep, env.BACKUP_KEEP, 7))),
    includeAssets: bool(stored.includeAssets, env.BACKUP_INCLUDE_ASSETS),
    maxAssets: Math.min(5000, Math.max(0, num(stored.maxAssets, env.BACKUP_MAX_ASSETS, 200))),
    tzOffsetMinutes: num(stored.tzOffsetMinutes, env.BACKUP_TZ_OFFSET, 480),
    scheduleHour: Math.min(23, Math.max(0, num(stored.scheduleHour, env.BACKUP_SCHEDULE_HOUR, BACKUP_DEFAULT_SCHEDULE_HOUR))),
    source: fromDb ? "db" : "env",
    prefix: sanitizePrefix(pickStr(stored.prefix, env.BACKUP_PREFIX)),
    targets: [],
    problems,
  };
  cfg.updatedTs = stored.updatedTs;
  cfg.updatedBy = stored.updatedBy;

  if (Array.isArray(stored.targets)) {
    for (let i = 0; i < stored.targets.length; i++) {
      const target = await hydrateTarget(env, stored.targets[i], i, cfg.prefix);
      if (target) cfg.targets.push(target);
    }
  } else {
    const legacy = await legacyTarget(env, stored, cfg.prefix);
    if (legacy) cfg.targets.push(legacy);
  }

  if (cfg.enabled && cfg.targets.length === 0) {
    problems.push("还没有添加备份位置");
  } else if (cfg.enabled && !cfg.targets.some((t) => t.enabled)) {
    problems.push("所有备份位置都已停用，定时备份不会执行");
  }
  if (cfg.enabled && problems.length > 0) problems.push("配置不完整，定时备份将被跳过");

  return cfg;
};

// ---------------------------- 通用工具 ----------------------------

const enc = new TextEncoder();

const toHex = (buf: ArrayBuffer): string =>
  Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

const sha256Hex = async (data: string | ArrayBuffer | Uint8Array): Promise<string> => {
  const bytes = typeof data === "string" ? enc.encode(data) : data instanceof Uint8Array ? data : new Uint8Array(data);
  return toHex(await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer));
};

const hmac = async (key: ArrayBuffer | Uint8Array, msg: string): Promise<ArrayBuffer> => {
  const k = await crypto.subtle.importKey("raw", key as unknown as ArrayBuffer, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return crypto.subtle.sign("HMAC", k, enc.encode(msg));
};

/** RFC3986 编码（AWS SigV4 / URL 路径均需要） */
const uriEncode = (input: string, encodeSlash = true): string => {
  const bytes = enc.encode(input);
  let out = "";
  for (const b of bytes) {
    const ch = String.fromCharCode(b);
    if (/[A-Za-z0-9\-._~]/.test(ch)) out += ch;
    else if (ch === "/" && !encodeSlash) out += "/";
    else out += "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
};

const base64Utf8 = (input: string): string => {
  let bin = "";
  for (const b of enc.encode(input)) bin += String.fromCharCode(b);
  return btoa(bin);
};

const pad2 = (n: number) => String(n).padStart(2, "0");

/** 以指定时区偏移生成本地时间戳字符串，如 20261027-093000 */
const stampLocal = (tzOffsetMinutes: number): string => {
  const d = new Date(Date.now() + tzOffsetMinutes * 60_000);
  return (
    `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}` +
    `-${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}`
  );
};

// ---------------------------- D1 转储 ----------------------------

interface DumpResult {
  sql: string;
  tables: number;
  rows: number;
  bytes: number;
  perTable: Record<string, number>;
}

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

const sqlLiteral = (value: unknown): string => {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "NULL";
    return String(value);
  }
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "boolean") return value ? "1" : "0";
  if (value instanceof Uint8Array) {
    return `X'${Array.from(value).map((b) => b.toString(16).padStart(2, "0")).join("")}'`;
  }
  if (value instanceof ArrayBuffer) {
    return `X'${toHex(value)}'`;
  }
  if (typeof value === "object") return `'${JSON.stringify(value).replace(/'/g, "''")}'`;
  return `'${String(value).replace(/'/g, "''")}'`;
};

/**
 * 导出 D1 为 SQLite dump（CREATE + INSERT），可直接用
 * `wrangler d1 execute <db> --remote --file=<dump.sql>` 还原到空库。
 */
export const dumpDatabase = async (env: Env): Promise<DumpResult> => {
  const master = await env.DB.prepare(
    `SELECT type, name, sql FROM sqlite_master
     WHERE type IN ('table','index','trigger','view')
       AND name NOT LIKE 'sqlite_%'
       AND name NOT LIKE '_cf_%'
       AND name NOT LIKE '\\_backup\\_%' ESCAPE '\\'
       AND sql IS NOT NULL
     ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END, name`,
  ).all<{ type: string; name: string; sql: string }>();

  const objects = master.results ?? [];
  const tables = objects.filter((o) => o.type === "table").map((o) => o.name);
  const others = objects.filter((o) => o.type !== "table");

  const lines: string[] = [];
  lines.push("-- memos-cloudflare D1 backup");
  lines.push(`-- generated_at: ${new Date().toISOString()}`);
  lines.push(`-- tables: ${tables.length}`);
  lines.push("PRAGMA foreign_keys=OFF;");
  lines.push("BEGIN TRANSACTION;");

  let rowCount = 0;
  const perTable: Record<string, number> = {};

  for (const table of tables) {
    const createSql = objects.find((o) => o.type === "table" && o.name === table)?.sql;
    if (createSql) {
      lines.push(`DROP TABLE IF EXISTS ${quoteIdent(table)};`);
      lines.push(`${createSql.replace(/;\s*$/, "")};`);
    }

    let offset = 0;
    let tableRows = 0;
    for (;;) {
      const page = await env.DB.prepare(
        `SELECT * FROM ${quoteIdent(table)} ORDER BY rowid LIMIT ? OFFSET ?`,
      )
        .bind(D1_PAGE_SIZE, offset)
        .all<Record<string, unknown>>();

      const rows = page.results ?? [];
      if (rows.length === 0) break;

      for (const row of rows) {
        const cols = Object.keys(row);
        if (cols.length === 0) continue;
        const values = cols.map((c) => sqlLiteral(row[c]));
        lines.push(
          `INSERT INTO ${quoteIdent(table)} (${cols.map(quoteIdent).join(",")}) VALUES (${values.join(",")});`,
        );
      }
      tableRows += rows.length;
      rowCount += rows.length;
      offset += rows.length;
      if (rows.length < D1_PAGE_SIZE) break;
    }
    perTable[table] = tableRows;
  }

  for (const obj of others) {
    lines.push(`${obj.sql!.replace(/;\s*$/, "")};`);
  }

  lines.push("COMMIT;");
  lines.push("");

  const sql = lines.join("\n");
  return { sql, tables: tables.length, rows: rowCount, bytes: enc.encode(sql).byteLength, perTable };
};

// ---------------------------- 远端存储接口 ----------------------------

export interface RemoteObject {
  key: string;
  size: number;
}

export interface RemoteStore {
  readonly label: string;
  put(key: string, body: string | ArrayBuffer | Uint8Array, contentType: string): Promise<void>;
  list(prefix: string): Promise<RemoteObject[]>;
  delete(key: string): Promise<void>;
}

class RemoteError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "RemoteError";
  }
}

const bodyToBytes = (body: string | ArrayBuffer | Uint8Array): Uint8Array =>
  typeof body === "string" ? enc.encode(body) : body instanceof Uint8Array ? body : new Uint8Array(body);

// ---------- WebDAV ----------

class WebDavStore implements RemoteStore {
  readonly label: string;
  private createdDirs = new Set<string>();

  constructor(private readonly baseUrl: string, private readonly username: string, private readonly password: string) {
    this.label = `webdav:${new URL(baseUrl).host}`;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Basic ${base64Utf8(`${this.username}:${this.password}`)}`,
      ...extra,
    };
  }

  private urlFor(key: string): string {
    return `${this.baseUrl}/${key.split("/").filter(Boolean).map((s) => uriEncode(s)).join("/")}`;
  }

  private async ensureDir(key: string): Promise<void> {
    const parts = key.split("/").filter(Boolean);
    parts.pop(); // 去掉文件名
    if (parts.length === 0) return;
    let path = "";
    for (const part of parts) {
      path = path ? `${path}/${part}` : part;
      if (this.createdDirs.has(path)) continue;
      const res = await fetch(`${this.baseUrl}/${path.split("/").map((s) => uriEncode(s)).join("/")}`, {
        method: "MKCOL",
        headers: this.headers(),
      });
      // 201 新建 / 405 已存在 / 301 已存在（部分服务端行为）
      if (![201, 200, 204, 405, 301].includes(res.status)) {
        throw new RemoteError(`WebDAV MKCOL ${path} 失败: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`, res.status);
      }
      this.createdDirs.add(path);
    }
  }

  async put(key: string, body: string | ArrayBuffer | Uint8Array, contentType: string): Promise<void> {
    await this.ensureDir(key);
    const bytes = bodyToBytes(body);
    const res = await fetch(this.urlFor(key), {
      method: "PUT",
      headers: this.headers({ "Content-Type": contentType }),
      body: bytes as unknown as BodyInit,
    });
    if (![200, 201, 204].includes(res.status)) {
      throw new RemoteError(`WebDAV PUT ${key} 失败: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`, res.status);
    }
  }

  private async propfind(dirKey: string): Promise<RemoteObject[]> {
    const url = dirKey ? `${this.baseUrl}/${dirKey.split("/").filter(Boolean).map((s) => uriEncode(s)).join("/")}/` : `${this.baseUrl}/`;
    const res = await fetch(url, {
      method: "PROPFIND",
      headers: this.headers({ Depth: "1", "Content-Type": "application/xml; charset=utf-8" }),
      body: '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:getcontentlength/><d:resourcetype/></d:prop></d:propfind>',
    });
    if (res.status !== 207 && !res.ok) {
      throw new RemoteError(`WebDAV PROPFIND ${dirKey || "/"} 失败: HTTP ${res.status}`, res.status);
    }
    const xml = await res.text();
    const out: RemoteObject[] = [];
    const blocks = xml.match(/<(?:[A-Za-z0-9]+:)?response\b[\s\S]*?<\/(?:[A-Za-z0-9]+:)?response>/gi) ?? [];
    for (const block of blocks) {
      const hrefMatch = block.match(/<(?:[A-Za-z0-9]+:)?href[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9]+:)?href>/i);
      if (!hrefMatch) continue;
      const href = unescapeXml(hrefMatch[1].trim());
      const isCollection = /<(?:[A-Za-z0-9]+:)?collection\b/i.test(block);
      if (isCollection) continue;
      const sizeMatch = block.match(/<(?:[A-Za-z0-9]+:)?getcontentlength[^>]*>(\d+)</i);
      let path = href;
      try {
        path = decodeURIComponent(new URL(href, url).pathname);
      } catch {
        /* 保持原样 */
      }
      const baseName = path.replace(/\/+$/, "").split("/").pop() ?? "";
      if (!baseName) continue;
      const key = dirKey ? `${dirKey.replace(/\/+$/, "")}/${baseName}` : baseName;
      out.push({ key, size: sizeMatch ? Number(sizeMatch[1]) : 0 });
    }
    return out;
  }

  async list(prefix: string): Promise<RemoteObject[]> {
    const dirKey = prefix.includes("/") ? prefix.slice(0, prefix.lastIndexOf("/")) : "";
    const namePrefix = prefix.includes("/") ? prefix.slice(prefix.lastIndexOf("/") + 1) : prefix;
    const items = await this.propfind(dirKey);
    return items.filter((item) => item.key.split("/").pop()!.startsWith(namePrefix));
  }

  async delete(key: string): Promise<void> {
    const res = await fetch(this.urlFor(key), { method: "DELETE", headers: this.headers() });
    if (![200, 204, 404].includes(res.status)) {
      throw new RemoteError(`WebDAV DELETE ${key} 失败: HTTP ${res.status}`, res.status);
    }
  }
}

const unescapeXml = (s: string): string =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&amp;/g, "&");

// ---------- S3（SigV4，纯 WebCrypto 实现） ----------

interface S3Options {
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  pathStyle: boolean;
  accessKeyId: string;
  secretAccessKey: string;
}

class S3Store implements RemoteStore {
  readonly label: string;
  private readonly host: string;
  private readonly basePath: string;
  private readonly protocol: string;

  constructor(private readonly opts: S3Options) {
    const url = new URL(opts.endpoint);
    this.protocol = url.protocol;
    this.host = opts.pathStyle ? url.host : `${opts.bucket}.${url.host}`;
    this.basePath = opts.pathStyle ? `/${opts.bucket}` : "";
    this.label = `s3:${this.host}/${opts.bucket}`;
  }

  private fullKey(key: string): string {
    const prefix = this.opts.prefix ? this.opts.prefix.replace(/\/+$/, "") + "/" : "";
    return `${prefix}${key}`;
  }

  private async request(
    method: "PUT" | "GET" | "DELETE",
    key: string,
    body?: Uint8Array,
    query: Record<string, string> = {},
    contentType?: string,
  ): Promise<Response> {
    const canonicalUri = `${this.basePath}/${key.split("/").filter(Boolean).map((s) => uriEncode(s)).join("/")}` || "/";
    const queryPairs = Object.keys(query)
      .sort()
      .map((k) => [uriEncode(k), uriEncode(query[k])] as const);
    const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join("&");

    const payloadHash = await sha256Hex(body ?? new Uint8Array());
    const now = new Date();
    const amzDate = `${now.toISOString().replace(/[-:]/g, "").split(".")[0]}Z`;
    const dateStamp = amzDate.slice(0, 8);

    const headers: Record<string, string> = {
      host: this.host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
    };
    if (contentType) headers["content-type"] = contentType;

    const signedHeaderNames = Object.keys(headers).sort();
    const canonicalHeaders = signedHeaderNames.map((h) => `${h}:${headers[h]}\n`).join("");
    const signedHeaders = signedHeaderNames.join(";");

    const canonicalRequest = [
      method,
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const scope = `${dateStamp}/${this.opts.region}/s3/aws4_request`;
    const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256Hex(canonicalRequest)].join("\n");

    const kDate = await hmac(enc.encode(`AWS4${this.opts.secretAccessKey}`), dateStamp);
    const kRegion = await hmac(kDate, this.opts.region);
    const kService = await hmac(kRegion, "s3");
    const kSigning = await hmac(kService, "aws4_request");
    const signature = toHex(await hmac(kSigning, stringToSign));

    const outHeaders: Record<string, string> = {
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
      Authorization:
        `AWS4-HMAC-SHA256 Credential=${this.opts.accessKeyId}/${scope}, ` +
        `SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
    if (contentType) outHeaders["content-type"] = contentType;

    const url = `${this.protocol}//${this.host}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ""}`;
    return fetch(url, { method, headers: outHeaders, body: body as unknown as BodyInit });
  }

  async put(key: string, body: string | ArrayBuffer | Uint8Array, contentType: string): Promise<void> {
    const res = await this.request("PUT", this.fullKey(key), bodyToBytes(body), {}, contentType);
    if (!res.ok) {
      throw new RemoteError(`S3 PUT ${key} 失败: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`, res.status);
    }
  }

  async list(prefix: string): Promise<RemoteObject[]> {
    const fullPrefix = this.fullKey(prefix);
    const out: RemoteObject[] = [];
    let token: string | undefined;
    for (let page = 0; page < 10; page++) {
      const query: Record<string, string> = { "list-type": "2", prefix: fullPrefix, "max-keys": "1000" };
      if (token) query["continuation-token"] = token;
      const res = await this.request("GET", "", undefined, query);
      if (!res.ok) {
        throw new RemoteError(`S3 LIST 失败: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`, res.status);
      }
      const xml = await res.text();
      const contents = xml.match(/<Contents>[\s\S]*?<\/Contents>/g) ?? [];
      for (const block of contents) {
        const keyMatch = block.match(/<Key>([\s\S]*?)<\/Key>/);
        if (!keyMatch) continue;
        const sizeMatch = block.match(/<Size>(\d+)<\/Size>/);
        const fullKey = unescapeXml(keyMatch[1]);
        const logical = this.opts.prefix ? fullKey.replace(new RegExp(`^${escapeRegExp(this.opts.prefix.replace(/\/+$/, ""))}/`), "") : fullKey;
        out.push({ key: logical, size: sizeMatch ? Number(sizeMatch[1]) : 0 });
      }
      const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
      if (!truncated) break;
      const nextToken = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/);
      if (!nextToken) break;
      token = unescapeXml(nextToken[1]);
    }
    return out;
  }

  async delete(key: string): Promise<void> {
    const res = await this.request("DELETE", this.fullKey(key));
    if (!res.ok && res.status !== 404) {
      throw new RemoteError(`S3 DELETE ${key} 失败: HTTP ${res.status}`, res.status);
    }
  }
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** R2 key → 备份目录下的扁平文件名（"a/b.png" → "a__b.png"） */
const flattenKey = (key: string): string => key.replace(/\//g, "__");

export const createRemoteStore = (target: BackupTarget): RemoteStore => {
  if (target.provider === "webdav" && target.webdav) {
    return new WebDavStore(target.webdav.baseUrl, target.webdav.username, target.webdav.password);
  }
  if (target.provider === "s3" && target.s3) {
    return new S3Store(target.s3);
  }
  throw new RemoteError("备份位置缺少必要配置");
};

// ---------------------------- 备份主流程 ----------------------------

/** 单个备份位置的执行结果 */
export interface BackupTargetResult {
  targetId: string;
  targetName: string;
  provider: string;
  /** 存储标识（webdav:host / s3:host/bucket） */
  target: string;
  ok: boolean;
  file: string | null;
  bytes: number;
  tables: number;
  rows: number;
  assetsUploaded: number;
  assetsSkipped: number;
  assetsFailed: number;
  pruned: string[];
  durationMs: number;
  message: string;
}

/** 一次备份（可能包含多个位置）的汇总结果 */
export interface BackupRunResult {
  ok: boolean;
  trigger: "cron" | "manual";
  dryRun: boolean;
  successCount: number;
  failedCount: number;
  skippedCount: number;
  durationMs: number;
  message: string;
  results: BackupTargetResult[];
}

const ensureLogTable = async (env: Env): Promise<void> => {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS ${BACKUP_LOG_TABLE} (
       id           INTEGER PRIMARY KEY AUTOINCREMENT,
       created_ts   BIGINT NOT NULL DEFAULT (strftime('%s','now')),
       trigger      TEXT NOT NULL,
       ok           INTEGER NOT NULL,
       provider     TEXT,
       target       TEXT,
       file         TEXT,
       bytes        BIGINT,
       rows_dumped  BIGINT,
       assets_uploaded INTEGER,
       duration_ms  INTEGER,
       message      TEXT
     )`,
  ).run();
};

const writeLog = async (env: Env, trigger: string, r: BackupTargetResult): Promise<void> => {
  try {
    await ensureLogTable(env);
    await env.DB.prepare(
      `INSERT INTO ${BACKUP_LOG_TABLE}
         (trigger, ok, provider, target, file, bytes, rows_dumped, assets_uploaded, duration_ms, message)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        trigger,
        r.ok ? 1 : 0,
        r.provider,
        r.targetName ? `${r.targetName}${r.target ? ` · ${r.target}` : ""}` : r.target,
        r.file ?? "",
        r.bytes,
        r.rows,
        r.assetsUploaded,
        r.durationMs,
        r.message.slice(0, 500),
      )
      .run();
  } catch (e) {
    console.error("[backup] 写入备份日志失败", (e as Error)?.message);
  }
};

export interface BackupRunOptions {
  /** 只生成转储、不上传，用于连通性/体积自检 */
  dryRun?: boolean;
  /** 设置页手动点击时忽略 enabled 开关（仍会校验各位置配置） */
  force?: boolean;
}

const emptyTargetResult = (target: BackupTarget, started: number): BackupTargetResult => ({
  targetId: target.id,
  targetName: target.name,
  provider: target.provider,
  target: "",
  ok: false,
  file: null,
  bytes: 0,
  tables: 0,
  rows: 0,
  assetsUploaded: 0,
  assetsSkipped: 0,
  assetsFailed: 0,
  pruned: [],
  durationMs: Date.now() - started,
  message: "",
});

/**
 * 执行一次备份：D1 只转储一次，然后写入所有「启用且配置完整」的备份位置。
 * 各位置依次执行，单个位置失败不影响其他位置。
 */
export const runBackup = async (
  env: Env,
  trigger: "cron" | "manual",
  options: BackupRunOptions = {},
): Promise<BackupRunResult> => {
  const started = Date.now();
  const cfg = await resolveBackupConfig(env);
  const dryRun = Boolean(options.dryRun);

  const summary: BackupRunResult = {
    ok: false,
    trigger,
    dryRun,
    successCount: 0,
    failedCount: 0,
    skippedCount: 0,
    durationMs: 0,
    message: "",
    results: [],
  };

  if (!cfg.enabled && !options.force) {
    summary.message = "定时备份未启用（可在「设置 → 备份数据」中开启，或直接手动备份）";
    summary.durationMs = Date.now() - started;
    return summary;
  }

  const active = cfg.targets.filter((t) => t.enabled);
  summary.skippedCount = cfg.targets.length - active.length;

  if (active.length === 0) {
    summary.message = cfg.targets.length === 0 ? "还没有添加备份位置，请先在设置页添加" : "所有备份位置都已停用";
    summary.durationMs = Date.now() - started;
    return summary;
  }

  const ready = active.filter((t) => t.problems.length === 0);
  const notReady = active.filter((t) => t.problems.length > 0);

  // 配置不完整的位置直接记失败，避免整次备份被静默跳过
  for (const target of notReady) {
    const r = emptyTargetResult(target, started);
    r.message = `配置不完整：${target.problems.join("；")}`;
    r.durationMs = Date.now() - started;
    summary.results.push(r);
    summary.failedCount++;
    await writeLog(env, trigger, r);
  }

  if (ready.length === 0) {
    summary.message = "没有可用的备份位置，请检查配置";
    summary.durationMs = Date.now() - started;
    return summary;
  }

  let dump: DumpResult;
  try {
    dump = await dumpDatabase(env);
  } catch (e) {
    for (const target of ready) {
      const r = emptyTargetResult(target, started);
      r.message = `数据库转储失败：${(e as Error).message}`;
      summary.results.push(r);
      summary.failedCount++;
      await writeLog(env, trigger, r);
    }
    summary.message = "数据库转储失败，未写入任何备份位置";
    summary.durationMs = Date.now() - started;
    return summary;
  }

  const stamp = stampLocal(cfg.tzOffsetMinutes);
  // 清单始终生成（体积很小），附件本体仅在开启「同时备份附件」时上传
  const assetList = env.R2 ? await listAllR2(env) : [];
  const uploadAssets = Boolean(cfg.includeAssets && env.R2 && cfg.maxAssets > 0);
  const manifest = {
    generatedAt: new Date().toISOString(),
    bucket: "R2",
    count: assetList.length,
    totalBytes: assetList.reduce((sum, o) => sum + o.size, 0),
    objects: assetList,
  };

  for (const target of ready) {
    const targetStart = Date.now();
    const r = emptyTargetResult(target, targetStart);
    r.tables = dump.tables;
    r.rows = dump.rows;
    r.bytes = dump.bytes;

    let store: RemoteStore;
    try {
      store = createRemoteStore(target);
    } catch (e) {
      r.message = (e as Error).message;
      r.durationMs = Date.now() - targetStart;
      summary.results.push(r);
      summary.failedCount++;
      await writeLog(env, trigger, r);
      continue;
    }
    r.target = store.label;

    try {
      // 目录前缀："memos/backup" → "memos/backup/"；空目录即存储根
      const dir = dirPrefix(target.directory);
      const fileName = `${dir}${target.prefix}-${stamp}.sql`;
      r.file = fileName;

      if (dryRun) {
        r.ok = true;
        r.message = `dry-run：已生成 ${dump.bytes} 字节转储（${dump.tables} 表 / ${dump.rows} 行），目标路径 ${fileName}，未上传`;
      } else {
        await store.put(fileName, dump.sql, "application/sql; charset=utf-8");

        // 附件清单（始终上传，体积很小，用于知道 R2 里有哪些文件）
        if (env.R2) {
          await store.put(
            `${dir}${target.prefix}-${stamp}.assets.json`,
            JSON.stringify(manifest, null, 2),
            "application/json; charset=utf-8",
          );
        }

        // 可选：把 R2 附件本体也推到远端（同名同大小则跳过，避免重复传输）
        if (uploadAssets) {
          const assetDir = `${dir}${target.prefix}-assets/`;
          const assetRemoteKey = (key: string) => `${assetDir}${flattenKey(key)}`;
          const existing = new Map<string, number>();
          try {
            for (const obj of await store.list(assetDir)) existing.set(obj.key, obj.size);
          } catch (e) {
            console.warn("[backup] 列举远端附件失败，将全量上传:", (e as Error).message);
          }
          let attempted = 0;
          for (const obj of assetList) {
            if (attempted >= cfg.maxAssets) break;
            const remoteKey = assetRemoteKey(obj.key);
            if (existing.get(remoteKey) === obj.size) {
              r.assetsSkipped++;
              continue;
            }
            attempted++;
            try {
              const r2obj = await env.R2!.get(obj.key);
              if (!r2obj) {
                r.assetsFailed++;
                continue;
              }
              const buf = await r2obj.arrayBuffer();
              await store.put(remoteKey, buf, r2obj.httpMetadata?.contentType || "application/octet-stream");
              r.assetsUploaded++;
            } catch (e) {
              r.assetsFailed++;
              console.warn(`[backup] 上传附件 ${obj.key} 失败:`, (e as Error).message);
            }
          }
        }

        // 轮转：仅保留最近 N 份 .sql（只清理本目录下同前缀的文件）
        try {
          const files = await store.list(`${dir}${target.prefix}`);
          const sqlFiles = files
            .filter((f) => /\.sql$/i.test(f.key))
            .map((f) => f.key)
            .sort()
            .reverse();
          for (const old of sqlFiles.slice(cfg.keep)) {
            await store.delete(old);
            r.pruned.push(old);
          }
        } catch (e) {
          console.warn("[backup] 清理旧备份失败:", (e as Error).message);
        }

        r.ok = true;
        r.message =
          `备份成功：${fileName}（${dump.tables} 表 / ${dump.rows} 行 / ${dump.bytes} 字节）` +
          (cfg.includeAssets ? `，附件 +${r.assetsUploaded}（跳过 ${r.assetsSkipped}，失败 ${r.assetsFailed}）` : "") +
          (r.pruned.length ? `，清理旧备份 ${r.pruned.length} 份` : "");
      }
    } catch (e) {
      r.ok = false;
      r.message = `备份失败：${(e as Error).message}`;
      console.error(`[backup] ${target.name} 失败`, e);
    }

    r.durationMs = Date.now() - targetStart;
    summary.results.push(r);
    if (r.ok) summary.successCount++;
    else summary.failedCount++;
    await writeLog(env, trigger, r);
  }

  summary.ok = summary.successCount > 0 && summary.failedCount === 0;
  summary.durationMs = Date.now() - started;
  const parts: string[] = [];
  if (summary.successCount > 0) parts.push(`${summary.successCount} 个位置成功`);
  if (summary.failedCount > 0) parts.push(`${summary.failedCount} 个位置失败`);
  if (summary.skippedCount > 0) parts.push(`${summary.skippedCount} 个位置已停用`);
  summary.message = `${dryRun ? "试运行完成" : "备份完成"}：${parts.join("，") || "无操作"}`;
  return summary;
};

const listAllR2 = async (env: Env): Promise<{ key: string; size: number; contentType: string }[]> => {
  const out: { key: string; size: number; contentType: string }[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await env.R2!.list({ cursor, limit: 1000 });
    for (const obj of page.objects) {
      out.push({ key: obj.key, size: obj.size, contentType: obj.httpMetadata?.contentType || "application/octet-stream" });
    }
    if (page.truncated) cursor = page.cursor;
    else break;
    if (out.length >= 5000) break; // 安全上限，避免超大桶拖垮一次调用
  }
  return out;
};

export interface BackupLogRow {
  id: number;
  created_ts: number;
  trigger: string;
  ok: number;
  provider: string | null;
  target: string | null;
  file: string | null;
  bytes: number | null;
  rows_dumped: number | null;
  assets_uploaded: number | null;
  duration_ms: number | null;
  message: string | null;
}

export const readBackupLog = async (env: Env, limit = 20): Promise<BackupLogRow[]> => {
  try {
    await ensureLogTable(env);
    const res = await env.DB.prepare(
      `SELECT id, created_ts, trigger, ok, provider, target, file, bytes, rows_dumped, assets_uploaded, duration_ms, message
       FROM ${BACKUP_LOG_TABLE} ORDER BY id DESC LIMIT ?`,
    )
      .bind(Math.min(Math.max(limit, 1), 100))
      .all<BackupLogRow>();
    return res.results ?? [];
  } catch (e) {
    console.error("[backup] 读取备份日志失败", (e as Error)?.message);
    return [];
  }
};
