// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { forwardRef, useEffect, useImperativeHandle } from 'react';

import { useAgentStore, type AgentMessage } from '../../../stores/agentStore';
import { registerSkillCommands } from '../../../lib/slashCommands';
import { usePreviewStore } from '../../../stores/previewStore';
import { TooltipProvider } from '../../ui/tooltip';
import { CODEMUX_FORMATTER, CodeMuxComposer, createCodeMuxFormatter, findLatestPendingProposedPlan } from './CodeMuxComposer';

let composerText = '';

// jsdom 没实现 scrollIntoView，而 TriggerMenu 用它把键盘光标行带进视野。
// 单个用例要断言调用时自己换成 vi.fn()。
Element.prototype.scrollIntoView = () => {};

/** 附件列表在 `useAuiState` 里是可控的：默认挂着那张图（与 Attachments 原语的桩一致），
 * 需要验「没有附件时不留空行」的用例把它清空即可。 */
const ATTACHMENT_FIXTURE = {
  id: 'image-1',
  type: 'image',
  name: 'screenshot.png',
  contentType: 'image/png',
  status: { type: 'complete' },
};
let composerAttachments: unknown[] = [ATTACHMENT_FIXTURE];

const lexicalProps: Array<{
  className?: string;
  formatter?: {
    parse: (text: string) => Array<{ kind: string; type?: string; id?: string; label?: string; text?: string }>;
  };
  directiveChip?: React.FC<{
    directiveId: string;
    directiveType: string;
    label: string;
  }>;
  onTextChange?: (text: string) => void;
  onCursorChange?: (offset: number) => void;
}> = [];

const { setComposerTextMock, addAttachmentMock, sendToolResponseMock, composerSendMock, updatePermissionsMock, editorSetTextMock } = vi.hoisted(() => ({
  setComposerTextMock: vi.fn(),
  addAttachmentMock: vi.fn(),
  sendToolResponseMock: vi.fn(),
  composerSendMock: vi.fn(),
  updatePermissionsMock: vi.fn(),
  editorSetTextMock: vi.fn(),
}));

const { captureDesktopScreenMock, hostCapabilitiesState } = vi.hoisted(() => ({
  captureDesktopScreenMock: vi.fn(),
  hostCapabilitiesState: { capture: false },
}));

const capturedPopovers: Array<{
  char?: string;
  adapter?: {
    search?: (query: string) => Array<{ id: string }>;
  };
}> = [];

vi.mock('@assistant-ui/react', () => {
  const passthrough =
    (tag = 'div') =>
    ({ children, ...props }: any) => {
      const Component = tag;
      return <Component {...props}>{typeof children === 'function' ? children([]) : children}</Component>;
    };

  return {
    ComposerPrimitive: {
      Root: passthrough('div'),
      Send: passthrough('button'),
      AttachmentDropzone: passthrough('div'),
      Attachments: ({ children }: any) => (
        <div data-testid="composer-attachments">
          {children({
            attachment: {
              id: 'image-1',
              type: 'image',
              name: 'screenshot.png',
              contentType: 'image/png',
              status: { type: 'complete' },
            },
          })}
        </div>
      ),
      Unstable_TriggerPopoverRoot: passthrough('div'),
      Unstable_TriggerPopover: Object.assign(({ children, ...props }: any) => {
        capturedPopovers.push(props);
        return <div>{typeof children === 'function' ? children([]) : children}</div>;
      }, {
        Directive: () => null,
      }),
      Unstable_TriggerPopoverCategories: passthrough('div'),
      Unstable_TriggerPopoverCategoryItem: passthrough('button'),
      Unstable_TriggerPopoverItems: passthrough('div'),
      Unstable_TriggerPopoverBack: passthrough('button'),
      Unstable_TriggerPopoverItem: passthrough('button'),
    },
    useAui: () => ({
      composer: () => ({
        setText: (text: string) => {
          composerText = text;
          setComposerTextMock(text);
        },
        send: composerSendMock,
        addAttachment: addAttachmentMock,
      }),
    }),
    AttachmentPrimitive: {
      Root: passthrough('div'),
      unstable_Thumb: (props: any) => <img alt="" {...props} />,
      Name: (props: any) => <span {...props}>screenshot.png</span>,
      Remove: passthrough('button'),
    },
    useAuiState: (selector: (state: any) => unknown) =>
      selector({
        composer: { text: composerText, attachments: composerAttachments },
        attachment: {
          id: 'image-1',
          type: 'image',
          name: 'screenshot.png',
          contentType: 'image/png',
          status: { type: 'complete' },
          content: [{ type: 'image', image: 'data:image/png;base64,abc123' }],
        },
      }),
  };
});

vi.mock('./CodeMuxLexicalComposerInput', () => ({
  CodeMuxLexicalComposerInput: forwardRef((props: any, ref: any) => {
    lexicalProps.push(props);
    const onTextChangeRef = { current: props.onTextChange };
    onTextChangeRef.current = props.onTextChange;
    const onCursorChangeRef = { current: props.onCursorChange };
    onCursorChangeRef.current = props.onCursorChange;

    useImperativeHandle(ref, () => ({
      getText: () => composerText,
      setText: (text: string) => {
        editorSetTextMock(text);
        composerText = text;
        onTextChangeRef.current?.(text);
        onCursorChangeRef.current?.(text.length);
      },
      send: () => {
        setComposerTextMock(composerText);
        composerSendMock();
      },
      focus: () => {},
      reset: () => {
        composerText = '';
        onTextChangeRef.current?.('');
        onCursorChangeRef.current?.(0);
      },
    }));

    useEffect(() => {
      onTextChangeRef.current?.(composerText);
      onCursorChangeRef.current?.(composerText.length);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const Chip = props.directiveChip;
    return (
      <div
        className={props.className}
        data-testid="lexical-composer-input"
        onPaste={props.onPaste}
        onKeyDownCapture={props.onKeyDownCapture}
      >
        <div className="aui-lexical-input" />
        <div className="aui-lexical-placeholder">{props.placeholder}</div>
        {Chip ? (
          <>
            <Chip directiveId="src/App.tsx" directiveType="file" label="App.tsx" />
            <Chip directiveId="review" directiveType="command" label="review" />
          </>
        ) : null}
      </div>
    );
  }),
}));

vi.mock('../../../lib/facades/daemon-facade', () => ({
  daemonFacade: {
    session: {
      updatePermissions: updatePermissionsMock,
      respondToInteractive: sendToolResponseMock,
    },
  },
}));

vi.mock('../../../lib/facades/shell-facade', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/facades/shell-facade')>(
    '../../../lib/facades/shell-facade',
  );
  return {
    ...actual,
    shellFacade: {
      ...actual.shellFacade,
      captureDesktopScreen: captureDesktopScreenMock,
    },
  };
});

