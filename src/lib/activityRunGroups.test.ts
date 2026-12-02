import { describe, expect, it } from 'vitest';

import {
  isPureActivityStepMessage,
  planActivityRunGroups,
  type ActivityRunRowMeta,
} from './activityRunGroups';

function row(overrides: Partial<ActivityRunRowMeta> & { id: string }): ActivityRunRowMeta {
  return {
    pureSteps: true,
    hidden: false,
    ...overrides,
  };
}

const runOf = (index: number | undefined): string | undefined => (
  index === undefined || index % 10 === 2 ? undefined : `run-${Math.floor(index / 10)}`
);

function plan(
  rows: ActivityRunRowMeta[],
  options: {
    grouped?: (runKey: string) => boolean;
    runKeyOf?: (index: number) => string | undefined;
  } = {},
) {
  return planActivityRunGroups({
    rows,
    getRunKey: options.runKeyOf ?? runOf,
    isRunGrouped: options.grouped ?? (() => true),
    getRunView: () => ({
      open: true,
      tail: 'App.tsx',
      live: false,
      completedText: '已探索 2 次',
      stepCount: 2,
    }),
  });
}

describe('planActivityRunGroups', () => {
  it('把同一个段的连续纯步骤行收进一个组，其余行保持单行', () => {
    const result = plan([
      row({ id: 'user', sourceEventIndex: 0, pureSteps: false }),
      row({ id: 'a', sourceEventIndex: 10 }),
      row({ id: 'b', sourceEventIndex: 11 }),
      row({ id: 'answer', sourceEventIndex: 12, pureSteps: false }),
    ]);

    expect(result.entries).toEqual([
      { kind: 'row', id: 'user' },
      expect.objectContaining({ kind: 'group', runKey: 'run-1', ids: ['a', 'b'], headId: 'a' }),
      { kind: 'row', id: 'answer' },
    ]);
    expect([...result.externalHeaderIds]).toEqual(['a']);
  });

  it('段里夹着正文行时整段不成组，退回平铺', () => {
    const result = plan([
      row({ id: 'a', sourceEventIndex: 10 }),
      row({ id: 'text', sourceEventIndex: 11, pureSteps: false }),
      row({ id: 'b', sourceEventIndex: 12 }),
    ]);

    expect(result.entries.every((entry) => entry.kind === 'row')).toBe(true);
    expect(result.externalHeaderIds.size).toBe(0);
  });

  it('被整轮折叠藏起来的行让整段不成组（组头会泄漏）', () => {
    const result = plan([
      row({ id: 'a', sourceEventIndex: 10 }),
      row({ id: 'b', sourceEventIndex: 11, hidden: true }),
    ]);

    expect(result.entries.every((entry) => entry.kind === 'row')).toBe(true);
  });

  it('未成组的段（单步骤 / 委派）保持单行', () => {
    const result = plan(
      [row({ id: 'a', sourceEventIndex: 10 }), row({ id: 'b', sourceEventIndex: 20 })],
      { grouped: () => false },
    );

    expect(result.entries).toEqual([{ kind: 'row', id: 'a' }, { kind: 'row', id: 'b' }]);
  });

  it('相邻两个段各自成组，不会被并进同一个容器', () => {
    const result = plan(
      [
        row({ id: 'a', sourceEventIndex: 10 }),
        row({ id: 'b', sourceEventIndex: 11 }),
        row({ id: 'text', sourceEventIndex: 12, pureSteps: false }),
        row({ id: 'c', sourceEventIndex: 20 }),
        row({ id: 'd', sourceEventIndex: 21 }),
      ],
      { runKeyOf: (index) => (index === 12 ? undefined : `run-${index < 20 ? 'x' : 'y'}`) },
    );

    const groups = result.entries.filter((entry) => entry.kind === 'group');
    expect(groups).toHaveLength(2);
    expect([...result.externalHeaderIds].sort()).toEqual(['a', 'c']);
  });

  it('组头字段来自 getRunView（分类统计 / 实时摘要 / 步骤数）', () => {
    const result = planActivityRunGroups({
      rows: [row({ id: 'a', sourceEventIndex: 10 }), row({ id: 'b', sourceEventIndex: 11 })],
      getRunKey: () => 'run-x',
      isRunGrouped: () => true,
      getRunView: () => ({
        open: false,
        activeToolSummary: '读取 package.json',
        tail: 'App.tsx',
        live: true,
        completedText: '已探索 2 次',
        stepCount: 2,
      }),
    });

    expect(result.entries[0]).toMatchObject({
      kind: 'group',
      open: false,
      live: true,
      completedText: '已探索 2 次',
      stepCount: 2,
      activeToolSummary: '读取 package.json',
      tail: 'App.tsx',
      controlsId: 'activity-run-body-run-x',
    });
  });

  it('只有段首行承载整轮开关时才外置它', () => {
    const toggle = { turnKey: 'turn-1', stepCount: 5, expanded: true };
    const onHead = planActivityRunGroups({
      rows: [
        row({ id: 'a', sourceEventIndex: 10, toggle }),
        row({ id: 'b', sourceEventIndex: 11 }),
      ],
      getRunKey: () => 'run-x',
      isRunGrouped: () => true,
      getRunView: () => ({ open: true, tail: '', live: false, completedText: '已探索 2 次', stepCount: 2 }),
    });
    expect(onHead.entries[0]).toMatchObject({ toggle });
    expect([...onHead.externalToggleIds]).toEqual(['a']);

    const notOnHead = planActivityRunGroups({
      rows: [
        row({ id: 'a', sourceEventIndex: 10 }),
        row({ id: 'b', sourceEventIndex: 11, toggle }),
      ],
      getRunKey: () => 'run-x',
      isRunGrouped: () => true,
      getRunView: () => ({ open: true, tail: '', live: false, completedText: '已探索 2 次', stepCount: 2 }),
    });
    expect(notOnHead.entries[0]?.kind === 'group' && notOnHead.entries[0].toggle).toBeUndefined();
    expect(notOnHead.externalToggleIds.size).toBe(0);
  });
});

describe('isPureActivityStepMessage', () => {
  it('只含思考 / 普通工具时为真', () => {
    expect(isPureActivityStepMessage(
      { role: 'assistant', content: [{ type: 'reasoning' }, { type: 'tool-call', toolName: 'Read' }] },
      false,
    )).toBe(true);
  });

  it('正文、数据卡、空内容都不是纯步骤行', () => {
    expect(isPureActivityStepMessage({ role: 'assistant', content: [{ type: 'text' }] }, false)).toBe(false);
    expect(isPureActivityStepMessage({ role: 'assistant', content: [{ type: 'data' }] }, false)).toBe(false);
    expect(isPureActivityStepMessage({ role: 'assistant', content: [] }, false)).toBe(false);
    expect(isPureActivityStepMessage({ role: 'user', content: [{ type: 'reasoning' }] }, false)).toBe(false);
  });

  it('问询与委派工具不进面板（它们恒可见且有自己的交互）', () => {
    expect(isPureActivityStepMessage(
      { role: 'assistant', content: [{ type: 'tool-call', toolName: 'AskUserQuestion' }] },
      false,
    )).toBe(false);
    expect(isPureActivityStepMessage(
      { role: 'assistant', content: [{ type: 'tool-call', toolName: 'Task' }] },
      false,
    )).toBe(false);
  });

  it('会画 footer 的行不是纯步骤行', () => {
    expect(isPureActivityStepMessage(
      { role: 'assistant', content: [{ type: 'reasoning' }] },
      true,
    )).toBe(false);
  });
});
