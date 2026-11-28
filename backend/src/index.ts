import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { prettyJSON } from 'hono/pretty-json';

import { authRoutes } from './routes/auth';
import { userRoutes } from './routes/user';
import { memoRoutes } from './routes/memo';
import { tagRoutes } from './routes/tag';
import { resourceRoutes } from './routes/resource';
import { workspaceRoutes } from './routes/workspace';
import { webhookRoutes } from './routes/webhook';
import { authMiddleware } from './middleware/auth';
import { mountConnectRoutes } from './v2/router';
import { mountFileServer } from './v2/fileserver';
import { authenticate } from './v2/auth';
import { handleSse } from './v2/sse';
import { normalizeDirectory, resolveBackupConfig, runBackup, readBackupLog, type BackupConfig } from './v2/backup';
import {
  MAX_BACKUP_TARGETS,
  loadStoredConfig,
  maskTail,
  newTargetId,
  saveStoredConfig,
  sealSecret,
  type StoredBackupConfig,
  type StoredBackupTarget,
} from './v2/backup-config';
import './v2/services';

// 导入环境类型
import { Env } from './types';

// 创建 Hono 应用实例
const app = new Hono<{ Bindings: Env }>();

// 全局中间件
app.use('*', cors({
  origin: (origin, c) => {
    // 开发环境允许的域名
    const allowedOrigins = [
      'http://localhost:3001',
      'http://localhost:3000',
      'https://your-frontend-name.pages.dev'
    ];
    
    // 从环境变量获取允许的域名
    const envOrigins = c.env.ALLOWED_ORIGINS ? c.env.ALLOWED_ORIGINS.split(',') : [];
    const allAllowed = [...allowedOrigins, ...envOrigins];
    
    // 如果origin在允许列表中，或者是localhost，则允许
    if (!origin || allAllowed.includes(origin) || origin.includes('localhost')) {
      return origin;
    }
    
    // 如果是以 *.pages.dev 结尾的域名，也允许（Cloudflare Pages）
    if (origin && origin.includes('.pages.dev')) {
      return origin;
    }
    
    // 默认允许第一个环境变量域名，或者直接返回origin（更宽松的策略）
    return origin || envOrigins[0] || allowedOrigins[0];
  },
  allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  // Connect-Protocol-Version / Connect-Timeout-Ms 为 @connectrpc/connect-web 必发头，
  // X-Retry 为前端 401 重试标记——缺一个都会导致浏览器 CORS 预检失败
  allowHeaders: ['Content-Type', 'Authorization', 'X-Request-Id', 'Connect-Protocol-Version', 'Connect-Timeout-Ms', 'X-Retry'],
  exposeHeaders: ['X-Request-Id'],
  credentials: true,
  maxAge: 86400
}));

app.use('*', logger());
app.use('/api/*', prettyJSON());

// 健康检查端点
app.get('/health', (c) => {
  return c.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    service: 'memos-cloudflare',
    version: '0.2.0'
  });
});

// ===== v2: Connect JSON API（对齐上游 Memos v0.29，前端 v0.29.1 使用） =====
mountConnectRoutes(app);
mountFileServer(app);

// ===== v1 legacy REST 路由（对应旧版 v0.24 前端，过渡期保留） =====
// 先注册公开的路由
app.route('/api/auth', authRoutes);

// workspace 路由 - /profile 和 /setting GET 端点是公开的
app.route('/api/workspace', workspaceRoutes);

// 需要认证的路由
app.use('/api/user/*', authMiddleware);
app.use('/api/tag/*', authMiddleware);
app.use('/api/resource/*', authMiddleware);
app.use('/api/webhook/*', authMiddleware);

// memo 路由需要部分认证
app.use('/api/memo', authMiddleware);
app.post('/api/memo/*', authMiddleware);
app.patch('/api/memo/*', authMiddleware);
app.delete('/api/memo/*', authMiddleware);

app.route('/api/user', userRoutes);
app.route('/api/memo', memoRoutes);
app.route('/api/tag', tagRoutes);
app.route('/api/resource', resourceRoutes);
app.route('/api/webhook', webhookRoutes);

