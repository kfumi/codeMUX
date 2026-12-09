import { afterEach, describe, expect, it, vi } from 'vitest';

import { SubagentIdleHold } from './claudeSubagentIdleHold.js';

describe('SubagentIdleHold', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('suspends while subagents run and fires the cap once', () => {
    vi.useFakeTimers();
    const onCapReached = vi.fn();
    const hold = new SubagentIdleHold({ capMs: 100, onCapReached });

    expect(hold.shouldSuspend(true)).toBe(true);
    // 同一 episode 内重复查询不重复武装兜底计时器。
    expect(hold.shouldSuspend(true)).toBe(true);
    vi.advanceTimersByTime(50);
    expect(hold.shouldSuspend(true)).toBe(true);

    vi.advanceTimersByTime(60);
    expect(onCapReached).toHaveBeenCalledTimes(1);
    // 到上限后不再挂起：守卫恢复，由正常空闲窗口回收回合。
    expect(hold.shouldSuspend(true)).toBe(false);
    vi.advanceTimersByTime(200);
    expect(onCapReached).toHaveBeenCalledTimes(1);
  });

  it('resets the cap once every subagent settles', () => {
    vi.useFakeTimers();
    const onCapReached = vi.fn();
    const hold = new SubagentIdleHold({ capMs: 100, onCapReached });

    expect(hold.shouldSuspend(true)).toBe(true);
    vi.advanceTimersByTime(40);
    hold.settle();
    vi.advanceTimersByTime(200);
    expect(onCapReached).not.toHaveBeenCalled();

    // 结算后新 episode 重新挂起，兜底上限重新计时。
    expect(hold.shouldSuspend(true)).toBe(true);
    vi.advanceTimersByTime(110);
    expect(onCapReached).toHaveBeenCalledTimes(1);
  });

  it('holds indefinitely when the cap is 0 (cap disabled)', () => {
    vi.useFakeTimers();
    const onCapReached = vi.fn();
    const hold = new SubagentIdleHold({ capMs: 0, onCapReached });
    // cap=0 只关闭兜底上限，挂起本身仍然生效（子智能体在跑就挂起）。
    expect(hold.shouldSuspend(true)).toBe(true);
    expect(hold.shouldSuspend(false)).toBe(false);
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(onCapReached).not.toHaveBeenCalled();
    expect(hold.shouldSuspend(true)).toBe(true);
  });

  it('does not suspend when no subagent is running', () => {
    vi.useFakeTimers();
    const onCapReached = vi.fn();
    const hold = new SubagentIdleHold({ capMs: 100, onCapReached });
    expect(hold.shouldSuspend(false)).toBe(false);
    vi.advanceTimersByTime(500);
    expect(onCapReached).not.toHaveBeenCalled();
  });

  it('dispose() clears the cap timer', () => {
    vi.useFakeTimers();
    const onCapReached = vi.fn();
    const hold = new SubagentIdleHold({ capMs: 100, onCapReached });
    expect(hold.shouldSuspend(true)).toBe(true);
    hold.dispose();
    vi.advanceTimersByTime(200);
    expect(onCapReached).not.toHaveBeenCalled();
    // dispose 后 settle 语义：重新查询可再次挂起。
    expect(hold.shouldSuspend(true)).toBe(true);
  });
});
