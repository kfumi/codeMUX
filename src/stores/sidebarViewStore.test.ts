// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useSidebarViewStore } from './sidebarViewStore';

const STORAGE_KEY = 'codemux-sidebar-view';

describe('sidebarViewStore', () => {
  beforeEach(() => {
    localStorage.clear();
    useSidebarViewStore.setState({ view: 'projects' });
  });

  it('defaults to the project view', () => {
    expect(useSidebarViewStore.getState().view).toBe('projects');
  });

  it('persists the recent view selection', () => {
    useSidebarViewStore.getState().setView('recent');

    expect(useSidebarViewStore.getState().view).toBe('recent');
    expect(localStorage.getItem(STORAGE_KEY)).toBe('recent');
  });

  it('restores the recent view from storage on load', async () => {
    localStorage.setItem(STORAGE_KEY, 'recent');
    vi.resetModules();
    const { useSidebarViewStore: freshStore } = await import('./sidebarViewStore');

    expect(freshStore.getState().view).toBe('recent');
  });
});
