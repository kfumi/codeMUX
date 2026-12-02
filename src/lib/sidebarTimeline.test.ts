import { describe, expect, it } from 'vitest';

import { timelineDateHeadings } from './sidebarTimeline';

/** 本地时间某天中午 12 点，避免落在午夜边界。 */
function atNoon(year: number, month: number, day: number): number {
  return new Date(year, month - 1, day, 12, 0, 0).getTime();
}

describe('timelineDateHeadings', () => {
  // 2026-12-02 是周三；本周从周一（11-30）开始。
  const now = atNoon(2026, 12, 2);

  it('inserts a heading only on the first row of each segment', () => {
    const headings = timelineDateHeadings(
      [
        atNoon(2026, 12, 2),
        atNoon(2026, 12, 2),
        atNoon(2026, 12, 1),
        atNoon(2026, 11, 20),
      ],
      now,
    );

    expect(headings.map((heading) => heading?.label ?? null)).toEqual([
      '今天',
      null,
      '昨天',
      '上月',
    ]);
  });

  it('labels recent multi-day gaps with a day count', () => {
    const headings = timelineDateHeadings(
      [atNoon(2026, 12, 2), atNoon(2026, 11, 30), atNoon(2026, 11, 29)],
      now,
    );

    expect(headings.map((heading) => heading?.label ?? null)).toEqual([
      '今天',
      '2 天前',
      '3 天前',
    ]);
  });

  it('buckets older rows into week and month segments', () => {
    // 月中（12-20 是周日）时，本周起点 12-14，因此 12-03 落在「本月」段。
    const midMonth = atNoon(2026, 12, 20);
    const headings = timelineDateHeadings(
      [
        atNoon(2026, 12, 12), // 上周
        atNoon(2026, 12, 3), // 本月
        atNoon(2026, 11, 15), // 上月
        atNoon(2026, 10, 15), // 更早
      ],
      midMonth,
    );

    expect(headings.map((heading) => heading?.label ?? null)).toEqual([
      '上周',
      '本月',
      '上月',
      '更早',
    ]);
  });

  it('returns an empty list for no timestamps', () => {
    expect(timelineDateHeadings([], now)).toEqual([]);
  });
});
