import {
  AttachmentPrimitive,
  ComposerPrimitive,
  useAui,
  useAuiState,
  type Unstable_DirectiveFormatter,
  type Unstable_DirectiveSegment,
  type Unstable_TriggerItem,
} from '@assistant-ui/react';
import type { DirectiveChipProps } from '@assistant-ui/react-lexical';
import {
  ArrowUp,
  Camera,
  Check,
  FileCode2,
  FilePlus2,
  Folder,
  FolderPlus,
  Info,
  Layers,
  Loader2,
  ListTodo,
  Search,
  Sparkles,
  Square,
  Terminal,
  TestTube2,
  Wrench,
  X,
  Zap,
  Plus,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type FC, type KeyboardEvent, type ReactNode } from 'react';

import type { AgentMessage } from '../../../stores/agentStore';
import { projectRootName } from '../../../lib/projectRoot';
import type { SlashCommand } from '../../../lib/slashCommands';
import { findCommand, getAllCommands } from '../../../lib/slashCommands';
import { createLogger, serializeError } from '../../../lib/logger';
import { toast } from 'sonner';
import { registerComposerFocus } from '../../../lib/shortcuts/composerFocus';
import { useShortcutAriaKeyshortcuts, useShortcutHint } from '../../../hooks/useShortcutHint';
import { appendComposerReference, getPathLabel } from '../../../lib/composerReferences';
import {
  COMPOSER_BAR_CONTROL_CLASS,
  COMPOSER_BAR_ICON_CONTROL_CLASS,
} from '../../../lib/composerTokens';
import { cn } from '../../../lib/utils';
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover';
import { Tooltip, TooltipContent, TooltipHint, TooltipProvider, TooltipTrigger } from '../../ui/tooltip';
import { useAgentStore } from '../../../stores/agentStore';
import { useSessionFlowActive } from '../../../hooks/useSessionFlowActive';
import type {
  ComputerUseApprovalChoice,
  ComputerUseApprovalRequest,
} from '../../../lib/computerUseApprovals';
import { base64PngToFile, screenshotFileName } from '../../../lib/desktopScreenshot';
import { shellFacade } from '../../../lib/facades/shell-facade';
import { useHostCapabilities } from '../../../hooks/useHostCapabilities';
import { useBrowserElementStore } from '../../../stores/browserElementStore';
import { BrowserElementPills } from '../../browser/BrowserElementPills';
import { usePreviewStore, type FileTreeNodeData, type RootFileTree } from '../../../stores/previewStore';
import { useSessionStore } from '../../../stores/sessionStore';
import { mapExecutionModeToPermissionConfig } from '../../../lib/agentKind';
import type { AgentKind } from '../../../types/session';
import type { ProjectSkill } from '../../../types/skill';
import { ContextDisplay } from '../../assistant-ui/context-display';
import { buildContextUsageViewModel } from '../contextUsage';
import { AskUserQuestionCard } from '../AskUserQuestionCard';
import { PermissionApprovalCard, PermissionApprovalTabs } from '../PermissionApprovalCard';
import { ComputerUseApprovalCard } from '../ComputerUseApprovalCard';
import type { AgentPermissionRequest, AgentPermissionResponse } from '../../../types/agent';
import {
  collectAnsweredToolUseIds,
  findLatestPendingUserQuestion,
} from '../../../lib/pendingUserInput';
import { CodeMuxDirectiveChip, type CodeMuxDirectiveKind } from './CodeMuxDirectiveText';
import {
  CodeMuxLexicalComposerInput,
  type CodeMuxLexicalComposerInputHandle,
} from './CodeMuxLexicalComposerInput';
import { ImageAttachmentPreview } from './ImageAttachmentPreview';
import { parseProposedPlan, getProposedPlanTitle } from './proposedPlan';
import { QueuedMessages } from './QueuedMessages';
import type { QueuedAgentQuery } from '../../../types/agentQueue';
import { FileTypeIcon } from '@/components/assistant-ui/file-type-icon';

interface CodeMuxComposerProps {
  sessionId: string;
  agentKind?: AgentKind;
  projectPath?: string | null;
  projectSkills?: ProjectSkill[];
  modelName?: string;
  configuredContextWindow?: number | null;
  /** 上下文窗口查不到时是否退回 200k 猜测值；见 buildContextUsageViewModel。 */
  assumeDefaultContextWindow?: boolean;
  placeholder?: string;
  /** 占位符末尾是否追加「聚焦输入框」快捷键提示（如 · Ctrl+L）；自带头部引导文案的面板可关掉。 */
  showShortcutHintInPlaceholder?: boolean;
  modelSelector?: ReactNode;
  permissionSelector?: ReactNode;
  /** Issue 07: independent Plan toggle state (orthogonal to Workflow Mode). */
  planMode?: 'on' | 'off';
  onTogglePlanMode?: () => void;
  pendingPermissions?: AgentPermissionRequest[];
  onPermissionResponse?: (requestId: string, response: AgentPermissionResponse) => void | Promise<void>;
  /** 电脑控制放行请求（工单 03）：daemon 闸门挂起的一步动作。 */
  pendingComputerUseApprovals?: ComputerUseApprovalRequest[];
  onComputerUseApprovalResponse?: (
    requestId: string,
    choice: ComputerUseApprovalChoice,
  ) => void | Promise<void>;
  disabled?: boolean;
  loading?: boolean;
  onStop?: () => void | Promise<void>;
  onActivatePlanMode?: () => void;
}

type TriggerCategory = { id: string; label: string };

const CATEGORY_ORDER = ['session', 'info', 'builtin', 'custom', 'skill'] as const;

const CATEGORY_LABELS: Record<string, string> = {
  session: '会话',
  info: '信息',
  builtin: '内置',
  custom: '自定义',
  skill: '技能',
};

export function createCodeMuxFormatter(
  agentKind: AgentKind = 'claude_code',
  projectSkills: ProjectSkill[] = [],
): Unstable_DirectiveFormatter {
  return {
    serialize: (item) => {
      if (item.type === 'file' || item.type === 'directory') {
        const label = getPathLabel(item.id);
        return `[${label}](${item.id}) `;
      }

      const metadata = item.metadata ?? {};
      const command = item.type === 'command' ? findCommand(item.id, agentKind, projectSkills) : undefined;
      const filePath = typeof metadata.filePath === 'string' && metadata.filePath
        ? metadata.filePath
        : command?.filePath ?? '';
      const category = metadata.category ?? command?.category;
      const itemAgentKind = metadata.agentKind ?? agentKind;
      const path = category === 'skill'
        ? itemAgentKind === 'codex' && filePath
          ? appendSkillFilePath(filePath)
          : item.id
        : filePath || item.id;
      return '[$' + item.id + '](' + path + ') ';
    },
    parse: parseComposerDirectives,
  };
}

export const CODEMUX_FORMATTER = createCodeMuxFormatter();

const MAX_FILE_RESULTS = 50;
const EMPTY_EVENTS: AgentMessage[] = [];
const TRIGGER_RE = /(^|\s)([/@])([^\s]*)(?=\s|$)/g;
const PARSE_DIRECTIVE_RE = /(^|\s)(\/[A-Za-z][\w:-]*)(?=\s|$)|(^|\s)(@(?![A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s]+)|(^|\s)(\[[^\]]+\]\([^)]+\))/g;
const logger = createLogger('CodeMuxComposer');

