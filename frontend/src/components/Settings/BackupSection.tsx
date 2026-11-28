import { Button, Input, Select, Switch } from "@usememos/ui";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  CloudUploadIcon,
  HardDriveDownloadIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  XCircleIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "@/lib/toast";
import {
  type BackupConfigPatch,
  type BackupConfigView,
  type BackupLogEntry,
  type BackupProvider,
  type BackupTargetPatch,
  type BackupTargetView,
  fetchBackupConfig,
  fetchBackupLogs,
  runBackupNow,
  saveBackupConfig,
} from "@/utils/backup-api";
import { formatFileSize } from "@/utils/format";
import { useTranslate } from "@/utils/i18n";
import SettingGroup from "./SettingGroup";
import { SettingList, SettingListItem, SettingPanel } from "./SettingList";
import SettingSection from "./SettingSection";
import SettingTable from "./SettingTable";

interface TargetDraft {
  /** React key：已有位置用 id，新增位置用本地临时 key */
  key: string;
  id: string;
  name: string;
  provider: BackupProvider;
  enabled: boolean;
  webdavUrl: string;
  webdavUsername: string;
  webdavPassword: string;
  passwordSet: boolean;
  s3Endpoint: string;
  s3Region: string;
  s3Bucket: string;
  directory: string;
  s3PathStyle: boolean;
  s3AccessKeyId: string;
  s3SecretAccessKey: string;
  accessKeyIdSet: boolean;
  accessKeyIdHint: string;
  secretAccessKeySet: boolean;
  problems: string[];
}

interface Draft {
  enabled: boolean;
  scheduleHour: number;
  prefix: string;
  keep: string;
  includeAssets: boolean;
  maxAssets: string;
  targets: TargetDraft[];
}

const HOURS = Array.from({ length: 24 }, (_, index) => index);

const toTargetDraft = (view: BackupTargetView): TargetDraft => ({
  key: view.id,
  id: view.id,
  name: view.name,
  provider: view.provider,
  enabled: view.enabled,
  webdavUrl: view.webdav?.url ?? "",
  webdavUsername: view.webdav?.username ?? "",
  webdavPassword: "",
  passwordSet: Boolean(view.webdav?.passwordSet),
  s3Endpoint: view.s3?.endpoint ?? "",
  s3Region: view.s3?.region ?? "auto",
  s3Bucket: view.s3?.bucket ?? "",
  directory: view.directory ?? "",
  s3PathStyle: view.s3?.pathStyle ?? true,
  s3AccessKeyId: "",
  s3SecretAccessKey: "",
  accessKeyIdSet: Boolean(view.s3?.accessKeyIdSet),
  accessKeyIdHint: view.s3?.accessKeyIdHint ?? "",
  secretAccessKeySet: Boolean(view.s3?.secretAccessKeySet),
  problems: view.problems ?? [],
});

const toDraft = (config: BackupConfigView): Draft => ({
  enabled: config.enabled,
  scheduleHour: config.scheduleHour,
  prefix: config.prefix,
  keep: String(config.keep),
  includeAssets: config.includeAssets,
  maxAssets: String(config.maxAssets),
  targets: config.targets.map(toTargetDraft),
});

let newKeySeed = 0;
const emptyTargetDraft = (name: string): TargetDraft => {
  newKeySeed += 1;
  return {
    key: `new-${newKeySeed}`,
    id: "",
    name,
    provider: "webdav",
    enabled: true,
    webdavUrl: "",
    webdavUsername: "",
    webdavPassword: "",
    passwordSet: false,
    s3Endpoint: "",
    s3Region: "auto",
    s3Bucket: "",
    directory: "",
    s3PathStyle: true,
    s3AccessKeyId: "",
    s3SecretAccessKey: "",
    accessKeyIdSet: false,
    accessKeyIdHint: "",
    secretAccessKeySet: false,
    problems: [],
  };
};

const pad = (value: number) => String(value).padStart(2, "0");

