import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { git } from './sources.js';
import type { TestRun } from './types.js';

/**
 * Isolated checkouts of the target repo, one git worktree per commit under test.
 * Tests run in a child process with a hard timeout; worktrees are removed afterwards.
 */
export class Sandbox {
  private trees = new Map<string, string>();
  constructor(private repo: string, private root: string) {
    mkdirSync(root, { recursive: true });
  }

  checkout(sha: string, label: string): string {
    const key = `${label}:${sha}`;
    const existing = this.trees.get(key);
    if (existing) return existing;
    const dir = join(this.root, `${label}-${sha.slice(0, 7)}`);
    if (existsSync(dir)) this.remove(dir);
    git(this.repo, ['worktree', 'add', '--detach', '--force', dir, sha]);
    this.trees.set(key, dir);
    return dir;
  }

  write(dir: string, path: string, content: string) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }

  async run(dir: string, cmd: string[], label: string, sha: string, timeoutMs = 30_000): Promise<TestRun> {
    const started = performance.now();
    return new Promise((resolve) => {
      const child = spawn(cmd[0], cmd.slice(1), { cwd: dir, env: { ...process.env, LOG_FILE: '', NODE_ENV: 'test' } });
      let output = '';
      const onData = (d: Buffer) => { if (output.length < 200_000) output += d.toString(); };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      const timer = setTimeout(() => { output += `\n[culprit] killed after ${timeoutMs}ms timeout`; child.kill('SIGKILL'); }, timeoutMs);
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ label, sha, passed: code === 0, durationMs: Math.round(performance.now() - started), output });
      });
    });
  }

  runTestFile(dir: string, file: string, label: string, sha: string, content?: string) {
    if (content !== undefined) this.write(dir, file, content);
    return this.run(dir, [process.execPath, '--test', file], label, sha);
  }

  runSuite(dir: string, label: string, sha: string) {
    return this.run(dir, ['npm', 'test', '--silent'], label, sha, 60_000);
  }

  private remove(dir: string) {
    try { git(this.repo, ['worktree', 'remove', '--force', dir]); } catch { rmSync(dir, { recursive: true, force: true }); }
  }

  cleanup() {
    for (const dir of this.trees.values()) this.remove(dir);
    this.trees.clear();
    try { git(this.repo, ['worktree', 'prune']); } catch {}
  }
}

/** A test that fails because it cannot even load is not evidence of anything. */
export function isBrokenTest(run: TestRun): string | null {
  const o = run.output;
  if (/SyntaxError/.test(o)) return 'the test file has a syntax error';
  if (/ERR_MODULE_NOT_FOUND|Cannot find module/.test(o)) return 'the test imports a module that does not exist';
  if (/does not provide an export named/.test(o)) return 'the test imports a name the module does not export';
  if (/# tests 0/.test(o)) return 'the file contains no tests';
  if (/killed after \d+ms timeout/.test(o)) return 'the test timed out';
  return null;
}

/** Compact failure output for prompts and the UI. */
export function summarizeRun(run: TestRun, max = 2500): string {
  const lines = run.output.split('\n').filter((l) => !/^\s*(TAP version|# (pass|fail|cancelled|skipped|todo|duration_ms|suites))/.test(l));
  const text = lines.join('\n');
  return text.length > max ? text.slice(0, max) + '\n…' : text;
}
