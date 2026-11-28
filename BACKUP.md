# 定时备份（WebDAV / S3）

memos-cloudflare 内置定时备份：**D1 全量 SQL 转储** + **R2 附件清单**（可选上传附件本体），
支持上传到 **WebDAV** 或任意 **S3 兼容存储**（Cloudflare R2、AWS S3、MinIO、Backblaze B2、阿里云 OSS 的 S3 网关等）。

- **支持多个备份位置**：可同时添加多个 WebDAV / S3 目标（最多 10 个），每次备份把同一份转储写入**所有启用的位置**
- **每个位置可指定备份目录**：留空写到存储根目录，也可以填 `memos/backup` 这类多级目录（支持中文与空格），WebDAV 会自动逐级创建目录
- 触发方式：Cron Trigger（每小时检查一次，命中设置页选定的整点才执行）+ 管理员手动触发
- 保留策略：**每个位置、每个目录**各自只保留最近 N 份 `.sql`，更早的自动删除
- 附件增量：附件按 `key` 扁平命名（`a/b.png` → `a__b.png`），同名同大小则跳过，不会重复传输

---

## 一、在设置页里配置（推荐）

管理员登录后打开 **设置 → 备份数据**（`/setting#backup`），在页面上直接完成：

1. 点「添加备份位置」，逐个填写名称与存储类型（WebDAV / S3 兼容）、地址与凭据；不需要的位置可以停用或删除
2. 在卡片下方的「备份目录」里填写子目录（如 `memos/backup`），**留空表示写到根目录**
3. 打开「开启定时备份」，选择每天执行的整点、保留份数、是否同时备份附件
4. 点「保存」，再点「试运行」确认各位置都能连上远端（试运行会显示完整目标路径，但不写入）

页面上保存的配置写入 D1 的 `_backup_config` 表，**优先级高于 `wrangler.toml` 的 `BACKUP_*`**；
WebDAV 密码 / S3 密钥用 AES-GCM 加密落库（密钥由 `JWT_SECRET` 派生），接口只回传「是否已设置」。
同一页面还能看到最近备份记录（**每个位置一行**），并随时点「立即备份」手动执行（不受定时开关限制）。

> 停用的位置**完全跳过**（定时与手动都不写），但仍保留已填配置，便于临时切换。
> 只有一个位置时不能删除（至少保留一个），否则请直接停用。

定时任务由 Worker Cron 驱动，`wrangler.toml` 已配置为**每小时检查一次**，因此
**在页面上改执行时间不需要重新部署**。

---

## 二、用命令行 / 环境变量配置（可选）

### 1. 写入凭据（secret，不会明文出现在配置里）

**WebDAV**（坚果云、Nextcloud、群晖、Alist、123 云盘 WebDAV 等）：

```bash
cd backend
wrangler secret put BACKUP_WEBDAV_USERNAME
wrangler secret put BACKUP_WEBDAV_PASSWORD
```

**S3 / R2**：

```bash
cd backend
wrangler secret put BACKUP_S3_ACCESS_KEY_ID
wrangler secret put BACKUP_S3_SECRET_ACCESS_KEY
```

> Cloudflare R2 的 S3 密钥在控制台 **R2 → Manage R2 API Tokens → Create API token**（权限 Object Read & Write）生成，
> 得到的 Access Key ID / Secret Access Key 就是上面两项；Endpoint 形如
> `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`，Region 填 `auto`。

可选（给脚本/外部调度用）：

```bash
wrangler secret put BACKUP_TOKEN     # 之后用 X-Backup-Token: <值> 调用接口
```

### 2. 在 `wrangler.toml` 的 `[vars]` 里填写目标地址并开启

```toml
BACKUP_ENABLED = "true"
BACKUP_PROVIDER = "webdav"          # webdav | s3

# WebDAV 时填（目录需已存在或服务端允许 MKCOL 自动创建）
BACKUP_WEBDAV_URL = "https://dav.jianguoyun.com/dav/memos-backup"

# S3 时填
BACKUP_S3_ENDPOINT = "https://<ACCOUNT_ID>.r2.cloudflarestorage.com"
BACKUP_S3_REGION = "auto"
BACKUP_S3_BUCKET = "memos-backup"
BACKUP_S3_PREFIX = "daily"          # 等于「备份目录」：对象 key 前缀
BACKUP_S3_PATH_STYLE = "true"       # R2/MinIO 用 true，AWS S3 用 false
```