// 文件下载路由 (不在 /api 下)
app.get('/o/r/:uid/:filename', async (c) => {
  try {
    const { uid, filename } = c.req.param();
    
    // 查询资源信息
    const resource = await c.env.DB.prepare(
      'SELECT * FROM resource WHERE uid = ?'
    ).bind(uid).first();

    if (!resource) {
      return c.json({ message: 'Resource not found' }, 404);
    }

    // 检查 R2 绑定是否存在
    if (!c.env.R2) {
      return c.json({ message: 'R2 bucket not configured' }, 500);
    }

    // 从 R2 获取文件
    const r2Key = `${uid}/${filename}`;
    const object = await c.env.R2.get(r2Key);

    if (!object) {
      return c.json({ message: 'File not found in storage' }, 404);
    }

    // 返回文件内容
    return new Response(object.body, {
      headers: {
        'Content-Type': object.httpMetadata?.contentType || 'application/octet-stream',
        'Content-Length': object.size.toString(),
        'Cache-Control': 'public, max-age=31536000',
      },
    });
  } catch (error: any) {
    console.error('File download error:', error);
    return c.json({ message: 'Internal server error' }, 500);
  }
});

// ===== SSE：长连接心跳，避免前端未实现接口时指数退避重连打满请求数 =====
app.get('/api/sse', async (c) => handleSse(c.req.raw, c.env));
app.get('/api/v1/sse', async (c) => handleSse(c.req.raw, c.env));

// ===== 定时备份：配置读写 / 手动触发 / 状态 =====
// 鉴权：管理员登录态（access token / PAT）或 X-Backup-Token（便于脚本、外部调度）
type BackupAuth = { ok: true; by: string } | { ok: false; status: 401 | 403; message: string };

const requireBackupAuth = async (c: any): Promise<BackupAuth> => {
  const env = c.env as Env;
  const headerToken = c.req.header('X-Backup-Token');
  if (env.BACKUP_TOKEN && headerToken && headerToken === env.BACKUP_TOKEN) {
    return { ok: true, by: 'backup-token' };
  }
  const auth = await authenticate(c.req.raw, env);
  if (!auth) {
    return { ok: false, status: 401, message: '需要管理员登录，或提供正确的 X-Backup-Token' };
  }
  const row = await env.DB.prepare("SELECT role FROM user WHERE id = ? AND row_status = 'NORMAL'")
    .bind(auth.userId)
    .first<{ role: string }>();
  if (!row || row.role !== 'ADMIN') {
    return { ok: false, status: 403, message: '仅管理员可执行备份操作' };
  }
  return { ok: true, by: `user:${auth.username}` };
};

/** 脱敏后的配置视图（密码/密钥只回传「是否已设置」） */
const toPublicBackupConfig = (cfg: BackupConfig, env: Env) => ({
  enabled: cfg.enabled,
  prefix: cfg.prefix,
  keep: cfg.keep,
  includeAssets: cfg.includeAssets,
  maxAssets: cfg.maxAssets,
  timezoneOffsetMinutes: cfg.tzOffsetMinutes,
  scheduleHour: cfg.scheduleHour,
  source: cfg.source,
  maxTargets: MAX_BACKUP_TARGETS,
  targets: cfg.targets.map((target) => ({
    id: target.id,
    name: target.name,
    provider: target.provider,
    enabled: target.enabled,
    prefix: target.prefix,
    directory: target.directory,
    problems: target.problems,
    webdav: target.webdav
      ? { url: target.webdav.baseUrl, username: target.webdav.username, passwordSet: Boolean(target.webdav.password) }
      : null,
    s3: target.s3
      ? {
          endpoint: target.s3.endpoint,
          region: target.s3.region,
          bucket: target.s3.bucket,
          prefix: target.s3.prefix,
          pathStyle: target.s3.pathStyle,
          accessKeyIdSet: Boolean(target.s3.accessKeyId),
          accessKeyIdHint: maskTail(target.s3.accessKeyId),
          secretAccessKeySet: Boolean(target.s3.secretAccessKey),
        }
      : null,
  })),
  r2Bound: Boolean(env.R2),
  problems: cfg.problems,
  updatedTs: cfg.updatedTs ?? null,
  updatedBy: cfg.updatedBy ?? null,
});

// 查看生效配置（脱敏）
app.get('/api/backup/config', async (c) => {
  const guard = await requireBackupAuth(c);
  if (!guard.ok) return c.json({ message: guard.message }, guard.status);
  const cfg = await resolveBackupConfig(c.env);
  return c.json(toPublicBackupConfig(cfg, c.env));
});

