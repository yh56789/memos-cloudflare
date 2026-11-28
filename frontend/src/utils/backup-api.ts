import { API_BASE_URL, getRequestToken } from "@/connect";

// ============================================================================
// 备份设置接口（后端 /api/backup/*，仅管理员可访问）
// 支持同时配置多个备份位置（WebDAV / S3）
// ============================================================================

export type BackupProvider = "webdav" | "s3";

export interface WebdavTargetView {
  url: string;
  username: string;
  passwordSet: boolean;
}

export interface S3TargetView {
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  pathStyle: boolean;
  accessKeyIdSet: boolean;
  accessKeyIdHint: string;
  secretAccessKeySet: boolean;
}

export interface BackupTargetView {
  id: string;
  name: string;
  provider: BackupProvider;
  enabled: boolean;
  prefix: string;
  /** 备份目录（相对存储根，空串 = 根目录） */
  directory: string;
  problems: string[];
  webdav: WebdavTargetView | null;
  s3: S3TargetView | null;
}

export interface BackupConfigView {
  enabled: boolean;
  prefix: string;
  keep: number;
  includeAssets: boolean;
  maxAssets: number;
  timezoneOffsetMinutes: number;
  scheduleHour: number;
  source: "db" | "env";
  maxTargets: number;
  targets: BackupTargetView[];
  r2Bound: boolean;
  problems: string[];
  updatedTs: number | null;
  updatedBy: string | null;
}

export interface BackupTargetPatch {
  /** 已有位置回传原 id；新增位置留空 */
  id?: string;
  name: string;
  provider: BackupProvider;
  enabled: boolean;
  /** 留空继承全局前缀 */
  prefix?: string;
  /** 备份目录；留空 = 存储根目录 */
  directory?: string;
  webdav?: {
    url: string;
    username: string;
    /** 留空表示不修改 */
    password: string;
  };
  s3?: {
    endpoint: string;
    region: string;
    bucket: string;
    /** 已废弃：目录统一用 directory，后端会自动迁移旧值 */
    prefix?: string;
    pathStyle: boolean;
    /** 留空表示不修改 */
    accessKeyId: string;
    /** 留空表示不修改 */
    secretAccessKey: string;
  };
}

export interface BackupConfigPatch {
  enabled?: boolean;
  prefix?: string;
  keep?: number;
  includeAssets?: boolean;
  maxAssets?: number;
  timezoneOffsetMinutes?: number;
  scheduleHour?: number;
  /** 传了就表示完整替换备份位置列表 */
  targets?: BackupTargetPatch[];
}

export type BackupLogEntry = {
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
};

export interface BackupTargetResult {
  targetId: string;
  targetName: string;
  provider: string;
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

export interface BackupRunResult {
  ok: boolean;
  trigger: string;
  dryRun: boolean;
  successCount: number;
  failedCount: number;
  skippedCount: number;
  durationMs: number;
  message: string;
  results: BackupTargetResult[];
}

const request = async <T>(path: string, init?: RequestInit): Promise<T> => {
  const token = await getRequestToken();
  const response = await fetch(`${API_BASE_URL}${path}`, {
    ...init,
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init?.headers ?? {}),
    },
  });

  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const message =
      payload && typeof payload === "object" && "message" in payload
        ? String((payload as { message?: unknown }).message ?? "")
        : "";
    throw new Error(message || `HTTP ${response.status}`);
  }
  return payload as T;
};

export const fetchBackupConfig = () => request<BackupConfigView>("/api/backup/config");

export const saveBackupConfig = (patch: BackupConfigPatch) =>
  request<BackupConfigView>("/api/backup/config", { method: "PUT", body: JSON.stringify(patch) });

export const fetchBackupLogs = (limit = 10) =>
  request<{ count: number; logs: BackupLogEntry[] }>(`/api/backup/status?limit=${limit}`);

export const runBackupNow = (dryRun = false) =>
  request<BackupRunResult>(`/api/backup/run${dryRun ? "?dry=1" : ""}`, { method: "POST" });