### 3. 重新部署

```bash
npm run deploy          # 或 wrangler deploy
```

部署后 Cron 立即生效，无需额外操作。

---

## 三、配置项一览

> 下列变量仅在「设置页未保存过配置」或对应字段留空时生效。

| 变量 | 默认 | 说明 |
|---|---|---|
| `BACKUP_ENABLED` | `false` | 总开关；`false` 时 Cron 直接跳过 |
| `BACKUP_PROVIDER` | `webdav` | `webdav` 或 `s3` |
| `BACKUP_PREFIX` | `memos-backup` | 备份文件名前缀 |
| `BACKUP_KEEP` | `7` | 远端保留最近几份 `.sql` |
| `BACKUP_INCLUDE_ASSETS` | `false` | 是否把 R2 附件本体也上传 |
| `BACKUP_MAX_ASSETS` | `200` | 单次最多上传多少个附件（增量，已备份的跳过） |
| `BACKUP_TZ_OFFSET` | `480` | 文件名时间戳时区（分钟），480 = UTC+8 |
| `BACKUP_SCHEDULE_HOUR` | `3` | 每天几点执行（本地时间 0-23） |
| `BACKUP_WEBDAV_URL` / `_USERNAME` / `_PASSWORD` | — | WebDAV 三件套 |
| `BACKUP_S3_ENDPOINT` / `_REGION` / `_BUCKET` / `_PREFIX` / `_PATH_STYLE` | — | S3 连接信息 |
| `BACKUP_S3_ACCESS_KEY_ID` / `_SECRET_ACCESS_KEY` | — | S3 密钥（用 secret） |
| `BACKUP_TOKEN` | — | 可选，脚本调用用的固定 token |

### 定时时间

`wrangler.toml` 固定为**每小时检查一次**，实际执行的小时由设置页（或 `BACKUP_SCHEDULE_HOUR`）决定：

```toml
[triggers]
crons = ["0 * * * *"]   # 每小时整点检查；命中设置的整点才备份
```

这样在设置页改时间无需重新部署。若只想每天固定一次、完全不用设置页，也可以把 cron 写成
`0 19 * * *`（19:00 UTC = 次日 03:00 UTC+8）——此时不再做小时判断，直接按 cron 执行。

---

## 四、手动触发 / 查看状态

两种鉴权任选：

- **管理员登录态**：`Authorization: Bearer <accessToken>`
- **固定 token**：`X-Backup-Token: <BACKUP_TOKEN>`

```bash
# 立即备份一次
curl -X POST https://<你的域名>/api/backup/run -H "X-Backup-Token: <token>"

# 只生成转储、不上传（自检体积/连通性）
curl -X POST "https://<你的域名>/api/backup/run?dry=1" -H "X-Backup-Token: <token>"

# 最近备份记录（写入 D1 的 _backup_log 表）
curl https://<你的域名>/api/backup/status -H "X-Backup-Token: <token>"

# 查看当前生效配置（密钥已脱敏，problems 会列出缺失项）
curl https://<你的域名>/api/backup/config -H "X-Backup-Token: <token>"
```

返回示例（一次可能包含多个位置）：

```json
{
  "ok": false,
  "trigger": "manual",
  "successCount": 2,
  "failedCount": 1,
  "skippedCount": 0,
  "message": "备份完成：2 个位置成功，1 个位置失败",
  "results": [
    {
      "targetName": "坚果云",
      "provider": "webdav",
      "ok": true,
      "file": "memos-backup-20261027-094609.sql",
      "bytes": 18292,
      "tables": 14,
      "rows": 5,
      "pruned": ["memos-backup-20261026-030001.sql"],
      "message": "备份成功：…"
    },
    { "targetName": "坏掉的 S3", "provider": "s3", "ok": false, "message": "备份失败：…" }
  ]
}
```

`ok` 表示**所有可用位置都成功**；部分失败时 HTTP 仍返回 200（`results` 里可见逐个原因），全部失败才返回 500。

