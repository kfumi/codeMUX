// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { Checkbox } from './checkbox';

describe('Checkbox', () => {
  it('toggles on click and reports the boolean checked state', async () => {
    const onCheckedChange = vi.fn();

    render(<Checkbox aria-label="demo" onCheckedChange={onCheckedChange} />);

    // Radix Checkbox 渲染为 button[role=checkbox]，状态经 aria-checked 表达。
    const checkbox = screen.getByRole('checkbox', { name: 'demo' });
    expect(checkbox.getAttribute('aria-checked')).toBe('false');

    // 非受控模式的 onCheckedChange 经 useEffect 异步触发，需等待。
    fireEvent.click(checkbox);
    await waitFor(() => expect(onCheckedChange).toHaveBeenCalledWith(true));
    expect(checkbox.getAttribute('aria-checked')).toBe('true');
  });

  it('stays unchecked when controlled with checked={false}', () => {
    render(<Checkbox aria-label="controlled" checked={false} onCheckedChange={vi.fn()} />);

    const checkbox = screen.getByRole('checkbox', { name: 'controlled' });
    checkbox.click();

    expect(checkbox.getAttribute('aria-checked')).toBe('false');
  });
});
