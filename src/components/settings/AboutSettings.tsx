import { useEffect, useState } from 'react';
import { ExternalLink, FolderOpen, Github } from 'lucide-react';

import { desktopBridge } from '@/lib/desktop-bridge';
import { shellFacade } from '@/lib/facades/shell-facade';
import { useUpdaterContext } from '@/features/update/UpdaterProvider';
import { UpdateInstallGuideDialog } from '@/features/update/components/UpdateInstallGuideDialog';
import { getUpdateEntryView, getUpdatePercent, formatBytes } from '@/features/update/updateDisplay';
import { useHostCapabilities } from '@/hooks/useHostCapabilities';
import { useSettingsStore } from '@/stores/settingsStore';
import { cn } from '@/lib/utils';
import { Button } from '../ui/button';
import { ConfirmDialog } from '../ui/confirm-dialog';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Switch } from '../ui/switch';
import { SETTINGS_CARD_CLASS, SettingsCard, SettingsRow, SettingsSection } from './SettingsRow';

interface AppInfo {
  name: string;
  version: string;
}

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3 px-4 py-3">
      <span className="shrink-0 text-sm text-muted-foreground">{label}</span>
      <span className="min-w-0 truncate text-right text-sm font-medium text-foreground">{value}</span>
    </div>
  );
}

