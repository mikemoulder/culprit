// Inputs for the `culprit` command and the package API: parse the command line, then check the
// files a user points at before anything costs time or money. Every problem names the file, the
// line when there is one, and what to change.
import { execFileSync, spawnSync } from 'node:child_process';
import { accessSync, closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs';
import { constants as osConstants, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { keySource } from './llm.js';
import { bwrapWorks } from './sandbox.js';
import type { Alert, Deploy, LogEvent, OutcomeStatus } from './types.js';

/** What a case needs: the repository, the evidence and the test command. */
export interface CaseInput {
  /** The git repository of the service. Default: the current folder. */
  repo?: string;
  /** JSON-lines log file. */
  logs: string;
  /** JSON-lines deploy records. */
  deploys: string;
  /** A short title for the incident. */
  title: string;
  /** The service's full test suite as an argument list, e.g. ["npm", "test"]. Never run through a shell. */
  test: string[];
  /** The failing release (a commit SHA or prefix from the deploy records). Default: the latest deploy. */
  release?: string;
  /** The failing route as the logs write it, e.g. "POST /checkout". Default: the route with the most server errors. */
  route?: string;
  /** When the incident was noticed (ISO 8601). Evidence after it is ignored. Default: now. */
  at?: string;
}

export interface InputProblem { file?: string; line?: number; message: string; fix: string }

export interface CheckedInput {
  ok: boolean;
  problems: InputProblem[];
  warnings: string[];
  /** Repository top level. */
  repo?: string;
  logs: LogEvent[];
  deploys: Deploy[];
  releaseDeploy?: Deploy;
  previousDeploy?: Deploy;
  route?: string;
  at: string;
  serverErrors: number;
  candidates?: number;
  sandbox: 'bwrap' | 'unsandboxed' | 'unavailable';
  key: string | null;
  /** The temp folder Culprit works in, and whether a probe write there succeeded (absent when not probed). */
  temp?: { dir: string; ok: boolean; code?: string };
}

const PLAIN_ERRNO: Record<string, string> = {
  EDQUOT: 'disk quota exceeded', ENOSPC: 'no space left on device', EROFS: 'read-only file system',
  EACCES: 'permission denied', ENOENT: 'no such file or directory', EFBIG: 'file too large',
};

/**
 * The error's code and message. Node names some errors UNKNOWN (EDQUOT, from a disk quota, among
 * them) while keeping the errno: name those from the system's errno table.
 */
export function describeFsError(err: unknown): { code: string; message: string } {
  const e = (err ?? {}) as NodeJS.ErrnoException;
  const first = String(e.message ?? err).split('\n')[0];
  if (e.code && e.code !== 'UNKNOWN') return { code: e.code, message: first };
  const n = typeof e.errno === 'number' ? Math.abs(e.errno) : undefined;
  const name = n === undefined ? undefined : Object.entries(osConstants.errno).find(([, v]) => v === n)?.[0];
  if (!name) return { code: e.code ?? 'ERROR', message: first };
  return { code: name, message: `${name}: ${PLAIN_ERRNO[name] ?? `system error ${n}`}${e.syscall ? `, ${e.syscall}` : ''}` };
}

/** About twice what the test suite's checkouts of a small repository need at once (17 MB measured). */
export const TEMP_PROBE_BYTES = 32 * 1024 * 1024;

/**
 * Writes TEMP_PROBE_BYTES into a new folder under `dir` and removes it, also when the write fails
 * part-way. A quota does not show in free space (df), so only a real write tells.
 */
export function probeTempDir(dir: string = tmpdir(), bytes = TEMP_PROBE_BYTES): { ok: true } | { ok: false; code: string; message: string } {
  let probe: string | undefined;
  try {
    probe = mkdtempSync(join(dir, 'culprit-probe-'));
    const fd = openSync(join(probe, 'probe.bin'), 'w');
    try {
      const chunk = Buffer.alloc(1024 * 1024);
      for (let n = 0; n < bytes; n += chunk.length) writeSync(fd, chunk, 0, Math.min(chunk.length, bytes - n));
    } finally {
      closeSync(fd);
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, ...describeFsError(err) };
  } finally {
    if (probe) rmSync(probe, { recursive: true, force: true });
  }
}

const MAX_LINE_PROBLEMS = 5;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 }).trim();
}

