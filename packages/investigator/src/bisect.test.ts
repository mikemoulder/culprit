import assert from 'node:assert/strict';
import test from 'node:test';
import { bisect } from './bisect.js';
import type { Commit, TestRun } from './types.js';

const commits: Commit[] = Array.from({ length: 8 }, (_, i) => ({ sha: `${i}`.repeat(40), shortSha: `c${i}`, author: '', date: '', subject: `commit ${i}`, body: '', files: [], diff: '' }));
const PASS = '# tests 1\n# pass 1\n';
const FAIL = 'not ok 1 - t\n  ---\n  name: \'AssertionError\'\n  ...\n# tests 1\n# fail 1\n';

/** The first failing commit is `firstBad`; commits listed in `broken` cannot be tested. */
const runner = (firstBad: number, broken: number[] = [], seen: number[] = []) => async (c: Commit): Promise<TestRun> => {
  const i = commits.indexOf(c);
  seen.push(i);
  if (broken.includes(i)) return { label: 'b', sha: c.sha, passed: false, durationMs: 1, output: 'SyntaxError: Unexpected token' };
  const passed = i < firstBad;
  return { label: 'b', sha: c.sha, passed, durationMs: 1, output: passed ? PASS : FAIL };
};

test('finds the first failing commit and reports the runs actually made', async () => {
  for (let bad = 0; bad < commits.length; bad++) {
    const seen: number[] = [];
    const r = await bisect(commits, runner(bad, [], seen));
    assert.equal(r.status, 'found');
    assert.equal(r.first, commits[bad]);
    assert.equal(r.steps, seen.length);
    assert.ok(r.steps <= 3);
  }
});

test('a single commit needs no runs', async () => {
  const r = await bisect(commits.slice(0, 1), runner(0));
  assert.deepEqual([r.status, r.steps], ['found', 0]);
});

test('a broken midpoint is skipped, not fatal', async () => {
  const r = await bisect(commits, runner(5, [3]));
  assert.equal(r.status, 'found');
  assert.equal(r.first, commits[5]);
});

test('a throwing runner (e.g. checkout failure) is skipped too', async () => {
  const run = runner(5);
  const r = await bisect(commits, async (c) => { if (commits.indexOf(c) === 3) throw new Error('worktree add failed'); return run(c); });
  assert.equal(r.first, commits[5]);
});

test('when an untestable commit hides the boundary, the result is ambiguous with a reason', async () => {
  const r = await bisect(commits, runner(5, [4]));
  assert.equal(r.status, 'ambiguous');
  assert.deepEqual(r.candidates?.map((c) => c.shortSha), ['c4', 'c5']);
  assert.match(r.reason!, /c4 \(the test file has a syntax error\) could not be tested/);
});
