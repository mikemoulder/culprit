import { isBrokenTest } from './proof.js';
import type { Commit, TestRun } from './types.js';

export interface BisectResult {
  status: 'found' | 'ambiguous';
  /** The first failing commit, when found. */
  first?: Commit;
  /** When ambiguous: the commits the first failure could be. */
  candidates?: Commit[];
  /** Test runs actually made. */
  steps: number;
  reason?: string;
}

/**
 * Binary search over the deploy's commits (oldest first) for the first one where the repro test fails.
 * Known going in: the test passes before commits[0] and fails at the last commit. A midpoint that
 * cannot be tested (broken checkout, timeout, crash) is skipped, like `git bisect skip`; if the
 * answer then cannot be narrowed to one commit, the result says so instead of guessing.
 */
export async function bisect(commits: Commit[], runAt: (c: Commit) => Promise<TestRun>): Promise<BisectResult> {
  let lo = 0, hi = commits.length - 1; // the first failing commit is in [lo, hi]; hi is known to fail
  const skipped = new Map<number, string>();
  let steps = 0;
  while (lo < hi) {
    const pool: number[] = [];
    for (let i = lo; i < hi; i++) if (!skipped.has(i)) pool.push(i);
    if (!pool.length) {
      const range = commits.slice(lo, hi + 1);
      const why = [...skipped].filter(([i]) => i >= lo && i < hi).map(([i, w]) => `${commits[i].shortSha} (${w})`).join(', ');
      return {
        status: 'ambiguous', candidates: range, steps,
        reason: `Bisect could not narrow the failure to one commit: it starts at one of ${range.map((c) => c.shortSha).join(', ')}, and ${why} could not be tested.`,
      };
    }
    const mid = pool[Math.floor(pool.length / 2)];
    steps++;
    let run: TestRun;
    try {
      run = await runAt(commits[mid]);
    } catch (err) {
      skipped.set(mid, (err as Error).message.split('\n')[0].slice(0, 120));
      continue;
    }
    const problem = isBrokenTest(run);
    if (problem) { skipped.set(mid, problem); continue; }
    if (run.passed) lo = mid + 1; else hi = mid;
  }
  return { status: 'found', first: commits[lo], steps };
}