type FileEntry = {
  name: string;
  /** 插入文本里的路径：主根相对路径，附加根绝对路径。 */
  relativePath: string;
  isDir: boolean;
  /** 多根项目里该文件所属的源文件夹名（候选列表用于消歧）。 */
  rootName?: string;
};

type PendingProposedPlan = {
  key: string;
  title: string;
};

function flattenFileTree(nodes: FileTreeNodeData[], prefix = ''): FileEntry[] {
  const result: FileEntry[] = [];
  for (const node of nodes) {
    const rel = prefix ? `${prefix}/${node.name}` : node.name;
    if (node.isDir) {
      result.push({ name: node.name, relativePath: rel, isDir: true });
      if (node.children) result.push(...flattenFileTree(node.children, rel));
    } else {
      result.push({ name: node.name, relativePath: rel, isDir: false });
    }
  }
  return result;
}

/** 多根项目：主根文件用相对路径、附加目录文件用绝对路径，按绝对路径去重（主根优先）。 */
function flattenProjectRootTrees(rootTrees: RootFileTree[]): FileEntry[] {
  const ordered = [...rootTrees].sort(
    (left, right) => Number(right.isPrimary) - Number(left.isPrimary),
  );
  const result: FileEntry[] = [];
  const seen = new Set<string>();
  for (const tree of ordered) {
    if (tree.unavailable) continue;
    const rootName = projectRootName(tree.root);
    for (const entry of flattenFileTree(tree.nodes)) {
      const absolutePath = joinAbsolutePath(tree.root, entry.relativePath);
      const key = normalizeReferencePath(absolutePath).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({
        ...entry,
        relativePath: tree.isPrimary ? entry.relativePath : absolutePath,
        rootName,
      });
    }
  }
  return result;
}

function joinAbsolutePath(root: string, relativePath: string): string {
  const separator = root.includes('\\') ? '\\' : '/';
  return `${root.replace(/[/\\]+$/, '')}${separator}${relativePath.replace(/^[/\\]+/, '')}`;
}

function matchFileName(query: string, fileName: string): boolean {
  const q = query.toLowerCase();
  const n = fileName.toLowerCase();
  if (n.includes(q)) return true;
  if (q.includes(' ') || q.includes('-') || q.includes('_')) {
    return q.split(/[\s\-_]+/).filter(Boolean).every((seg) => n.includes(seg));
  }
  return false;
}

/** Custom inline chip for directives rendered by Lexical */
function DirectiveChip({ directiveType, label }: DirectiveChipProps) {
  return <CodeMuxDirectiveChip kind={getDirectiveKind(directiveType)} value={label} label={label} />;
}

export const DIRECTIVE_CHIP: FC<DirectiveChipProps> = DirectiveChip;

