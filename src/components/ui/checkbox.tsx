import * as React from 'react';
import { Checkbox as CheckboxPrimitive } from 'radix-ui';
import { Check } from 'lucide-react';

import { cn } from '@/lib/utils';

/**
 * 复选框 —— 16px 方框。未选中态给一层 6% 墨色半透明填充:深色主题的
 * `--border` 发丝描边与对话框表面几乎同亮度,只靠描边勾轮廓会整体隐形,
 * 填充面(墨色 = 深色下是白、浅色下是黑)保证两种主题都可见;hover 混向
 * 墨色一档,与 surface-interactive 同思路。选中态强调色填充白色对勾。
 * 交互状态(禁用降透明、focus 环)与 Switch 同一套。
 */
const Checkbox = React.forwardRef<
  React.ElementRef<typeof CheckboxPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof CheckboxPrimitive.Root>
>(({ className, ...props }, ref) => (
  <CheckboxPrimitive.Root
    ref={ref}
    className={cn(
      'peer h-4 w-4 shrink-0 rounded-2xs border border-border bg-[hsl(var(--foreground)/0.06)] transition-colors duration-fast focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/40 focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 data-[state=unchecked]:hover:bg-[hsl(var(--foreground)/0.12)] data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:text-primary-foreground',
      className,
    )}
    {...props}
  >
    <CheckboxPrimitive.Indicator className="flex items-center justify-center">
      <Check className="h-3 w-3" strokeWidth={2.5} />
    </CheckboxPrimitive.Indicator>
  </CheckboxPrimitive.Root>
));
Checkbox.displayName = CheckboxPrimitive.Root.displayName;

export { Checkbox };
