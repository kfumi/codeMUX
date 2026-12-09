import type { CodeMuxSubagentEvent } from './codeMuxProtocol.js';
import {
  ClaudeSidechainStreamAssembler,
  observeClaudeSdkMessage,
  readTaskOutputFile,
} from './claudeSubagentObservations.js';
import {
  createEmptySubagentFoldState,
  foldCancelRunningForegroundTasks,
  foldFailRunningTasks,
  foldSubagentObservations,
  hasRunningSubagents,
  type SubagentFoldContext,
  type SubagentFoldState,
} from './claudeSubagentFold.js';

export type SubagentObserveContext = {
  sessionId?: string;
};

/**
 * Claude task protocol adapter (spec seam 1): interprets task_started /
 * task_updated / task_progress / task_notification frames and sidechain
 * traffic, resolving task_id ↔ canonical subagent id aliases. The canonical
 * subagent id is the first parent-side tool_use_id of the announcement, which
 * is also the Agent/Task card's tool_call_id.
 */
export class ClaudeTaskProtocolSource {
  private foldState: SubagentFoldState = createEmptySubagentFoldState();

  /** 侧链增量帧的拼装器：把 `stream_event` 增量在块结束时合成 `assistant_message`。 */
  private readonly streamAssembler = new ClaudeSidechainStreamAssembler();

  /** task_id → task_notification.output_file：结束通知到达时读全文投影进时间线。 */
  private readonly pendingOutputFiles = new Map<string, string>();

  /** task_id → 通知帧上的 tool_use_id（forked 任务是 forked-command-*）。 */
  private readonly taskRouteToolUseIds = new Map<string, string | undefined>();

  observe(sdkMessage: Record<string, unknown>, context: SubagentObserveContext = {}): CodeMuxSubagentEvent[] {
    // 增量帧（`stream_event`）本身产不出时间线事件，交给拼装器；两类观察一起按顺序折叠。
    const observations = [
      ...observeClaudeSdkMessage(sdkMessage),
      ...this.streamAssembler.consume(sdkMessage),
    ];

    // ambient/forked 任务（skip_transcript）不产生侧链帧，完整输出走
    // task_notification.output_file。结束通知一到就登记待读文件；真正读取是
    // 异步的，由 flushTaskOutput 完成后经 fold 投影进时间线。
    if (sdkMessage.type === 'system' && sdkMessage.subtype === 'task_notification'
      && typeof sdkMessage.output_file === 'string' && sdkMessage.output_file.length > 0) {
      const taskId = typeof sdkMessage.task_id === 'string' ? sdkMessage.task_id : undefined;
      if (taskId) {
        this.pendingOutputFiles.set(taskId, sdkMessage.output_file);
        this.taskRouteToolUseIds.set(taskId, typeof sdkMessage.tool_use_id === 'string' ? sdkMessage.tool_use_id : undefined);
      }
    }

    if (observations.length === 0) return [];
    const result = foldSubagentObservations(observations, this.foldState, this.context(context));
    this.foldState = result.state;
    return result.events;
  }

  /**
   * 读取已登记的任务输出文件并把全文折叠进对应子智能体的时间线。
   * 在 observe 的调用方（消费循环）await；读不到就静默跳过。
   */
  async flushTaskOutputs(context: SubagentObserveContext = {}): Promise<CodeMuxSubagentEvent[]> {
    if (this.pendingOutputFiles.size === 0) return [];
    const events: CodeMuxSubagentEvent[] = [];
    for (const [taskId, file] of this.pendingOutputFiles) {
      this.pendingOutputFiles.delete(taskId);
      const route = { routeKey: taskId, parentToolUseId: this.taskRouteToolUseIds.get(taskId), agentId: taskId };
      this.taskRouteToolUseIds.delete(taskId);
      // 路由键：折叠态里 task_id 已注册为 canonical id（ambient 声明路径），
      // agentId 回退一定能命中；forked-command-* 别名则在 fold 内学习。
      const observations = await readTaskOutputFile(file, route);
      if (observations.length === 0) continue;
      const result = foldSubagentObservations(observations, this.foldState, this.context(context));
      this.foldState = result.state;
      events.push(...result.events);
    }
    return events;
  }

  /** Resolve any announcement tool_use_id (canonical or alias) to the canonical subagent id. */
  resolveSubagentId(toolUseId: string): string | undefined {
    return this.foldState.aliasToSubagent[toolUseId];
  }

  hasRunningTasks(): boolean {
    return hasRunningSubagents(this.foldState);
  }

  runningSubagentIds(): string[] {
    return Object.values(this.foldState.subagents)
      .filter((entry) => entry.descriptor.status === 'running')
      .map((entry) => entry.subagentId);
  }

  /** Parent turn result: cancel only explicitly-foreground running children. */
  cancelRunningForegroundTasks(context: SubagentObserveContext = {}): CodeMuxSubagentEvent[] {
    const result = foldCancelRunningForegroundTasks(this.foldState, this.context(context));
    this.foldState = result.state;
    return result.events;
  }

  /** User Stop / query abort / process loss: all running children (incl. backgrounded) fail. */
  failRunningTasks(context: SubagentObserveContext = {}): CodeMuxSubagentEvent[] {
    const result = foldFailRunningTasks(this.foldState, this.context(context));
    this.foldState = result.state;
    return result.events;
  }

  /** Session teardown only. */
  reset(): void {
    this.foldState = createEmptySubagentFoldState();
    this.streamAssembler.reset();
    this.pendingOutputFiles.clear();
    this.taskRouteToolUseIds.clear();
  }

  private context(context: SubagentObserveContext): SubagentFoldContext {
    return { ...(context.sessionId ? { sessionId: context.sessionId } : {}) };
  }
}