export function CodeMuxComposer({
  sessionId,
  agentKind = 'claude_code',
  projectPath,
  projectSkills = [],
  modelName,
  configuredContextWindow,
  assumeDefaultContextWindow,
  placeholder = '输入消息... (@ 引用文件, / 命令)',
  showShortcutHintInPlaceholder = true,
  modelSelector,
  permissionSelector,
  planMode = 'off',
  onTogglePlanMode,
  pendingPermissions = [],
  onPermissionResponse,
  pendingComputerUseApprovals = [],
  onComputerUseApprovalResponse,
  disabled = false,
  loading = false,
  onStop,
  onActivatePlanMode,
}: CodeMuxComposerProps) {
  const aui = useAui();
  const composerRootRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<CodeMuxLexicalComposerInputHandle>(null);

  // 「聚焦输入框」命令需要一个全局入口：composer 的 ref 只活在这个组件里
  useEffect(() => registerComposerFocus(() => editorRef.current?.focus()), []);

  // 键位提示跟着用户的改键走：停止按钮的 tooltip 与输入框占位符共用同一份。
  const abortHint = useShortcutHint('abort');
  const abortAria = useShortcutAriaKeyshortcuts('abort');
  const focusComposerHint = useShortcutHint('focusComposer');
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  // Local text state maintained by the Lexical editor; avoids per-keystroke
  // sync to the runtime composer which caused long-text input jank.
  const [composerText, setComposerText] = useState('');
  const cursorOffsetRef = useRef<number>(0);
  const attachmentCount = useAuiState((state) => state.composer.attachments.length);
  const browserElementCount = useBrowserElementStore((state) => state.elementsBySession[sessionId]?.length ?? 0);
  // 停止按钮跟"会话是否在进行"走:后台子智能体流未收尾同样要能停止。
  const flowActive = useSessionFlowActive(sessionId);
  const events = useAgentStore((state) => state.events[sessionId] ?? EMPTY_EVENTS);
  const tokenUsage = useAgentStore((state) => state.tokenUsageBySession[sessionId] ?? null);
  const removeQueuedQuery = useAgentStore((state) => state.removeQueuedQuery);
  const updateSessionPermissions = useSessionStore((state) => state.updateSessionPermissions);
  const [dismissedQuestionIds, setDismissedQuestionIds] = useState<Set<string>>(() => new Set());
  const [dismissedPlanKeys, setDismissedPlanKeys] = useState<Set<string>>(() => new Set());
  const contextUsage = useMemo(() => buildContextUsageViewModel({
tokenUsage,
    model: modelName,
    configuredContextWindow,
    assumeDefaultContextWindow,
    sessionProviderUsesLargeContext: false,
    activeProviderUsesLargeContext: false,
  }), [configuredContextWindow, assumeDefaultContextWindow, modelName, tokenUsage]);
  const commands = useMemo(() => getAllCommands(agentKind, projectSkills), [agentKind, projectSkills]);
  const showComposerPlanControls = agentKind === 'codex';
  const formatter = useMemo(
    () => createCodeMuxFormatter(agentKind, projectSkills),
    [agentKind, projectSkills],
  );

  const treeRoot = usePreviewStore((state) => state.treeRoot);
  const rootTrees = usePreviewStore((state) => state.rootTrees);
  // Flatten the file tree once per tree change instead of every render.
  // 多根项目用全部根的树；单根项目沿用主树，行为不变。
  const allFileEntries = useMemo(() => {
    if (!projectPath) return [];
    if (rootTrees.length > 1) {
      return flattenProjectRootTrees(rootTrees);
    }
    return treeRoot ? flattenFileTree(treeRoot) : [];
  }, [projectPath, rootTrees, treeRoot]);

  const [manualTrigger, setManualTrigger] = useState<'/' | '@' | null>(null);
  const [suppressedTrigger, setSuppressedTrigger] = useState<ActiveTrigger | null>(null);
  const [highlightedIndex, setHighlightedIndex] = useState(0);

  const handleTextChange = useCallback((text: string) => {
    setComposerText(text);
  }, []);

  const handleCursorChange = useCallback((offset: number) => {
    cursorOffsetRef.current = offset;
  }, []);

  const activeTrigger = useMemo(() => {
    const trigger = detectActiveTrigger(composerText, cursorOffsetRef.current);
    if (!trigger || isSameTrigger(trigger, suppressedTrigger)) {
      return null;
    }
    return isCompletedTrigger(trigger, allFileEntries) ? null : trigger;
  }, [allFileEntries, commands, composerText, suppressedTrigger]);
  const activeChar = activeTrigger?.char ?? manualTrigger;
  const activeQuery = activeTrigger?.query ?? '';
  const slashItemsByCategory = useMemo(() => groupCommands(commands, activeQuery, agentKind), [commands, activeQuery, agentKind]);
  const slashItems = useMemo(() => slashItemsByCategory.flatMap((group) => group.items), [slashItemsByCategory]);
  const pendingQuestion = useMemo(
    () => findLatestPendingUserQuestion(events, dismissedQuestionIds),
    [dismissedQuestionIds, events],
  );
  const pendingPlan = useMemo(
    () => findLatestPendingProposedPlan(events, dismissedPlanKeys),
    [dismissedPlanKeys, events],
  );
  const fileItems = useMemo(() => {
    if (activeChar !== '@') return [];
    const items = allFileEntries;
    const query = activeQuery.trim();
    if (!query) return items.slice(0, MAX_FILE_RESULTS).map(toFileTriggerItem);
    return items
      .filter((f) => matchFileName(query, f.name) || matchFileName(query, f.relativePath))
      .slice(0, MAX_FILE_RESULTS)
      .map(toFileTriggerItem);
  }, [activeChar, activeQuery, allFileEntries]);
  const menuItems = activeChar === '/' ? slashItems : fileItems;
  const hasPendingPermissions = pendingPermissions.length > 0;
  const pendingComputerUseApproval = pendingComputerUseApprovals[0];
  const menuVisible = activeChar !== null && !hasPendingPermissions && !pendingQuestion && !pendingPlan;

  useEffect(() => {
    setHighlightedIndex(0);
  }, [activeChar, activeQuery, menuItems.length]);

  const fileTreeLoading = usePreviewStore((s) => s.fileTreeLoading);
  const loadFileTree = usePreviewStore((s) => s.loadFileTree);
  useEffect(() => {
    if (activeChar === '@' && projectPath && treeRoot === null && !fileTreeLoading) {
      loadFileTree(projectPath);
    }
  }, [activeChar, projectPath, treeRoot, fileTreeLoading, loadFileTree]);

  useEffect(() => {
    if (!menuVisible) {
      return;
    }

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && composerRootRef.current?.contains(target)) {
        return;
      }

      setManualTrigger(null);
      setSuppressedTrigger((current) => activeTrigger ?? current);
    };

    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [activeTrigger, menuVisible]);

  const hasInput = composerText.trim().length > 0 || attachmentCount > 0 || browserElementCount > 0;

  const handleEditQueuedQuery = useCallback(async (query: QueuedAgentQuery) => {
    removeQueuedQuery(sessionId, query.id);
    editorRef.current?.setText(query.displayContent ?? query.prompt);
    await restoreComposerImageAttachments(
      (file) => aui.composer().addAttachment(file),
      query.inputPayload?.images ?? [],
      { sessionId, source: 'queued-edit' },
    );
    editorRef.current?.focus();
  }, [aui, removeQueuedQuery, sessionId]);

  // Save composer draft on text change (debounced)
  const saveComposerDraft = useAgentStore((s) => s.saveComposerDraft);
  const draftTextRef = useRef(composerText);
  draftTextRef.current = composerText;
  useEffect(() => {
    const timer = setTimeout(() => {
      saveComposerDraft(sessionId, composerText.trim());
    }, 500);
    return () => {
      clearTimeout(timer);
      // Prefer live editor text so a successful send that cleared the editor
      // does not re-persist the pre-send draft during unmount races.
      const latest = editorRef.current?.getText() ?? draftTextRef.current;
      saveComposerDraft(sessionId, latest.trim());
    };
  }, [composerText, sessionId, saveComposerDraft]);

  // Restore draft on mount
  const getComposerDraft = useAgentStore((s) => s.getComposerDraft);
  const consumeComposerDraft = useAgentStore((s) => s.consumeComposerDraft);
  const restoredRef = useRef(false);
  useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    const draft = getComposerDraft(sessionId);
    if (draft) {
      // Delay to ensure Lexical editor is ready
      setTimeout(() => {
        editorRef.current?.setText(draft);
        // Clear draft after successful restore
        consumeComposerDraft(sessionId);
      }, 150);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Restore rewound user text + image attachments after an arbitrary-message
  // rewind (all-or-nothing: only into an empty composer)
  const pendingComposerRestore = useAgentStore((s) => s.pendingComposerRestore[sessionId]);
  const clearComposerRestore = useAgentStore((s) => s.clearComposerRestore);
  const pendingComposerReferenceInsert = useAgentStore((s) => s.pendingComposerReferenceInsert[sessionId]);
  const clearComposerReferenceInsert = useAgentStore((s) => s.clearComposerReferenceInsert);
  useEffect(() => {
    if (!pendingComposerRestore) {
      return;
    }
    const currentText = editorRef.current?.getText() ?? '';
    if (currentText.trim().length === 0) {
      editorRef.current?.setText(pendingComposerRestore.text);
      void restoreComposerImageAttachments(
        (file) => aui.composer().addAttachment(file),
        pendingComposerRestore.images,
        { sessionId, source: 'rewind-restore' },
      );
      editorRef.current?.focus();
    }
    clearComposerRestore(sessionId);
  }, [pendingComposerRestore, sessionId, clearComposerRestore, aui]);

  useEffect(() => {
    if (!pendingComposerReferenceInsert) {
      return;
    }
    const currentText = editorRef.current?.getText() ?? '';
    editorRef.current?.setText(
      appendComposerReference(
        currentText,
        pendingComposerReferenceInsert.reference,
        pendingComposerReferenceInsert.isDirectory,
      ),
    );
    editorRef.current?.focus();
    clearComposerReferenceInsert(sessionId);
  }, [clearComposerReferenceInsert, pendingComposerReferenceInsert, sessionId]);

  useEffect(() => {
    setDismissedQuestionIds(new Set());
    setDismissedPlanKeys(new Set());
  }, [sessionId]);

  useEffect(() => {
    setDismissedQuestionIds((current) => {
      const answeredIds = collectAnsweredToolUseIds(events);
      if (answeredIds.size === 0) return current;
      const next = new Set(current);
      let changed = false;
      for (const id of answeredIds) {
        if (!next.has(id)) {
          next.add(id);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [events]);


  const hostCapabilities = useHostCapabilities();
  const canCaptureScreen = hostCapabilities.has('computer.capture');
  const [capturingScreen, setCapturingScreen] = useState(false);

  /** 手动贴屏(需求 17):截主屏 → 作为图片附件贴进当前会话。 */
  const captureScreenIntoComposer = async () => {
    if (capturingScreen) return;
    setCapturingScreen(true);
    try {
      const shot = await shellFacade.captureDesktopScreen();
      await addSelectedFiles([base64PngToFile(shot.image, screenshotFileName())]);
    } catch (error) {
      logger.error('Failed to capture desktop screen', { sessionId }, serializeError(error));
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setCapturingScreen(false);
    }
  };

  const openFilePicker = () => {
    setAddMenuOpen(false);
    fileInputRef.current?.click();
  };

  const addSelectedFiles = async (files: File[]) => {
    const currentText = editorRef.current?.getText() ?? composerText;
    await addFilesToComposer(files, {
      addAttachment: (file) => aui.composer().addAttachment(file),
      insertReference: (reference) => editorRef.current?.setText(appendComposerReference(currentText, reference)),
      projectPath,
      fileItems: allFileEntries,
    });
  };

  const handleFileSelection = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = '';
    await addSelectedFiles(files);
  };

  const handleComposerPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (files.length === 0) {
      return;
    }

    event.preventDefault();
    void addSelectedFiles(files);
  };

  const selectTriggerItem = (item: Unstable_TriggerItem) => {
    const nextText = replaceActiveTrigger(composerText, activeTrigger, item, formatter);
    setManualTrigger(null);
    setSuppressedTrigger(activeTrigger);
    editorRef.current?.setText(nextText);
  };

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!menuVisible) return;
    if (menuItems.length === 0) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setManualTrigger(null);
        setSuppressedTrigger((current) => activeTrigger ?? current);
      }
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      setHighlightedIndex((index) => (index + 1) % menuItems.length);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      setHighlightedIndex((index) => (index - 1 + menuItems.length) % menuItems.length);
      return;
    }
    if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
      event.preventDefault();
      event.stopPropagation();
      const selected = menuItems[highlightedIndex] ?? menuItems[0];
      if (selected) selectTriggerItem(selected);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setManualTrigger(null);
      setSuppressedTrigger((current) => activeTrigger ?? current);
    }
  };

  return (
    // 发送框宽度完全继承共享内容列：首页与会话页使用同一列宽与响应式内边距，
    // 不再给自身叠加额外宽度，避免会话切换时发送框左右跳动。
    <div
      ref={composerRootRef}
      className="relative mx-auto flex w-full flex-col"
      onKeyDownCapture={handleComposerKeyDown}
    >
      {menuVisible && (
        <TriggerMenu
          char={activeChar ?? '/'}
          slashGroups={slashItemsByCategory}
          fileItems={fileItems}
          highlightedIndex={highlightedIndex}
          onHighlight={setHighlightedIndex}
          onSelect={selectTriggerItem}
        />
      )}

      <QueuedMessages sessionId={sessionId} onEdit={handleEditQueuedQuery} />

      {/* ── Composer ── */}
      <ComposerPrimitive.Root className="relative flex w-full flex-col">
        <ComposerPrimitive.AttachmentDropzone className="relative flex w-full flex-col">
          <div
            className={cn(
              // 描边交给 `shadow-elevation-prominent`（它自带 1px 描边）。这里再挂一条
              // `border` 会变成两条线叠着 —— 实测就是这个「重影」：border 画在盒内、
              // 描边画在盒外，边缘看着比 Codex 粗一倍。Codex 的输入框只有一条发丝线。
              'aui-composer-root flex w-full flex-col gap-2 overflow-visible rounded-xl bg-[hsl(var(--surface-1))] p-2.5 shadow-elevation-prominent transition-all duration-normal',
            )}
          >
            <input
              ref={fileInputRef}
              type="file"
              className="hidden"
              multiple
              onChange={(event) => void handleFileSelection(event)}
            />
            {/* 附件条只在真的有附件时占位：空着也渲染会在输入框上方留下一整行空行
                （父级 `gap-2` 照给间距），顶部的红色空带就是这么来的。 */}
            {attachmentCount > 0 && (
              <div className="flex flex-wrap gap-2" data-testid="composer-attachment-list">
                <ComposerPrimitive.Attachments>
                  {() => <ComposerAttachmentPreview />}
                </ComposerPrimitive.Attachments>
              </div>
            )}
            <BrowserElementPills sessionId={sessionId} />
            {hasPendingPermissions ? (
              pendingPermissions.length === 1 ? (
                <PermissionApprovalCard
                  request={pendingPermissions[0]}
                  onResponse={async (response) => {
                    await onPermissionResponse?.(pendingPermissions[0].request_id, response);
                  }}
                />
              ) : (
                <PermissionApprovalTabs
                  requests={pendingPermissions}
                  onResponse={async (request, response) => {
                    await onPermissionResponse?.(request.request_id, response);
                  }}
                />
              )
            ) : pendingQuestion ? (
              <AskUserQuestionCard
                key={pendingQuestion.toolUseId}
                sessionId={sessionId}
                toolUseId={pendingQuestion.toolUseId}
                questions={pendingQuestion.questions}
                variant="composer"
                onSubmitted={() => {
                  setDismissedQuestionIds((current) => new Set(current).add(pendingQuestion.toolUseId));
                }}
              />
            ) : pendingPlan ? (
              <ProposedPlanApprovalCard
                title={pendingPlan.title}
                onSubmit={async (content, approved) => {
                  try {
                    if (approved) {
                      await updateSessionPermissions(
                        sessionId,
                        mapExecutionModeToPermissionConfig(agentKind, 'full_access'),
                        'off',
                      );
                    }
                    setDismissedPlanKeys((current) => new Set(current).add(pendingPlan.key));
                    aui.composer().setText(content);
                    aui.composer().send();
                  } catch (err) {
                    logger.error('Failed to approve proposed plan', { sessionId, approved }, serializeError(err));
                    throw err;
                  }
                }}
                onDismiss={() => {
                  setDismissedPlanKeys((current) => new Set(current).add(pendingPlan.key));
                }}
              />
            ) : pendingComputerUseApproval ? (
              // 原生门先发生(它闸的是「模型能不能调这个工具」),所以排在前面;
              // 电脑控制审批是这一步动作的粒度放行,答完原生门再答它。
              <ComputerUseApprovalCard
                key={pendingComputerUseApproval.request_id}
                request={pendingComputerUseApproval}
                onResponse={async (choice) => {
                  await onComputerUseApprovalResponse?.(
                    pendingComputerUseApproval.request_id,
                    choice,
                  );
                }}
              />
            ) : (
              <CodeMuxLexicalComposerInput
                ref={editorRef}
                submitMode="enter"
                placeholder={showShortcutHintInPlaceholder && focusComposerHint ? `${placeholder} · ${focusComposerHint}` : placeholder}
                directiveChip={DIRECTIVE_CHIP}
                formatter={formatter}
                onPaste={handleComposerPaste}
                onTextChange={handleTextChange}
                onCursorChange={handleCursorChange}
                className="relative min-h-10 max-h-50 w-full overflow-y-auto text-sm leading-6 text-foreground outline-none [&_.aui-lexical-input]:min-h-10 [&_.aui-lexical-input]:max-h-50 [&_.aui-lexical-input]:overflow-y-auto [&_.aui-lexical-input]:border-0 [&_.aui-lexical-input]:bg-transparent [&_.aui-lexical-input]:px-2 [&_.aui-lexical-input]:py-1 [&_.aui-lexical-input]:text-sm [&_.aui-lexical-input]:leading-6 [&_.aui-lexical-input]:text-foreground [&_.aui-lexical-input]:shadow-none [&_.aui-lexical-input]:outline-none [&_.aui-lexical-input]:ring-0 [&_.aui-lexical-input]:focus-visible:outline-none [&_.aui-lexical-placeholder]:pointer-events-none [&_.aui-lexical-placeholder]:absolute [&_.aui-lexical-placeholder]:left-2 [&_.aui-lexical-placeholder]:top-1 [&_.aui-lexical-placeholder]:text-sm [&_.aui-lexical-placeholder]:leading-6 [&_.aui-lexical-placeholder]:text-muted-foreground/70"
              />
            )}

            {!hasPendingPermissions && !pendingQuestion && !pendingPlan && !pendingComputerUseApproval && <div className="@container/composer-bar relative flex w-full min-w-0 items-center justify-between pl-1">
              <div className="flex shrink-0 items-center gap-2">
                <Popover open={addMenuOpen} onOpenChange={setAddMenuOpen}>
                  <TooltipProvider delayDuration={300}>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <PopoverTrigger asChild>
                          <button
                            type="button"
                            disabled={disabled}
                            aria-label="添加附件或功能"
                            className={cn(
                              COMPOSER_BAR_CONTROL_CLASS,
                              COMPOSER_BAR_ICON_CONTROL_CLASS,
                            )}
                          >
                            <Plus className="h-4 w-4" />
                          </button>
                        </PopoverTrigger>
                      </TooltipTrigger>
                      <TooltipContent>添加附件或功能</TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                <PopoverContent
                  side="top"
                  sideOffset={8}
                  align="start"
                  className="w-44 overflow-hidden rounded-xl border border-border/70 bg-[hsl(var(--surface-2))]/98 p-1 shadow-elevation backdrop-blur-lg"
                >
                  <button
                    type="button"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => { openFilePicker(); }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm text-foreground transition-colors hover:bg-muted/56"
                  >
                    <FilePlus2 className="h-4 w-4 text-muted-foreground" />
                    <span>选择文件</span>
                  </button>
                  {canCaptureScreen ? (
                    // 手动贴屏(需求 17)与「选择文件」同为附件来源,合并进 + 菜单,
                    // 不再在工具栏上占一个独立按钮。
                    <button
                      type="button"
                      disabled={disabled || capturingScreen}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => { setAddMenuOpen(false); void captureScreenIntoComposer(); }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm text-foreground transition-colors hover:bg-muted/56 disabled:pointer-events-none disabled:opacity-50"
                    >
                      <Camera className="h-4 w-4 text-muted-foreground" />
                      <span>截取桌面</span>
                    </button>
                  ) : null}
                  {showComposerPlanControls && onActivatePlanMode ? (
                    <button
                      type="button"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => { onActivatePlanMode(); setAddMenuOpen(false); }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm text-muted-foreground transition-colors hover:bg-muted/46 hover:text-foreground"
                    >
                      <ListTodo className="h-4 w-4" />
                      <span>计划模式</span>
                    </button>
                  ) : null}
                </PopoverContent>
              </Popover>
                {permissionSelector}
                {showComposerPlanControls && planMode === 'on' && onTogglePlanMode ? (
                  // Active Plan indicator — entry lives in the add (+) menu;
                  // clicking the chip exits plan mode without touching the tier.
                  <TooltipHint content="计划模式：先规划再实施（点击关闭）">
                    <button
                      type="button"
                      onClick={onTogglePlanMode}
                      aria-pressed="true"
                      aria-label="关闭计划模式"
                      className={cn(
                        COMPOSER_BAR_CONTROL_CLASS,
                        'text-primary hover:bg-primary/10 hover:text-primary',
                      )}
                    >
                      <ListTodo className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">计划</span>
                    </button>
                  </TooltipHint>
                ) : null}
              </div>
              <div className="flex min-w-0 items-center justify-end gap-1">
                {contextUsage ? (
                  <ContextDisplay
                    usedTokens={contextUsage.usedTokens}
                    totalTokens={contextUsage.totalTokens}
                    modelName={modelName}
                    inputTokens={contextUsage.inputTokens}
                    cachedTokens={contextUsage.cachedTokens}
                    outputTokens={contextUsage.outputTokens}
                  />
                ) : null}
                {modelSelector ?? (
                  <span className="max-w-54 truncate rounded-full border border-border/45 bg-[hsl(var(--surface-2))]/64 px-2.5 py-1 text-ui-caption text-muted-foreground/74">
                    {modelName ?? ''}
                  </span>
                )}
                {flowActive ? (
                  <TooltipHint content={`停止当前任务${abortHint ? ` · ${abortHint}` : ''}`}>
                    <button
                      type="button"
                      onClick={() => void onStop?.()}
                      aria-label="停止当前任务"
                      aria-keyshortcuts={abortAria ?? undefined}
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[hsl(var(--destructive-vivid)/0.12)] text-[hsl(var(--destructive-vivid))] transition-colors duration-fast hover:bg-[hsl(var(--destructive-vivid)/0.18)]"
                    >
                      <Square className="h-3.5 w-3.5" fill="currentColor" />
                    </button>
                  </TooltipHint>
                ) : (
                  <TooltipHint content="发送">
                    <button
                      type="button"
                      onClick={() => {
                        if (!disabled && !loading && hasInput) {
                          editorRef.current?.send();
                        }
                      }}
                      disabled={disabled || loading || !hasInput}
                      className={cn(
                        'flex h-8 w-8 shrink-0 items-center justify-center rounded-xl transition-all duration-normal active:scale-95',
                        hasInput && !disabled && !loading
                          ? 'bg-primary text-primary-foreground shadow-elevation-subtle hover:bg-primary/94'
                          // 空输入:照 Codex 用「反色实心 + 半透明」—— 底取 ink 极(深色是
                          // 亮灰、浅色是墨)、图标取 surface 极,整枚压到半透明。
                          // 深色下渲染约 #8e8e8e(Codex 实测 ~#939393);此前用
                          // `--surface-3`(#232323) 比输入框(#2f2f2f)还深,读成一个洞。
                          : 'cursor-not-allowed bg-foreground text-background opacity-50',
                      )}
                      aria-label="发送"
                    >
                      {loading ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <ArrowUp className="h-4 w-4" strokeWidth={2.5} />
                      )}
                    </button>
                  </TooltipHint>
                )}
              </div>
            </div>}
          </div>
        </ComposerPrimitive.AttachmentDropzone>
        </ComposerPrimitive.Root>
    </div>
  );
}