// 保存配置（设置页「备份数据」用）：所有字段可选，凭据留空表示保持原值
app.put('/api/backup/config', async (c) => {
  const guard = await requireBackupAuth(c);
  if (!guard.ok) return c.json({ message: guard.message }, guard.status);

  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ message: '请求体必须是 JSON 对象' }, 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ message: '请求体必须是 JSON 对象' }, 400);
  }

  const errors: string[] = [];
  const stored = await loadStoredConfig(c.env);
  const next: StoredBackupConfig = { ...stored };
  const nextAny = next as unknown as Record<string, unknown>;

  const takeBool = (key: keyof StoredBackupConfig) => {
    const value = body[key as string];
    if (typeof value === 'boolean') nextAny[key as string] = value;
  };
  const takeInt = (key: keyof StoredBackupConfig, min: number, max: number, label: string) => {
    const raw = body[key as string];
    if (raw === undefined || raw === null || raw === '') return;
    const parsed = typeof raw === 'number' ? raw : Number.parseInt(String(raw), 10);
    if (!Number.isFinite(parsed)) {
      errors.push(`${label}必须是数字`);
      return;
    }
    const clamped = Math.min(max, Math.max(min, Math.trunc(parsed)));
    if (clamped !== Math.trunc(parsed)) errors.push(`${label}需在 ${min}-${max} 之间`);
    nextAny[key as string] = clamped;
  };
  takeBool('enabled');
  takeBool('includeAssets');
  takeInt('keep', 1, 365, '保留份数');
  takeInt('maxAssets', 0, 5000, '附件上限');
  takeInt('tzOffsetMinutes', -720, 840, '时区偏移');
  takeInt('scheduleHour', 0, 23, '执行时间（小时）');

  if (body.prefix !== undefined) {
    const prefix = String(body.prefix).trim().replace(/^\/+|\/+$/g, '');
    next.prefix = prefix || 'memos-backup';
  }

  // ---------- 备份位置：传 targets 即视为完整替换列表 ----------
  if (body.targets !== undefined) {
    if (!Array.isArray(body.targets)) {
      errors.push('targets 必须是数组');
    } else if (body.targets.length > MAX_BACKUP_TARGETS) {
      errors.push(`最多支持 ${MAX_BACKUP_TARGETS} 个备份位置`);
    } else {
      // 已有位置按 id 索引，用于「密码留空则保持原值」
      const prevById = new Map<string, StoredBackupTarget>();
      for (const item of stored.targets ?? []) {
        if (item?.id) prevById.set(item.id, item);
      }
      // 旧版单目标结构也能平滑带过来
      if (!Array.isArray(stored.targets) && (stored.provider ?? 'none') !== 'none') {
        prevById.set('default', {
          id: 'default',
          name: stored.provider === 's3' ? 'S3' : 'WebDAV',
          provider: stored.provider as 'webdav' | 's3',
          webdavUrl: stored.webdavUrl,
          webdavUsername: stored.webdavUsername,
          webdavPassword: stored.webdavPassword,
          s3Endpoint: stored.s3Endpoint,
          s3Region: stored.s3Region,
          s3Bucket: stored.s3Bucket,
          s3Prefix: stored.s3Prefix,
          s3PathStyle: stored.s3PathStyle,
          s3AccessKeyId: stored.s3AccessKeyId,
          s3SecretAccessKey: stored.s3SecretAccessKey,
        });
      }

      const usedIds = new Set<string>();
      const out: StoredBackupTarget[] = [];

      for (let i = 0; i < body.targets.length; i++) {
        const raw = body.targets[i];
        const label = `第 ${i + 1} 个备份位置`;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          errors.push(`${label}格式不正确`);
          continue;
        }
        const item = raw as Record<string, unknown>;

        const provider = String(item.provider ?? '')
          .trim()
          .toLowerCase();
        if (provider !== 'webdav' && provider !== 's3') {
          errors.push(`${label}的存储类型必须是 webdav 或 s3`);
          continue;
        }

        // id：能对应到已有位置就复用（凭据可保留），否则视为新增
        let id = typeof item.id === 'string' ? item.id.trim() : '';
        if (!id || usedIds.has(id) || !prevById.has(id)) id = newTargetId();
        usedIds.add(id);
        const prev = prevById.get(id);

        const target: StoredBackupTarget = {
          id,
          provider,
          enabled: typeof item.enabled === 'boolean' ? item.enabled : true,
        };

        const name = typeof item.name === 'string' ? item.name.trim() : '';
        if (!name) errors.push(`${label}缺少名称`);
        target.name = (name || `存储位置 ${i + 1}`).slice(0, 60);

        if (typeof item.prefix === 'string') {
          const prefix = item.prefix.trim().replace(/^\/+|\/+$/g, '');
          if (prefix) target.prefix = prefix;
        } else if (prev?.prefix) {
          target.prefix = prev.prefix;
        }

        // 备份目录：留空 = 存储根目录；旧字段 s3Prefix 兼容读取
        const dirInput =
          typeof item.directory === 'string'
            ? item.directory
            : typeof item.s3Prefix === 'string'
              ? item.s3Prefix
              : (prev?.directory ?? prev?.s3Prefix ?? '');
        const dirResult = normalizeDirectory(dirInput);
        if (dirResult.error) errors.push(`${label}的备份目录${dirResult.error}`);
        target.directory = dirResult.value;

        const clearSecrets = item.clearSecrets === true;

        if (provider === 'webdav') {
          const url =
            typeof item.webdavUrl === 'string' ? item.webdavUrl.trim().replace(/\/+$/, '') : (prev?.webdavUrl ?? '');
          const username =
            typeof item.webdavUsername === 'string' ? item.webdavUsername.trim() : (prev?.webdavUsername ?? '');
          if (!url) errors.push(`${label}缺少 WebDAV 地址`);
          else if (!/^https?:\/\//i.test(url)) errors.push(`${label}的 WebDAV 地址必须以 http:// 或 https:// 开头`);
          if (!username) errors.push(`${label}缺少 WebDAV 用户名`);
          target.webdavUrl = url;
          target.webdavUsername = username;

          const password = typeof item.webdavPassword === 'string' ? item.webdavPassword : '';
          if (password) target.webdavPassword = await sealSecret(c.env, password);
          else if (!clearSecrets && prev?.webdavPassword) target.webdavPassword = prev.webdavPassword;
          if (!target.webdavPassword) errors.push(`${label}缺少 WebDAV 密码`);
        } else {
          const endpoint =
            typeof item.s3Endpoint === 'string' ? item.s3Endpoint.trim().replace(/\/+$/, '') : (prev?.s3Endpoint ?? '');
          const bucket = typeof item.s3Bucket === 'string' ? item.s3Bucket.trim() : (prev?.s3Bucket ?? '');
          if (!endpoint) errors.push(`${label}缺少 S3 Endpoint`);
          else if (!/^https?:\/\//i.test(endpoint)) errors.push(`${label}的 S3 Endpoint 必须以 http:// 或 https:// 开头`);
          if (!bucket) errors.push(`${label}缺少 S3 Bucket`);
          target.s3Endpoint = endpoint;
          target.s3Bucket = bucket;
          target.s3Region =
            typeof item.s3Region === 'string' ? item.s3Region.trim() || 'auto' : (prev?.s3Region ?? 'auto');
          // 目录统一存在 target.directory，旧字段 s3Prefix 不再写回
          target.s3PathStyle =
            typeof item.s3PathStyle === 'boolean' ? item.s3PathStyle : (prev?.s3PathStyle ?? true);

          const accessKeyId = typeof item.s3AccessKeyId === 'string' ? item.s3AccessKeyId.trim() : '';
          if (accessKeyId) target.s3AccessKeyId = await sealSecret(c.env, accessKeyId);
          else if (!clearSecrets && prev?.s3AccessKeyId) target.s3AccessKeyId = prev.s3AccessKeyId;
          if (!target.s3AccessKeyId) errors.push(`${label}缺少 S3 Access Key ID`);

          const secretAccessKey = typeof item.s3SecretAccessKey === 'string' ? item.s3SecretAccessKey.trim() : '';
          if (secretAccessKey) target.s3SecretAccessKey = await sealSecret(c.env, secretAccessKey);
          else if (!clearSecrets && prev?.s3SecretAccessKey) target.s3SecretAccessKey = prev.s3SecretAccessKey;
          if (!target.s3SecretAccessKey) errors.push(`${label}缺少 S3 Secret Access Key`);
        }

        out.push(target);
      }

      // 同一批里不允许重名，否则日志里分不清是哪个位置
      const names = new Set<string>();
      for (const target of out) {
        const key = (target.name ?? '').toLowerCase();
        if (names.has(key)) errors.push(`备份位置名称重复：${target.name}`);
        names.add(key);
      }

      next.targets = out;
      next.version = 2;
      // 迁移到多位置后清掉旧版单目标字段，避免两套数据并存
      delete next.provider;
      delete next.webdavUrl;
      delete next.webdavUsername;
      delete next.webdavPassword;
      delete next.s3Endpoint;
      delete next.s3Region;
      delete next.s3Bucket;
      delete next.s3Prefix;
      delete next.s3PathStyle;
      delete next.s3AccessKeyId;
      delete next.s3SecretAccessKey;
    }
  }

  if (errors.length > 0) {
    return c.json({ message: errors.join('；'), errors }, 400);
  }

  await saveStoredConfig(c.env, next, guard.by);
  const cfg = await resolveBackupConfig(c.env);
  return c.json(toPublicBackupConfig(cfg, c.env));
});

