import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { safeRelPath } from './patch.js';
import { git } from './sources.js';
import type { RunRole, TestRun } from './types.js';

/**
 * The line of an error that says what went wrong on the machine, e.g. "error: copy-fd: write
 * returned: Disk quota exceeded" from git's stderr, rather than "Command failed: git worktree add …".
 * Only the error's own text is used: never the environment.
 */
export function errorDetail(err: unknown): string {
  const e = (err ?? {}) as { message?: string; stderr?: string | Buffer };
  const text = `${e.stderr ? String(e.stderr) : ''}\n${e.message ?? String(err)}`;
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l && !/^Command failed:/.test(l));
  const pick = lines.find((l) => /quota|no space|ENOSPC|EDQUOT|EROFS|EACCES|permission denied|read-only file system/i.test(l))
    ?? lines.find((l) => /^(error|fatal):/.test(l)) ?? lines[0] ?? 'unknown error';
  return pick.slice(0, 200);
}

export { isBrokenTest } from './proof.js';

export interface RunOptions { label: string; sha: string; role?: RunRole; patched?: boolean; timeoutMs?: number }

/**
 * Isolated checkouts of the target repo, one git worktree per commit under test.
 *
 * Tests are model-written code, so they run with:
 *  - a minimal environment (no API keys, no GitHub token) and a throwaway HOME;
 *  - their own process group, killed as a whole on timeout;
 *  - when bubblewrap is available: no network, the home directories hidden, the filesystem
 *    read-only except the checkout itself, and a private /tmp.
 * Without bubblewrap the test still runs as the current user and can read what that user can.
 */
export class Sandbox {
  private trees = new Map<string, string>();
  private home: string;
  readonly isolation: 'bwrap' | 'env';
  constructor(private repo: string, private root: string, private opts: { timeoutMs?: number; suiteTimeoutMs?: number; suiteCommand?: string[]; dependencies?: string } = {}) {
    mkdirSync(root, { recursive: true });
    this.home = mkdtempSync(join(root, 'home-'));
    this.isolation = bwrapWorks() ? 'bwrap' : 'env';
  }

  checkout(sha: string, label: string): string {
    const key = `${label}:${sha}`;
    const existing = this.trees.get(key);
    if (existing) return existing;
    const dir = join(this.root, `${label}-${sha.slice(0, 7)}`);
    if (existsSync(dir)) this.remove(dir);
    try {
      git(this.repo, ['worktree', 'add', '--detach', '--force', dir, sha]);
    } catch (err) {
      throw new Error(`could not create a checkout in ${this.root}: ${errorDetail(err)}`);
    }
    // Installed dependencies are not in git. When given, every checkout reads the same folder (read-only in bwrap).
    const deps = this.opts.dependencies;
    if (deps && existsSync(deps) && !existsSync(join(dir, 'node_modules'))) symlinkSync(deps, join(dir, 'node_modules'), 'dir');
    this.trees.set(key, dir);
    return dir;
  }

  /** Writes a file inside a checkout. Model-supplied paths that would land outside it are refused. */
  write(dir: string, path: string, content: string) {
    const rel = safeRelPath(path);
    if (!rel) throw new Error(`refusing to write outside the checkout: ${path}`);
    const target = resolve(dir, rel);
    const root = resolve(dir);
    if (!target.startsWith(root + sep)) throw new Error(`refusing to write outside the checkout: ${path}`);
    mkdirSync(dirname(target), { recursive: true });
    // A symlinked directory inside the repo could still point elsewhere.
    if (!realpathSync(dirname(target)).startsWith(realpathSync(root))) throw new Error(`refusing to write through a link that leaves the checkout: ${path}`);
    writeFileSync(target, content);
  }