function ProposedPlanApprovalCard({
  title,
  onSubmit,
  onDismiss,
}: {
  title: string;
  onSubmit: (content: string, approved: boolean) => void | Promise<void>;
  onDismiss: () => void;
}) {
  const [mode, setMode] = useState<'approve' | 'adjust'>('approve');
  const [adjustment, setAdjustment] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const content = mode === 'approve' ? '是，实施此计划' : adjustment.trim();
  const canSubmit = content.length > 0 && !submitting;

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    try {
      await onSubmit(content, mode === 'approve');
    } catch {
      setError('权限切换失败，计划尚未发送。请稍后重试。');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-3 rounded-2xl bg-[hsl(var(--surface-2))]/66 p-3">
      <div>
        <p className="px-1 text-ui-title font-semibold text-foreground">实施此计划？</p>
        <p className="mt-0.5 line-clamp-1 px-1 text-xs text-muted-foreground/70">{title}</p>
      </div>
      <div className="overflow-hidden rounded-lg border border-border/18 bg-[hsl(var(--surface-3))]/22">
        <button
          type="button"
          onClick={() => {
            if (submitting) return;
            setMode('approve');
            setError(null);
          }}
          disabled={submitting}
          className={cn(
            'flex w-full items-center gap-2 border-b border-border/12 px-3 py-2 text-left text-sm transition-colors',
            mode === 'approve'
              ? 'bg-muted/92 dark:bg-[hsl(var(--muted-foreground))/0.28] text-foreground'
              : 'text-muted-foreground hover:bg-muted/42 hover:text-foreground',
            submitting && 'cursor-wait opacity-70',
            'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-foreground/35',
          )}
        >
          <span className={cn(
            'flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-ui-caption font-semibold',
            mode === 'approve' ? 'border-foreground bg-foreground text-background' : 'border-muted-foreground/30 text-muted-foreground',
          )}>
            1
          </span>
          <span className="font-medium">是，实施此计划</span>
        </button>
        <button
          type="button"
          onClick={() => {
            if (submitting) return;
            setMode('adjust');
            setError(null);
          }}
          disabled={submitting}
          className={cn(
            'flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors',
            mode === 'adjust'
              ? 'bg-muted/92 dark:bg-[hsl(var(--muted-foreground))/0.28] text-foreground'
              : 'text-muted-foreground hover:bg-muted/42 hover:text-foreground',
            submitting && 'cursor-wait opacity-70',
            'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-foreground/35',
          )}
        >
          <span className={cn(
            'flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-ui-caption font-semibold',
            mode === 'adjust' ? 'border-foreground bg-foreground text-background' : 'border-muted-foreground/30 text-muted-foreground',
          )}>
            2
          </span>
          <span className="font-medium">否，请告知 Codex 如何调整</span>
        </button>
        {mode === 'adjust' ? (
          <div className="border-t border-border/12 p-2">
            <div className="rounded-md border border-border/35 bg-background/45 p-0.5 transition-colors focus-within:border-foreground/30 focus-within:bg-muted/18">
              <input
                value={adjustment}
                onChange={(event) => {
                  setAdjustment(event.target.value);
                  setError(null);
                }}
                placeholder="告诉 Codex 需要怎样调整计划..."
                autoFocus
                disabled={submitting}
                className="w-full rounded border-0 bg-transparent px-2.5 py-1.5 text-sm text-foreground outline-none placeholder:text-muted-foreground/55 focus:ring-0"
              />
            </div>
          </div>
        ) : null}
      </div>
      {error ? (
        <p className="px-1 text-xs text-destructive">{error}</p>
      ) : null}
      <div className="flex items-center justify-end gap-2 px-1">
        <button
          type="button"
          onClick={onDismiss}
          disabled={submitting}
          className="rounded-md px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/46 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-foreground/35"
        >
          忽略
        </button>
        <button
          type="button"
          onClick={() => void handleSubmit()}
          disabled={!canSubmit}
          className={cn(
            'inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors',
            canSubmit
              ? 'bg-primary text-primary-foreground hover:bg-primary/92'
              : 'cursor-not-allowed bg-muted/40 text-muted-foreground',
            'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-foreground/35',
          )}
        >
          <span>{submitting ? '提交中...' : '提交'}</span>
          <Check className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}

export function findLatestPendingProposedPlan(events: AgentMessage[], dismissedKeys: Set<string>): PendingProposedPlan | null {
  let hasResultAfterAssistant = false;

  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.kind === 'user') {
      return null;
    }
    if (event.kind === 'result') {
      hasResultAfterAssistant = true;
      continue;
    }
    if (event.kind !== 'assistant' || !hasResultAfterAssistant) {
      continue;
    }

    const text = getAssistantText(event);
    const parsed = parseProposedPlan(text);
    if (!parsed) {
      return null;
    }

    const key = `${index}:${parsed.planMarkdown}`;
    if (dismissedKeys.has(key)) {
      return null;
    }

    return {
      key,
      title: getProposedPlanTitle(parsed.planMarkdown),
    };
  }

  return null;
}