export function AboutSettings() {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [updateConfirmOpen, setUpdateConfirmOpen] = useState(false);
  const [installGuideOpen, setInstallGuideOpen] = useState(false);
  const [latestDialogOpen, setLatestDialogOpen] = useState(false);
  const [updateErrorDialogOpen, setUpdateErrorDialogOpen] = useState(false);
  const { stage, version, progress, error: updateError, checkForUpdates, startUpdate, installUpdate } = useUpdaterContext();
  // 自动更新是壳独占能力(与 UpdateEntry 同一判据):浏览器/移动形态隐藏入口。
  const capabilities = useHostCapabilities();
  // 诊断与开发者开关:配置存 daemon(debug_logging / developer_mode),热生效。
  const debugLogging = useSettingsStore((state) => state.config?.debug_logging ?? false);
  const setDebugLogging = useSettingsStore((state) => state.setDebugLogging);
  const developerMode = useSettingsStore((state) => state.config?.developer_mode ?? false);
  const setDeveloperMode = useSettingsStore((state) => state.setDeveloperMode);
  const [logDir, setLogDir] = useState('');
  const canUpdate = capabilities.has('updater');
  const isCheckingForUpdates = stage === 'checking';
  const isUpdateActive = stage === 'checking'
    || stage === 'downloading'
    || stage === 'installing';
  useEffect(() => {
    // 应用版本走壳桥 currentVersion(工单 09 终态);桥缺失(纯 Web)时保持占位符。
    desktopBridge?.currentVersion()
      .then((version) => {
        setInfo({ name: 'CodeMUX', version });
      })
      .catch(() => {});
    // 「打开日志目录」需要日志目录路径;浏览器形态没有壳桥,留空并隐藏该按钮。
    shellFacade.getLogDirectory().then(setLogDir).catch(() => {});
  }, []);
  // 更新进度区:此前本页只在 stage 上把「检查更新」按钮置灰,downloading /
  // installing / error 一个都不渲染 —— 从关于页点「开始下载」后确认框一关,
  // 界面零变化。本页因此自带进度与失败原因,不依赖侧栏控制条里那枚 UpdateEntry。
  // 口径与 UpdateEntry 共用 updateDisplay,两处必须一致。
  const updateView = getUpdateEntryView(stage, progress, updateError);
  const showUpdateStatus = canUpdate && updateView !== null && stage !== 'available';
  const updatePercent = stage === 'downloading' ? getUpdatePercent(progress) : null;
  const downloadedBytes = progress?.downloadedBytes ?? 0;
  const totalBytes = progress?.totalBytes ?? null;

  return (
    <div className="space-y-8">
      {/* App identity */}
      <div className={cn('flex flex-col items-center gap-4 p-6', SETTINGS_CARD_CLASS)}>
        <img src="/logo.png" alt="CodeMUX" className="h-16 w-16 rounded-2xl" />
        <div className="text-center">
          <h2 className="text-lg font-semibold text-foreground">
            {info?.name ?? 'CodeMUX'}
          </h2>
          <p className="text-sm text-muted-foreground">AI 编码工具聚合平台</p>
          {info?.version && (
            <span className="mt-2 inline-block rounded-full bg-primary/10 px-3 py-1 text-xs font-medium text-primary">
              v{info.version}
            </span>
          )}
        </div>
      </div>

      {/* Environment info */}
      <SettingsSection label="运行环境">
        <SettingsCard>
          <InfoRow label="应用版本" value={info?.version ?? '-'} />
          <InfoRow
            label="宿主形态"
            value={capabilities.form === 'desktop'
              ? 'Electron 桌面壳'
              : capabilities.form === 'mobile'
                ? '手机浏览器'
                : 'PC 浏览器'}
          />
          <InfoRow label="操作系统" value={getOSInfo()} />
          <InfoRow label="系统架构" value={getArchInfo()} />
        </SettingsCard>
      </SettingsSection>

      {/* 诊断:调试日志开关 + 日志目录入口(参考 Codex 关于页布局) */}
      <SettingsSection label="诊断">
        <SettingsCard>
          <SettingsRow
            inlineControl
            label="调试日志"
            description="逐条记录消息流与 daemon 调试事件，排查问题时开启"
            control={
              <Switch
                aria-label="调试日志"
                checked={debugLogging}
                onCheckedChange={(checked) => {
                  void setDebugLogging(checked);
                }}
              />
            }
          />
          {logDir && (
            <SettingsRow
              label="日志目录"
              description="daemon 与渲染层的滚动日志文件所在位置"
              control={
                <Button
                  size="xs"
                  variant="secondary"
                  onClick={() => {
                    shellFacade.openInExplorer(logDir).catch(() => {});
                  }}
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  打开目录
                </Button>
              }
            />
          )}
        </SettingsCard>
      </SettingsSection>


      {/* 更新状态:下载进度 / 待安装指引 / 失败原因(此前本页完全没有反馈) */}
      {showUpdateStatus && updateView && (
        <SettingsSection
          label={
            <span
              className={cn(
                updateView.tone === 'error' ? 'text-destructive' : 'text-foreground',
              )}
            >
              {updateView.label}
            </span>
          }
        >
          <SettingsCard>
            <div className="flex flex-col gap-2 px-4 py-3">
              {updatePercent !== null && (
                <span className="text-ui-body tabular-nums text-foreground">{updatePercent}%</span>
              )}
              {stage === 'downloading' && (
                <>
                  <div
                    role="progressbar"
                    aria-label="更新下载进度"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={updatePercent ?? undefined}
                    className="h-1.5 w-full overflow-hidden rounded-full bg-[hsl(var(--foreground)/0.1)]"
                  >
                    {updatePercent === null ? (
                      // 总量未知(未收到 content-length):不确定态,不做假百分比。
                      <div className="h-full w-1/3 animate-pulse rounded-full bg-primary" />
                    ) : (
                      <div
                        className="h-full rounded-full bg-primary transition-[width] duration-normal ease-motion-out"
                        style={{ width: `${updatePercent}%` }}
                      />
                    )}
                  </div>
                  <span className="text-ui-meta text-muted-foreground">
                    {totalBytes !== null
                      ? `${formatBytes(downloadedBytes)} / ${formatBytes(totalBytes)}`
                      : `已下载 ${formatBytes(downloadedBytes)}`}
                  </span>
                </>
              )}
              {stage === 'ready' && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-ui-meta text-muted-foreground">
                    更新包已下载，退出应用后按安装向导完成安装
                  </span>
                  <Button
                    size="xs"
                    variant="secondary"
                    onClick={() => setInstallGuideOpen(true)}
                  >
                    安装
                  </Button>
                </div>
              )}
              {updateView.tone === 'error' && updateView.detail && (
                <span className="text-ui-meta text-destructive [overflow-wrap:anywhere]">
                  {updateView.detail}
                </span>
              )}
              {updateView.tone === 'error' && (
                <span className="text-ui-meta text-muted-foreground">
                  完整原因见应用数据目录下的 logs/updater.log
                </span>
              )}
            </div>
          </SettingsCard>
        </SettingsSection>
      )}

      {/* 开发者:模式开关(持久化到 daemon config)+ 壳控制台入口 */}
      <SettingsSection label="开发者">
        <SettingsCard>
          <SettingsRow
            inlineControl
            label="开发者模式"
            description="显示调试与诊断入口，供排查问题使用"
            control={
              <Switch
                aria-label="开发者模式"
                checked={developerMode}
                onCheckedChange={(checked) => {
                  void setDeveloperMode(checked);
                }}
              />
            }
          />
          {developerMode && (
            <SettingsRow
              label="开发者工具"
              description="打开 Electron 渲染进程控制台"
              control={
                <Button
                  size="xs"
                  variant="secondary"
                  onClick={() => {
                    void shellFacade.toggleDevtools();
                  }}
                >
                  打开控制台
                </Button>
              }
            />
          )}
        </SettingsCard>
      </SettingsSection>

      {/* Links */}
      <SettingsSection label="链接">
        <div className="flex gap-2">
          {canUpdate && (
            <Button
              variant="secondary"
              size="xs"
              disabled={isUpdateActive}
              onClick={async () => {
                try {
                  const update = await checkForUpdates({
                    interactive: true,
                    announceNoUpdate: true,
                    throwOnError: true,
                  });

                  if (update) {
                    setUpdateConfirmOpen(true);
                    return;
                  }

                  setLatestDialogOpen(true);
                } catch {
                  setUpdateErrorDialogOpen(true);
                }
              }}
            >
              {isCheckingForUpdates ? '检查中...' : '检查更新'}
            </Button>
          )}
          <Button
            variant="secondary"
            size="xs"
            onClick={() => {
              // 外链走壳桥 openExternal(main 侧 shell.openExternal,仅 http/https)。
              void shellFacade.openExternal('https://github.com/kfumi/codeMUX').catch(() => {});
            }}
          >
            <Github className="h-3.5 w-3.5" />
            GitHub
            <ExternalLink className="h-3 w-3 opacity-50" />
          </Button>
        </div>
      </SettingsSection>

      <ConfirmDialog
        open={updateConfirmOpen}
        onOpenChange={setUpdateConfirmOpen}
        title={`下载更新 ${version ?? ''}？`}
        description="将先在后台下载更新包，下载完成后会提示你退出应用并打开安装向导"
        confirmLabel="开始下载"
        cancelLabel="稍后"
        onConfirm={() => {
          void startUpdate();
        }}
      />

      <UpdateInstallGuideDialog
        open={installGuideOpen}
        onOpenChange={setInstallGuideOpen}
        version={version}
        installing={stage === 'installing'}
        onConfirm={() => {
          void installUpdate();
        }}
      />

      <Dialog open={latestDialogOpen} onOpenChange={setLatestDialogOpen}>
        <DialogContent className="sm:max-w-95">
          <DialogHeader>
            <DialogTitle>已经是最新版本</DialogTitle>
            <DialogDescription>
              当前已是最新版本
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button size="sm" onClick={() => setLatestDialogOpen(false)}>
              知道了
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={updateErrorDialogOpen} onOpenChange={setUpdateErrorDialogOpen}>
        <DialogContent className="sm:max-w-95">
          <DialogHeader>
            <DialogTitle>检查更新失败</DialogTitle>
            <DialogDescription>
              暂时无法检查更新，请确认网络可访问 GitHub
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button size="sm" onClick={() => setUpdateErrorDialogOpen(false)}>
              知道了
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function getOSInfo(): string {
  const ua = navigator.userAgent;
  if (ua.includes('Windows')) return 'Windows';
  if (ua.includes('Mac')) return 'macOS';
  if (ua.includes('Linux')) return 'Linux';
  return '未知';
}

function getArchInfo(): string {
  const p = navigator.platform ?? '';
  if (p.includes('x64') || p.includes('x86_64') || p.includes('Win64')) return 'x86_64';
  if (p.includes('arm64') || p.includes('aarch64')) return 'ARM64';
  if (p.includes('x86')) return 'x86';
  return p || '未知';
}