// 手动贴屏入口已合并进 + 菜单:测试用它控制 computer.capture 能力的有无。
vi.mock('../../../hooks/useHostCapabilities', async () => {
  const { capabilitiesForHost } = await vi.importActual<
    typeof import('../../../lib/host/host-capabilities')
  >('../../../lib/host/host-capabilities');
  return {
    useHostCapabilities: () => {
      const base = capabilitiesForHost('browser');
      return {
        ...base,
        has: (id: string) => (id === 'computer.capture' ? hostCapabilitiesState.capture : base.has(id)),
      };
    },
  };
});


const pendingQuestionEvents: AgentMessage[] = [
  {
    kind: 'ask_user_question',
    data: {
      tool_use_id: 'question-1',
      questions: [{
        header: '审批',
        question: '允许读取 Codex 官方手册吗？',
        options: [
          { label: '是', description: '继续读取文档。' },
          { label: '否', description: '跳过这一步。' },
        ],
      }],
    },
  },
];

const answeredQuestionEvents: AgentMessage[] = [
  ...pendingQuestionEvents,
  {
    kind: 'tool_result',
    data: {
      type: 'user',
      uuid: 'tool-result-1',
      session_id: 'session-1',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'question-1', content: '是' }],
      },
      parent_tool_use_id: null,
    } as any,
  },
];