function getAssistantText(event: Extract<AgentMessage, { kind: 'assistant' }>): string {
  return event.data.message.content
    .filter((block): block is { type: 'text'; text: string } =>
      block?.type === 'text' && typeof block.text === 'string',
    )
    .map((block) => block.text)
    .join('\n\n')
    .trim();
}

export function ComposerAttachmentPreview() {
  const attachment = useAuiState((state) => state.attachment);
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const imagePart = attachment?.content?.find((part): part is { type: 'image'; image: string } =>
    part.type === 'image' && typeof (part as { image?: unknown }).image === 'string',
  );
  const imageSrc = imagePart?.image ?? objectUrl;

  useEffect(() => {
    if (!attachment?.file || !attachment.type.startsWith('image')) {
      setObjectUrl(null);
      return;
    }

    const nextUrl = URL.createObjectURL(attachment.file);
    setObjectUrl(nextUrl);

    return () => {
      URL.revokeObjectURL(nextUrl);
    };
  }, [attachment?.file, attachment?.type]);

  return (
    <AttachmentPrimitive.Root className="flex">
      <div className="group relative flex h-18 w-18">
        {imageSrc ? (
          <ImageAttachmentPreview
            src={imageSrc}
            alt={attachment?.name ?? 'Attachment'}
            thumbnailClassName="h-18 w-18"
          />
        ) : (
          <div className="flex h-18 w-18 overflow-hidden rounded-lg border border-border/70 bg-[hsl(var(--surface-2))] shadow-elevation-subtle">
            <AttachmentPrimitive.unstable_Thumb className="flex h-full w-full items-center justify-center text-xs text-muted-foreground" />
          </div>
        )}
        <TooltipHint content="移除附件">
          <AttachmentPrimitive.Remove
            className="absolute right-1 top-1 inline-flex h-5 w-5 items-center justify-center rounded-full bg-background/92 text-muted-foreground opacity-100 shadow-sm ring-1 ring-border/50 transition-colors hover:text-foreground"
            aria-label="移除附件"
          >
            <X className="h-3.5 w-3.5" />
          </AttachmentPrimitive.Remove>
        </TooltipHint>
      </div>
    </AttachmentPrimitive.Root>
  );
}

