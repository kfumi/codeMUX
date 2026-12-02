/**
 * 侧栏任务列表的视图偏好。
 *
 * 只保留两种视图：
 * - `projects`：按项目分组（置顶 / 项目 / 未归属对话），即原有侧栏结构。
 * - `recent`：最近更新，扁平列表按 `updated_at` 倒序并插入日期段标题。
 *
 * 偏好是当前设备的显示状态，持久化到 localStorage。
 */
import { create } from 'zustand';

export type SidebarView = 'projects' | 'recent';

const STORAGE_KEY = 'codemux-sidebar-view';

interface SidebarViewState {
  view: SidebarView;
  setView: (view: SidebarView) => void;
}

function loadView(): SidebarView {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'recent' ? 'recent' : 'projects';
  } catch {
    return 'projects';
  }
}

function persistView(view: SidebarView): void {
  try {
    localStorage.setItem(STORAGE_KEY, view);
  } catch {
    // 存储不可用时保持内存状态。
  }
}

export const useSidebarViewStore = create<SidebarViewState>((set) => ({
  view: loadView(),
  setView: (view) => {
    persistView(view);
    set({ view });
  },
}));