const formatTimestamp = (seconds: number): string => {
  const date = new Date(seconds * 1000);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};

interface TargetCardProps {
  target: TargetDraft;
  index: number;
  canRemove: boolean;
  onChange: (patch: Partial<TargetDraft>) => void;
  onRemove: () => void;
}

const TargetCard = ({ target, index, canRemove, onChange, onRemove }: TargetCardProps) => {
  // 备份文案由本 fork 注入，TypedT 的键集合来自上游 en.json，这里放宽为字符串键。
  const t = useTranslate() as unknown as (key: string, options?: Record<string, string>) => string;

  return (
    <div
      className={`rounded-lg border p-3 ${
        target.enabled ? "border-border bg-background" : "border-dashed border-border bg-muted/30"
      }`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-muted-foreground">
          {index + 1}
        </span>
        <Input
          className="min-w-[140px] flex-1"
          value={target.name}
          placeholder={t("setting.backup.target-name-placeholder")}
          onChange={(event) => onChange({ name: event.target.value })}
        />
        <Select.Root value={target.provider} onValueChange={(value) => onChange({ provider: value as BackupProvider })}>
          <Select.Trigger className="w-[132px]">
            <Select.Value />
          </Select.Trigger>
          <Select.Popup>
            <Select.Item value="webdav">{t("setting.backup.provider-webdav")}</Select.Item>
            <Select.Item value="s3">{t("setting.backup.provider-s3")}</Select.Item>
          </Select.Popup>
        </Select.Root>
        <div className="flex items-center gap-2">
          <Switch checked={target.enabled} onCheckedChange={(checked) => onChange({ enabled: checked })} />
          <span className="text-xs text-muted-foreground">
            {target.enabled ? t("setting.backup.target-enabled") : t("setting.backup.target-disabled")}
          </span>
        </div>
        <Button
          variant="ghost"
          size="sm"
          disabled={!canRemove}
          title={t("setting.backup.remove-target")}
          aria-label={t("setting.backup.remove-target")}
          onClick={onRemove}
        >
          <Trash2Icon className="size-4" />
        </Button>
      </div>

      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        {target.provider === "webdav" ? (
          <>
            <div className="flex flex-col gap-1.5 sm:col-span-2">
              <span className="mu-label text-mu-text">{t("setting.backup.webdav-url")}</span>
              <Input
                value={target.webdavUrl}
                placeholder={t("setting.backup.webdav-url-placeholder")}
                onChange={(event) => onChange({ webdavUrl: event.target.value })}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="mu-label text-mu-text">{t("setting.backup.webdav-username")}</span>
              <Input
                value={target.webdavUsername}
                autoComplete="off"
                onChange={(event) => onChange({ webdavUsername: event.target.value })}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="mu-label text-mu-text">{t("setting.backup.webdav-password")}</span>
              <Input
                type="password"
                autoComplete="new-password"
                value={target.webdavPassword}
                placeholder={
                  target.passwordSet ? t("setting.backup.secret-keep") : t("setting.backup.webdav-password-placeholder")
                }
                onChange={(event) => onChange({ webdavPassword: event.target.value })}
              />
            </div>
          </>
        ) : (
          <>
            <div className="flex flex-col gap-1.5 sm:col-span-2">
              <span className="mu-label text-mu-text">{t("setting.backup.s3-endpoint")}</span>
              <Input
                value={target.s3Endpoint}
                placeholder={t("setting.backup.s3-endpoint-placeholder")}
                onChange={(event) => onChange({ s3Endpoint: event.target.value })}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="mu-label text-mu-text">{t("setting.backup.s3-bucket")}</span>
              <Input
                value={target.s3Bucket}
                placeholder="memos-backup"
                onChange={(event) => onChange({ s3Bucket: event.target.value })}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="mu-label text-mu-text">{t("setting.backup.s3-region")}</span>
              <Input
                value={target.s3Region}
                placeholder="auto"
                onChange={(event) => onChange({ s3Region: event.target.value })}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="mu-label text-mu-text">{t("setting.backup.s3-access-key")}</span>
              <Input
                autoComplete="off"
                value={target.s3AccessKeyId}
                placeholder={target.accessKeyIdSet ? target.accessKeyIdHint : ""}
                onChange={(event) => onChange({ s3AccessKeyId: event.target.value })}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="mu-label text-mu-text">{t("setting.backup.s3-secret-key")}</span>
              <Input
                type="password"
                autoComplete="new-password"
                value={target.s3SecretAccessKey}
                placeholder={target.secretAccessKeySet ? t("setting.backup.secret-keep") : ""}
                onChange={(event) => onChange({ s3SecretAccessKey: event.target.value })}
              />
            </div>
            <div className="flex items-center justify-between gap-2">
              <div className="flex flex-col gap-0.5">
                <span className="mu-label text-mu-text">{t("setting.backup.s3-path-style")}</span>
                <span className="text-xs text-muted-foreground">{t("setting.backup.s3-path-style-description")}</span>
              </div>
              <Switch checked={target.s3PathStyle} onCheckedChange={(checked) => onChange({ s3PathStyle: checked })} />
            </div>
          </>
        )}
      </div>

      <div className="mt-3 flex flex-col gap-1.5">
        <span className="mu-label text-mu-text">{t("setting.backup.directory")}</span>
        <Input
          value={target.directory}
          placeholder={t("setting.backup.directory-placeholder")}
          onChange={(event) => onChange({ directory: event.target.value })}
        />
        <span className="text-xs leading-5 text-muted-foreground">{t("setting.backup.directory-description")}</span>
      </div>

      <p className="mt-2 text-xs leading-5 text-muted-foreground">
        {target.provider === "webdav" ? t("setting.backup.webdav-note") : t("setting.backup.s3-note")}
      </p>

      {target.problems.length > 0 ? (
        <ul className="mt-1 flex flex-col gap-1 text-xs text-amber-600 dark:text-amber-400">
          {target.problems.map((problem) => (
            <li key={problem} className="flex items-start gap-1.5">
              <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
              <span>{problem}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
};

const BackupSection = () => {
  // 备份文案由本 fork 注入，TypedT 的键集合来自上游 en.json，这里放宽为字符串键。
  const t = useTranslate() as unknown as (key: string, options?: Record<string, string>) => string;
  const [config, setConfig] = useState<BackupConfigView | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [logs, setLogs] = useState<BackupLogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState<"run" | "dry" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [nextConfig, nextLogs] = await Promise.all([fetchBackupConfig(), fetchBackupLogs(12)]);
      setConfig(nextConfig);
      setDraft(toDraft(nextConfig));
      setLogs(nextLogs.logs);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const baseline = useMemo(() => (config ? toDraft(config) : null), [config]);
  const dirty = Boolean(draft && baseline && JSON.stringify(draft) !== JSON.stringify(baseline));

  const update = (patch: Partial<Draft>) => setDraft((prev) => (prev ? { ...prev, ...patch } : prev));

  const updateTarget = (key: string, patch: Partial<TargetDraft>) =>
    setDraft((prev) =>
      prev
        ? { ...prev, targets: prev.targets.map((target) => (target.key === key ? { ...target, ...patch } : target)) }
        : prev,
    );

  const removeTarget = (key: string) =>
    setDraft((prev) => (prev ? { ...prev, targets: prev.targets.filter((target) => target.key !== key) } : prev));

  const addTarget = () =>
    setDraft((prev) => {
      if (!prev) return prev;
      const index = prev.targets.length + 1;
      return { ...prev, targets: [...prev.targets, emptyTargetDraft(`${t("setting.backup.default-name")} ${index}`)] };
    });

  const handleSave = async () => {
    if (!draft) return;
    setSaving(true);
    try {
      const targets: BackupTargetPatch[] = draft.targets.map((target) => {
        const base: BackupTargetPatch = {
          name: target.name.trim(),
          provider: target.provider,
          enabled: target.enabled,
          directory: target.directory.trim(),
        };
        if (target.id) base.id = target.id;
        if (target.provider === "webdav") {
          base.webdav = {
            url: target.webdavUrl.trim(),
            username: target.webdavUsername.trim(),
            password: target.webdavPassword,
          };
        } else {
          base.s3 = {
            endpoint: target.s3Endpoint.trim(),
            region: target.s3Region.trim(),
            bucket: target.s3Bucket.trim(),
            pathStyle: target.s3PathStyle,
            accessKeyId: target.s3AccessKeyId.trim(),
            secretAccessKey: target.s3SecretAccessKey,
          };
        }
        return base;
      });

      const patch: BackupConfigPatch = {
        enabled: draft.enabled,
        prefix: draft.prefix,
        keep: Number.parseInt(draft.keep, 10) || 7,
        includeAssets: draft.includeAssets,
        maxAssets: Number.parseInt(draft.maxAssets, 10) || 0,
        scheduleHour: draft.scheduleHour,
        targets,
      };

      const nextConfig = await saveBackupConfig(patch);
      setConfig(nextConfig);
      setDraft(toDraft(nextConfig));
      toast.add({ title: t("setting.backup.saved"), type: "success" });
    } catch (e) {
      toast.add({ title: t("setting.backup.save-failed", { error: (e as Error).message }), type: "danger", timeout: 0 });
    } finally {
      setSaving(false);
    }
  };

  const handleRun = async (dry: boolean) => {
    setRunning(dry ? "dry" : "run");
    try {
      const result = await runBackupNow(dry);
      const summary = t("setting.backup.run-summary", {
        ok: String(result.successCount),
        failed: String(result.failedCount),
      });
      if (result.ok) {
        toast.add({ title: summary, type: "success" });
      } else {
        const failedDetail = result.results
          .filter((item) => !item.ok)
          .map((item) => `${item.targetName}: ${item.message}`)
          .join("\n");
        toast.add({ title: `${summary}${failedDetail ? `\n${failedDetail}` : ""}`, type: "danger", timeout: 0 });
      }
      const [nextConfig, nextLogs] = await Promise.all([fetchBackupConfig(), fetchBackupLogs(12)]);
      setConfig(nextConfig);
      setLogs(nextLogs.logs);
    } catch (e) {
      toast.add({ title: t("setting.backup.run-failed-generic", { error: (e as Error).message }), type: "danger", timeout: 0 });
    } finally {
      setRunning(null);
    }
  };

  const lastLog = logs[0];
  const problems = config?.problems ?? [];
  const lastOkLog = logs.find((log) => log.ok === 1);

  if (loading && !draft) {
    return (
      <SettingSection title={t("setting.backup.label")} description={t("setting.backup.description")}>
        <SettingPanel>
          <div className="px-3 py-6 text-center text-sm text-muted-foreground">…</div>
        </SettingPanel>
      </SettingSection>
    );
  }

  if (error && !draft) {
    return (
      <SettingSection title={t("setting.backup.label")} description={t("setting.backup.description")}>
        <SettingPanel>
          <div className="flex flex-col items-start gap-2 px-3 py-4 text-sm text-destructive">
            <span>{t("setting.backup.load-failed", { error })}</span>
            <Button variant="neutral" size="sm" onClick={() => void loadAll()}>
              <RefreshCwIcon className="mr-1 size-4" />
              {t("setting.backup.refresh")}
            </Button>
          </div>
        </SettingPanel>
      </SettingSection>
    );
  }

  if (!draft) return null;

  const maxTargets = config?.maxTargets ?? 10;
  const canAdd = draft.targets.length < maxTargets;

  return (
    <SettingSection
      title={t("setting.backup.label")}
      description={t("setting.backup.description")}
      actions={
        <>
          <Button disabled={!dirty || saving} onClick={() => void handleSave()}>
            {saving ? t("setting.backup.saving") : t("common.save")}
          </Button>
          <Button variant="neutral" size="sm" disabled={Boolean(running)} onClick={() => void handleRun(true)}>
            <CloudUploadIcon className="mr-1 size-4" />
            {running === "dry" ? t("setting.backup.running") : t("setting.backup.run-dry")}
          </Button>
          <Button size="sm" disabled={Boolean(running)} onClick={() => void handleRun(false)}>
            <PlayIcon className="mr-1 size-4" />
            {running === "run" ? t("setting.backup.running") : t("setting.backup.run-now")}
          </Button>
        </>
      }
    >
      <SettingPanel>
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium ${
                config?.enabled
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                  : "border-border bg-background text-muted-foreground"
              }`}
            >
              <HardDriveDownloadIcon className="size-3.5" />
              {config?.enabled ? t("setting.backup.status-enabled") : t("setting.backup.status-disabled")}
            </span>
            <span className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-xs text-muted-foreground">
              {t("setting.backup.target-count", { n: String(draft.targets.length) })}
            </span>
            <span className="text-sm text-muted-foreground">
              {lastLog
                ? t("setting.backup.last-run", {
                    time: formatTimestamp(lastLog.created_ts),
                    result: lastLog.ok
                      ? t("setting.backup.result-ok")
                      : t("setting.backup.result-failed"),
                  })
                : t("setting.backup.never-run")}
            </span>
          </div>
          {lastOkLog?.message ? (
            <p className="break-all text-xs leading-5 text-muted-foreground">{lastOkLog.message}</p>
          ) : lastLog?.message ? (
            <p className="break-all text-xs leading-5 text-destructive">{lastLog.message}</p>
          ) : null}
          <p className="text-xs text-muted-foreground">{t("setting.backup.cron-note")}</p>
          {config?.source === "env" ? (
            <p className="text-xs text-muted-foreground">{t("setting.backup.source-env-note")}</p>
          ) : null}
          {problems.length > 0 && (
            <ul className="flex flex-col gap-1 text-xs text-amber-600 dark:text-amber-400">
              {problems.map((problem) => (
                <li key={problem} className="flex items-start gap-1.5">
                  <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
                  <span>{problem}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </SettingPanel>

      <SettingGroup title={t("setting.backup.schedule-title")} description={t("setting.backup.schedule-description")}>
        <SettingList>
          <SettingListItem label={t("setting.backup.enabled")} description={t("setting.backup.enabled-description")}>
            <Switch checked={draft.enabled} onCheckedChange={(checked) => update({ enabled: checked })} />
          </SettingListItem>
          <SettingListItem
            label={t("setting.backup.schedule-time")}
            description={t("setting.backup.schedule-time-description")}
          >
            <Select.Root
              value={String(draft.scheduleHour)}
              onValueChange={(value) => update({ scheduleHour: Number.parseInt(String(value), 10) })}
            >
              <Select.Trigger className="w-[140px]">
                <Select.Value />
              </Select.Trigger>
              <Select.Popup>
                {HOURS.map((hour) => (
                  <Select.Item key={hour} value={String(hour)}>
                    {t("setting.backup.hour-option", { hour: pad(hour) })}
                  </Select.Item>
                ))}
              </Select.Popup>
            </Select.Root>
          </SettingListItem>
          <SettingListItem label={t("setting.backup.keep")} description={t("setting.backup.keep-description")}>
            <Input
              className="w-[120px] text-right"
              inputMode="numeric"
              value={draft.keep}
              onChange={(event) => update({ keep: event.target.value.replace(/[^\d]/g, "") })}
            />
          </SettingListItem>
          <SettingListItem
            label={t("setting.backup.include-assets")}
            description={t("setting.backup.include-assets-description")}
          >
            <Switch checked={draft.includeAssets} onCheckedChange={(checked) => update({ includeAssets: checked })} />
          </SettingListItem>
          <SettingListItem label={t("setting.backup.max-assets")} description={t("setting.backup.max-assets-description")}>
            <Input
              className="w-[120px] text-right"
              inputMode="numeric"
              disabled={!draft.includeAssets}
              value={draft.maxAssets}
              onChange={(event) => update({ maxAssets: event.target.value.replace(/[^\d]/g, "") })}
            />
          </SettingListItem>
          <SettingListItem label={t("setting.backup.prefix")} description={t("setting.backup.prefix-description")}>
            <Input
              className="w-full sm:w-[220px]"
              value={draft.prefix}
              placeholder="memos-backup"
              onChange={(event) => update({ prefix: event.target.value })}
            />
          </SettingListItem>
        </SettingList>
      </SettingGroup>

      <SettingGroup
        title={t("setting.backup.storage-title")}
        description={t("setting.backup.storage-description")}
        showSeparator
      >
        <div className="flex flex-col gap-3">
          {draft.targets.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border bg-muted/30 px-3 py-4 text-sm text-muted-foreground">
              {t("setting.backup.no-targets")}
            </p>
          ) : (
            draft.targets.map((target, index) => (
              <TargetCard
                key={target.key}
                target={target}
                index={index}
                canRemove={draft.targets.length > 1}
                onChange={(patch) => updateTarget(target.key, patch)}
                onRemove={() => removeTarget(target.key)}
              />
            ))
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button variant="neutral" size="sm" disabled={!canAdd} onClick={addTarget}>
              <PlusIcon className="mr-1 size-4" />
              {t("setting.backup.add-target")}
            </Button>
            <span className="text-xs text-muted-foreground">
              {t("setting.backup.max-targets", { n: String(maxTargets) })}
            </span>
          </div>
          <p className="text-xs leading-5 text-muted-foreground">{t("setting.backup.multi-note")}</p>
        </div>
      </SettingGroup>

      <SettingGroup
        title={t("setting.backup.history-title")}
        description={t("setting.backup.history-description")}
        showSeparator
      >
        <SettingTable<BackupLogEntry>
          columns={[
            {
              key: "created_ts",
              header: t("setting.backup.col-time"),
              render: (_, row) => <span className="font-mono text-xs">{formatTimestamp(row.created_ts)}</span>,
            },
            {
              key: "target",
              header: t("setting.backup.col-target"),
              className: "max-w-[200px]",
              render: (_, row) => <span className="text-xs break-all">{row.target || "-"}</span>,
            },
            {
              key: "trigger",
              header: t("setting.backup.col-trigger"),
              render: (_, row) => (
                <span className="text-xs">
                  {row.trigger === "cron" ? t("setting.backup.trigger-cron") : t("setting.backup.trigger-manual")}
                </span>
              ),
            },
            {
              key: "ok",
              header: t("setting.backup.col-result"),
              render: (_, row) =>
                row.ok ? (
                  <span className="inline-flex items-center gap-1 text-xs text-emerald-600 dark:text-emerald-400">
                    <CheckCircle2Icon className="size-3.5" />
                    {t("setting.backup.result-ok")}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-xs text-destructive">
                    <XCircleIcon className="size-3.5" />
                    {t("setting.backup.result-failed")}
                  </span>
                ),
            },
            {
              key: "bytes",
              header: t("setting.backup.col-size"),
              render: (_, row) => (
                <span className="font-mono text-xs">{row.bytes ? formatFileSize(row.bytes) : "-"}</span>
              ),
            },
            {
              key: "duration_ms",
              header: t("setting.backup.col-duration"),
              render: (_, row) => (
                <span className="font-mono text-xs">{row.duration_ms ? `${(row.duration_ms / 1000).toFixed(1)}s` : "-"}</span>
              ),
            },
            {
              key: "message",
              header: t("setting.backup.col-message"),
              className: "max-w-[320px] whitespace-normal",
              render: (_, row) => <span className="text-xs break-all">{row.message || "-"}</span>,
            },
          ]}
          data={logs}
          emptyMessage={t("setting.backup.history-empty")}
          getRowKey={(row) => String(row.id)}
          variant="info-flow"
        />
      </SettingGroup>
    </SettingSection>
  );
};

export default BackupSection;