// 最近的备份记录
app.get('/api/backup/status', async (c) => {
  const guard = await requireBackupAuth(c);
  if (!guard.ok) return c.json({ message: guard.message }, guard.status);
  const limit = Number.parseInt(c.req.query('limit') || '20', 10);
  const logs = await readBackupLog(c.env, Number.isFinite(limit) ? limit : 20);
  return c.json({ count: logs.length, logs });
});

// 手动执行一次备份（?dry=1 只生成转储不上传；手动不受「启用」开关限制）
app.post('/api/backup/run', async (c) => {
  const guard = await requireBackupAuth(c);
  if (!guard.ok) return c.json({ message: guard.message }, guard.status);
  const dryRun = ['1', 'true', 'yes'].includes((c.req.query('dry') || '').toLowerCase());
  const result = await runBackup(c.env, 'manual', { dryRun, force: true });
  // 全部位置都失败才算 500，便于前端区分「部分成功」
  const status = result.failedCount > 0 && result.successCount === 0 ? 500 : 200;
  return c.json({ ...result, by: guard.by }, status);
});

// 404 处理：单 Worker 同源部署时回退到静态前端（SPA 路由如 /explore 返回 index.html）
app.notFound(async (c) => {
  if (c.env.ASSETS && c.req.method === 'GET') {
    const res = await c.env.ASSETS.fetch(c.req.raw);
    if (res.status !== 404) return res;
    return c.env.ASSETS.fetch(new URL('/', c.req.url).toString());
  }
  return c.json({ message: 'Not Found' }, 404);
});