/** Why bubblewrap is not usable here, or null when it is. */
export function sandboxProblem(): string | null {
  if (bwrapWorks()) return null;
  if (process.env.CULPRIT_SANDBOX === 'env') return 'CULPRIT_SANDBOX=env is set, which turns bubblewrap off.';
  if (process.platform !== 'linux') return `bubblewrap only runs on Linux, and this is ${process.platform}.`;
  const v = spawnSync('bwrap', ['--version'], { stdio: 'ignore', timeout: 5000 });
  if (v.error && (v.error as NodeJS.ErrnoException).code === 'ENOENT') return 'bubblewrap (bwrap) is not installed.';
  return 'bubblewrap (bwrap) is installed but could not start a sandbox; unprivileged user namespaces are probably disabled.';
}

export const SANDBOX_FIX =
  'Culprit runs test code that a model wrote, so by default it runs it only inside bubblewrap: no network, home folders hidden, the filesystem read-only except the test checkout. ' +
  'Install bubblewrap (e.g. `sudo apt install bubblewrap`) and allow unprivileged user namespaces, or pass --allow-unsandboxed to run the tests as your user with a minimal environment (they can then read your files and use the network).';

/** Where a command would be found: a path (relative to the repo) or a name on PATH. */
function commandExists(cmd: string, repo: string): boolean {
  const canRun = (p: string) => { try { accessSync(p, constants.X_OK); return statSync(p).isFile(); } catch { return false; } };
  if (cmd.includes('/')) return canRun(isAbsolute(cmd) ? cmd : resolve(repo, cmd));
  return (process.env.PATH ?? '').split(delimiter).filter(Boolean).some((d) => canRun(join(d, cmd)));
}

type Parsed<T> = { line: number; value: T };

