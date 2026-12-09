import { useState, type ReactNode } from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';

import { cn } from '@/lib/utils';
import { Button } from './button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './dialog';

interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  /**
   * 描述下方的附加内容（如删除确认框的「同时删除原生会话记录」勾选行）。
   * 渲染在描述之下、页脚之上，随内容区一起滚动。
   */
  bodyContent?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: 'default' | 'destructive';
  onConfirm: () => void | Promise<void>;
  loading?: boolean;
  overlayClassName?: string;
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  bodyContent,
  confirmLabel = '确认',
  cancelLabel = '取消',
  variant = 'default',
  onConfirm,
  loading = false,
  overlayClassName,
}: ConfirmDialogProps) {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isLoading = loading || isSubmitting;

  const handleConfirm = async () => {
    if (isLoading) return;
    setIsSubmitting(true);
    try {
      await onConfirm();
      onOpenChange(false);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        overlayClassName={cn('z-[240]', overlayClassName)}
        className="z-[240] flex max-h-[min(85dvh,28rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-95"
      >
        <DialogHeader className="min-h-0 flex-1 overflow-y-auto px-6 pb-4 pt-6">
          <div className="flex items-start gap-3">
            {variant === 'destructive' && (
              <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--destructive-vivid)/0.1)]">
                <AlertTriangle className="h-4.5 w-4.5 text-[hsl(var(--destructive-vivid))]" />
              </div>
            )}
            <div className="min-w-0 flex-1 space-y-1.5">
              <DialogTitle className="text-base leading-tight">{title}</DialogTitle>
              <DialogDescription className="text-ui-compact leading-relaxed break-words text-muted-foreground [overflow-wrap:anywhere]">
                {description}
              </DialogDescription>
            </div>
          </div>
          {bodyContent && (
            <div className="px-6 pb-1">{bodyContent}</div>
          )}
        </DialogHeader>
        <DialogFooter className="shrink-0 gap-2 border-t border-border/40 bg-muted/30 px-6 py-4">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onOpenChange(false)}
            disabled={isLoading}
            className="h-8 px-3.5 text-ui-compact"
          >
            {cancelLabel}
          </Button>
          <Button
            variant={variant === 'destructive' ? 'destructive' : 'default'}
            size="sm"
            onClick={() => void handleConfirm()}
            disabled={isLoading}
            className="h-8 gap-1.5 px-3.5 text-ui-compact"
          >
            {isLoading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {isLoading ? '正在删除…' : confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