type AddFilesOptions = {
  addAttachment: (file: File) => Promise<unknown>;
  insertReference: (reference: string) => void;
  projectPath?: string | null;
  fileItems: FileEntry[];
};

/** 把存量 dataUrl 附件还原成 File 并重新挂到发送框；单张失败只记日志，不中断其余。 */
async function restoreComposerImageAttachments(
  addAttachment: (file: File) => Promise<unknown>,
  images: ReadonlyArray<{ name: string; mediaType: string; dataUrl: string }>,
  logContext: Record<string, unknown>,
): Promise<void> {
  for (const image of images) {
    try {
      const response = await fetch(image.dataUrl);
      const blob = await response.blob();
      const file = new File([blob], image.name, {
        type: image.mediaType || blob.type || 'image/png',
      });
      await addAttachment(file);
    } catch (error) {
      logger.warn('Failed to restore image attachment into the composer', {
        ...logContext,
        fileName: image.name,
      }, serializeError(error));
    }
  }
}

async function addFilesToComposer(files: File[], options: AddFilesOptions): Promise<void> {
  for (const file of files) {
    const imageFile = normalizeImageFile(file);
    if (imageFile) {
      await options.addAttachment(imageFile);
      continue;
    }

    const reference = getProjectRelativeReference(file, options.projectPath, options.fileItems);
    if (reference) {
      options.insertReference(reference);
    }
  }
}

