import { afterAll, describe, expect, it } from 'vitest';
import {
  claudeDebugLine,
  debugLogEnabled,
  isClaudeDebugLogging,
  setClaudeDebugLogging,
} from './claudeDebugLog.js';

const originalDebugEnv = process.env.CODEMUX_MESSAGE_DEBUG;

afterAll(() => {
  // 恢复外部环境:vitest 默认不走 setupFiles/restoreMocks,别把临时变量漏给同进程后续文件。
  if (originalDebugEnv === undefined) {
    delete process.env.CODEMUX_MESSAGE_DEBUG;
  } else {
    process.env.CODEMUX_MESSAGE_DEBUG = originalDebugEnv;
  }
});

describe('debugLogEnabled', () => {
  it('accepts 1 and true', () => {
    expect(debugLogEnabled({ CODEMUX_MESSAGE_DEBUG: '1' })).toBe(true);
    expect(debugLogEnabled({ CODEMUX_MESSAGE_DEBUG: 'true' })).toBe(true);
  });

  it('rejects anything else including unset', () => {
    delete process.env.CODEMUX_MESSAGE_DEBUG;
    expect(debugLogEnabled()).toBe(false);
    expect(debugLogEnabled({ CODEMUX_MESSAGE_DEBUG: '0' })).toBe(false);
    expect(debugLogEnabled({ CODEMUX_MESSAGE_DEBUG: '' })).toBe(false);
    expect(debugLogEnabled({ CODEMUX_MESSAGE_DEBUG: 'on' })).toBe(false);
  });
});

describe('setClaudeDebugLogging', () => {
  it('toggles runtime state and restores it', () => {
    const original = isClaudeDebugLogging();
    try {
      setClaudeDebugLogging(!original);
      expect(isClaudeDebugLogging()).toBe(!original);
    } finally {
      setClaudeDebugLogging(original);
    }
    expect(isClaudeDebugLogging()).toBe(original);
  });
});

describe('claudeDebugLine', () => {
  it('prefixes the tag the daemon stderr classifier matches', () => {
    expect(claudeDebugLine('enabled CODEMUX_MESSAGE_DEBUG=1')).toBe(
      '[claude-debug] enabled CODEMUX_MESSAGE_DEBUG=1\n'
    );
  });

  it('always terminates the line', () => {
    expect(claudeDebugLine('no newline here').endsWith('\n')).toBe(true);
  });
});
