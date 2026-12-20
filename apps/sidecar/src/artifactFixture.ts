import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { countDiffLines } from './diffStats.js';

/**
 * Reader for the repository-level shared fixture.
 *
 * Line-count semantics stay verified against `diffStats.ts` (shared with the
 * frontend). Turn artifact aggregation itself lives solely in the Rust daemon
 * (`crates/daemon/src/agent/turn_artifact_summary.rs`), which runs the full
 * event/session fixture suite.
 */

const FIXTURE_RELATIVE_PATH = path.join('test-data', 'turn-artifact-summary', 'cases.json');

export interface LineCase {
  name: string;
  before: string;
  after: string;
  additions: number;
  deletions: number;
}

interface FixtureFile {
  lineCases: LineCase[];
}

function repositoryRoot(): string {
  let directory = path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = path.join(directory, FIXTURE_RELATIVE_PATH);
    try {
      readFileSync(candidate);
      return directory;
    } catch {
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  }
  throw new Error(`shared fixture not found by walking up from ${import.meta.url}`);
}

let cached: FixtureFile | null = null;

export function loadFixture(): FixtureFile {
  if (!cached) {
    const file = path.join(repositoryRoot(), FIXTURE_RELATIVE_PATH);
    cached = JSON.parse(readFileSync(file, 'utf8')) as FixtureFile;
  }
  return cached;
}

export function measureLineCase(lineCase: LineCase): { additions: number; deletions: number } {
  return countDiffLines(lineCase.before, lineCase.after);
}