function normalizeImageFile(file: File): File | null {
  if (file.type.startsWith('image/')) {
    return file;
  }

  const mediaType = inferImageMediaType(file.name);
  if (!mediaType) {
    return null;
  }

  return new File([file], file.name, {
    type: mediaType,
    lastModified: file.lastModified,
  });
}

function inferImageMediaType(name: string): string | null {
  const extension = name.split('.').pop()?.toLowerCase();
  switch (extension) {
    case 'apng':
      return 'image/apng';
    case 'avif':
      return 'image/avif';
    case 'gif':
      return 'image/gif';
    case 'jpg':
    case 'jpeg':
    case 'jfif':
    case 'pjpeg':
    case 'pjp':
      return 'image/jpeg';
    case 'png':
      return 'image/png';
    case 'svg':
      return 'image/svg+xml';
    case 'webp':
      return 'image/webp';
    default:
      return null;
  }
}

function getProjectRelativeReference(file: File, projectPath: string | null | undefined, fileItems: FileEntry[]): string | null {
  const webkitRelativePath = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
  const candidate = normalizeReferencePath(webkitRelativePath || file.name);
  if (fileItems.some((item) => normalizeReferencePath(item.relativePath) === candidate)) {
    return candidate;
  }

  if (!projectPath) {
    return null;
  }

  return fileItems.find((item) => item.name === file.name)?.relativePath ?? null;
}


function normalizeReferencePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+/, '');
}

