import { Bot, ChevronRight, FileSearch, FileCode, FileText, Globe, Maximize2, MessageCircle, Minimize2, Plus, SquareTerminalIcon, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { useHostCapabilities } from '../../hooks/useHostCapabilities';
import { useIsNarrowViewport } from '../../hooks/useIsNarrowViewport';
import { readLayoutPreferences, updateLayoutPreferences } from '../../lib/layoutPreferences';
import { LAYOUT_DIVIDER_CLASS } from '../../lib/layoutTokens';
import { cn } from '../../lib/utils';
import { useSessionStore } from '../../stores/sessionStore';
import { clampSidePanelWidth, useSidePanelStore, type SidePanelTab } from '../../stores/sidePanelStore';
import { terminalRegistry } from '../../lib/terminal/sessionRegistry';
import { applyBrowserVisibility, hideAllBrowserHosts } from '../../lib/browserVisibility';
import { TooltipHint } from '../ui/tooltip';
import { ResizeOverlay } from '../ui/resize-overlay';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '../ui/context-menu';
import { DiffView } from '../preview/DiffView';
import { PlanPreviewPanel } from './plan/PlanPreviewPanel';
import { ReviewPanel } from './review/ReviewPanel';
import { TerminalView } from './terminal/TerminalView';
import { FileTypeIcon } from '../assistant-ui/file-type-icon';
import { FileEditorPanel } from './FileEditorPanel';
import { SubagentPreviewPanel } from './SubagentPreviewPanel';
import { BrowserPanel } from '../browser/BrowserPanel';
import { composerSessionIdForBrowserPanel } from '../../lib/browserPanelTab';
import { useBrowserDropdownHostGuard, useBrowserOverlayOpenChange } from '../../lib/useNativeViewOccluder';
import { SUBAGENT_STATUS_TONES } from '../../lib/subagentStatusTone';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu';

interface SidePanelProps {
  projectPath?: string | null;
  scopeId: string;
  isVisible?: boolean;
  /** 完整视图的对话宿主按面板内容区（tab 栏下方）定位；元素经此回调交给布局层。 */
  contentSlotRef?: (element: HTMLDivElement | null) => void;
}

/** tab 栏里两种标签(面板标签 / 固定对话标签)共用的 chip 外形。 */
const SIDE_PANEL_TAB_CHIP_CLASS = 'group flex h-7 max-w-56 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-xs transition-colors duration-fast';

export function SidePanel({ projectPath, scopeId, isVisible = true, contentSlotRef }: SidePanelProps) {
  // 工单 02:宿主能力清单决定壳独占入口(内置浏览器)是否可见。
  const capabilities = useHostCapabilities();
  // 工单 03:窄屏上面板没有横向空间可分享,直接占满内容区(聊天主视图留在
  // 面板后面,关掉面板即回到会话)。
  const isNarrow = useIsNarrowViewport();
  const isOpen = useSidePanelStore((state) => state.isOpen);
  const isExpanded = useSidePanelStore((state) => state.isExpanded);
  const conversationActive = useSidePanelStore((state) => state.conversationActive);
  const activateConversationTab = useSidePanelStore((state) => state.activateConversationTab);
  // 面板只有在「宿主可用且已打开」时才占位。窄屏与展开预览两种形态都是绝对定位
  // 覆盖内容区 —— 但覆盖的前提仍是打开:此前只看窄屏就占满,于是窄屏上关掉面板
  // 也收不起来(空态盖住会话,「收起面板」按了没反应)。
  const isShown = isVisible && isOpen;
  const coversContent = isShown && (isExpanded || isNarrow);
  const panelWidth = useSidePanelStore((state) => state.panelWidth);
  const isResizing = useSidePanelStore((state) => state.isResizing);
  const tabs = useSidePanelStore((state) => state.tabs);
  const scopes = useSidePanelStore((state) => state.scopes);
  const activeTabId = useSidePanelStore((state) => state.activeTabId);
  const setPanelWidth = useSidePanelStore((state) => state.setPanelWidth);
  const setResizing = useSidePanelStore((state) => state.setResizing);
  const setActiveTab = useSidePanelStore((state) => state.setActiveTab);
  const closeTab = useSidePanelStore((state) => state.closeTab);
  const closeOtherTabs = useSidePanelStore((state) => state.closeOtherTabs);
  const closeAllTabs = useSidePanelStore((state) => state.closeAllTabs);
  const closePanel = useSidePanelStore((state) => state.closePanel);
  const toggleExpanded = useSidePanelStore((state) => state.toggleExpanded);
  const openReviewTab = useSidePanelStore((state) => state.openReviewTab);
  const openTerminalTab = useSidePanelStore((state) => state.openTerminalTab);
  const openBrowserTab = useSidePanelStore((state) => state.openBrowserTab);
  const setScope = useSidePanelStore((state) => state.setScope);
  const draggingRef = useRef(false);
  const panelRef = useRef<HTMLElement | null>(null);
  const tabMenuContentRef = useRef<HTMLDivElement | null>(null);
  const [tabMenuOpen, setTabMenuOpen] = useState(false);

  useBrowserDropdownHostGuard('side-panel:tab-menu', tabMenuOpen, tabMenuContentRef);

  useLayoutEffect(() => {
    setScope(scopeId);
  }, [scopeId, setScope]);

  useLayoutEffect(() => {
    const ratio = readLayoutPreferences().sidePanelRatio;
    const splitContainerWidth = panelRef.current?.parentElement?.getBoundingClientRect().width ?? 0;
    if (ratio && splitContainerWidth > 0) {
      setPanelWidth(splitContainerWidth * ratio, splitContainerWidth);
    }
  }, [scopeId, setPanelWidth]);

  useLayoutEffect(() => {
    const restorePanelRatio = () => {
      if (draggingRef.current) return;

      const splitContainerWidth = panelRef.current?.parentElement?.getBoundingClientRect().width ?? 0;
      const ratio = readLayoutPreferences().sidePanelRatio;
      if (!ratio || splitContainerWidth <= 0) return;

      setPanelWidth(splitContainerWidth * ratio, splitContainerWidth);
    };

    const handleWindowResize = () => {
      window.requestAnimationFrame(restorePanelRatio);
    };

    window.addEventListener('resize', handleWindowResize);
    return () => window.removeEventListener('resize', handleWindowResize);
  }, [setPanelWidth]);

  const activeTab = useMemo(() => tabs.find((tab) => tab.id === activeTabId) ?? null, [activeTabId, tabs]);

  // 完整视图 = 展开预览占满内容区。scope 即会话 id(App 传入活动会话),能查到会话
  // 标题才渲染固定「对话」标签;草稿态与 home scope 不渲染。窄屏不出现(spec story 20):
  // 宽屏进入完整视图后缩到窄屏,面板本就全宽覆盖,对话标签随之消失、surface 回落面板。
  const sessionTitle = useSessionStore(
    (state) => state.sessions.find((entry) => entry.id === scopeId)?.title.trim() || null,
  );
  const isFullView = isShown && isExpanded && !isNarrow && Boolean(sessionTitle);
  const conversationSurface = isFullView && conversationActive;

  useEffect(() => {
    if (!isVisible) {
      void hideAllBrowserHosts();
      return;
    }
    const panelOpen = isOpen;
    // 对话 surface 激活期间面板标签全部视为未激活,原生浏览器视图必须隐藏,
    // 否则原生层会盖在(工单 02 的)对话宿主上面。
    const activeBrowserTabId = panelOpen && !conversationSurface && activeTab?.kind === 'browser'
      ? activeTab.id
      : null;
    void applyBrowserVisibility(activeBrowserTabId);
  }, [activeTab?.id, activeTab?.kind, conversationSurface, isOpen, isVisible]);
  const terminalTabs = useMemo(() => {
    const allTabs = [
      ...tabs,
      ...Object.values(scopes).flatMap((snapshot) => snapshot.tabs),
    ];
    const seen = new Set<string>();
    return allTabs.filter((tab) => {
      if (tab.kind !== 'terminal' || seen.has(tab.id)) return false;
      seen.add(tab.id);
      return true;
    });
  }, [scopes, tabs]);

  const browserTabs = useMemo(() => {
    const allTabs = [
      ...tabs,
      ...Object.values(scopes).flatMap((snapshot) => snapshot.tabs),
    ];
    const seen = new Set<string>();
    return allTabs.filter((tab) => {
      if (tab.kind !== 'browser' || seen.has(tab.id)) return false;
      seen.add(tab.id);
      return true;
    });
  }, [scopes, tabs]);

  const openReview = useCallback(() => {
    if (projectPath) openReviewTab(projectPath);
  }, [openReviewTab, projectPath]);

  const openTerminal = useCallback(() => {
    if (projectPath) openTerminalTab(projectPath);
  }, [openTerminalTab, projectPath]);

  /**
   * 关闭标签 = 唯一销毁终端的路径。
   *
   * registry 的 `release` 对非终端标签是 no-op；`closeOtherTabs` / `closeAllTabs` 只作用于
   * **当前 scope** 的标签，所以这里按 `tabs` 计算要释放的 id —— 不能用全局 predicate，
   * 那会顺手杀掉其他会话仍在后台跑的终端。
   */
  const handleCloseTab = useCallback((tabId: string) => {
    terminalRegistry.release(tabId);
    closeTab(tabId);
  }, [closeTab]);

  const handleCloseOtherTabs = useCallback((tabId: string) => {
    for (const tab of tabs) {
      if (tab.id !== tabId) terminalRegistry.release(tab.id);
    }
    closeOtherTabs(tabId);
  }, [closeOtherTabs, tabs]);

  const handleCloseAllTabs = useCallback(() => {
    for (const tab of tabs) terminalRegistry.release(tab.id);
    closeAllTabs();
  }, [closeAllTabs, tabs]);

  const openBrowser = useCallback(() => {
    openBrowserTab();
  }, [openBrowserTab]);

  const handleMouseDown = useCallback((event: React.MouseEvent) => {
    event.preventDefault();
    draggingRef.current = true;
    setResizing(true);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    document.documentElement.classList.add('cmx-panel-resizing');

    const startX = event.clientX;
    const startWidth = panelWidth;
    const splitContainerWidth = panelRef.current?.parentElement?.getBoundingClientRect().width;
    let latestWidth = startWidth;
    let widthDirty = false;
    let moveFrame: number | null = null;

    const applyDomWidth = () => {
      moveFrame = null;
      if (!draggingRef.current || !panelRef.current) return;
      panelRef.current.style.width = `${latestWidth}px`;
    };

    const onMove = (moveEvent: MouseEvent) => {
      if (!draggingRef.current) return;
      latestWidth = clampSidePanelWidth(startWidth + startX - moveEvent.clientX, splitContainerWidth);
      widthDirty = true;
      if (moveFrame === null) {
        moveFrame = window.requestAnimationFrame(applyDomWidth);
      }
    };

    const onUp = () => {
      draggingRef.current = false;
      if (moveFrame !== null) {
        window.cancelAnimationFrame(moveFrame);
        moveFrame = null;
      }
      if (widthDirty) {
        setPanelWidth(latestWidth, splitContainerWidth);
      }
      setResizing(false);
      if (splitContainerWidth && splitContainerWidth > 0) {
        updateLayoutPreferences({
          sidePanelRatio: (widthDirty ? latestWidth : useSidePanelStore.getState().panelWidth) / splitContainerWidth,
        });
      }
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      document.documentElement.classList.remove('cmx-panel-resizing');
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', onUp);
    };

    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    window.addEventListener('blur', onUp);
  }, [panelWidth, setPanelWidth, setResizing]);

  // 对话 surface 激活时,面板标签(终端/浏览器/普通内容)一律按未激活处理:
  // 原生浏览器视图因此隐藏,后台面板标签不再显示高亮。
  const isPanelTabActive = useCallback(
    (tabId: string) => isVisible && isOpen && !conversationSurface && activeTab?.id === tabId,
    [activeTab?.id, conversationSurface, isOpen, isVisible],
  );

  return (
    <aside
      ref={panelRef}
      className={cn(
        // 面板主体是**凹面**（`--surface-canvas` = 表面往黑 2%，Codex 的
        // `--color-surface-canvas`），面板里的标签页与卡片回到抬高档浮在它上面 ——
        // Codex 右侧面板就是这个关系（浅色实测：主体 250、卡片 255）。
        // 之前主体与内容面同色，卡片又只有 `bg-muted/45`（浅色下与底几乎同值），
        // 于是整块面板看着「没有卡片」。
        `relative h-full overflow-hidden border-l ${LAYOUT_DIVIDER_CLASS} bg-[hsl(var(--surface-canvas))]`,
        coversContent ? 'absolute inset-y-0 right-0 z-30 w-full shadow-[-18px_0_40px_-28px_hsl(var(--surface-shadow-strong)/0.5)]' : 'shrink-0',
        !isVisible && 'pointer-events-none invisible',
        isResizing ? 'transition-none' : 'transition-[width] duration-slow ease-motion-in-out',
      )}
      aria-hidden={!isVisible}
      style={{ width: coversContent ? '100%' : isShown ? panelWidth : 0 }}
    >
      {!isNarrow && !isExpanded && (
        <div
          data-testid="side-panel-resize-handle"
          className="group absolute inset-y-0 -left-1.5 z-40 w-3 cursor-col-resize"
          onMouseDown={handleMouseDown}
          aria-hidden="true"
        >
          <div
            className={cn(
              'absolute inset-y-0 left-1/2 w-px -translate-x-1/2 rounded-full transition-all duration-normal',
              isResizing ? 'bg-primary/45' : 'bg-transparent group-hover:bg-primary/22',
            )}
          />
        </div>
      )}

      <ResizeOverlay active={isResizing} />

      <div className="flex h-full w-full min-w-0 flex-col">
        <div className="relative z-20 flex h-10 shrink-0 items-center gap-1.5 border-b border-border bg-background px-1">
          <TooltipHint content="收起面板">
            <button
              aria-label="收起面板"
              className="rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-foreground/8 hover:text-foreground"
              onClick={closePanel}
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </TooltipHint>

          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
            {isFullView && sessionTitle ? (
              <ConversationTabButton
                title={sessionTitle}
                active={conversationSurface}
                onClick={activateConversationTab}
              />
            ) : null}
            {tabs.map((tab) => (
              <TabButton
                key={tab.id}
                tab={tab}
                active={isPanelTabActive(tab.id)}
                onClick={() => setActiveTab(tab.id)}
                onClose={() => handleCloseTab(tab.id)}
                onCloseOther={() => handleCloseOtherTabs(tab.id)}
                onCloseAll={handleCloseAllTabs}
              />
            ))}
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <DropdownMenu onOpenChange={setTabMenuOpen}>
              <TooltipHint content="打开标签">
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label="打开标签"
                    className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-foreground/8 hover:text-foreground"
                  >
                    <Plus className="h-4 w-4" />
                  </button>
                </DropdownMenuTrigger>
              </TooltipHint>
              <DropdownMenuContent
                ref={tabMenuContentRef}
                side="bottom"
                align="end"
                avoidCollisions={false}
                className="z-180 min-w-36"
              >
                <DropdownMenuItem
                  disabled={!projectPath}
                  icon={<FileSearch className="h-3.5 w-3.5" />}
                  onClick={openReview}
                >
                  审查
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!projectPath}
                  icon={<SquareTerminalIcon className="h-3.5 w-3.5" />}
                  onClick={openTerminal}
                >
                  终端
                </DropdownMenuItem>
                {/* 工单 02:内置浏览器宿主是壳独占能力,浏览器/移动形态隐藏入口。 */}
                {capabilities.has('browser.host') ? (
                  <DropdownMenuItem icon={<Globe className="h-3.5 w-3.5" />} onClick={openBrowser}>
                    浏览器
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
            {/* 窄屏上面板已经是全宽,「展开预览」没有意义。 */}
            {!isNarrow && (
              <TooltipHint content={isExpanded ? '恢复面宽' : '展开预览'}>
                <button
                  type="button"
                  data-testid="side-panel-expand-toggle"
                  aria-label={isExpanded ? '恢复面宽' : '展开预览'}
                  onClick={toggleExpanded}
                  className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-foreground/8 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/40"
                >
                  {isExpanded ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
                </button>
              </TooltipHint>
            )}
          </div>
        </div>

        <div
          ref={contentSlotRef}
          data-side-panel-content-slot=""
          className="relative min-h-0 flex-1"
          /*
            对话 surface 激活时面板内容只「让位」不卸载（保留滚动位置与实例）。
            `invisible` 挡不住所有内容：Monaco 的 diff editor 会给自己的子编辑器写
            inline `visibility: visible`，父级继承的 hidden 被它覆盖，于是后台 diff
            仍会绘制并参与键盘焦点。`inert` 按元素作用、没有继承可绕，正好补上
            命中测试 / 焦点 / 无障碍这一层；视觉遮挡由浮起宿主的底色负责。
          */
          {...(conversationSurface ? { inert: '' } : {})}
        >
          {terminalTabs.map((tab) => {
            const isActive = isPanelTabActive(tab.id);
            return (
              <div
                key={tab.id}
                className={cn(
                  'absolute inset-0',
                  isActive ? 'pointer-events-auto visible z-10' : 'pointer-events-none invisible z-0',
                )}
                aria-hidden={!isActive}
              >
                <TerminalView
                  sessionKey={tab.id}
                  projectPath={tab.projectPath ?? projectPath ?? ''}
                  isActive={isActive}
                />
              </div>
            );
          })}
          {browserTabs.map((tab) => {
            const isActive = isPanelTabActive(tab.id);
            return (
              <div
                key={tab.id}
                className={cn(
                  'absolute inset-0',
                  isActive ? 'pointer-events-auto visible z-10' : 'pointer-events-none invisible z-0',
                )}
                aria-hidden={!isActive}
              >
                <BrowserPanel
                  tabId={tab.id}
                  sessionId={composerSessionIdForBrowserPanel(tab.id)}
                  isActive={isActive}
                />
              </div>
            );
          })}
          {activeTab ? (
            // 对话 surface 激活时面板内容保持挂载但让位:不与「对话」标签抢显示,
            // 内容区由完整视图的对话宿主(后续工单)接管。
            <div
              className={cn('absolute inset-0', conversationSurface && 'pointer-events-none invisible')}
            >
              {activeTab.kind === 'review' ? (
                <ReviewPanel key={activeTab.id} projectPath={activeTab.projectPath ?? projectPath ?? ''} />
              ) : activeTab.kind === 'diff' ? (
                <div key={activeTab.id} className="h-full overflow-auto">
                  <DiffView
                    oldContent={activeTab.diffOldContent ?? ''}
                    newContent={activeTab.diffNewContent ?? ''}
                    filePath={activeTab.diffFilePath}
                  />
                </div>
              ) : activeTab.kind === 'plan' ? (
                <PlanPreviewPanel
                  key={activeTab.id}
                  planFilePath={activeTab.planFilePath}
                  planContent={activeTab.planContent}
                />
              ) : activeTab.kind === 'file' ? (
                <FileEditorPanel key={activeTab.id} tab={activeTab} />
              ) : activeTab.kind === 'subagent' ? (
                <SubagentPreviewPanel
                  key={activeTab.id}
                  sessionId={activeTab.subagentSessionId ?? activeTab.subagentId ?? ''}
                  subagentId={activeTab.subagentId ?? ''}
                />
              ) : null}
            </div>
          ) : (
            <SidePanelEmpty
              projectPath={projectPath}
              onOpenReview={openReview}
              onOpenTerminal={openTerminal}
              onOpenBrowser={openBrowser}
              browserHostAvailable={capabilities.has('browser.host')}
            />
          )}
        </div>
      </div>
    </aside>
  );
}

function TabButton({
  tab,
  active,
  onClick,
  onClose,
  onCloseOther,
  onCloseAll,
}: {
  tab: SidePanelTab;
  active: boolean;
  onClick: () => void;
  onClose: () => void;
  onCloseOther: () => void;
  onCloseAll: () => void;
}) {
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const contextMenuContentRef = useRef<HTMLDivElement | null>(null);
  const handleContextMenuOpenChange = useBrowserOverlayOpenChange(setContextMenuOpen);
  // 窄屏没有 hover:标签页关闭按钮常显,否则触屏上无法关标签。
  const isNarrow = useIsNarrowViewport();

  useBrowserDropdownHostGuard(`side-panel:tab-context:${tab.id}`, contextMenuOpen, contextMenuContentRef);

  const Icon = tab.kind === 'review'
    ? FileSearch
    : tab.kind === 'terminal'
      ? SquareTerminalIcon
      : tab.kind === 'diff'
        ? FileCode
        : tab.kind === 'subagent'
          ? Bot
          : tab.kind === 'browser'
            ? Globe
          : FileText;

  return (
    <ContextMenu open={contextMenuOpen} onOpenChange={handleContextMenuOpenChange}>
      <ContextMenuTrigger asChild>
        <button
          className={cn(
            SIDE_PANEL_TAB_CHIP_CLASS,
            active
              ? 'border-border bg-[hsl(var(--surface-1))] text-foreground'
              : 'border-transparent text-muted-foreground hover:bg-foreground/8 hover:text-foreground',
          )}
          onClick={onClick}
        >
          {tab.kind === 'plan' || tab.kind === 'file' ? (
            <FileTypeIcon filePath={tab.kind === 'plan' ? tab.planFilePath ?? tab.title : tab.filePath ?? tab.title} />
          ) : (
            <Icon className="h-3.5 w-3.5 shrink-0" />
          )}
          <span className="truncate">{tab.title}</span>
          {tab.kind === 'subagent' && tab.subagentStatus && (
            <SubagentStatusDot status={tab.subagentStatus} />
          )}
          <span
            role="button"
            tabIndex={-1}
            aria-label={`关闭标签页 ${tab.title}`}
            className={cn(
              'ml-1 rounded p-0.5 text-muted-foreground transition-opacity hover:bg-foreground/8 hover:text-foreground',
              isNarrow ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
            )}
            onClick={(event) => {
              event.stopPropagation();
              onClose();
            }}
          >
            <X className="h-3 w-3" />
          </span>
        </button>
      </ContextMenuTrigger>
      <ContextMenuContent ref={contextMenuContentRef} className="z-180 min-w-36">
        <ContextMenuItem onClick={onClose}>关闭标签</ContextMenuItem>
        <ContextMenuItem onClick={onCloseOther}>关闭其他标签</ContextMenuItem>
        <ContextMenuItem onClick={onCloseAll}>关闭所有标签</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** 完整视图下固定在 tab 栏第一位的「对话」标签:主对话本体,不可关闭、不参与右键菜单。 */
function ConversationTabButton({
  title,
  active,
  onClick,
}: {
  title: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-testid="side-panel-conversation-tab"
      data-active={active ? 'true' : 'false'}
      aria-label={`对话 ${title}`}
      className={cn(
        SIDE_PANEL_TAB_CHIP_CLASS,
        active
          ? 'border-border bg-[hsl(var(--surface-1))] text-foreground'
          : 'border-transparent text-muted-foreground hover:bg-foreground/8 hover:text-foreground',
      )}
      onClick={onClick}
    >
      <MessageCircle className="h-3.5 w-3.5 shrink-0" />
      <span className="truncate">{title}</span>
    </button>
  );
}

function SubagentStatusDot({ status }: { status: NonNullable<SidePanelTab['subagentStatus']> }) {
  // 取色只有一处语义表（运行中=黄、已完成=绿、失败=红、已取消=中性灰），
  // 与委派卡片的节点状态点、子智能体面板表头的状态胶囊同源。
  return (
    <span
      aria-label={`子智能体状态: ${status}`}
      className={cn(
        'h-1.5 w-1.5 shrink-0 rounded-full',
        SUBAGENT_STATUS_TONES[status].dot,
        status === 'running' && 'animate-pulse',
      )}
    />
  );
}

function SidePanelEmpty({
  projectPath,
  onOpenReview,
  onOpenTerminal,
  onOpenBrowser,
  browserHostAvailable,
}: {
  projectPath?: string | null;
  onOpenReview: () => void;
  onOpenTerminal: () => void;
  onOpenBrowser: () => void;
  browserHostAvailable: boolean;
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center px-8 text-center">
      <h2 className="text-2xl font-semibold tracking-normal text-foreground">打开标签页</h2>
      <p className="mt-3 text-sm text-muted-foreground">
        选择要在侧边面板中打开的标签。
      </p>
      <div className="mt-7 grid w-full max-w-105 grid-cols-2 gap-3">
        <button
          className="flex h-24 flex-col items-center justify-center gap-2 rounded-lg border border-border bg-[hsl(var(--surface-1))] text-foreground transition-colors hover:bg-foreground/8 disabled:cursor-not-allowed disabled:opacity-45"
          disabled={!projectPath}
          onClick={onOpenReview}
        >
          <FileSearch className="h-5 w-5" />
          <span className="text-sm">审查</span>
        </button>
        <button
          className="flex h-24 flex-col items-center justify-center gap-2 rounded-lg border border-border bg-[hsl(var(--surface-1))] text-foreground transition-colors hover:bg-foreground/8 disabled:cursor-not-allowed disabled:opacity-45"
          disabled={!projectPath}
          onClick={onOpenTerminal}
        >
          <SquareTerminalIcon className="h-5 w-5" />
          <span className="text-sm">终端</span>
        </button>
        {browserHostAvailable ? (
          <button
            className="flex h-24 flex-col items-center justify-center gap-2 rounded-lg border border-border bg-[hsl(var(--surface-1))] text-foreground transition-colors hover:bg-foreground/8"
            onClick={onOpenBrowser}
          >
            <Globe className="h-5 w-5" />
            <span className="text-sm">浏览器</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}
