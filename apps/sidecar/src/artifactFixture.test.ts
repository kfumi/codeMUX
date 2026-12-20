import { describe, expect, it } from 'vitest';

import { loadFixture, measureLineCase } from './artifactFixture.js';

/**
 * Shared-fixture conformance for `diffStats.ts`.
 * Full event/session turn artifact aggregation lives in the Rust daemon
 * (`crates/daemon/src/agent/turn_artifact_summary.rs`).
 */

const fixture = loadFixture();

describe('artifact fixture — line-count semantics', () => {
  it('has cases', () => {
    expect(fixture.lineCases.length).toBeGreaterThan(0);
  });

  for (const lineCase of fixture.lineCases) {
    it(`line: ${lineCase.name}`, () => {
      expect(measureLineCase(lineCase)).toEqual({
        additions: lineCase.additions,
        deletions: lineCase.deletions,
      });
    });
  }
});