function readJsonLines(file: string, label: string, problems: InputProblem[]): Parsed<Record<string, unknown>>[] | null {
  let text: string;
  try {
    if (!statSync(file).isFile()) { problems.push({ file, message: `${label} is not a file`, fix: `Point --${label} at a JSON-lines file.` }); return null; }
    text = readFileSync(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    problems.push({ file, message: code === 'ENOENT' ? `${label} file not found` : `${label} file cannot be read (${code ?? (err as Error).message})`, fix: code === 'ENOENT' ? 'Check the path; it is read relative to the folder you ran culprit in.' : 'Check the file permissions.' });
    return null;
  }
  const out: Parsed<Record<string, unknown>>[] = [];
  let bad = 0;
  text.split('\n').forEach((raw, i) => {
    const l = raw.trim();
    if (!l) return;
    try {
      const v = JSON.parse(l);
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
      out.push({ line: i + 1, value: v });
    } catch {
      if (bad++ < MAX_LINE_PROBLEMS) problems.push({ file, line: i + 1, message: 'not a JSON object', fix: 'Write one JSON object per line (JSON lines), e.g. {"ts":"2026-12-20T10:00:00Z", ...}. A pretty-printed JSON array will not work.' });
    }
  });
  if (bad > MAX_LINE_PROBLEMS) problems.push({ file, message: `${bad - MAX_LINE_PROBLEMS} more lines are not JSON objects`, fix: 'Fix the lines above first; the rest are probably the same mistake.' });
  return out;
}

const ISO = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;

/** A time in ISO 8601 with a zone, as UTC ISO; anything else is null (Date.parse alone accepts "20 Dec" as 2001). */
function isoOrNull(v: unknown): string | null {
  if (typeof v !== 'string' || !ISO.test(v.trim())) return null;
  const t = Date.parse(v.trim());
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/**
 * Check a case's inputs. Nothing here calls a model or runs a test. Logs and deploys come back
 * normalized: times in UTC ISO form, every deploy resolved to a full commit SHA, and log releases
 * written the way the deploy records name them.
 */
export function checkInputs(input: CaseInput, o: { allowUnsandboxed?: boolean; requireKey?: boolean; now?: Date; tempDir?: string | false } = {}): CheckedInput {
  const problems: InputProblem[] = [];
  const warnings: string[] = [];
  const res: CheckedInput = { ok: false, problems, warnings, logs: [], deploys: [], at: '', serverErrors: 0, sandbox: 'unavailable', key: null };

  // Repository
  const repoArg = resolve(input.repo ?? '.');
  try {
    res.repo = git(repoArg, ['rev-parse', '--show-toplevel']);
    git(res.repo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  } catch {
    problems.push({ file: repoArg, message: existsSync(repoArg) ? 'not a git repository with at least one commit' : 'folder not found', fix: 'Run culprit inside the service\'s git repository, or pass --repo <path to it>.' });
  }

  // Title and test command
  if (!input.title?.trim()) problems.push({ message: 'no incident title', fix: 'Pass --title "what is failing", e.g. --title "Checkout failing".' });
  if (!input.test?.length) problems.push({ message: 'no test command', fix: 'Put the service\'s test command after --, e.g. culprit investigate ... -- npm test' });
  else if (res.repo && !commandExists(input.test[0], res.repo)) problems.push({ message: `test command "${input.test[0]}" was not found${input.test[0].includes('/') ? ' in the repository' : ' on PATH'}`, fix: 'Check the command after --. It runs in a checkout of the repository, without a shell.' });

  // Time
  let at = o.now ?? new Date();
  if (input.at !== undefined) {
    const t = isoOrNull(input.at);
    if (!t) problems.push({ message: `--at "${input.at}" is not a time`, fix: 'Use ISO 8601 with a time zone, e.g. --at 2026-12-20T10:15:00Z.' });
    else at = new Date(t);
  }
  res.at = at.toISOString();

  // Deploys
  const deployLines = readJsonLines(resolve(input.deploys), 'deploys', problems);
  if (deployLines) {
    const file = resolve(input.deploys);
    let lineProblems = 0;
    const note = (p: InputProblem) => { if (lineProblems++ < MAX_LINE_PROBLEMS) problems.push(p); };
    for (const { line, value } of deployLines) {
      const ts = isoOrNull(value.ts);
      const sha = typeof value.sha === 'string' ? value.sha.trim() : '';
      if (!ts) { note({ file, line, message: value.ts === undefined ? 'missing "ts"' : `"ts" ${JSON.stringify(value.ts)} is not a time`, fix: 'Each deploy needs "ts", when it went live, in ISO 8601 with a time zone, e.g. "2026-12-20T09:58:00Z".' }); continue; }
      if (!sha) { note({ file, line, message: 'missing "sha"', fix: 'Each deploy needs "sha", the commit that was deployed (full SHA or a prefix of at least 7 characters).' }); continue; }
      if (!res.repo) continue;
      let full: string;
      try { full = git(res.repo, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]); } catch { full = ''; }
      if (!full) { note({ file, line, message: `"sha" ${sha} is not a commit in ${res.repo}`, fix: 'Use a commit SHA from `git log` in this repository. If the commit exists elsewhere, run `git fetch` first.' }); continue; }
      res.deploys.push({ ts, sha: full, shortSha: full.slice(0, 7), env: typeof value.env === 'string' ? value.env : 'production', note: typeof value.note === 'string' ? value.note : undefined });
    }
    if (lineProblems > MAX_LINE_PROBLEMS) problems.push({ file, message: `${lineProblems - MAX_LINE_PROBLEMS} more deploy lines have problems`, fix: 'Fix the lines above first.' });
    res.deploys.sort((a, b) => a.ts.localeCompare(b.ts));
    if (deployLines.length && !res.deploys.length && lineProblems === 0 && res.repo) problems.push({ file, message: 'no usable deploy records', fix: 'Add one line per deploy: {"ts":"...","sha":"..."}.' });
    if (!deployLines.length) problems.push({ file, message: 'the deploy file is empty', fix: 'Add one line per deploy, oldest first: {"ts":"2026-12-20T09:58:00Z","sha":"42faafe"}.' });
  }

  // Release
  const live = res.deploys.filter((d) => d.ts <= res.at);
  if (res.deploys.length && res.repo) {
    if (input.release) {
      let full = '';
      try { full = git(res.repo, ['rev-parse', '--verify', '--quiet', `${input.release}^{commit}`]); } catch {}
      const d = [...live].reverse().find((x) => x.sha === full || x.sha.startsWith(input.release!));
      if (!full && !d) problems.push({ file: resolve(input.deploys), message: `--release ${input.release} is not a commit in the repository`, fix: 'Pass the SHA (or a 7+ character prefix) of the release that is failing.' });
      else if (!d) problems.push({ file: resolve(input.deploys), message: `--release ${input.release} has no deploy record${res.deploys.some((x) => x.sha === full) ? ` at or before --at ${res.at}` : ''}`, fix: 'Add a line for it to the deploy file, or check --at.' });
      else res.releaseDeploy = d;
    } else if (!live.length) {
      problems.push({ file: resolve(input.deploys), message: `no deploy at or before ${res.at}`, fix: 'Check the deploy times, or pass --at with the time the incident was noticed.' });
    } else res.releaseDeploy = live.at(-1);
  }
  if (res.releaseDeploy) {
    const rd = res.releaseDeploy;
    res.previousDeploy = [...live].reverse().find((d) => d.ts < rd.ts && d.sha !== rd.sha);
    try {
      res.candidates = Number(git(res.repo!, ['rev-list', '--count', res.previousDeploy ? `${res.previousDeploy.sha}..${rd.sha}` : rd.sha]));
    } catch { res.candidates = undefined; }
    if (!res.previousDeploy) warnings.push(`There is no deploy before ${rd.shortSha}, so every commit up to it (${res.candidates ?? '?'}) is a suspect. Add the previous deploy to narrow the range.`);
    else if (res.candidates === 0) problems.push({ file: resolve(input.deploys), message: `release ${rd.shortSha} adds no commits to the previous deploy ${res.previousDeploy.shortSha}`, fix: 'Check that the deploy records are in the right order and name the right commits.' });
  }

  // Logs
  const logLines = readJsonLines(resolve(input.logs), 'logs', problems);
  if (logLines) {
    const file = resolve(input.logs);
    let lineProblems = 0;
    const note = (p: InputProblem) => { if (lineProblems++ < MAX_LINE_PROBLEMS) problems.push(p); };
    const byPrefix = (rel: string) => res.deploys.find((d) => rel.length >= 7 && d.sha.startsWith(rel));
    for (const { line, value: v } of logLines) {
      const ts = isoOrNull(v.ts);
      if (!ts) { note({ file, line, message: v.ts === undefined ? 'missing "ts"' : `"ts" ${JSON.stringify(v.ts)} is not a time`, fix: 'Each log line needs "ts" in ISO 8601 with a time zone, e.g. "2026-12-20T10:01:02.345Z".' }); continue; }
      if (typeof v.release !== 'string' || !v.release) { note({ file, line, message: 'missing "release"', fix: 'Each log line needs "release": the commit SHA (7+ characters) of the build that wrote it.' }); continue; }
      if (v.status !== undefined && typeof v.status !== 'number') { note({ file, line, message: `"status" ${JSON.stringify(v.status)} is not a number`, fix: 'Write the HTTP status as a number, e.g. "status":500.' }); continue; }
      const e = v.error as Record<string, unknown> | undefined;
      if (e !== undefined && (typeof e !== 'object' || e === null || typeof e.name !== 'string' || typeof e.message !== 'string')) { note({ file, line, message: '"error" needs "name" and "message" strings', fix: 'Write errors as {"name":"TypeError","message":"...","stack":"..."}; the stack is what links an error to the code.' }); continue; }
      const d = byPrefix(v.release);
      res.logs.push({ ...(v as unknown as LogEvent), ts, release: d ? d.shortSha : v.release, event: typeof v.event === 'string' ? v.event : (v.status !== undefined ? 'request' : 'log'), level: typeof v.level === 'string' ? v.level : 'info' });
    }
    if (lineProblems > MAX_LINE_PROBLEMS) problems.push({ file, message: `${lineProblems - MAX_LINE_PROBLEMS} more log lines have problems`, fix: 'Fix the lines above first.' });
    if (!logLines.length) problems.push({ file, message: 'the log file is empty', fix: 'Export the service\'s logs around the incident as JSON lines.' });
    else if (res.logs.length && res.deploys.length && !res.logs.some((l) => res.deploys.some((d) => d.shortSha === l.release))) {
      problems.push({ file, message: `no log line names a deployed release (logs use e.g. "${res.logs[0].release}")`, fix: 'Log "release" must be the deployed commit SHA, or a prefix of at least 7 characters, so logs can be matched to deploys.' });
    }
  }

  // Route and server errors since the release went live
  if (res.logs.length && res.releaseDeploy) {
    const since = res.logs.filter((l) => l.ts >= (res.previousDeploy?.ts ?? '') && l.ts <= res.at);
    const isErr = (l: LogEvent) => l.error && (l.status ?? 500) >= 500;
    const routes = new Map<string, number>();
    for (const l of since) if (l.route && isErr(l)) routes.set(l.route, (routes.get(l.route) ?? 0) + 1);
    if (input.route) {
      if (!res.logs.some((l) => l.route === input.route)) {
        const seen = [...new Set(res.logs.map((l) => l.route).filter(Boolean))].slice(0, 6);
        problems.push({ file: resolve(input.logs), message: `no log line has route "${input.route}"`, fix: seen.length ? `Use the route exactly as the logs write it, e.g. ${seen.map((r) => JSON.stringify(r)).join(', ')}.` : 'The logs have no "route" field; leave --route out.' });
      } else res.route = input.route;
    } else res.route = [...routes].sort((a, b) => b[1] - a[1])[0]?.[0];
    res.serverErrors = since.filter((l) => isErr(l) && (!res.route || l.route === res.route)).length;
    if (!res.serverErrors) warnings.push(`The logs have no server errors (status 500 or more with an "error" field)${res.route ? ` on ${res.route}` : ''} since ${res.previousDeploy?.shortSha ?? 'the start'}, so Culprit will find nothing to reproduce.`);
  }

  // Sandbox and key
  const why = sandboxProblem();
  res.sandbox = !why ? 'bwrap' : o.allowUnsandboxed ? 'unsandboxed' : 'unavailable';
  if (why && !o.allowUnsandboxed) problems.push({ message: `no sandbox: ${why}`, fix: SANDBOX_FIX });
  res.key = keySource();
  if (!res.key && o.requireKey !== false) problems.push({ message: 'no Fireworks API key', fix: 'Set FIREWORKS_API_KEY (create a key at https://fireworks.ai/account/api-keys).' });

  // Room in the temp folder, where the private clone and every test checkout go.
  if (o.tempDir !== false) {
    const dir = o.tempDir ?? tmpdir();
    const probe = probeTempDir(dir);
    res.temp = { dir, ok: probe.ok, code: probe.ok ? undefined : probe.code };
    if (!probe.ok) problems.push({
      message: `the temp folder ${dir} has no room for Culprit's checkouts (${probe.message.startsWith(`${probe.code}:`) ? probe.message : `${probe.code}: ${probe.message}`})`,
      fix: 'Free space there, or point TMPDIR at a folder with room, e.g. mkdir -p /var/tmp/culprit-tmp && export TMPDIR=/var/tmp/culprit-tmp',
    });
  }

  res.ok = problems.length === 0;
  return res;
}

/** The alert the investigator reads, from checked input. Paths are where the normalized files were written. */
export function alertFor(input: CaseInput, c: CheckedInput, id: string, paths: { repo: string; logFile: string; deploysFile: string }): Alert {
  const d = c.releaseDeploy!;
  const reqs = c.logs.filter((l) => l.release === d.shortSha && l.status !== undefined && (!c.route || l.route === c.route));
  const errs = reqs.filter((l) => (l.status ?? 0) >= 500).length;
  return {
    id, ts: c.at, service: c.repo!.split('/').pop() || 'service', env: d.env || 'production', severity: 'high', title: input.title.trim(),
    signal: { route: c.route as string, errorRate: reqs.length ? Math.round((errs / reqs.length) * 1000) / 1000 : 0, window: '', threshold: 0 },
    release: d.shortSha, repo: paths.repo, logFile: paths.logFile, deploysFile: paths.deploysFile, testCommand: input.test,
  };
}

/** Exit codes of the culprit command. */
export const EXIT = { proven: 0, failure: 1, badInput: 2, notProven: 3 } as const;

/** 0 when a cause is proven; 1 when the investigation stopped early; 3 for a finished answer with no proven cause. */
export function exitCodeFor(status: OutcomeStatus, stopped: boolean): number {
  if (status === 'verified_fix' || status === 'cause_confirmed') return EXIT.proven;
  return stopped ? EXIT.failure : EXIT.notProven;
}

// Command line ------------------------------------------------------------------------------------

export interface CommandLine {
  command: 'investigate' | 'demo' | 'help' | 'version';
  input: Partial<CaseInput>;
  check: boolean;
  json: boolean;
  out?: string;
  allowUnsandboxed: boolean;
  errors: string[];
}

const VALUE_FLAGS: Record<string, keyof CaseInput | 'out'> = { '--logs': 'logs', '--deploys': 'deploys', '--title': 'title', '--repo': 'repo', '--release': 'release', '--route': 'route', '--at': 'at', '--out': 'out' };

/** Parse argv (without node and the script). Everything after `--` is the test command, untouched. */
export function parseCommandLine(argv: string[]): CommandLine {
  const cl: CommandLine = { command: 'help', input: {}, check: false, json: false, allowUnsandboxed: false, errors: [] };
  const dd = argv.indexOf('--');
  const head = dd === -1 ? argv : argv.slice(0, dd);
  if (dd !== -1) cl.input.test = argv.slice(dd + 1);
  const [first, ...rest] = head;
  if (!first || first === 'help' || first === '--help' || first === '-h') return cl;
  if (first === '--version' || first === '-v' || first === 'version') return { ...cl, command: 'version' };
  if (first !== 'investigate' && first !== 'demo') { cl.errors.push(`unknown command "${first}"; use "culprit investigate", "culprit demo" or "culprit --help"`); return cl; }
  cl.command = first;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--help' || a === '-h') return { ...cl, command: 'help' };
    if (a === '--check') { cl.check = true; continue; }
    if (a === '--json') { cl.json = true; continue; }
    if (a === '--allow-unsandboxed') { cl.allowUnsandboxed = true; continue; }
    const eq = a.indexOf('=');
    const name = eq > 0 ? a.slice(0, eq) : a;
    const key = VALUE_FLAGS[name];
    if (!key) { cl.errors.push(a.startsWith('-') ? `unknown option ${name}` : `unexpected argument "${a}"; the test command goes after --`); continue; }
    const value = eq > 0 ? a.slice(eq + 1) : rest[++i];
    if (value === undefined || (eq < 0 && value.startsWith('--'))) { cl.errors.push(`${name} needs a value`); if (eq < 0 && value !== undefined) i--; continue; }
    if (key === 'out') cl.out = value; else (cl.input as Record<string, unknown>)[key] = value;
  }
  if (cl.command === 'investigate') {
    for (const k of ['logs', 'deploys', 'title'] as const) if (!cl.input[k]) cl.errors.push(`--${k} is required`);
    if (!cl.input.test?.length) cl.errors.push('the test command is required after --, e.g. -- npm test');
  }
  return cl;
}
