export interface SubagentIdleHoldOptions {
  /** 挂起兜底上限（毫秒）；0 关闭兜底，子智能体在跑时永远挂起。 */
  capMs: number;
  /** 兜底上限到达时回调（此时应恢复空闲守卫，让正常空闲窗口回收回合）。 */
  onCapReached?: () => void;
}

/**
 * 子智能体运行期间的回合空闲守卫挂起（hold）。
 *
 * forked/ambient 子智能体（如 `/review` 的 forked code-review 命令）在父会话里
 * 经常数分钟不产生任何帧，把回合空闲超时当心跳会把正常的长审查误杀——子智能体
 * 被判失败、整轮对话异常结束。子智能体在跑时挂起守卫；全部结算后恢复计时。
 *
 * 兜底上限防 SDK 挂死：超过 cap 后本回合不再挂起，恢复的守卫会在下一个静默
 * 窗口正常超时回收回合。子智能体全部结算（settle）后，下一episode 重新可挂起。
 */
export class SubagentIdleHold {
  private capTimer: ReturnType<typeof setTimeout> | null = null;
  private capReached = false;

  constructor(private readonly options: SubagentIdleHoldOptions) {}

  /**
   * 是否应当挂起空闲守卫。`subagentsRunning` = 当前有运行中的子智能体。
   * 首次在挂起条件成立时武装兜底计时器（同一 episode 只武装一次）。
   */
  shouldSuspend(subagentsRunning: boolean): boolean {
    if (!subagentsRunning || this.capReached) return false;
    if (this.capTimer === null && this.options.capMs > 0) {
      const timer = setTimeout(() => {
        this.capTimer = null;
        this.capReached = true;
        this.options.onCapReached?.();
      }, this.options.capMs);
      timer.unref?.();
      this.capTimer = timer;
    }
    return true;
  }

  /** 全部子智能体结算：清兜底计时器，并允许下一次 episode 重新挂起。 */
  settle(): void {
    if (this.capTimer) {
      clearTimeout(this.capTimer);
      this.capTimer = null;
    }
    this.capReached = false;
  }

  dispose(): void {
    this.settle();
  }
}
