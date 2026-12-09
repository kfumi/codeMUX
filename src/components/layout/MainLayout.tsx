import { ArrowLeft, ArrowRight } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, useCallback, useLayoutEffect, type CSSProperties, type ReactNode } from 'react';

import { cn } from '../../lib/utils';
import { readLayoutPreferences, updateLayoutPreferences } from '../../lib/layoutPreferences';
import { useIsNarrowViewport } from '../../hooks/useIsNarrowViewport';
import { useSummaryPanelLayout } from '../../hooks/useSummaryPanelLayout';
import { useWindowMaximized } from '../../hooks/useWindowMaximized';
import { useShortcutAriaKeyshortcuts, useShortcutHint } from '../../hooks/useShortcutHint';
import { useDaemonConnectionStore } from '../../stores/daemonConnectionStore';
import { useNavigationStore } from '../../stores/navigationStore';
import { useShellLayoutStore } from '../../stores/shellLayoutStore';
import { useSidePanelStore, selectConversationSurfaceActive } from '../../stores/sidePanelStore';
import { summaryPanelViewOf, useSummaryPanelStore } from '../../stores/summaryPanelStore';
import type { TodoItem } from '../../types/agent';
import { SidePanel } from '../workspace/SidePanel';
import { SummaryPanelSurface } from '../workspace/review/SummaryPanelSurface';
import { TooltipHint } from '../ui/tooltip';
import { ConversationFullViewHost } from './ConversationFullViewHost';
import { RoundedPanelIcon } from './RoundedPanelIcon';
import { TitleBar, type TitleBarNavigation } from './TitleBar';

// 下限对齐 ZCode 的侧栏口径（`WORKSPACE_SIDEBAR_MIN_WIDTH_PX` = 264，且它把
// 默认宽度也取同一个值）：再窄下去会话标题/分支名只剩省略号，已经换不来可用的
// 内容宽度。旧版本持久化的更窄宽度会在读取时被 clamp 上来。
const SIDEBAR_MIN = 264;
const SIDEBAR_MAX = 500;
const SIDEBAR_DEFAULT = 300;
// 双击分割线恢复的推荐固定宽度：只比最小宽度略宽一点，够放下会话标题即可，
// 把更多横向空间留给中间对话列。
const SIDEBAR_RESET_WIDTH = 280;

function clampSidebarWidth(width: number): number {
  return Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, width));
}

function getInitialSidebarWidth(): number {
  const viewportWidth = typeof window === 'undefined' ? SIDEBAR_DEFAULT : Math.max(window.innerWidth, 1);
  const preferences = readLayoutPreferences();
  // 旧版本持久化的是比例，这里一次性换算成绝对宽度；此后宽度只随手动拖拽变化，
  // 窗口最大化/还原不会改变侧栏宽度
  const stored = preferences.sidebarWidth
    ?? (preferences.sidebarRatio ? viewportWidth * preferences.sidebarRatio : undefined);
  return clampSidebarWidth(stored ?? SIDEBAR_DEFAULT);
}

interface MainLayoutProps {
  sidebar?: ReactNode;
  children: ReactNode;
  headerContent?: ReactNode;
  sidebarAccessory?: ReactNode;
  titleBarNavigation?: TitleBarNavigation;
  projectOpenPath?: string | null;
  sidePanelAvailable?: boolean;
  sidePanelProjectPath?: string | null;
  sidePanelScopeId?: string;
  todos?: TodoItem[];
  /**
   * 对话列底部的终端面板（由 App 按视图与项目决定是否给）。
   *
   * 放在对话列内部、而不是内容区下方：这样它只占对话列宽度，右侧面板保持全高
   * （与 ZCode 的 workspace terminal 同一口径）。
   */
  terminalDock?: ReactNode;
}