---

## 五、远端文件结构

```
<你的目录>/                     # 设置页每个位置的「备份目录」，留空即存储根目录
├── memos-backup-20261027-030001.sql          # D1 全量转储（含 CREATE + INSERT）
├── memos-backup-20261027-030001.assets.json  # R2 附件清单（key/size/contentType）
└── memos-backup-assets/                      # 仅 BACKUP_INCLUDE_ASSETS=true 时存在
    ├── attachments__abc123.png
    └── attachments__def456.pdf
```

例如某位置填了目录 `memos/backup`，文件就会落在 `memos/backup/memos-backup-20261027-030001.sql`；
WebDAV 下目录不存在时会用 `MKCOL` 逐级创建，S3 下则直接成为对象 key 前缀（无需建目录）。

文件名中的 `attachments__abc123.png` 对应 R2 key `attachments/abc123.png`（`/` 替换为 `__`，便于单层列举与增量判断）。

---

## 六、还原

### D1（笔记、用户、设置）

转储为标准 SQLite dump（`DROP TABLE IF EXISTS` + `CREATE` + `INSERT`），可直接灌入任意 D1 / SQLite：

```bash
# 建议灌入一个新库，确认无误后再切换绑定
wrangler d1 create memos-restore
wrangler d1 execute memos-restore --remote --file=./memos-backup-20261027-030001.sql

# 本地校验
wrangler d1 execute memos-restore --local --file=./memos-backup-20261027-030001.sql
```

然后把 `wrangler.toml` 的 `[[d1_databases]] database_id` 换成新库 ID，或直接对现有库执行（会覆盖现有数据）。

### R2 附件

按 `.assets.json` 里的 `key` 逐条回传：

```bash
wrangler r2 object put "memos-assets/attachments/abc123.png" --file=./local/abc123.png --remote
```

> 未开启 `BACKUP_INCLUDE_ASSETS` 时，附件本体仍保存在 R2 中，备份只记录清单（用于核对与灾后找回）。

---

## 七、注意事项

- **Workers 限制**：单次 Cron 有时间/子请求上限（免费版 50 子请求、付费版 1000）。附件很多时用 `BACKUP_MAX_ASSETS` 分批，多次 Cron 会自动续传（已备份的跳过）。**多个位置是依次执行的，位置越多耗时越长**，建议控制在 2–3 个云盘以内。
- **多位置行为**：D1 只转储一次，然后写入每个启用的位置；某个位置失败不影响其他位置，日志里每个位置一行。**每个位置可以单独指定备份目录**（留空即根目录），指向同一个云盘时请用不同目录，否则会互相清理对方的旧备份。
- **备份目录规则**：支持多级（`memos/backup`）、中文与空格；开头结尾的 `/` 与 `\` 会被自动归一化；含 `..` 会被拒绝（防止写出目标目录之外）。修改目录后，新备份写到新目录，**旧目录里的历史备份不会自动搬迁**，需要时请手动移动或删除。
- **D1 导出方式**：本功能用 D1 binding 逐表分页导出（每页 500 行），不受 `wrangler d1 export` 的本地依赖限制；超大库（数十万行）建议同时定期用 `wrangler d1 export` 做兜底。
- **凭据安全**：设置页填写的 WebDAV 密码 / S3 密钥用 AES-GCM（密钥由 `JWT_SECRET` 派生）加密后存入 D1，
  接口只回传「是否已设置」。也可继续用 `wrangler secret put`；注意更换 `JWT_SECRET` 会导致已存的加密凭据失效，需重新填写。
- **配置优先级**：D1 `_backup_config`（设置页）> `wrangler.toml` 的 `BACKUP_*` > 默认值。
- **备份内容**：`_backup_config` / `_backup_log` 两张内部表不参与转储，还原后需重新填写备份配置。
- **备份日志**：每次运行写入 D1 的 `_backup_log` 表（不参与备份本身），保留全部历史，可用 `DELETE FROM _backup_log WHERE created_ts < ...` 清理。
- **多环境**：`[env.staging]` / `[env.production]` 各自的 var 与 secret 独立，Cron 需在对应环境单独配置。