describe('CodeMuxComposer', () => {
  afterEach(() => {
    lexicalProps.length = 0;
    capturedPopovers.length = 0;
    composerText = '';
    composerAttachments = [ATTACHMENT_FIXTURE];
    setComposerTextMock.mockClear();
    addAttachmentMock.mockClear();
    sendToolResponseMock.mockReset();
    composerSendMock.mockClear();
    updatePermissionsMock.mockReset();
    editorSetTextMock.mockClear();
    captureDesktopScreenMock.mockReset();
    hostCapabilitiesState.capture = false;
    useAgentStore.setState({ events: {}, forceStopped: {}, pendingComposerRestore: {} });
    usePreviewStore.setState({ treeRoot: null, rootTrees: [] });
    registerSkillCommands([]);
    cleanup();
  });

  it('serializes Codex skill directives with the complete SKILL.md path', () => {
    const result = CODEMUX_FORMATTER.serialize({
      id: 'superpowers:brainstorming',
      type: 'command',
      label: '/superpowers:brainstorming',
      metadata: {
        category: 'skill',
        agentKind: 'codex',
        filePath: 'C:\\Users\\94910\\.codex\\superpowers\\skills\\brainstorming',
      },
    });

    expect(result).toBe('[$superpowers:brainstorming](C:\\Users\\94910\\.codex\\superpowers\\skills\\brainstorming\\SKILL.md) ');
  });

  it('preserves the Codex skill path after directive text is parsed again', () => {
    const skillPath = 'C:\\Users\\94910\\.codex\\superpowers\\skills\\brainstorming';
    registerSkillCommands([{
      name: 'superpowers:brainstorming',
      description: 'Brainstorming',
      apps: { claude: true, codex: true, gemini: false, opencode: false, pi: false },
      diskPath: skillPath,
    }]);
    const formatter = createCodeMuxFormatter('codex');
    const segments = formatter.parse('[$superpowers:brainstorming](C:\\Users\\94910\\.codex\\superpowers\\skills\\brainstorming\\SKILL.md)');
    const mention = segments.find((segment) => segment.kind === 'mention');

    expect(mention && formatter.serialize({
      id: mention.id,
      type: mention.type,
      label: mention.label,
    })).toBe('[$superpowers:brainstorming](C:\\Users\\94910\\.codex\\superpowers\\skills\\brainstorming\\SKILL.md) ');
  });

  it('keeps Claude Code skill directives using the command name', () => {
    const result = CODEMUX_FORMATTER.serialize({
      id: 'superpowers:brainstorming',
      type: 'command',
      label: '/superpowers:brainstorming',
      metadata: {
        category: 'skill',
        agentKind: 'claude_code',
        filePath: 'C:\\Users\\94910\\.codex\\superpowers\\skills\\brainstorming',
      },
    });

    expect(result).toBe('[$superpowers:brainstorming](superpowers:brainstorming) ');
  });

  it('aligns the Lexical placeholder with the editable input and removes the inner input frame', () => {
    const { container } = render(<CodeMuxComposer sessionId="session-1" />);

    const className = lexicalProps[0]?.className ?? '';

    // 宽度由共享内容列决定；composer 不再自带额外 overhang，否则首页与会话页
    // 会因为父列内边距不同而出现宽度跳变。
    expect((container.firstElementChild as HTMLElement | null)?.style.maxWidth).toBe('');
    expect(className).toContain('relative');
    expect(className).toContain('[&_.aui-lexical-input]:px-2');
    expect(className).toContain('[&_.aui-lexical-input]:py-1');
    expect(className).toContain('[&_.aui-lexical-placeholder]:left-2');
    expect(className).toContain('[&_.aui-lexical-placeholder]:top-1');
    expect(className).toContain('[&_.aui-lexical-input]:border-0');
    expect(className).toContain('[&_.aui-lexical-input]:shadow-none');
    expect(className).toContain('[&_.aui-lexical-input]:ring-0');
  });

  it('draws its own elevated surface with the composer radius', () => {
    const { container } = render(<CodeMuxComposer sessionId="session-1" />);

    const root = container.querySelector('.aui-composer-root') as HTMLElement;
    // composer 永远自己画那块面：圆角 + 抬高档底色 + 描边式投影。
    // （上下文条是发送框**上方**独立的一排、间距 40px，不与它共用外壳，
    //  所以这里不需要「外壳已画好」的 embedded 变体。）
    expect(root.className).toContain('rounded-xl');
    expect(root.className).toContain('bg-[hsl(var(--surface-1))]');
    expect(root.className).toContain('shadow-elevation-prominent');
  });

  it('renders file mention chips with a file icon', () => {
    const { container } = render(<CodeMuxComposer sessionId="session-1" />);

    const chipLabel = screen.getByText('App.tsx');
    const chip = chipLabel.closest('[data-directive-type="file"]');

    expect(chip).toBeTruthy();
    // Now file chips have a leading file icon
    const icon = chip?.querySelector('svg.lucide-file');
    expect(icon).toBeTruthy();
  });

  it('renders slash command chips with the command directive treatment', () => {
    render(<CodeMuxComposer sessionId="session-1" />);

    const chip = screen.getByText('review').closest('[data-directive-type="command"]');

    expect(chip).toBeTruthy();
    expect(chip?.className).toContain('codemux-directive-command');
  });

  it('does not render assistant-ui unstable trigger popovers', () => {
    render(<CodeMuxComposer sessionId="session-1" />);

    expect(capturedPopovers).toHaveLength(0);
  });

  it('restores rewound text into an empty composer and clears the request', async () => {
    render(<CodeMuxComposer sessionId="session-restore" />);

    await act(async () => {
      useAgentStore.setState((state) => ({
        pendingComposerRestore: { ...state.pendingComposerRestore, 'session-restore': { text: '回退的文本', images: [] } },
      }));
    });

    await waitFor(() => expect(editorSetTextMock).toHaveBeenCalledWith('回退的文本'));
    await waitFor(() =>
      expect(useAgentStore.getState().pendingComposerRestore['session-restore']).toBeUndefined(),
    );
  });

  it('enables send after rewound text is restored into the composer', async () => {
    render(<CodeMuxComposer sessionId="session-restore" />);

    await act(async () => {
      useAgentStore.setState((state) => ({
        pendingComposerRestore: { ...state.pendingComposerRestore, 'session-restore': { text: '回退的文本', images: [] } },
      }));
    });

    await waitFor(() => expect(editorSetTextMock).toHaveBeenCalledWith('回退的文本'));

    const sendButton = screen.getByRole('button', { name: '发送' }) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(false);
  });

  it('restores rewound image attachments into an empty composer', async () => {
    const fetchMock = vi.fn(async () => ({
      blob: async () => new Blob(['fake-image-bytes'], { type: 'image/png' }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      render(<CodeMuxComposer sessionId="session-restore-image" />);

      await act(async () => {
        useAgentStore.setState((state) => ({
          pendingComposerRestore: {
            ...state.pendingComposerRestore,
            'session-restore-image': {
              text: '',
              images: [{
                type: 'image' as const,
                name: 'screen.png',
                mediaType: 'image/png',
                dataUrl: 'data:image/png;base64,abc123',
              }],
            },
          },
        }));
      });

      await waitFor(() => expect(addAttachmentMock).toHaveBeenCalledTimes(1));
      const restored = addAttachmentMock.mock.calls[0][0] as File;
      expect(restored.name).toBe('screen.png');
      expect(restored.type).toBe('image/png');
      expect(fetchMock).toHaveBeenCalledWith('data:image/png;base64,abc123');
      expect(useAgentStore.getState().pendingComposerRestore['session-restore-image']).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('fills the empty-input send button with the inverted ink pole, not a surface hole', () => {
    // 夹具默认挂着一张附件(hasInput 为真),这里清空才是「真的空输入」。
    composerAttachments = [];
    render(<CodeMuxComposer sessionId="session-empty-send" />);

    const sendButton = screen.getByRole('button', { name: '发送' });
    expect((sendButton as HTMLButtonElement).disabled).toBe(true);
    // 深色下 `--surface-3`(#232323) 比输入框(#2f2f2f)还深,读成一个洞。
    expect(sendButton.className).toContain('bg-foreground');
    expect(sendButton.className).not.toContain('surface-3');
  });

  it('does not overwrite non-empty composer text with restored rewind text', async () => {
    render(<CodeMuxComposer sessionId="session-keep" />);
    composerText = '已有草稿';
    editorSetTextMock.mockClear();

    await act(async () => {
      useAgentStore.setState((state) => ({
        pendingComposerRestore: {
          ...state.pendingComposerRestore,
          'session-keep': {
            text: '回退的文本',
            images: [{ type: 'image' as const, name: 'screen.png', mediaType: 'image/png', dataUrl: 'data:image/png;base64,abc123' }],
          },
        },
      }));
    });

    await waitFor(() =>
      expect(useAgentStore.getState().pendingComposerRestore['session-keep']).toBeUndefined(),
    );
    expect(editorSetTextMock).not.toHaveBeenCalled();
    expect(addAttachmentMock).not.toHaveBeenCalled();
  });

  it('renders the add menu with file attachment for Claude Code', () => {
    render(<CodeMuxComposer sessionId="session-1" agentKind="claude_code" />);

    fireEvent.click(screen.getByRole('button', { name: '添加附件或功能' }));

    expect(screen.getByText('选择文件')).toBeTruthy();
    expect(screen.queryByText('计划模式')).toBeNull();
  });

  it('renders plan mode in the add menu only for Codex', () => {
    render(<CodeMuxComposer sessionId="session-1" agentKind="codex" onActivatePlanMode={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: '添加附件或功能' }));

    expect(screen.getByText('计划模式')).toBeTruthy();
  });

  it('merges desktop capture into the add menu when the host supports it', async () => {
    hostCapabilitiesState.capture = true;
    captureDesktopScreenMock.mockResolvedValue({ image: 'iVBORw0KGgo=', width: 1, height: 1 });
    render(<CodeMuxComposer sessionId="session-1" />);

    // 相机按钮不再单独占位:入口只在 + 菜单里。
    expect(screen.queryByRole('button', { name: '截取桌面贴进会话' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '添加附件或功能' }));
    fireEvent.click(screen.getByRole('button', { name: '截取桌面' }));

    await waitFor(() => expect(captureDesktopScreenMock).toHaveBeenCalledTimes(1));
  });

  it('hides the desktop capture entry when the host lacks the capability', () => {
    render(<CodeMuxComposer sessionId="session-1" />);

    fireEvent.click(screen.getByRole('button', { name: '添加附件或功能' }));

    expect(screen.getByText('选择文件')).toBeTruthy();
    expect(screen.queryByText('截取桌面')).toBeNull();
  });

  it('shows the active plan indicator only for Codex while plan mode is on', () => {
    const onTogglePlanMode = vi.fn();
    const { rerender } = render(
      <CodeMuxComposer sessionId="session-1" agentKind="codex" planMode="off" onTogglePlanMode={onTogglePlanMode} />,
    );

    expect(screen.queryByRole('button', { name: '关闭计划模式' })).toBeNull();

    rerender(<CodeMuxComposer sessionId="session-1" agentKind="codex" planMode="on" onTogglePlanMode={onTogglePlanMode} />);

    fireEvent.click(screen.getByRole('button', { name: '关闭计划模式' }));
    expect(onTogglePlanMode).toHaveBeenCalledTimes(1);
  });

  it('does not show the active plan chip for Claude Code', () => {
    render(
      <CodeMuxComposer sessionId="session-1" agentKind="claude_code" planMode="on" onTogglePlanMode={vi.fn()} />,
    );

    expect(screen.queryByRole('button', { name: '关闭计划模式' })).toBeNull();
  });

  it('renders assistant-ui image attachment previews without a filename label', () => {
    render(<CodeMuxComposer sessionId="session-1" />);

    const list = screen.getByTestId('composer-attachment-list');
    expect(list.className).toContain('flex-wrap');
    expect(list.className).toContain('gap-2');
    expect(screen.getByTestId('composer-attachments')).toBeTruthy();
    const image = screen.getByAltText('screenshot.png') as HTMLImageElement;
    expect(image.src).toBe('data:image/png;base64,abc123');
    expect(screen.queryByText('screenshot.png')).toBeNull();
  });

  it('opens an image preview from composer attachment thumbnails', () => {
    render(<CodeMuxComposer sessionId="session-1" />);

    fireEvent.click(screen.getByRole('button', { name: '预览图片 screenshot.png' }));

    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getAllByAltText('screenshot.png')).toHaveLength(2);
  });

  it('没有附件时不渲染附件条 —— 否则输入框上方会空出一行', () => {
    composerAttachments = [];
    render(<CodeMuxComposer sessionId="session-1" />);

    // 空着也渲染的话，父级 `gap-2` 照样给它一份间距，顶部就多出一条空带。
    expect(screen.queryByTestId('composer-attachment-list')).toBeNull();
    expect(screen.queryByTestId('composer-attachments')).toBeNull();
  });

  it('adds pasted image files as attachments from the Lexical input', () => {
    render(<CodeMuxComposer sessionId="session-1" />);

    const image = new File(['image-bytes'], 'pasted.png', { type: 'image/png' });
    fireEvent.paste(screen.getByTestId('lexical-composer-input'), {
      clipboardData: {
        files: [image],
      },
    });

    expect(addAttachmentMock).toHaveBeenCalledWith(image);
  });

  it('parses slash and file directives for Lexical chips without trigger resources', () => {
    render(<CodeMuxComposer sessionId="session-1" />);

    const segments = lexicalProps[0]?.formatter?.parse('/review @src/App.tsx plain') ?? [];

    expect(segments).toEqual([
      { kind: 'mention', type: 'command', label: 'review', id: 'review' },
      { kind: 'text', text: ' ' },
      { kind: 'mention', type: 'file', label: 'App.tsx', id: 'src/App.tsx' },
      { kind: 'text', text: ' plain' },
    ]);
  });

  it('parses chip-format commands as command directive chips', () => {
    render(<CodeMuxComposer sessionId="session-1" />);

    const segments = lexicalProps[0]?.formatter?.parse('[$review](review) args') ?? [];

    expect(segments).toEqual([
      { kind: 'mention', type: 'command', label: 'review', id: 'review' },
      { kind: 'text', text: ' args' },
    ]);
  });

  it('parses chip-format skill commands as command directive chips', () => {
    render(<CodeMuxComposer sessionId="session-1" />);

    const segments = lexicalProps[0]?.formatter?.parse('[$skill-installer](C:\\skills\\SKILL.md) install') ?? [];

    expect(segments).toEqual([
      { kind: 'mention', type: 'command', label: 'skill-installer', id: 'skill-installer' },
      { kind: 'text', text: ' install' },
    ]);
  });

  it('parses colon skill commands as command directive chips', () => {
    render(<CodeMuxComposer sessionId="session-1" />);

    const segments = lexicalProps[0]?.formatter?.parse('/superpowers:brainstorming 测试') ?? [];

    expect(segments).toEqual([
      { kind: 'mention', type: 'command', label: 'superpowers:brainstorming', id: 'superpowers:brainstorming' },
      { kind: 'text', text: ' 测试' },
    ]);
  });

  it('does not parse inline URL separators in logs as file directive chips', () => {
    render(<CodeMuxComposer sessionId="session-1" />);

    const text =
      '[2026-07-03][10:24:15][INFO][webview:emit@http://localhost:1420/src/lib/logger.ts:53:17] [agentNotifications] Notification candidate';
    const segments = lexicalProps[0]?.formatter?.parse(text) ?? [];

    expect(segments).toEqual([{ kind: 'text', text }]);
  });

  it('opens slash suggestions for a trigger at the cursor', () => {
    composerText = '/rev';

    render(<CodeMuxComposer sessionId="session-1" />);

    expect(document.querySelector('[data-command-id="review"]')).toBeTruthy();
  });

  it('keeps slash suggestions visible when the command name is complete', () => {
    composerText = '/review';

    render(<CodeMuxComposer sessionId="session-1" />);

    expect(document.querySelector('[data-command-id="review"]')).toBeTruthy();
  });

  it('selects a complete slash command with Enter without sending it', () => {
    composerText = '/review';

    render(<CodeMuxComposer sessionId="session-1" />);

    fireEvent.keyDown(screen.getByTestId('lexical-composer-input'), { key: 'Enter' });

    expect(editorSetTextMock).toHaveBeenCalledWith('[$review](review) ');
    expect(composerSendMock).not.toHaveBeenCalled();
    expect(document.querySelector('[data-command-id="review"]')).toBeNull();
  });

  it('does not open slash suggestions when cursor is away from trigger', () => {
    composerText = '/rev 已有文本';

    render(<CodeMuxComposer sessionId="session-1" />);

    expect(document.querySelector('[data-command-id]')).toBeNull();
  });

  it('closes slash suggestions after selecting a command', () => {
    composerText = '/rev';

    render(<CodeMuxComposer sessionId="session-1" />);

    fireEvent.click(document.querySelector('[data-command-id="review"]') as Element);

    expect(editorSetTextMock).toHaveBeenCalledWith('[$review](review) ');
    expect(document.querySelector('[data-command-id="review"]')).toBeNull();
  });

  it('closes project Skill suggestions after selecting the complete command', () => {
    composerText = '/grill-me';

    render(
      <CodeMuxComposer
        sessionId="session-1"
        projectSkills={[{
          name: 'grill-me',
          displayName: 'Grill Me',
          description: 'A relentless interview',
          diskPath: 'C:\\project\\.claude\\skills\\grill-me',
          source: '.claude',
          relativePath: '.claude/skills/grill-me',
        }]}
      />,
    );

    const item = document.querySelector('[data-command-id="grill-me"]');
    expect(item).toBeTruthy();
    fireEvent.click(item as Element);

    expect(editorSetTextMock).toHaveBeenCalledWith('[$grill-me](grill-me) ');
    expect(document.querySelector('[data-command-id="grill-me"]')).toBeNull();
  });

  it('closes file suggestions after selecting a file reference', () => {
    composerText = '@Ap';
    usePreviewStore.setState({
      treeRoot: [{ name: 'App.tsx', path: 'D:/project/codeMUX/src/App.tsx', isDir: false }],
    });

    render(<CodeMuxComposer sessionId="session-1" projectPath="D:/project/codeMUX" />);

    fireEvent.click(document.querySelector('[data-file-id="App.tsx"]') as Element);

    expect(editorSetTextMock).toHaveBeenCalledWith('[App.tsx](App.tsx) ');
    expect(document.querySelector('[data-file-id="App.tsx"]')).toBeNull();
  });

  it('inserts an absolute path for a file under an additional root and shows its root name', () => {
    composerText = '@Service';
    usePreviewStore.setState({
      rootTrees: [
        {
          root: 'D:/work/frontend',
          isPrimary: true,
          unavailable: false,
          nodes: [{
            name: 'src',
            path: 'D:/work/frontend/src',
            isDir: true,
            children: [{ name: 'App.tsx', path: 'D:/work/frontend/src/App.tsx', isDir: false }],
          }],
        },
        {
          root: 'D:/work/backend',
          isPrimary: false,
          unavailable: false,
          nodes: [{
            name: 'src',
            path: 'D:/work/backend/src',
            isDir: true,
            children: [{ name: 'Service.java', path: 'D:/work/backend/src/Service.java', isDir: false }],
          }],
        },
      ],
    });

    render(<CodeMuxComposer sessionId="session-1" projectPath="D:/work/frontend" />);

    const item = document.querySelector('[data-file-id="D:\\\\work\\\\backend\\\\src\\\\Service.java"], [data-file-id="D:/work/backend/src/Service.java"]');
    expect(item).toBeTruthy();
    // 候选里带根名，同名文件可分辨。
    expect(item?.textContent).toContain('backend');
    fireEvent.click(item as Element);

    expect(editorSetTextMock).toHaveBeenCalledWith(
      '[Service.java](D:/work/backend/src/Service.java) ',
    );
  });

  it('keeps the primary root file relative in a multi-root project', () => {
    composerText = '@App';
    usePreviewStore.setState({
      rootTrees: [
        {
          root: 'D:/work/frontend',
          isPrimary: true,
          unavailable: false,
          nodes: [{
            name: 'src',
            path: 'D:/work/frontend/src',
            isDir: true,
            children: [{ name: 'App.tsx', path: 'D:/work/frontend/src/App.tsx', isDir: false }],
          }],
        },
        {
          root: 'D:/work/backend',
          isPrimary: false,
          unavailable: false,
          nodes: [{
            name: 'src',
            path: 'D:/work/backend/src',
            isDir: true,
            children: [{ name: 'App.java', path: 'D:/work/backend/src/App.java', isDir: false }],
          }],
        },
      ],
    });

    render(<CodeMuxComposer sessionId="session-1" projectPath="D:/work/frontend" />);

    const items = Array.from(document.querySelectorAll('[data-file-id]'));
    const primary = items.find((item) => item.textContent?.includes('App.tsx'));
    expect(primary).toBeTruthy();
    fireEvent.click(primary as Element);

    expect(editorSetTextMock).toHaveBeenCalledWith('[App.tsx](src/App.tsx) ');
  });

  it('moves the highlight with arrow keys and marks it as the current row', () => {
    composerText = '/';
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    render(<CodeMuxComposer sessionId="session-1" />);

    const rows = () => Array.from(document.querySelectorAll<HTMLElement>('[data-menu-index]'));
    const first = rows()[0];
    expect(first.getAttribute('aria-current')).toBe('true');

    fireEvent.keyDown(screen.getByTestId('lexical-composer-input'), { key: 'ArrowDown' });

    const afterDown = rows();
    expect(afterDown[0].getAttribute('aria-current')).toBeNull();
    expect(afterDown[1].getAttribute('aria-current')).toBe('true');
    // 光标移动要把高亮行带进视野，否则「选中了哪条」只能靠看不见的那一行。
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });

    fireEvent.keyDown(screen.getByTestId('lexical-composer-input'), { key: 'ArrowUp' });
    expect(rows()[0].getAttribute('aria-current')).toBe('true');
  });

  it('paints the highlighted row as a neutral inset pill, stronger than its hover fill', () => {
    composerText = '/';

    render(<CodeMuxComposer sessionId="session-1" />);

    const highlighted = document.querySelector('[data-menu-index="0"]') as HTMLElement;
    const plain = document.querySelector('[data-menu-index="1"]') as HTMLElement;
    // 底色来自 globals.css 的 option-row 阶梯（见 optionRowTokens.test.ts）。
    expect(highlighted.className).toContain('option-row-selected');
    expect(plain.className).toContain('option-row-hover');
    expect(plain.className).not.toContain('option-row-selected');
    // ZCode 那套是中性药丸：高亮不许混进 accent 颜色，否则整张列表又花又吵。
    expect(highlighted.className).not.toContain('bg-primary');
  });

  it('keeps the row pill full width by insetting the group, not the button', () => {
    composerText = '/';

    render(<CodeMuxComposer sessionId="session-1" />);

    const row = document.querySelector('[data-menu-index="0"]') as HTMLElement;
    // `<button>` 上写 `mx-2` 不会把盒子撑满 —— 药丸会缩成只包住文字的一小团。
    // 内缩必须在父级 padding 上，行本身要 w-full。
    expect(row.className).toContain('w-full');
    expect(row.className).not.toMatch(/(^|\s)mx-/);
    expect((row.parentElement as HTMLElement).className).toContain('px-2');
  });

  it('does not reopen file suggestions for completed file references while typing after them', () => {
    composerText = '@docs 这是什么目录 @src/App.tsx 这是什么文件';
    usePreviewStore.setState({
      treeRoot: [
        { name: 'docs', path: 'D:/project/codeMUX/docs', isDir: true },
        { name: 'src', path: 'D:/project/codeMUX/src', isDir: true, children: [
          { name: 'App.tsx', path: 'D:/project/codeMUX/src/App.tsx', isDir: false },
        ] },
      ],
    });

    render(<CodeMuxComposer sessionId="session-1" projectPath="D:/project/codeMUX" />);

    expect(document.querySelector('[data-file-id]')).toBeNull();
  });

  it('closes file suggestions with Escape', () => {
    composerText = '@Ap';
    usePreviewStore.setState({
      treeRoot: [{ name: 'App.tsx', path: 'D:/project/codeMUX/src/App.tsx', isDir: false }],
    });

    render(<CodeMuxComposer sessionId="session-1" projectPath="D:/project/codeMUX" />);

    expect(document.querySelector('[data-file-id="App.tsx"]')).toBeTruthy();

    fireEvent.keyDown(screen.getByTestId('lexical-composer-input'), { key: 'Escape' });

    expect(document.querySelector('[data-file-id="App.tsx"]')).toBeNull();
  });

  it('closes file suggestions when clicking outside the composer', () => {
    composerText = '@Ap';
    usePreviewStore.setState({
      treeRoot: [{ name: 'App.tsx', path: 'D:/project/codeMUX/src/App.tsx', isDir: false }],
    });

    render(
      <div>
        <button type="button" data-testid="outside-button">外部区域</button>
        <CodeMuxComposer sessionId="session-1" projectPath="D:/project/codeMUX" />
      </div>,
    );

    expect(document.querySelector('[data-file-id="App.tsx"]')).toBeTruthy();

    fireEvent.pointerDown(screen.getByTestId('outside-button'));

    expect(document.querySelector('[data-file-id="App.tsx"]')).toBeNull();
  });

  it('selects a suggestion with Enter without bubbling the key event to submit handlers', () => {
    composerText = '/rev';
    const bubbleSpy = vi.fn();

    render(
      <div onKeyDown={bubbleSpy}>
        <CodeMuxComposer sessionId="session-1" />
      </div>,
    );

    fireEvent.keyDown(screen.getByTestId('lexical-composer-input'), { key: 'Enter' });

    expect(editorSetTextMock).toHaveBeenCalledWith('[$review](review) ');
    expect(bubbleSpy).not.toHaveBeenCalled();
  });

  it('serializes a selected Codex skill with its complete path', () => {
    registerSkillCommands([{
      name: 'superpowers:brainstorming',
      description: 'Brainstorming',
      apps: { claude: true, codex: true, gemini: false, opencode: false, pi: false },
      diskPath: 'C:\\Users\\94910\\.codex\\superpowers\\skills\\brainstorming',
    }]);
    composerText = '/superpowers';

    render(<CodeMuxComposer sessionId="session-1" agentKind="codex" />);

    fireEvent.click(document.querySelector('[data-command-id="superpowers:brainstorming"]') as Element);

    expect(editorSetTextMock).toHaveBeenCalledWith('[$superpowers:brainstorming](C:\\Users\\94910\\.codex\\superpowers\\skills\\brainstorming\\SKILL.md) ');
  });

  it('uses Codex slash commands for Codex sessions', () => {
    render(<CodeMuxComposer sessionId="session-1" agentKind="codex" />);

    // Slash command menu is triggered by typing '/' in the input,
    // which sets the manual trigger in the component.
    const commandIds = Array.from(document.querySelectorAll('[data-command-id]'))
      .map((item) => item.getAttribute('data-command-id'));

    // When no trigger is active, no commands are rendered.
    expect(commandIds).toHaveLength(0);
  });

  it('syncs text to the runtime only on send, not on every text change', () => {
    composerText = 'hello world';

    render(<CodeMuxComposer sessionId="session-1" />);

    // After mount, onTextChange is called to set local state,
    // but the runtime's setText should NOT be called for local text changes.
    expect(setComposerTextMock).not.toHaveBeenCalled();

    // Trigger a text change via the editor ref (simulating user typing)
    // The mock's onTextChange updates local state without calling runtime setText
    composerText = 'hello world updated';
    lexicalProps[lexicalProps.length - 1]?.onTextChange?.('hello world updated');

    expect(setComposerTextMock).not.toHaveBeenCalled();
  });

  it('点击发送时先同步本地编辑器文本再提交 runtime', () => {
    composerText = 'hello world';

    render(<CodeMuxComposer sessionId="session-1" />);

    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    expect(setComposerTextMock).toHaveBeenCalledWith('hello world');
    expect(composerSendMock).toHaveBeenCalledTimes(1);
  });

  it('renders a pending user question inside the composer and submits the selected option', () => {
    sendToolResponseMock.mockResolvedValue(undefined);
    useAgentStore.setState({ events: { 'session-1': pendingQuestionEvents } });

    render(<CodeMuxComposer sessionId="session-1" />);

    expect(screen.getByText('允许读取 Codex 官方手册吗？')).toBeTruthy();
    expect(screen.getByText('继续读取文档。')).toBeTruthy();

    fireEvent.click(screen.getByText('是'));
    fireEvent.click(screen.getByText('提交'));

    expect(sendToolResponseMock).toHaveBeenCalledWith('session-1', 'question-1', ['是']);
  });

  it('uses tabs for pending permissions and responds with the active tab request id', async () => {
    const onPermissionResponse = vi.fn().mockResolvedValue(undefined);

    render(
      <CodeMuxComposer
        sessionId="session-1"
        pendingPermissions={[
          {
            request_id: 'permission-local',
            permission_type: 'external_directory',
            description: 'external_directory',
            metadata: { filepath: 'C:\\Users\\94910\\AppData\\Local' },
          },
          {
            request_id: 'permission-roaming',
            permission_type: 'external_directory',
            description: 'external_directory',
            metadata: { filepath: 'C:\\Users\\94910\\AppData\\Roaming' },
          },
        ]}
        onPermissionResponse={onPermissionResponse}
      />,
    );

    expect(screen.getAllByRole('tab')).toHaveLength(2);
    expect(screen.getByText('C:\\Users\\94910\\AppData\\Local')).toBeTruthy();
    expect(screen.queryByText('C:\\Users\\94910\\AppData\\Roaming')).toBeNull();

    fireEvent.mouseDown(screen.getByRole('tab', { name: /Roaming/ }));
    expect(screen.getByText('C:\\Users\\94910\\AppData\\Roaming')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /确认/ }));

    await waitFor(() => {
      expect(onPermissionResponse).toHaveBeenCalledWith('permission-roaming', 'once');
    });
  });

  it('restores the normal composer after a user question receives a tool result', () => {
    useAgentStore.setState({ events: { 'session-1': answeredQuestionEvents } });

    render(<CodeMuxComposer sessionId="session-1" placeholder="输入消息..." />);

    expect(screen.queryByText('允许读取 Codex 官方手册吗？')).toBeNull();
    // 占位符尾部会带上「聚焦输入框」的当前键位（跟着用户改键走）。
    expect(screen.getByText(/输入消息\.\.\./)).toBeTruthy();
  });

  it('does not restore an unanswered user question after a later user message', () => {
    useAgentStore.setState({
      events: {
        'session-1': [
          ...pendingQuestionEvents,
          { kind: 'user', data: { content: '继续执行后续任务' } },
        ],
      },
    });

    render(<CodeMuxComposer sessionId="session-1" placeholder="输入消息..." />);

    expect(screen.queryByText('允许读取 Codex 官方手册吗？')).toBeNull();
    expect(screen.getByText(/输入消息\.\.\. · /)).toBeTruthy();
  });

  it('finds the latest final proposed plan after a result event', () => {
    expect(findLatestPendingProposedPlan([
      {
        kind: 'assistant',
        data: {
          type: 'assistant',
          uuid: 'assistant-plan',
          session_id: 'session-1',
          message: {
            role: 'assistant',
            content: [{
              type: 'text',
              text: '<proposed_plan>\n# 计划\n\n## Summary\n摘要\n</proposed_plan>',
            }],
          },
          parent_tool_use_id: null,
        },
      },
      {
        kind: 'result',
        data: {
          type: 'result',
          subtype: 'success',
          is_error: false,
          uuid: 'result-plan',
          session_id: 'session-1',
          duration_ms: 1000,
          duration_api_ms: 1000,
          num_turns: 1,
          result: '',
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
    ], new Set())).toMatchObject({
      title: '计划',
    });
  });

  it('renders proposed plan approval in the composer, switches to full access, then sends approval', async () => {
    updatePermissionsMock.mockResolvedValue(undefined);
    useAgentStore.setState({
      events: {
        'session-1': [
          { kind: 'user', data: { content: '实现一个贪吃蛇程序' } },
          {
            kind: 'assistant',
            data: {
              type: 'assistant',
              uuid: 'assistant-plan',
              session_id: 'session-1',
              message: {
                role: 'assistant',
                content: [{
                  type: 'text',
                  text: '<proposed_plan>\n# 贪吃蛇浏览器小游戏\n\n## Summary\n做一个浏览器小游戏。\n</proposed_plan>',
                }],
              },
              parent_tool_use_id: null,
            },
          },
          {
            kind: 'result',
            data: {
              type: 'result',
              subtype: 'success',
              is_error: false,
              uuid: 'result-plan',
              session_id: 'session-1',
              duration_ms: 1000,
              duration_api_ms: 1000,
              num_turns: 1,
              result: '',
              usage: { input_tokens: 1, output_tokens: 1 },
            },
          },
        ],
      },
    });

    render(<TooltipProvider><CodeMuxComposer sessionId="session-1" agentKind="codex" /></TooltipProvider>);

    expect(screen.getByText('实施此计划？')).toBeTruthy();

    fireEvent.click(screen.getByText('是，实施此计划'));
    fireEvent.click(screen.getByText('提交'));

    await vi.waitFor(() => {
      expect(updatePermissionsMock).toHaveBeenCalledWith(
        'session-1',
        { kind: 'codex', workflowMode: 'full-access', networkAccessEnabled: true },
        'off',
      );
      expect(setComposerTextMock).toHaveBeenCalledWith('是，实施此计划');
      expect(composerSendMock).toHaveBeenCalled();
    });

    expect(updatePermissionsMock.mock.invocationCallOrder[0]).toBeLessThan(setComposerTextMock.mock.invocationCallOrder.at(-1) ?? 0);
  });

  it('keeps proposed plan approval visible and does not send when full access switch fails', async () => {
    updatePermissionsMock.mockRejectedValueOnce(new Error('permission failed'));
    useAgentStore.setState({
      events: {
        'session-1': [
          {
            kind: 'assistant',
            data: {
              type: 'assistant',
              uuid: 'assistant-plan',
              session_id: 'session-1',
              message: {
                role: 'assistant',
                content: [{
                  type: 'text',
                  text: '<proposed_plan>\n# 计划\n\n## Summary\n摘要\n</proposed_plan>',
                }],
              },
              parent_tool_use_id: null,
            },
          },
          {
            kind: 'result',
            data: {
              type: 'result',
              subtype: 'success',
              is_error: false,
              uuid: 'result-plan',
              session_id: 'session-1',
              duration_ms: 1000,
              duration_api_ms: 1000,
              num_turns: 1,
              result: '',
              usage: { input_tokens: 1, output_tokens: 1 },
            },
          },
        ],
      },
    });

    render(<TooltipProvider><CodeMuxComposer sessionId="session-1" agentKind="codex" /></TooltipProvider>);

    fireEvent.click(screen.getByText('提交'));

    await vi.waitFor(() => {
      expect(screen.getByText('权限切换失败，计划尚未发送。请稍后重试。')).toBeTruthy();
    });

    expect(screen.getByText('实施此计划？')).toBeTruthy();
    expect(setComposerTextMock).not.toHaveBeenCalledWith('是，实施此计划');
    expect(composerSendMock).not.toHaveBeenCalled();
  });

  it('submits proposed plan adjustment text as a user message without switching permissions', () => {
    useAgentStore.setState({
      events: {
        'session-1': [
          {
            kind: 'assistant',
            data: {
              type: 'assistant',
              uuid: 'assistant-plan',
              session_id: 'session-1',
              message: {
                role: 'assistant',
                content: [{
                  type: 'text',
                  text: '<proposed_plan>\n# 计划\n\n## Summary\n摘要\n</proposed_plan>',
                }],
              },
              parent_tool_use_id: null,
            },
          },
          {
            kind: 'result',
            data: {
              type: 'result',
              subtype: 'success',
              is_error: false,
              uuid: 'result-plan',
              session_id: 'session-1',
              duration_ms: 1000,
              duration_api_ms: 1000,
              num_turns: 1,
              result: '',
              usage: { input_tokens: 1, output_tokens: 1 },
            },
          },
        ],
      },
    });

    render(<TooltipProvider><CodeMuxComposer sessionId="session-1" /></TooltipProvider>);

    fireEvent.click(screen.getByText('否，请告知 Codex 如何调整'));
    fireEvent.change(screen.getByPlaceholderText('告诉 Codex 需要怎样调整计划...'), {
      target: { value: '请加上移动端适配' },
    });
    fireEvent.click(screen.getByText('提交'));

    expect(setComposerTextMock).toHaveBeenCalledWith('请加上移动端适配');
    expect(composerSendMock).toHaveBeenCalled();
    expect(updatePermissionsMock).not.toHaveBeenCalled();
  });

  it('prioritizes pending user questions over proposed plan approval', () => {
    useAgentStore.setState({
      events: {
        'session-1': [
          ...pendingQuestionEvents,
          {
            kind: 'assistant',
            data: {
              type: 'assistant',
              uuid: 'assistant-plan',
              session_id: 'session-1',
              message: {
                role: 'assistant',
                content: [{
                  type: 'text',
                  text: '<proposed_plan>\n# 计划\n\n## Summary\n摘要\n</proposed_plan>',
                }],
              },
              parent_tool_use_id: null,
            },
          },
          {
            kind: 'result',
            data: {
              type: 'result',
              subtype: 'success',
              is_error: false,
              uuid: 'result-plan',
              session_id: 'session-1',
              duration_ms: 1000,
              duration_api_ms: 1000,
              num_turns: 1,
              result: '',
              usage: { input_tokens: 1, output_tokens: 1 },
            },
          },
        ],
      },
    });

    render(<CodeMuxComposer sessionId="session-1" />);

    expect(screen.getByText('允许读取 Codex 官方手册吗？')).toBeTruthy();
    expect(screen.queryByText('实施此计划？')).toBeNull();
  });

  it('does not render expired user questions in the composer', () => {
    useAgentStore.setState({
      events: {
        'session-1': [
          ...pendingQuestionEvents,
          {
            kind: 'ask_user_question_timeout',
            data: {
              tool_use_id: 'question-1',
              timeout_ms: 300000,
              message: '等待用户回复超时，请重新发送消息继续',
            },
          },
        ],
      },
    });

    render(<CodeMuxComposer sessionId="session-1" />);

    expect(screen.queryByText('允许读取 Codex 官方手册吗？')).toBeNull();
  });
});