export function MainLayout({
  sidebar,
  children,
  headerContent,
  sidebarAccessory,
  titleBarNavigation,
  projectOpenPath,
  sidePanelAvailable = true,
  sidePanelProjectPath,
  sidePanelScopeId = 'global',
  todos,
  terminalDock,
}: MainLayoutProps) {
  const [sidebarWidth, setSidebarWidth] = useState(getInitialSidebarWidth);
  // 侧栏收起状态落在布局 store：它是可绑定命令（折叠/展开侧边栏），
  // 分发器只认 store，不该去猜组件的局部状态。
  const sidebarCollapsed = useShellLayoutStore((state) => state.sidebarCollapsed);
  // 窄屏(工单 03):侧栏改为抽屉式覆盖层。响应式是布局问题,不是代码分叉 ——
  // 内容树完全复用,只有导航形态与尺寸不同。
  const isNarrow = useIsNarrowViewport();
  const narrowSidebarOpen = useShellLayoutStore((state) => state.narrowSidebarOpen);
  const setNarrowSidebarOpen = useShellLayoutStore((state) => state.setNarrowSidebarOpen);
  const navigationLocation = useNavigationStore((state) => state.current);
  const sidebarDragging = useRef(false);
  const sidebarWidthRef = useRef(sidebarWidth);
  const [sidebarResizing, setSidebarResizing] = useState(false);
  // 双击恢复推荐宽度时瞬时生效：这一帧关掉 width 过渡，落定后下一帧再恢复，
  // 拖拽/折叠动画不受影响。
  const [sidebarSnapping, setSidebarSnapping] = useState(false);
  const sidebarExistsRef = useRef(false);
  const sidebarInstant = sidebar != null && !sidebarExistsRef.current;

  useLayoutEffect(() => {
    sidebarExistsRef.current = sidebar != null;
  }, [sidebar != null]);

  // 抽屉里的导航动作(选会话/设置/自动化)发生后自动收起,避免遮住刚打开的
  // 内容。放在布局层订阅导航状态,任何来源的导航都遵守同一规则。
  useEffect(() => {
    if (isNarrow) {
      setNarrowSidebarOpen(false);
    }
  }, [isNarrow, navigationLocation, setNarrowSidebarOpen]);

  const handleSidebarMouseDown = useCallback((event: React.MouseEvent) => {
    event.preventDefault();
    sidebarDragging.current = true;
    setSidebarResizing(true);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    // 用「按下时的指针位置 + 宽度」做增量，而不是直接拿 clientX 当宽度：
    // 侧栏左侧紧贴窗口边缘，按下后第一次移动若直接取 clientX，分割线会与
    // 拖拽起点脱节（页面缩放过、或指针落在窗口边缘留白上时最明显）。
    const startX = event.clientX;
    const startWidth = sidebarWidthRef.current;

    const onMove = (moveEvent: MouseEvent) => {
      if (!sidebarDragging.current) return;
      const width = clampSidebarWidth(startWidth + (moveEvent.clientX - startX));
      sidebarWidthRef.current = width;
      setSidebarWidth(width);
    };

    const onUp = () => {
      sidebarDragging.current = false;
      setSidebarResizing(false);
      updateLayoutPreferences({ sidebarWidth: sidebarWidthRef.current });
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', onUp);
    };

    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    // 拖拽中窗口失焦同样收尾，避免回到窗口后还黏着 col-resize。
    window.addEventListener('blur', onUp);
  }, []);

  const toggleSidebar = useCallback(() => {
    // 同一个动作既给按钮也给「折叠/展开侧边栏」命令用，逻辑只此一处
    useShellLayoutStore.getState().toggleSidebar(isNarrow);
  }, [isNarrow]);

  const handleSidebarDoubleClick = useCallback(() => {
    const width = clampSidebarWidth(SIDEBAR_RESET_WIDTH);
    sidebarWidthRef.current = width;
    setSidebarSnapping(true);
    setSidebarWidth(width);
    updateLayoutPreferences({ sidebarWidth: width });
  }, []);

  useEffect(() => {
    if (!sidebarSnapping) return undefined;
    const frame = window.requestAnimationFrame(() => setSidebarSnapping(false));
    return () => window.cancelAnimationFrame(frame);
  }, [sidebarSnapping]);

  // tooltip 里带出当前键位（用户改键后提示跟着变）
  const sidebarToggleHint = useShortcutHint('toggleSidebar');
  const backHint = useShortcutHint('navigateBack');
  const forwardHint = useShortcutHint('navigateForward');
  const sidebarToggleAria = useShortcutAriaKeyshortcuts('toggleSidebar');
  const backAria = useShortcutAriaKeyshortcuts('navigateBack');
  const forwardAria = useShortcutAriaKeyshortcuts('navigateForward');

  // 侧栏是否可见:桌面看收起状态,窄屏看抽屉开关。
  const sidebarVisible = isNarrow ? narrowSidebarOpen : !sidebarCollapsed;
  // 控制条(收起/后退/前进/更新入口)的落点:桌面收起到标题栏,窄屏关抽屉时落标题栏、
  // 开抽屉时落抽屉内部。
  const controlsInTitleBar = isNarrow ? !narrowSidebarOpen : sidebarCollapsed;
  const hostForm = useDaemonConnectionStore((state) => state.hostForm);
  const windowMaximized = useWindowMaximized();
  // 内容面左侧的圆角缺口是**窗口化桌面壳**专属的装饰：它把窗口面从缺口里露出来，
  // 与侧栏那条发丝线一起读成「内容面浮在窗框上」。窗口最大化、浏览器与手机形态，
  // 以及窄屏抽屉时，内容面左缘就是窗口或视口边缘，圆角只会剩一条没来由的缺角，
  // 所以这些情况一律直线到底。
  const sidebarDocked = sidebar != null && sidebarVisible && !isNarrow;
  const contentFloats = sidebarDocked && hostForm === 'desktop' && !windowMaximized;

  /*
   * 摘要面板（环境信息/任务/子智能体）的档位与正文列让位。
   *
   * Codex 把面板按「对话列还剩多少空槽」分成三档：窄了挂浮层、中等就压住右侧空槽
   * 并把正文列左移、宽了就落进空槽谁也不动。算法与阈值逐字抄在
   * [`summaryPanelLayout`](../../lib/summaryPanelLayout.ts)，这里只负责量对话列宽度，
   * 并把「正文列要左移多少」写成一个 CSS 变量交给正文列自己消费。
   *
   * 关键：位移**不能**做成给对话列加内边距 —— 那会把滚动容器一起挤窄，滚动条离开
   * 窗口最右侧、漂到浮岛左边。变量落在面板这一层，由 `CodeMuxThread` 的正文列
   * 自己施加，滚动容器因此保持满宽。
   */
  const conversationPaneRef = useRef<HTMLDivElement>(null);
  useSummaryPanelLayout(conversationPaneRef);
  const summaryAvailableWidth = useSummaryPanelStore((state) => state.availableWidth);
  const summaryContentWidth = useSummaryPanelStore((state) => state.contentWidth);
  const summaryPanelWidth = useSummaryPanelStore((state) => state.panelWidth);
  const summaryIsPinned = useSummaryPanelStore((state) => state.isPinned);
  const summaryIsPopoverOpen = useSummaryPanelStore((state) => state.isPopoverOpen);
  const summaryView = useMemo(
    () => summaryPanelViewOf({
      availableWidth: summaryAvailableWidth,
      contentWidth: summaryContentWidth,
      panelWidth: summaryPanelWidth,
      isPinned: summaryIsPinned,
      isPopoverOpen: summaryIsPopoverOpen,
    }),
    [summaryAvailableWidth, summaryContentWidth, summaryPanelWidth, summaryIsPinned, summaryIsPopoverOpen],
  );

  // 完整视图（工单 side-panel-full-view/02）：SidePanel 把内容区（tab 栏下方的
  // slot）元素经回调 ref 交上来；对话 surface 激活时对话列由宿主层 fixed 盖住 slot,
  // 对话 DOM 不移动不重挂载。普通视图下宿主是透明的一层 flex 容器。
  const [sidePanelSlotElement, setSidePanelSlotElement] = useState<HTMLDivElement | null>(null);
  // hook 必须无条件调用（sidePanelAvailable 随路由变化，短路会造成条件式 hook），
  // 面板不可用只是让 surface 判定恒为 false。窄屏同理不浮起(spec story 20):面板
  // 本就全宽覆盖内容区,宿主保持普通布局,窗口变宽后随 narrow 判定自动恢复。
  const conversationSurfaceActiveInStore = useSidePanelStore(selectConversationSurfaceActive);
  const conversationSurfaceActive = sidePanelAvailable && !isNarrow && conversationSurfaceActiveInStore;

  const sidebarToggleButton = sidebar != null ? (
    <TooltipHint content={sidebarVisible ? `收起侧栏${sidebarToggleHint ? ` · ${sidebarToggleHint}` : ''}` : `展开侧栏${sidebarToggleHint ? ` · ${sidebarToggleHint}` : ''}`}>
      <button
        type="button"
        onClick={toggleSidebar}
        aria-label={sidebarVisible ? '收起侧栏' : '展开侧栏'}
        aria-keyshortcuts={sidebarToggleAria ?? undefined}
        className={cn(
          'flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-foreground transition-colors duration-fast hover:bg-foreground/8 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/40',
        )}
      >
        <RoundedPanelIcon side="left" expanded={sidebarVisible} className="h-4 w-4" />
      </button>
    </TooltipHint>
  ) : null;

  const sidebarControls = sidebarToggleButton ? (
    <div className="flex items-center gap-1">
      {sidebarToggleButton}
      {titleBarNavigation ? (
        <div className="flex items-center gap-0.5">
          <TooltipHint content={`后退${backHint ? ` · ${backHint}` : ''}`}>
            <button
              type="button"
              aria-label="后退"
              aria-keyshortcuts={backAria ?? undefined}
              disabled={!titleBarNavigation.canGoBack}
              onClick={titleBarNavigation.onBack}
              className="flex h-7 w-7 items-center justify-center rounded-md text-foreground transition-colors duration-fast hover:bg-foreground/8 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:text-foreground/35 disabled:hover:bg-transparent"
            >
              <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.8} />
            </button>
          </TooltipHint>
          <TooltipHint content={`前进${forwardHint ? ` · ${forwardHint}` : ''}`}>
            <button
              type="button"
              aria-label="前进"
              aria-keyshortcuts={forwardAria ?? undefined}
              disabled={!titleBarNavigation.canGoForward}
              onClick={titleBarNavigation.onForward}
              className="flex h-7 w-7 items-center justify-center rounded-md text-foreground transition-colors duration-fast hover:bg-foreground/8 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:text-foreground/35 disabled:hover:bg-transparent"
            >
              <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.8} />
            </button>
          </TooltipHint>
        </div>
      ) : null}
      {sidebarAccessory}
    </div>
  ) : null;

  return (
    <div className={cn('app-shell flex bg-[hsl(var(--chrome-bg))] text-foreground', isNarrow ? 'h-[100dvh]' : 'h-screen')}>
      {/* 桌面:侧栏展开时把控制条浮在侧栏左上角(CSS 固定定位,与侧栏同层)。
          侧栏收起时它落进右侧内容区自己的标题栏(见下方 TitleBar)。 */}
      {sidebar != null && sidebarVisible && !isNarrow && (
        <div className="fixed left-2 top-2 z-40">
          {sidebarControls}
        </div>
      )}

      {/* 窄屏:抽屉打开时页面上盖一层遮罩,点它收起抽屉(触屏的常见手势)。 */}
      {sidebar != null && isNarrow && narrowSidebarOpen && (
        <div
          aria-hidden="true"
          onClick={() => setNarrowSidebarOpen(false)}
          className="fixed inset-0 z-40 bg-[hsl(var(--surface-shadow-strong)/0.42)] backdrop-blur-[1px]"
        />
      )}

      {sidebar != null && (
        <aside
          className={cn(
            // 这块常驻侧栏刻意不用 backdrop-blur：桌面形态下它背后只有 .app-shell / body 的平整
            // 纯色，blur 对纯色是恒等变换；而它面积大、桌面形态下常驻，整屏模糊
            // 只有开销没有观感收益。窄屏抽屉复用同一 className，靠 88% 不透明底色已足够可读。
            // 不变量见 MainLayout.test.tsx（含源码级契约）。
            'overflow-hidden bg-[hsl(var(--sidebar-bg))]',
            isNarrow
              // 抽屉盖住整个视口高度；控制条复制在抽屉内部（见下），否则被遮罩挡住。
              ? 'fixed inset-y-0 left-0 z-50 w-[92vw] max-w-96 shadow-[18px_0_44px_-30px_hsl(var(--surface-shadow-strong)/0.6)]'
              : 'relative shrink-0 border-r border-[hsl(var(--layout-divider))]',
            sidebarResizing || sidebarSnapping ? 'transition-none' : 'transition-[width,opacity,transform] duration-slow ease-motion-in-out',
          )}
          style={isNarrow
            ? {
                transform: narrowSidebarOpen ? 'translateX(0)' : 'translateX(-101%)',
                opacity: narrowSidebarOpen ? 1 : 0,
                visibility: narrowSidebarOpen ? 'visible' : 'hidden',
              }
            : {
                width: sidebarCollapsed ? 0 : sidebarWidth,
                opacity: sidebarCollapsed ? 0 : 1,
                transitionDuration: sidebarInstant ? '0ms' : undefined,
              }}
          aria-hidden={isNarrow ? !narrowSidebarOpen : sidebarCollapsed}
        >
          <div
            className="relative z-10 flex h-full flex-col"
            style={isNarrow ? undefined : { width: sidebarWidth }}
          >
            {/* 窄屏:抽屉盖住了标题栏,收起按钮必须放在抽屉内部才点得到。
                只在抽屉打开时渲染这一份 —— 关着时标题栏那份才是唯一入口，
                避免同名按钮在 DOM 里出现两次。Sidebar 自身的顶部留白(pt-11)
                正好让出这一条控制区。 */}
            {isNarrow && narrowSidebarOpen && (
              <div className="absolute left-2 top-2 z-40">
                {sidebarControls}
              </div>
            )}
            {sidebar}
          </div>
          {/* 窄屏不做拖拽改宽:抽屉宽度由视口决定。 */}
          {!isNarrow && (
            <div
              className="group absolute inset-y-0 -right-1 z-20 w-2 cursor-col-resize"
              onMouseDown={handleSidebarMouseDown}
              onDoubleClick={handleSidebarDoubleClick}
              role="separator"
              aria-orientation="vertical"
              aria-label="调整侧栏宽度（双击恢复推荐宽度）"
            >
              {/* 高亮线必须与侧栏 `border-r` 同高：此前上下各让出
                  `--radius-content`，激活时两端会露出未高亮的 1px 底边，
                  看起来像「亮线断了一截」。拖拽中用更实的强调色，指针滑出
                  8px 手柄范围也不会丢掉激活态。 */}
              <div
                className={cn(
                  'absolute inset-y-0 left-1/2 w-px -translate-x-1/2 rounded-full transition-all duration-normal',
                  sidebarResizing ? 'bg-primary/45' : 'bg-transparent group-hover:bg-primary/22',
                )}
              />
            </div>
          )}
        </aside>
      )}

      {/*
        外层容器的底色是 **窗口面**：内容面左侧圆角缺口里露出来的就是它。
        侧栏与内容面依次更亮，窗口面最深 —— 把这两层摆反的话，浮起的观感会完全消失。
      */}
      <div className="relative flex min-w-0 flex-1 bg-[hsl(var(--chrome-bg))]">
        <section
          data-content-surface
          data-floats={String(contentFloats)}
          /*
            侧栏展开时内容面与侧栏**共边**：这条边只由侧栏的 `border-r` 一条线表达，
            内容面不再投影（`globals.css` 里 `[data-sidebar-docked='true']` 关掉
            `shadow-elevation-content`）。两处都画的话，侧栏 1px 实线 + 内容面 0.5px
            描边会叠在同一条 x 上，读作「重线 + 重影」。
          */
          data-sidebar-docked={String(sidebarDocked)}
          /*
            内容面 = **表面种子本身**（`--background`），不是抬高档。Codex 的
            `_MainContentSurface_[data-app-shell-main-surface=default]` 取的就是
            `--color-surface`（= 表面种子），抬高那档（`elevatedPrimary`）留给
            composer 这类真正「浮起来的控件」。用反的后果在深色下最明显：侧栏与
            内容面会差出 30 级（实测 Codex 只有 1 级），侧栏看着像个洞。

            左侧圆角只在 `data-floats` 成立时切（见 globals.css）：窗口化桌面壳里
            内容面浮在窗框上，左上/左下两角让出窗口面；最大化/浏览器/窄屏一律直角。
          */
          className="content-surface-root relative flex min-w-0 flex-1 flex-col bg-[hsl(var(--background))] shadow-elevation-content"
        >
          <div className="content-surface flex min-h-0 flex-1 flex-col overflow-hidden">
            {/*
              标题栏属于内容区，不跨侧栏 —— 侧栏展开时控制条浮在侧栏左上角（见上）。
              与 Codex 的「全宽 caption」不同：这里回到左右两栏的旧构图，标题栏
              只在右栏顶部，窗口拖拽也只在右栏这一条。
            */}
            <TitleBar
              leftContent={controlsInTitleBar ? sidebarControls : undefined}
              rightContent={headerContent}
              projectOpenPath={projectOpenPath}
              sidePanelAvailable={sidePanelAvailable}
              todos={todos}
            />

            <main className="relative z-10 flex min-h-0 flex-1 overflow-hidden bg-[hsl(var(--background))]">
              {/* 窄屏下聊天列不再要求最小宽度,否则 420px 视口里会被挤出横向滚动。 */}
              <div
                ref={conversationPaneRef}
                data-conversation-pane
                /*
                  摘要面板的内联面就浮在这一列里（绝对定位、右对齐），所以这一列
                  必须是定位上下文。shift 档「正文列左移」由 CSS 变量
                  `--summary-content-shift` 表达（写在下面），由正文列自己施加 ——
                  对话列本身不缩窄，滚动条因此留在最右侧。
                */
                className={cn(
                  'relative flex flex-1 flex-col bg-[hsl(var(--background))]',
                  isNarrow ? 'min-w-0' : 'min-w-110',
                )}
                /*
                  摘要面板只在有项目的对话里存在（SummaryPanelSurface 以 projectPath 判空）。
                  没有项目时面板不渲染，位移也必须归零，否则切换到一个无项目的对话后
                  正文列仍带着上一个会话「钉住」留下的左移，右侧留下一块空白。
                */
                style={{ '--summary-content-shift': `${projectOpenPath ? summaryView.contentShift : 0}px` } as CSSProperties}
              >
                <ConversationFullViewHost
                  active={conversationSurfaceActive}
                  slotElement={sidePanelSlotElement}
                >
                  {children}
                  <SummaryPanelSurface projectPath={projectOpenPath} todos={todos} />
                </ConversationFullViewHost>
                {terminalDock}
              </div>
              <SidePanel
                projectPath={sidePanelProjectPath}
                scopeId={sidePanelScopeId}
                isVisible={sidePanelAvailable}
                contentSlotRef={setSidePanelSlotElement}
              />
            </main>
          </div>
        </section>
      </div>
    </div>
  );
}
