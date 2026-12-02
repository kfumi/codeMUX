/**
 * 「最近更新」视图的日期分段。
 *
 * 输入是按 `updated_at` 倒序排好的会话列表，返回与之一一对应的日期标题：
 * 同一段的第一行给出标题，其余行为 `null`。日期按本地日历计算（夏令时一天可能
 * 是 23/25 小时，不能用毫秒差直接取整）。
 */

export interface TimelineDateHeading {
  key: string;
  label: string;
}

const DAY_MS = 86_400_000;

function calendarDay(timestamp: number): number {
  const date = new Date(timestamp);
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS;
}

/**
 * 为每个时间戳插入日期段标题。
 *
 * 段顺序：今天 / 昨天 / N 天前（≤3）/ 本周 / 上周 / 本月 / 上月 / 更早。
 * 分段边界在时间戳之间只前移不后退，因此同一段内只有第一行带标题。
 */
export function timelineDateHeadings(
  timestamps: readonly number[],
  now: number = Date.now(),
): Array<TimelineDateHeading | null> {
  const today = calendarDay(now);
  const nowDate = new Date(now);
  // 周一为一周起点（与中文习惯一致）。
  const weekStart = today - ((nowDate.getDay() + 6) % 7);
  const monthStart = calendarDay(new Date(nowDate.getFullYear(), nowDate.getMonth(), 1).getTime());
  const lastMonthStart = calendarDay(
    new Date(nowDate.getFullYear(), nowDate.getMonth() - 1, 1).getTime(),
  );

  let previousKey: string | undefined;
  return timestamps.map((timestamp) => {
    const day = calendarDay(timestamp);
    const daysAgo = today - day;
    const kind =
      daysAgo <= 0
        ? 'today'
        : daysAgo === 1
          ? 'yesterday'
          : daysAgo <= 3
            ? `daysAgo:${daysAgo}`
            : day >= weekStart
              ? 'thisWeek'
              : day >= weekStart - 7
                ? 'lastWeek'
                : day >= monthStart
                  ? 'thisMonth'
                  : day >= lastMonthStart
                    ? 'lastMonth'
                    : 'older';
    if (kind === previousKey) return null;
    previousKey = kind;
    return { key: kind, label: labelForKind(kind) };
  });
}

function labelForKind(kind: string): string {
  if (kind.startsWith('daysAgo:')) return `${kind.slice('daysAgo:'.length)} 天前`;
  switch (kind) {
    case 'today':
      return '今天';
    case 'yesterday':
      return '昨天';
    case 'thisWeek':
      return '本周';
    case 'lastWeek':
      return '上周';
    case 'thisMonth':
      return '本月';
    case 'lastMonth':
      return '上月';
    default:
      return '更早';
  }
}
