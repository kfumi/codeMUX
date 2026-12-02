import { AlertCircle, Download, Loader2, PackageCheck } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useHostCapabilities } from '@/hooks/useHostCapabilities';
import { cn } from '@/lib/utils';

import { useUpdaterContext } from '../UpdaterProvider';
import { getUpdateEntryView, getUpdatePercent } from '../updateDisplay';
import { UpdateInstallGuideDialog } from './UpdateInstallGuideDialog';
import { UpdateProgressRing } from './UpdateProgressRing';

const TONE_ICON = {
  available: Download,
  // 「待安装」用「包裹已就绪」的图形,和「发现新版本(下载箭头)」区分开:
  // 下载箭头会让人以为还要再下一次。
  ready: PackageCheck,
  busy: Loader2,
  error: AlertCircle,
} as const;

/**
 * 更新入口 —— 侧栏左上角控制条里的一枚紧凑按钮（折叠 / 后退前进之后）。
 *
 * 它曾经被搬到最左侧图标轨的底部（Codex 的「更新压齿轮」），随外壳回退重新回到
 * 控制条里：与导航控件同属「全局、不随上下文变」的一类，用户一眼能看见。
 *
 * 形态是「图标 + 文字」的紧凑按钮：图标按语义着色（发现新版本/待安装走强调色，
 * 失败走破坏色），文字取 `view.label`，`aria-label` 也是同一个值，无障碍名不随
 * 形态漂移。下载阶段换成**进度环**（18px）：环比转圈多表达了「还剩多少」，
 * 精确百分比由 aria-label / tooltip 给出。
 *
 * 下载完成(`ready`)后入口仍可点：点开安装指引（保存内容 → 退出 → 向导安装），
 * 用户确认后应用才退出并交给 NSIS 安装向导 —— 下载不等于安装。
 */
export function UpdateEntry() {
  const updater = useUpdaterContext();
  // 工单 02:自动更新是壳独占能力,浏览器/移动形态隐藏入口而非留一个死按钮。
  const capabilities = useHostCapabilities();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [installGuideOpen, setInstallGuideOpen] = useState(false);
  const view = getUpdateEntryView(updater.stage, updater.progress, updater.error);
  const wasDownloading = useRef(false);

  // 下载刚完成(壳可能在被切走的设置页里触发)时自动弹出安装指引:用户点的是
  // 「开始下载」,下载完必须看到「下一步是什么」,而不是自己在图标轨里找变化。
  // 只在 downloading → ready 这一跳弹一次;用户关掉后不再反复弹。
  useEffect(() => {
    if (updater.stage === 'downloading') {
      wasDownloading.current = true;
      return;
    }
    if (updater.stage === 'ready' && wasDownloading.current) {
      wasDownloading.current = false;
      setInstallGuideOpen(true);
    }
  }, [updater.stage]);

  if (!view || !capabilities.has('updater')) {
    return null;
  }

  const Icon = TONE_ICON[view.tone];
  const downloading = updater.stage === 'downloading';
  const percent = getUpdatePercent(updater.progress);
  const installing = updater.stage === 'installing';
  // available → 确认后开始下载;ready → 安装指引;error → 先重新检查(拿到的
  // update handle 才能下载;失败后壳侧缓存的 handle 可能已失效),成功则回到确认框。
  const handleClick = () => {
    if (updater.stage === 'available') {
      setConfirmOpen(true);
      return;
    }
    if (updater.stage === 'ready') {
      setInstallGuideOpen(true);
      return;
    }
    if (updater.stage === 'error') {
      void updater
        .checkForUpdates({ interactive: true, announceNoUpdate: false, throwOnError: true })
        .then((update) => {
          if (update) {
            setConfirmOpen(true);
          }
        })
        .catch(() => {
          // checkForUpdates 自身已把 stage 置为 error 并带上原因。
        });
    }
  };

  // 图标按语义着色；文字用前景色，让按钮在控制条里读起来像一枚普通按钮。
  const toneIconClass = cn(
    view.tone === 'available' && 'text-[hsl(var(--sidebar-accent))]',
    // 待安装是可执行动作,与「发现新版本」同一档强调色。
    view.tone === 'ready' && 'text-[hsl(var(--sidebar-accent))]',
    view.tone === 'busy' && 'text-muted-foreground',
    // 语义色直用,不叠透明度(见 AGENTS.md 文字对比两档规范)。
    view.tone === 'error' && 'text-destructive',
  );

  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            disabled={view.disabled}
            aria-label={view.label}
            onClick={handleClick}
            className={cn(
              'flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-ui-meta text-foreground transition-colors duration-fast',
              'hover:bg-foreground/8 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/40',
              'disabled:pointer-events-none disabled:opacity-60',
            )}
          >
            {downloading ? (
              // 环比转圈多表达了「还剩多少」；百分比由 aria-label 与 tooltip 给出。
              <>
                <UpdateProgressRing percent={percent} />
                <span>{view.label}</span>
              </>
            ) : (
              <>
                <Icon
                  className={cn('h-3.5 w-3.5 shrink-0', toneIconClass, view.tone === 'busy' && 'animate-spin')}
                  strokeWidth={1.75}
                />
                <span>{view.label}</span>
              </>
            )}
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <p>{view.hint}</p>
        </TooltipContent>
      </Tooltip>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={`下载更新 ${updater.version ?? ''}？`}
        description="将先在后台下载更新包，下载完成后会提示你退出应用并打开安装向导。"
        confirmLabel="开始下载"
        cancelLabel="稍后"
        onConfirm={() => {
          void updater.startUpdate();
        }}
      />

      <UpdateInstallGuideDialog
        open={installGuideOpen}
        onOpenChange={setInstallGuideOpen}
        version={updater.version}
        installing={installing}
        onConfirm={() => {
          void updater.installUpdate();
        }}
      />
    </>
  );
}