  async run(dir: string, cmd: string[], o: RunOptions): Promise<TestRun> {
    const started = performance.now();
    const timeoutMs = o.timeoutMs ?? this.opts.timeoutMs ?? 30_000;
    const bw = this.isolation === 'bwrap';
    const home = bw ? '/tmp/home' : this.home;
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: home, TMPDIR: bw ? '/tmp' : this.home, LANG: 'C.UTF-8',
      NODE_ENV: 'test', LOG_FILE: '', CI: '1', NO_COLOR: '1', npm_config_update_notifier: 'false',
    };
    const [file, args] = bw ? ['bwrap', [...bwrapArgs(dir, this.opts.dependencies), '--', ...cmd]] : [cmd[0], cmd.slice(1)];
    return new Promise((done) => {
      let output = '';
      let settled = false, timedOut = false;
      const finish = (extra: Partial<TestRun>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        done({ label: o.label, sha: o.sha, role: o.role, patched: o.patched, passed: false, durationMs: Math.round(performance.now() - started), output, isolation: this.isolation, command: cmd.map((x) => (x === process.execPath ? 'node' : x)), ...extra });
      };
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(file, args, { cwd: dir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        finish({ spawnError: (err as Error).message, exitCode: null });
        return;
      }
      const onData = (d: Buffer) => { if (output.length < 200_000) output += d.toString(); };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      const timer = setTimeout(() => {
        timedOut = true;
        output += `\n[culprit] killed after ${timeoutMs}ms timeout`;
        killGroup(child.pid);
      }, timeoutMs);
      child.on('error', (err) => finish({ spawnError: err.message, exitCode: null }));
      child.on('close', (code) => {
        killGroup(child.pid); // nothing it started may outlive it
        finish({ passed: code === 0 && !timedOut, exitCode: code, timedOut: timedOut || undefined });
      });
    });
  }

  runTestFile(dir: string, file: string, o: RunOptions & { content?: string }) {
    if (o.content !== undefined) this.write(dir, file, o.content);
    return this.run(dir, [process.execPath, '--test', file], o);
  }

  runSuite(dir: string, o: RunOptions) {
    return this.run(dir, this.opts.suiteCommand ?? ['npm', 'test', '--silent'], { ...o, timeoutMs: o.timeoutMs ?? this.opts.suiteTimeoutMs ?? 60_000 });
  }

  /** The patch for exactly these paths, new files included. */
  exportPatch(dir: string, paths: string[]): string {
    git(dir, ['add', '--', ...paths]);
    return git(dir, ['diff', '--cached', '--binary', '--', ...paths]) + '\n';
  }

  /** Applies a patch to a checkout and stages it. Throws when it does not apply cleanly. */
  applyPatch(dir: string, patch: string) {
    const file = join(this.home, `apply-${Date.now()}-${Math.random().toString(36).slice(2)}.patch`);
    writeFileSync(file, patch.endsWith('\n') ? patch : patch + '\n');
    try { git(dir, ['apply', '--index', '--whitespace=nowarn', file]); } finally { rmSync(file, { force: true }); }
  }

  /** The git tree of the checkout's index after staging these extra paths. */
  treeHash(dir: string, extra: string[]): string {
    if (extra.length) git(dir, ['add', '--', ...extra]);
    return git(dir, ['write-tree']);
  }

  private remove(dir: string) {
    try { git(this.repo, ['worktree', 'remove', '--force', dir]); } catch { rmSync(dir, { recursive: true, force: true }); }
  }

  cleanup() {
    for (const dir of this.trees.values()) this.remove(dir);
    this.trees.clear();
    rmSync(this.home, { recursive: true, force: true });
    try { git(this.repo, ['worktree', 'prune']); } catch {}
  }
}

function killGroup(pid?: number) {
  if (!pid) return;
  try { process.kill(-pid, 'SIGKILL'); } catch {}
}

function bwrapArgs(dir: string, deps?: string): string[] {
  const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/home'];
  if (existsSync('/root')) args.push('--tmpfs', '/root');
  if (deps && existsSync(deps)) args.push('--ro-bind', deps, deps);
  // Keep node reachable if it is installed under a hidden directory (nvm and friends).
  const nodeRoot = dirname(dirname(process.execPath));
  if (/^\/(home|root|tmp)\//.test(nodeRoot)) args.push('--ro-bind', nodeRoot, nodeRoot);
  args.push('--bind', dir, dir, '--unshare-net', '--unshare-pid', '--unshare-ipc', '--die-with-parent', '--new-session', '--chdir', dir);
  return args;
}

let bwrapChecked: boolean | undefined;
/** bubblewrap needs unprivileged namespaces; check once that it really starts here. CULPRIT_SANDBOX=env turns it off. */
export function bwrapWorks(): boolean {
  if (process.env.CULPRIT_SANDBOX === 'env') return false;
  if (bwrapChecked === undefined) {
    const probe = spawnSync('bwrap', [...bwrapArgs('/'), '--', 'true'], { stdio: 'ignore', timeout: 5000 });
    bwrapChecked = probe.status === 0;
  }
  return bwrapChecked;
}

/** Compact failure output for prompts and the UI. */
export function summarizeRun(run: TestRun, max = 2500): string {
  const lines = run.output.split('\n').filter((l) => !/^\s*(TAP version|# (pass|fail|cancelled|skipped|todo|duration_ms|suites))/.test(l));
  const text = lines.join('\n');
  return text.length > max ? text.slice(0, max) + '\n…' : text;
}
