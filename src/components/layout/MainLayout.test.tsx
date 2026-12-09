// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ReactNode } from 'react';

import { MainLayout } from './MainLayout';
import { useDaemonConnectionStore } from '../../stores/daemonConnectionStore';
import { useShellLayoutStore } from '../../stores/shellLayoutStore';
import { useSummaryPanelStore } from '../../stores/summaryPanelStore';

const titleBarProps: Record<string, unknown>[] = [];
const sidePanelProps: Record<string, unknown>[] = [];

const windowState = vi.hoisted(() => ({ maximized: false }));

const sidePanelStoreState = vi.hoisted(() => ({
  isOpen: true,
  isExpanded: false,
  conversationActive: false,
}));

// selector 用真实现(importOriginal):mock 复制派生逻辑会让断言与实现同源,
// 实现改了测试还在按旧口径通过。useSidePanelStore 也要用真 hook(useSyncExternalStore)
// 承载 mock 状态 —— 纯函数 mock 不消耗 hook 槽位,「条件式调用 store hook」这类
// 违规在本文件会静默通过(回归见 2026-10-24 二次 review)。
vi.mock('../../stores/sidePanelStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/sidePanelStore')>();
  const { useSyncExternalStore } = await import('react');
  const subscribeNoop = () => () => {};
  return {
    useSidePanelStore: (selector: (state: typeof sidePanelStoreState) => unknown) =>
      selector(useSyncExternalStore(subscribeNoop, () => sidePanelStoreState)),
    selectConversationSurfaceActive: actual.selectConversationSurfaceActive,
  };
});

vi.mock('../../hooks/useWindowMaximized', () => ({
  useWindowMaximized: () => windowState.maximized,
}));

vi.mock('./TitleBar', () => ({
  TitleBar: (props: Record<string, unknown>) => {
    titleBarProps.push(props);
    return <div data-testid="title-bar">{props.leftContent as ReactNode}</div>;
  },
}));

vi.mock('../workspace/SidePanel', () => ({
  SidePanel: (props: Record<string, unknown>) => {
    sidePanelProps.push(props);
    return <div data-testid="side-panel" data-visible={String(props.isVisible)} />;
  },
}));

// 摘要面板的内联面浮在对话列里；这里只关心它挂没挂上、对话列让没让位，
// 面板自身的渲染归 SummaryPanelSurface.test.tsx。
vi.mock('../workspace/review/SummaryPanelSurface', () => ({
  SummaryPanelSurface: ({ projectPath }: { projectPath?: string | null }) => (
    <div data-testid="summary-panel-surface" data-project={String(projectPath)} />
  ),
}));

/** 标题栏里那条控制条（收起侧栏 + 后退/前进 + 附件）的容器。 */
function controlsHost(): HTMLElement | null {
  return document.querySelector('[data-testid="title-bar"]');
}