function TriggerMenu({
  char,
  slashGroups,
  fileItems,
  highlightedIndex,
  onHighlight,
  onSelect,
}: {
  char: '/' | '@';
  slashGroups: Array<{ category: TriggerCategory; items: Unstable_TriggerItem[] }>;
  fileItems: Unstable_TriggerItem[];
  highlightedIndex: number;
  onHighlight: (index: number) => void;
  onSelect: (item: Unstable_TriggerItem) => void;
}) {
  const totalItems = char === '/' ? slashGroups.reduce((sum, g) => sum + g.items.length, 0) : fileItems.length;
  let index = 0;

  // 键盘上下键移动光标时把高亮行带进视野：技能一多列表就长，不跟随的话
  // 「选中了哪一条」只能靠看不见的那一行。
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = scrollRef.current?.querySelector<HTMLElement>(
      `[data-menu-index="${highlightedIndex}"]`,
    );
    node?.scrollIntoView({ block: 'nearest' });
  }, [highlightedIndex]);

  return (
    <div className="absolute bottom-full left-0 right-0 z-50 mb-3 max-h-[min(28rem,calc(100vh-6rem))] overflow-hidden rounded-xl border border-border/70 bg-[hsl(var(--surface-2))]/98 shadow-elevation backdrop-blur-lg">
      <div ref={scrollRef} className="max-h-[inherit] overflow-y-auto py-2">
        {totalItems === 0 ? (
          <div className="px-3 py-4 text-center text-xs text-muted-foreground/60">
            {char === '/' ? '没有匹配的命令' : '没有匹配的文件'}
          </div>
        ) : char === '/' ? (
          slashGroups.map((group) => (
            // 内缩放在这一层，不放在行上：`<button>` 即便 `display:flex`，`mx-*` 也不会
            // 把盒子撑到满宽（那会让药丸缩成一小团，只包住文字）。父级 padding + 行 `w-full`
            // 才是可靠的内缩药丸。分组标题同层同内缩，于是标题图标与行图标对齐。
            <div key={group.category.id} className="px-2">
              <div className="flex items-center gap-2 px-2.5 py-1.5 text-ui-micro font-semibold uppercase tracking-normal text-muted-foreground/60">
                {getCategoryIcon(group.category.id)}
                <span>{group.category.label}</span>
              </div>
              {group.items.map((item) => {
                const itemIndex = index++;
                return (
                  <TriggerMenuItem
                    key={item.id}
                    item={item}
                    index={itemIndex}
                    highlighted={itemIndex === highlightedIndex}
                    onHighlight={onHighlight}
                    onSelect={onSelect}
                  />
                );
              })}
            </div>
          ))
        ) : (
          <>
            <div className="px-2">
              <div className="flex items-center gap-2 px-2.5 pb-1.5 pt-0 text-xs font-semibold uppercase tracking-normal text-muted-foreground">
                <FileCode2 className="h-3.5 w-3.5" />
                <span>引用文件</span>
              </div>
            </div>
            <div className="px-2">
              {fileItems.map((item, itemIndex) => (
                <TriggerMenuItem
                  key={item.id}
                  item={item}
                  index={itemIndex}
                  highlighted={itemIndex === highlightedIndex}
                  onHighlight={onHighlight}
                  onSelect={onSelect}
                />
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function TriggerMenuItem({
  item,
  index,
  highlighted,
  onHighlight,
  onSelect,
}: {
  item: Unstable_TriggerItem;
  index: number;
  highlighted: boolean;
  onHighlight: (index: number) => void;
  onSelect: (item: Unstable_TriggerItem) => void;
}) {
  const isFile = item.type === 'file' || item.type === 'directory';

  return (
    <button
      type="button"
      data-command-id={item.type === 'command' ? item.id : undefined}
      data-file-id={isFile ? item.id : undefined}
      data-menu-index={index}
      aria-current={highlighted || undefined}
      onMouseEnter={() => onHighlight(index)}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => onSelect(item)}
      className={cn(
        // ZCode 那套：单行、**中性**内缩药丸，不用 accent。高亮靠「药丸压在面板上」
        // 这件事本身成立，不靠颜色跳出来 —— 满幅底色 + 竖条 + 彩色图标三样一起上
        // 会把整张列表压得又花又吵。
        // 单行是关键：描述独占一行会把每条撑到 48px，十来条命令就把菜单拉得又高又稀。
        // `w-full` 不能省，见上面 group 那层的注释。
        'option-row flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left',
        highlighted ? 'option-row-selected' : 'option-row-hover',
      )}
    >
      {/* 只留字形不留底块：药丸里再嵌一个实心小方块，深色下会读成「药丸里开了个洞」。
          单行布局下图标缩到 16px 当「类型提示」用，folder 与文件同名时才分得开。 */}
      <span
        className={cn(
          'inline-flex shrink-0 items-center justify-center',
          highlighted ? 'text-foreground' : 'text-muted-foreground',
        )}
      >
        {isFile ? (item.type === 'directory' ? <Folder className="h-4 w-4" /> : <FileTypeIcon filePath={item.id} className="h-4 w-4" />) : getCommandIcon(item.id)}
      </span>
      <span className="shrink-0 truncate text-sm font-medium text-foreground" style={{ fontFamily: 'var(--font-ui)' }}>
        {item.label}
      </span>
      {getCommandSourceLabel(item) && (
        <span className="shrink-0 text-ui-caption text-muted-foreground">
          {getCommandSourceLabel(item)}
        </span>
      )}
      {getItemArgsHint(item) && (
        <span className="shrink-0 text-xs text-muted-foreground">{getItemArgsHint(item)}</span>
      )}
      {item.description && (
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{item.description}</span>
      )}
    </button>
  );
}

function groupCommands(commands: SlashCommand[], query: string, agentKind: AgentKind) {
  const q = query.trim().toLowerCase();
  return CATEGORY_ORDER.map((category) => ({
    category: { id: category, label: CATEGORY_LABELS[category] },
    items: commands
      .filter((command) => command.category === category && matchesCommand(command, q))
      .map((command) => toTriggerItem(command, agentKind)),
  })).filter((group) => group.items.length > 0);
}

type ActiveTrigger = { char: '/' | '@'; start: number; query: string };

function detectActiveTrigger(text: string, cursorOffset: number): ActiveTrigger | null {
  for (const m of text.matchAll(TRIGGER_RE)) {
    const start = (m.index ?? 0) + (m[1]?.length ?? 0);
    const query = m[3] ?? '';
    // Only consider the trigger if the cursor is within the query range
    // (after the trigger char, at or before the end of the query).
    if (cursorOffset < start + 1 || cursorOffset > start + 1 + query.length) {
      continue;
    }
    if (m[2] !== '/' && m[2] !== '@') return null;
    return {
      char: m[2],
      start,
      query,
    };
  }
  return null;
}

function isSameTrigger(a: ActiveTrigger, b: ActiveTrigger | null) {
  return b !== null && a.char === b.char && a.start === b.start && a.query === b.query;
}

function isCompletedTrigger(trigger: ActiveTrigger, files: FileEntry[]): boolean {
  if (!trigger.query) {
    return false;
  }

  if (trigger.char === '/') {
    return false;
  }

  return files.some((file) => file.relativePath === trigger.query || file.name === trigger.query);
}

function replaceActiveTrigger(
  text: string,
  active: ActiveTrigger | null,
  item: Unstable_TriggerItem,
  formatter: Unstable_DirectiveFormatter,
) {
  const directive = formatter.serialize(item);
  if (!active) return directive;
  const end = active.start + active.char.length + active.query.length;
  const suffix = text.slice(end).replace(/^[ \t]+/, '');
  return `${text.slice(0, active.start)}${directive}${suffix}`;
}

export function parseComposerDirectives(text: string): Unstable_DirectiveSegment[] {
  const segments: Unstable_DirectiveSegment[] = [];
  let lastIndex = 0;

  for (const match of text.matchAll(PARSE_DIRECTIVE_RE)) {
    const leading = match[1] ?? match[3] ?? match[5] ?? '';
    const raw = match[2] || match[4] || match[6] || '';
    const start = match.index + leading.length;
    if (start > lastIndex) {
      segments.push({ kind: 'text', text: text.slice(lastIndex, start) });
    }
    segments.push(toDirectiveMention(raw));
    lastIndex = start + raw.length;
  }

  if (lastIndex < text.length) {
    segments.push({ kind: 'text', text: text.slice(lastIndex) });
  }

  return segments;
}

function toDirectiveMention(raw: string): Unstable_DirectiveSegment {
  if (raw.startsWith('[')) {
    const linkMatch = /^\[([^\]]*)\]\(([^)]*)\)$/.exec(raw);
    if (linkMatch) {
      const label = linkMatch[1];
      const path = linkMatch[2];
      if (label.startsWith('$')) {
        return { kind: 'mention', type: 'command', label: label.slice(1), id: label.slice(1) };
      }
      return {
        kind: 'mention',
        type: path.endsWith('/') ? 'directory' : 'file',
        label: label || getPathLabel(path),
        id: path,
      };
    }
  }

  if (raw.startsWith('@')) {
    const id = raw.slice(1);
    return {
      kind: 'mention',
      type: id.endsWith('/') ? 'directory' : 'file',
      label: getPathLabel(id),
      id,
    };
  }

  if (raw.startsWith('/')) {
    return { kind: 'mention', type: 'command', label: raw.slice(1), id: raw.slice(1) };
  }

  return { kind: 'mention', type: 'file', label: raw, id: raw };
}

function appendSkillFilePath(directoryPath: string): string {
  const normalized = directoryPath.replace(/[\\/]+$/, '');
  const separator = directoryPath.includes('\\') ? '\\' : '/';
  return normalized + separator + 'SKILL.md';
}

function toTriggerItem(command: SlashCommand, agentKind: AgentKind): Unstable_TriggerItem {
  return {
    id: command.name,
    type: 'command',
    label: `/${command.name}`,
    description: command.description,
    metadata: {
      category: command.category,
      agentKind,
      argsHint: command.argsHint ?? '',
      filePath: command.filePath ?? '',
      scope: command.scope ?? '',
      source: command.source ?? '',
      sourcePath: command.sourcePath ?? '',
    },
  };
}

function getCommandSourceLabel(item: Unstable_TriggerItem): string | null {
  if (item.type !== 'command' || item.metadata?.scope !== 'project') {
    return null;
  }
  const sourcePath = typeof item.metadata.sourcePath === 'string' ? item.metadata.sourcePath : '';
  return sourcePath ? `项目 · ${sourcePath}` : '项目';
}

function toFileTriggerItem(file: FileEntry): Unstable_TriggerItem {
  return {
    id: file.relativePath,
    type: file.isDir ? 'directory' : 'file',
    label: file.name,
    description: file.rootName ? `${file.rootName} · ${file.relativePath}` : file.relativePath,
  };
}

function matchesCommand(command: SlashCommand, q: string) {
  if (!q) return true;
  return (
    command.name.toLowerCase().includes(q) ||
    command.description.toLowerCase().includes(q) ||
    command.alias?.some((a) => a.toLowerCase().includes(q)) === true
  );
}

function getItemArgsHint(item: Unstable_TriggerItem) {
  const h = item.metadata?.argsHint;
  return typeof h === 'string' && h.length > 0 ? h : undefined;
}

function getCategoryIcon(id: string) {
  switch (id) {
    case 'session': return <FolderPlus className="h-4 w-4" />;
    case 'info': return <Info className="h-4 w-4" />;
    case 'builtin': return <Sparkles className="h-4 w-4" />;
    case 'custom': return <Wrench className="h-4 w-4" />;
    case 'skill': return <Zap className="h-4 w-4" />;
    default: return <Terminal className="h-4 w-4" />;
  }
}

function getCommandIcon(id: string) {
  switch (id) {
    case 'new': return <FolderPlus className="h-4 w-4" />;
    case 'clear': return <Layers className="h-4 w-4" />;
    case 'compact': return <Zap className="h-4 w-4" />;
    case 'status': case 'explain': return <Info className="h-4 w-4" />;
    case 'review': case 'code-review': case 'security-review': case 'deep-research': return <Search className="h-4 w-4" />;
    case 'test': case 'verify': return <TestTube2 className="h-4 w-4" />;
    case 'fix': case 'debug': case 'refactor': return <Wrench className="h-4 w-4" />;
    case 'run': case 'init': return <Terminal className="h-4 w-4" />;
    default: return <Sparkles className="h-4 w-4" />;
  }
}

function getDirectiveKind(type: string): CodeMuxDirectiveKind {
  if (type === 'file' || type === 'directory') {
    return type;
  }
  return 'command';
}
