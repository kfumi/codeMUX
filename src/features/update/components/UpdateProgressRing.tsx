import { cn } from '@/lib/utils';

/**
 * 更新下载进度环 —— 图标轨/侧栏页脚里的进度表达。
 *
 * 尺寸刻意与相邻图标一致(图标轨 18px):它占的是同一个 40×40 热区里的图标位,
 * 比邻居大一圈会显得突兀。因此**环心不放百分比** —— 18px 里塞不下 9px 文字还
 * 保持可读。百分比由 aria-label / tooltip / 窄屏行文字承担,环本身只表达「画到
 * 哪儿了」。
 *
 * 总量未知(`percent === null`)时退化为不确定态:一段 25% 的弧持续旋转,
 * 不画假百分比(与关于页进度条同一口径)。
 */
export function UpdateProgressRing({
  percent,
  size = 18,
  strokeWidth = 2,
  className,
}: {
  /** 0–100;null = 总量未知(不确定态)。 */
  percent: number | null;
  size?: number;
  strokeWidth?: number;
  className?: string;
}) {
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const determinate = percent !== null;
  const offset = determinate ? circumference - (percent / 100) * circumference : 0;

  return (
    <span
      role="progressbar"
      aria-label="更新下载进度"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent ?? undefined}
      className={cn('inline-flex shrink-0 items-center justify-center', className)}
      style={{ width: size, height: size }}
    >
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        aria-hidden="true"
        className={cn('-rotate-90', !determinate && 'animate-spin')}
      >
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="hsl(var(--foreground) / 0.16)"
          strokeWidth={strokeWidth}
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="hsl(var(--primary))"
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeDasharray={determinate ? circumference : `${circumference * 0.25} ${circumference}`}
          strokeDashoffset={offset}
          className={determinate ? 'transition-[stroke-dashoffset] duration-normal ease-motion-out' : undefined}
        />
      </svg>
    </span>
  );
}