describe('MainLayout', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    // jsdom 没有 ResizeObserver:完整视图对话宿主按它跟随 slot 尺寸(AgentPanel 同款 stub)。
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 820 });
    // 默认代表「桌面壳 + 窗口化」:内容面浮起成立的那一种形态,其余形态各自覆盖。
    useDaemonConnectionStore.setState({ hostForm: 'desktop' });
    // 侧栏收起/抽屉开合现在是布局 store 里的全局状态（可绑定命令要用），
    // 用例之间必须复位，否则前一个用例点过「收起侧栏」会漏给后面的用例。
    useShellLayoutStore.setState({ sidebarCollapsed: false, narrowSidebarOpen: false });
    // 摘要面板的档位来自测量值：测试里没有排版，得手动给一份，
    // 否则永远停在 overlay（面板挂标题栏浮层）。
    useSummaryPanelStore.getState().reset();
    windowState.maximized = false;
    sidePanelStoreState.isOpen = true;
    sidePanelStoreState.isExpanded = false;
    sidePanelStoreState.conversationActive = false;
  });

  afterEach(() => {
    titleBarProps.length = 0;
    sidePanelProps.length = 0;
    vi.unstubAllGlobals();
    cleanup();
  });

  it('keeps the title bar inside the content surface, not spanning the sidebar', () => {
    render(
      <MainLayout sidebar={<div>sidebar</div>} headerContent={<span>header</span>}>
        <div>content</div>
      </MainLayout>,
    );

    expect(titleBarProps).toHaveLength(1);
    expect(titleBarProps[0]).not.toHaveProperty('sidebarWidth');
    expect(titleBarProps[0]).not.toHaveProperty('sidebarInstant');
    // 标题栏回到内容区：它属于右侧那一栏，侧栏与它并排，不再被一条全宽顶栏压着。
    const section = document.querySelector('section');
    const titleBar = document.querySelector('[data-testid="title-bar"]');
    expect(section?.contains(titleBar)).toBe(true);
    // 标题栏不是 app-shell 的直接子节点（那是 Codex 化的全宽顶栏形态）。
    const shell = document.querySelector('.app-shell');
    expect(shell?.firstElementChild).not.toBe(titleBar);
    // 也不再往外壳上写分段变量。
    expect((shell as HTMLElement).style.getPropertyValue('--titlebar-split')).toBe('');
  });

  it('侧栏展开时把控制条浮在侧栏左上角，收起后落进内容区标题栏', () => {
    render(
      <MainLayout sidebar={<div>sidebar</div>} headerContent={<span>header</span>}>
        <div>content</div>
      </MainLayout>,
    );

    // 展开：控制条固定定位在窗口左上角，浮在侧栏之上。
    const floating = document.querySelector('.fixed.left-2.top-2');
    expect(floating?.querySelector('button[aria-label="收起侧栏"]')).toBeTruthy();
    // 标题栏里没有那份副本。
    expect(controlsHost()?.contains(document.querySelector('button[aria-label="收起侧栏"]'))).toBe(false);

    fireEvent.click(document.querySelector('button[aria-label="收起侧栏"]')!);

    // 收起：侧栏让出位置，控制条改由标题栏承载（否则窗口左上角空着没入口）。
    expect(document.querySelector('.fixed.left-2.top-2')).toBeNull();
    expect(controlsHost()?.querySelector('button[aria-label="展开侧栏"]')).toBeTruthy();
  });

  it('宽档钉住摘要时把「正文列左移」写成 CSS 变量，并把内联面挂进对话列', () => {
    useSummaryPanelStore.getState().setMetrics({ availableWidth: 1400, contentWidth: 768 });
    useSummaryPanelStore.getState().setPinned(true);

    render(
      <MainLayout sidebar={<div>sidebar</div>} projectOpenPath="D:/project/app">
        <div>content</div>
      </MainLayout>,
    );

    const pane = document.querySelector('[data-conversation-pane]') as HTMLElement;
    // shift 档：正文列左移 -154px。位移交给正文列自己施加（滚动容器保持满宽，
    // 滚动条因此留在最右侧），对话列本身不加内边距、不缩窄。
    expect(pane.style.getPropertyValue('--summary-content-shift')).toBe('-154px');
    expect(pane.style.paddingRight).toBe('');

    const surface = document.querySelector('[data-testid="summary-panel-surface"]');
    // 面板浮在**对话列里面**：它跟正文是同一层的邻居，不能跑到内容面之外。
    expect(surface).toBeTruthy();
    expect(pane.contains(surface)).toBe(true);
  });

  it('空槽够宽（gutter 档）时面板落进空槽，正文不位移', () => {
    useSummaryPanelStore.getState().setMetrics({ availableWidth: 1920, contentWidth: 768 });
    useSummaryPanelStore.getState().setPinned(true);

    render(
      <MainLayout sidebar={<div>sidebar</div>} projectOpenPath="D:/project/app">
        <div>content</div>
      </MainLayout>,
    );

    const pane = document.querySelector('[data-conversation-pane]') as HTMLElement;
    expect(pane.style.getPropertyValue('--summary-content-shift')).toBe('0px');
    expect(document.querySelector('[data-testid="summary-panel-surface"]')).toBeTruthy();
  });

  it('无项目的对话即使面板仍钉住也不保留右侧空白（位移归零）', () => {
    // 用户在上一个有项目的对话里把摘要钉住（shift 档，正文列左移），
    // 再切到一个没有项目的对话：面板因无 projectPath 不渲染，位移也必须归零，
    // 否则右侧会留下一块永远没有内容的空白。
    useSummaryPanelStore.getState().setMetrics({ availableWidth: 1400, contentWidth: 768 });
    useSummaryPanelStore.getState().setPinned(true);

    render(
      <MainLayout sidebar={<div>sidebar</div>} projectOpenPath={null}>
        <div>content</div>
      </MainLayout>,
    );

    const pane = document.querySelector('[data-conversation-pane]') as HTMLElement;
    expect(pane.style.getPropertyValue('--summary-content-shift')).toBe('0px');
    // 面板拿到的 projectPath 为 null（真实组件据此不渲染），
    // 且位移已归零 —— 二者共同保证右侧不再留白。
    const surface = document.querySelector('[data-testid="summary-panel-surface"]') as HTMLElement;
    expect(surface.dataset.project).toBe('null');
  });

  it('routes the sidebar accessory into the floating control strip, not the title bar copy', () => {
    render(
      <MainLayout
        sidebar={<div>sidebar</div>}
        sidebarAccessory={<button>更新</button>}
      >
        <div>content</div>
      </MainLayout>,
    );

    const toggle = document.querySelector('button[aria-label="收起侧栏"]');
    const update = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === '更新',
    );

    // 更新入口与导航控件同属「全局」一类，一起落在浮在侧栏左上角的控制条里。
    expect(toggle).toBeTruthy();
    expect(update).toBeTruthy();
    expect(update?.parentElement).toBe(toggle?.parentElement);
    expect(controlsHost()?.contains(update!)).toBe(false);
  });

  it('renders navigation controls beside the sidebar toggle', () => {
    const onBack = vi.fn();
    const onForward = vi.fn();

    render(
      <MainLayout
        sidebar={<div>sidebar</div>}
        titleBarNavigation={{
          canGoBack: true,
          canGoForward: false,
          onBack,
          onForward,
        }}
      >
        <div>content</div>
      </MainLayout>,
    );

    const toggle = document.querySelector('button[aria-label="收起侧栏"]');
    const back = document.querySelector('button[aria-label="后退"]') as HTMLButtonElement | null;
    const forward = document.querySelector('button[aria-label="前进"]') as HTMLButtonElement | null;

    expect(toggle).toBeTruthy();
    expect(back).toBeTruthy();
    expect(forward?.disabled).toBe(true);
    expect(back?.parentElement?.parentElement).toBe(toggle?.parentElement);

    fireEvent.click(back!);
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(onForward).not.toHaveBeenCalled();
  });

  it('renders the sidebar as its own panel on the chrome, without backdrop blur', () => {
    render(
      <MainLayout sidebar={<div>sidebar</div>}>
        <div>content</div>
      </MainLayout>,
    );

    const sidebar = document.querySelector('aside');

    // 这是不变量，不是「少写了一个类」：桌面形态下侧栏是 `relative shrink-0`（MainLayout.tsx），
    // 背后只有 .app-shell 的窗口面与 body 的平整纯色。backdrop-filter 作用在纯色上是
    // 恒等变换，侧栏上挂 blur 只有开销没有观感收益 —— 与 PI-Desktop 一致，本仓库把
    // 「**常驻布局表面**（尤其大面积）不得使用 backdrop-filter」当作不变量；
    // 一次性短命浮层、以及滚动容器上的 sticky 头仍可保留（源码契约里列出了唯一豁免）。
    // 侧栏是窗口面之上的第一层面板（窗口面是「窗框」，侧栏与内容面依次更亮）。
    expect(sidebar?.className).toContain('bg-[hsl(var(--sidebar-bg))]');
    expect(sidebar?.className).not.toContain('backdrop-blur');
    // 圆角在**内容面**上（左上/左下），侧栏自己保持直角贴窗口边缘 ——
    // 侧栏若也切圆角，缺口里露出的窗口面会和内容面的缺口连成一条怪异的弧。
    expect(sidebar?.className).not.toContain('rounded-l-xl');
    // 分隔线由侧栏自己的一条 border-r 表达。
    expect(sidebar?.className).toContain('border-r');
    expect(sidebar?.className).toContain('border-[hsl(var(--layout-divider))]');
  });

  it('三道平面各就各位：窗框(窗口面) 最深 < 侧栏 ≈ 内容面 < 抬高档', () => {
    render(
      <MainLayout sidebar={<div>sidebar</div>}>
        <div>content</div>
      </MainLayout>,
    );

    const shell = document.querySelector('.app-shell');
    const section = document.querySelector('section');
    // 内容面外面那层「空气」：圆角缺口与四边留白露出来的就是它。
    const gutter = section?.parentElement;

    // 窗框最深，侧栏与内容面同属「面板」那一档。侧栏仍然走自己的 `--sidebar-bg`
    // 而不是直接复用 `--background` —— 两个 token 当前取同一个值，但语义分开：
    // 以后若要单独调侧栏，改派生即可，消费点不用动。
    // 内容面取表面种子；抬高的 `--surface-1` 留给 composer 这类真正浮起的控件。
    expect(shell?.className).toContain('bg-[hsl(var(--chrome-bg))]');
    expect(gutter?.className).toContain('bg-[hsl(var(--chrome-bg))]');
    expect(section?.className).toContain('bg-[hsl(var(--background))]');
    expect(section?.className).not.toContain('bg-[hsl(var(--surface-1))]');
    expect(section?.className).not.toContain('bg-[hsl(var(--chrome-bg))]');
    // 侧栏走自己的 `--sidebar-bg`。
    const sidebar = document.querySelector('aside');
    expect(sidebar?.className).toContain('bg-[hsl(var(--sidebar-bg))]');
    expect(sidebar?.className).not.toContain('bg-[hsl(var(--background))]');
  });

  it('标题栏不再与任何图标轨共用窗口面：它是内容区自己的一块面板', () => {
    // 旧的全宽顶栏 + 图标轨 L 形窗口面已随外壳回退删除。这里钉住回退结果：
    // TitleBar 的根元素自带底色与下边线（它属于内容区，不跨侧栏），
    // 源码里也不再出现「不画底色」的写法。
    const source = readFileSync(
      join(process.cwd(), 'src/components/layout/TitleBar.tsx'),
      'utf8',
    );
    expect(source).toContain('bg-[hsl(var(--background))]');
    expect(source).toContain('border-b');
    expect(source).not.toContain('data-titlebar-split-divider');
    expect(source).not.toContain('--titlebar-split');
  });

  // 有意的源码级契约：className 断言只覆盖渲染出来的那个值，只有钉住源码文本才能在评审前拦住
  // 「往常驻布局表面加回 backdrop-blur-*」。口径与 PI-Desktop 一致 —— 常驻大面积表面一律用
  // 不透明/半透明底色表达层次，禁止 backdrop-filter。
  // 唯一豁免：窄屏抽屉打开时的遮罩层那 1px 模糊（一次性短命浮层）。
  it('keeps backdrop-blur off the resident surfaces in the MainLayout source', () => {
    // jsdom 下 import.meta.url 不是 file 地址（见 CodeMuxThread.navActiveSource.test.ts 的说明），
    // 测试根即仓库根，所以按 cwd 拼相对路径读源码，不引入新依赖。
    const source = readFileSync(
      join(process.cwd(), 'src', 'components', 'layout', 'MainLayout.tsx'),
      'utf8',
    );
    // 注释行不算违规（说明文字里允许提到这个 token）。豁免项用「先摘掉 token 再检查」，
    // 而不是「含它就整行免检」—— 否则把 `backdrop-blur-xl` 追加到同一个 className 上，
    // 这条契约就被绕过去了。
    const residentBlurLines = source
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('//'))
      .filter((line) => line.split('backdrop-blur-[1px]').join('').includes('backdrop-blur'));

    expect(residentBlurLines).toEqual([]);
  });

  it('内容面切角只看左边挨着谁：侧栏展开时切左上/左下圆角', () => {
    render(
      <MainLayout sidebar={<div>sidebar</div>}>
        <div>content</div>
      </MainLayout>,
    );

    const section = document.querySelector('section');
    const clipped = section?.querySelector('.content-surface');

    expect(section?.dataset.contentSurface).toBe('true');
    // 侧栏展开 → 内容面左边挨着一整条侧栏，切圆角把窗口面从缺口里露出来，
    // 读作「内容面浮在窗框上」。这是回退前的旧版构图。
    expect(section?.dataset.floats).toBe('true');
    // 外层负责圆角形状 + elevation，内层负责 clip-path —— clip-path 会把阴影一起裁掉。
    expect(section?.className).toContain('content-surface-root');
    expect(section?.className).toContain('shadow-elevation-content');
    expect(clipped).toBeTruthy();
    // 圆角由 clip-path 实现，不再有旧版那两段手写 SVG 弧线。
    expect(section?.querySelectorAll('svg[aria-hidden="true"] path')).toHaveLength(0);
  });

  it('侧栏展开时这条边只画一条线：内容面不投影（避免与侧栏 border-r 叠成重线）', () => {
    render(
      <MainLayout sidebar={<div>sidebar</div>}>
        <div>content</div>
      </MainLayout>,
    );

    const sidebar = document.querySelector('aside');
    const section = document.querySelector('section');

    // 侧栏自己带一条 1px 分隔线。
    expect(sidebar?.className).toContain('border-r');
    expect(sidebar?.className).toContain('border-[hsl(var(--layout-divider))]');
    // 内容面此时**共边**，它的 elevation（0.5px 描边 + 20px 软阴影）会把同一条边
    // 再加粗一遍并糊出一圈重影 —— 由 globals.css 的
    // `.content-surface-root[data-sidebar-docked='true'] { box-shadow: none }` 关掉。
    // 这里钉住那个属性真的被写出来了，否则那条 CSS 规则永远不会命中。
    expect(section?.dataset.sidebarDocked).toBe('true');
  });

  it('侧栏收起后内容面重新投影（左边是窗框，需要 elevation 托起来）', () => {
    render(
      <MainLayout sidebar={<div>sidebar</div>}>
        <div>content</div>
      </MainLayout>,
    );

    fireEvent.click(document.querySelector('button[aria-label="收起侧栏"]')!);

    expect(document.querySelector('section')?.dataset.sidebarDocked).toBe('false');
  });

  it('侧栏收起后内容面左缘就是窗口边缘，不再切角', () => {
    render(
      <MainLayout sidebar={<div>sidebar</div>}>
        <div>content</div>
      </MainLayout>,
    );

    expect(document.querySelector('section')?.dataset.floats).toBe('true');

    fireEvent.click(document.querySelector('button[aria-label="收起侧栏"]')!);

    // 左边没有侧栏了 → 圆角缺口无处可露，直线到底。
    expect(document.querySelector('section')?.dataset.floats).toBe('false');
  });

  it('浏览器形态不切角（内容面贴满视口）', () => {
    useDaemonConnectionStore.setState({ hostForm: 'browser' });

    render(
      <MainLayout sidebar={<div>sidebar</div>}>
        <div>content</div>
      </MainLayout>,
    );

    expect(document.querySelector('section')?.dataset.floats).toBe('false');
  });

  it('窄屏抽屉形态不切角', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });

    render(
      <MainLayout sidebar={<div>sidebar</div>}>
        <div>content</div>
      </MainLayout>,
    );

    expect(document.querySelector('section')?.dataset.floats).toBe('false');
  });

  it('窗口最大化后不切角', () => {
    windowState.maximized = true;

    render(
      <MainLayout sidebar={<div>sidebar</div>}>
        <div>content</div>
      </MainLayout>,
    );

    expect(document.querySelector('section')?.dataset.floats).toBe('false');
  });

  it('narrow drawer spans the full viewport and carries its own control strip', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });

    render(
      <MainLayout sidebar={<div>sidebar</div>}>
        <div>content</div>
      </MainLayout>,
    );

    // 抽屉在导航发生后会自动收起，所以这里点按钮打开它（模拟用户操作）。
    fireEvent.click(document.querySelector('button[aria-label="展开侧栏"]')!);

    const aside = document.querySelector('aside');
    // 抽屉盖满视口高度：标题栏回到内容区之后，顶部没有一条需要让开的全宽顶栏。
    expect(aside?.className).toContain('inset-y-0');
    expect(aside?.className).not.toContain('top-12');
    // 抽屉盖住了标题栏，所以收起按钮在抽屉内部渲染一份；关抽屉时标题栏那份
    // 才是唯一入口（见下一条用例），同名按钮不会同时出现两次。
    expect(document.querySelectorAll('aside button[aria-label$="侧栏"]')).toHaveLength(1);
    expect(document.querySelectorAll('button[aria-label$="侧栏"]')).toHaveLength(1);
  });

  it('narrow drawer closed leaves the sidebar toggle in the content title bar only', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });

    render(
      <MainLayout sidebar={<div>sidebar</div>}>
        <div>content</div>
      </MainLayout>,
    );

    expect(document.querySelectorAll('aside button[aria-label$="侧栏"]')).toHaveLength(0);
    expect(controlsHost()?.querySelector('button[aria-label="展开侧栏"]')).toBeTruthy();
    expect(document.querySelectorAll('button[aria-label$="侧栏"]')).toHaveLength(1);
  });

  it('keeps the sidebar width fixed when the window is maximized or restored', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    const { unmount } = render(
      <MainLayout sidebar={<div>sidebar</div>}>
        <div>content</div>
      </MainLayout>,
    );

    const sidebar = document.querySelector('aside') as HTMLElement;
    const initialWidth = sidebar.style.width;
    expect(initialWidth).toBe('300px');

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1920 });
    window.dispatchEvent(new Event('resize'));
    expect(sidebar.style.width).toBe(initialWidth);

    unmount();
  });

  it('resizes the sidebar by pointer delta, so the divider never jumps on drag start', () => {
    render(
      <MainLayout sidebar={<div>sidebar</div>}>
        <div>content</div>
      </MainLayout>,
    );

    const sidebar = document.querySelector('aside') as HTMLElement;
    expect(sidebar.style.width).toBe('300px');

    // 拖拽按增量计算：按下不移动时宽度必须纹丝不动。指针落在分隔线上时
    // clientX ≈ 300（侧栏左缘就是窗口边缘）。
    const handle = sidebar.querySelector('.cursor-col-resize') as HTMLElement;
    fireEvent.mouseDown(handle, { clientX: 300 });
    fireEvent.mouseMove(document, { clientX: 300 });
    expect(sidebar.style.width).toBe('300px');

    fireEvent.mouseMove(document, { clientX: 340 });
    expect(sidebar.style.width).toBe('340px');

    fireEvent.mouseUp(document);
    fireEvent.mouseMove(document, { clientX: 500 });
    expect(sidebar.style.width).toBe('340px');
  });

  it('snaps the sidebar to the recommended width on double-click without animating', () => {
    render(
      <MainLayout sidebar={<div>sidebar</div>}>
        <div>content</div>
      </MainLayout>,
    );

    const sidebar = document.querySelector('aside') as HTMLElement;
    const handle = sidebar.querySelector('.cursor-col-resize') as HTMLElement;
    fireEvent.doubleClick(handle);

    expect(sidebar.style.width).toBe('280px');
    // 恢复推荐宽度不播放 transition：落定这一帧必须是 transition-none。
    expect(sidebar.className).toContain('transition-none');
    expect(
      JSON.parse(localStorage.getItem('codemux-layout-preferences') ?? '{}').sidebarWidth,
    ).toBe(280);
  });

  it('highlights the whole sidebar divider while interacting, including its ends', () => {
    render(
      <MainLayout sidebar={<div>sidebar</div>}>
        <div>content</div>
      </MainLayout>,
    );

    const sidebar = document.querySelector('aside') as HTMLElement;
    const handle = sidebar.querySelector('.cursor-col-resize') as HTMLElement;
    const highlight = handle.firstElementChild as HTMLElement;
    // 与侧栏 border-r 同高：上下若让出 radius-content，激活时两端会露出
    // 未高亮的底边，看起来像「亮线断了一截」。
    expect(highlight.className).toContain('inset-y-0');
    expect(highlight.className).not.toContain('top-[var(--radius-content)]');
    expect(highlight.className).toContain('group-hover:bg-primary/22');

    fireEvent.mouseDown(handle, { clientX: 300 });
    expect(highlight.className).toContain('bg-primary/45');

    fireEvent.mouseUp(document);
    expect(highlight.className).not.toContain('bg-primary/45');
  });

  it('keeps the side panel mounted while settings only hide it', () => {
    render(
      <MainLayout sidePanelAvailable={false}>
        <div>content</div>
      </MainLayout>,
    );

    expect(document.querySelector('[data-testid="side-panel"]')?.getAttribute('data-visible')).toBe('false');
  });

  it('完整视图对话 surface:拿到 slot 后宿主浮起,退出后回落为普通布局', () => {
    sidePanelStoreState.isExpanded = true;
    sidePanelStoreState.conversationActive = true;
    // 每次都渲染新元素:同一个元素引用会让 React bail out,收不到 store 变化。
    const tree = () => (
      <MainLayout sidebar={<div>sidebar</div>}>
        <div data-testid="conversation-content">content</div>
      </MainLayout>
    );
    const { rerender } = render(tree());

    // SidePanel 的内容区(slot)元素没到之前,宿主保持普通布局,对话仍在对话列里。
    const host = () => document.querySelector('[data-conversation-full-view-host]') as HTMLElement;
    expect(host().dataset.conversationFullViewHost).toBe('idle');
    expect(host().contains(document.querySelector('[data-testid="conversation-content"]'))).toBe(true);

    // SidePanel 经 contentSlotRef 把 slot 元素交给布局层 —— 宿主随即浮起盖住 slot。
    const contentSlotRef = sidePanelProps.at(-1)?.contentSlotRef as
      | ((element: HTMLDivElement | null) => void)
      | undefined;
    expect(typeof contentSlotRef).toBe('function');
    act(() => contentSlotRef?.(document.createElement('div')));
    expect(host().dataset.conversationFullViewHost).toBe('active');
    expect(host().className).toContain('fixed');

    // 退出对话 surface(切回面板标签)后回落,对话内容不重挂载。
    sidePanelStoreState.conversationActive = false;
    rerender(tree());
    expect(host().dataset.conversationFullViewHost).toBe('idle');
    expect(host().className).not.toContain('fixed');
    expect(host().contains(document.querySelector('[data-testid="conversation-content"]'))).toBe(true);
  });

  it('面板不可见时(设置页等视图)对话 surface 不浮起', () => {
    sidePanelStoreState.isExpanded = true;
    sidePanelStoreState.conversationActive = true;

    render(
      <MainLayout sidePanelAvailable={false} sidebar={<div>sidebar</div>}>
        <div>content</div>
      </MainLayout>,
    );

    const contentSlotRef = sidePanelProps.at(-1)?.contentSlotRef as
      | ((element: HTMLDivElement | null) => void)
      | undefined;
    act(() => contentSlotRef?.(document.createElement('div')));

    const host = document.querySelector('[data-conversation-full-view-host]') as HTMLElement;
    expect(host.dataset.conversationFullViewHost).toBe('idle');
  });

  it('sidePanelAvailable 从 true 切到 false 不产生条件式 hook(回归)', () => {
    sidePanelStoreState.isExpanded = true;
    sidePanelStoreState.conversationActive = true;
    const tree = (available: boolean) => (
      <MainLayout sidePanelAvailable={available} sidebar={<div>sidebar</div>}>
        <div>content</div>
      </MainLayout>
    );
    const { rerender } = render(tree(true));

    // app → 设置页:MainLayout 常驻挂载,sidePanelAvailable 变 false 时 hook 数量必须
    // 不变。曾经的 `sidePanelAvailable && useSidePanelStore(...)` 短路写法会让 React
    // 直接抛「Rendered fewer hooks than expected」——首渲染就传 false 的用例拦不住它。
    expect(() => rerender(tree(false))).not.toThrow();

    const host = document.querySelector('[data-conversation-full-view-host]') as HTMLElement;
    expect(host.dataset.conversationFullViewHost).toBe('idle');
  });

  it('窄屏下对话 surface 不浮起,宿主保持普通布局(spec story 20)', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    sidePanelStoreState.isExpanded = true;
    sidePanelStoreState.conversationActive = true;

    render(
      <MainLayout sidebar={<div>sidebar</div>}>
        <div>content</div>
      </MainLayout>,
    );

    const contentSlotRef = sidePanelProps.at(-1)?.contentSlotRef as
      | ((element: HTMLDivElement | null) => void)
      | undefined;
    act(() => contentSlotRef?.(document.createElement('div')));

    // 宽屏进入完整视图后缩到窄屏:面板本就全宽覆盖内容区,宿主不得 fixed 浮起,
    // 否则对话层与全宽面板互相叠盖且「恢复面宽」入口在窄屏隐藏、无法退出。
    const host = document.querySelector('[data-conversation-full-view-host]') as HTMLElement;
    expect(host.dataset.conversationFullViewHost).toBe('idle');
    expect(host.className).not.toContain('fixed');
  });

  it('把底部终端挂在对话列内、对话宿主之后（不跨到右侧面板）', () => {
    render(
      <MainLayout
        sidebar={<div>sidebar</div>}
        terminalDock={<div data-testid="terminal-dock-marker">dock</div>}
      >
        <div>content</div>
      </MainLayout>,
    );

    const dock = document.querySelector('[data-testid="terminal-dock-marker"]');
    const host = document.querySelector('[data-conversation-full-view-host]');
    const conversationPane = document.querySelector('[data-conversation-pane]');

    expect(dock).toBeTruthy();
    // 必须是对话列的兄弟节点，且在宿主之后 —— 终端只占对话列宽度，右侧面板保持全高。
    expect(dock?.parentElement).toBe(conversationPane);
    expect(host?.nextElementSibling).toBe(dock);
  });
});
