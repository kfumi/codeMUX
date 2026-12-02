import { Clock, Folder, ListFilter, Search } from 'lucide-react';

import { useShortcutAriaKeyshortcuts, useShortcutHint } from '../../hooks/useShortcutHint';
import type { SidebarView } from '../../stores/sidebarViewStore';
import { Button } from '../ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { TooltipHint } from '../ui/tooltip';

interface SessionListHeaderProps {
  view: SidebarView;
  onViewChange: (view: SidebarView) => void;
  onOpenSearch: () => void;
}

/**
 * 任务列表标题栏：左侧「任务列表」标题，右侧搜索图标与筛选菜单。
 *
 * 对齐 ZCode 的 `ProjectSidebarListHeader` —— 搜索不再是侧栏顶部一条常驻大按钮，
 * 而是收进列表标题栏的图标；筛选菜单只提供「按项目 / 最近更新」两项。
 */
export function SessionListHeader({ view, onViewChange, onOpenSearch }: SessionListHeaderProps) {
  const searchShortcutHint = useShortcutHint('openSearch');
  const searchAria = useShortcutAriaKeyshortcuts('openSearch');

  return (
    <div
      className="flex min-w-0 shrink-0 items-center gap-1 px-2 pb-2"
      data-testid="sidebar-search-toolbar"
    >
      {/* 对齐 ZCode：标题用 `text-foreground-subtle`（次级墨色），比下面
          置顶/项目/对话分区标题的 `subtlest`（tertiary）亮一档。 */}
      <span className="min-w-0 flex-1 truncate px-2.5 text-ui-body font-medium text-[hsl(var(--sidebar-fg-secondary))]">
        任务列表
      </span>
      <TooltipHint
        content={`搜索${searchShortcutHint ? ` · ${searchShortcutHint}` : ''}`}
        side="bottom"
      >
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0 rounded-md text-[hsl(var(--sidebar-fg-secondary))] hover:bg-[hsl(var(--sidebar-muted))] hover:text-[hsl(var(--sidebar-fg))]"
          aria-label="搜索"
          aria-keyshortcuts={searchAria ?? undefined}
          data-testid="sidebar-search-open"
          onClick={onOpenSearch}
        >
          <Search className="h-3.5 w-3.5" />
        </Button>
      </TooltipHint>
      <DropdownMenu>
        <TooltipHint content="筛选视图" side="bottom">
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7 shrink-0 rounded-md text-[hsl(var(--sidebar-fg-secondary))] hover:bg-[hsl(var(--sidebar-muted))] hover:text-[hsl(var(--sidebar-fg))]"
              aria-label="筛选视图"
              data-testid="sidebar-view-menu"
            >
              <ListFilter className="h-3.5 w-3.5" />
            </Button>
          </DropdownMenuTrigger>
        </TooltipHint>
        <DropdownMenuContent align="end">
          <DropdownMenuRadioGroup
            value={view}
            onValueChange={(value) => {
              if (value === 'projects' || value === 'recent') onViewChange(value);
            }}
          >
            <DropdownMenuRadioItem data-testid="sidebar-view-projects" value="projects">
              <Folder className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              按项目
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem data-testid="sidebar-view-recent" value="recent">
              <Clock className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              最近更新
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