// 错误处理
app.onError((err, c) => {
  console.error('Unhandled error:', err);
  return c.json({ 
    message: 'Internal Server Error',
    ...(c.env.LOG_LEVEL === 'debug' && { error: err.message })
  }, 500);
});



export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => app.fetch(request, env, ctx),
  // Cron Trigger 入口（见 wrangler.toml [triggers]：每小时一次）
  scheduled: (event: ScheduledController, env: Env, ctx: ExecutionContext) => {
    ctx.waitUntil(
      (async () => {
        try {
          const cfg = await resolveBackupConfig(env);
          if (!cfg.enabled) {
            console.log('[backup] cron 跳过：定时备份未启用');
            return;
          }
          // cron 为 "0 * * * *" 时每小时触发，只有落在配置的小时才真正备份
          const localHour = new Date(Date.now() + cfg.tzOffsetMinutes * 60_000).getUTCHours();
          const isHourlyCron = /^0\s+\*\s+\*\s+\*\s+\*$/.test((event.cron || '').trim());
          if (isHourlyCron && localHour !== cfg.scheduleHour) {
            console.log(`[backup] cron 跳过：当前 ${localHour} 点，计划 ${cfg.scheduleHour} 点`);
            return;
          }
          const result = await runBackup(env, 'cron');
          console.log('[backup] cron 完成:', JSON.stringify(result));
        } catch (e) {
          console.error('[backup] cron 异常:', (e as Error)?.message || e);
        }
      })(),
    );
  },
} satisfies ExportedHandler<Env>;