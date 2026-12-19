import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { relative, isAbsolute } from 'node:path';
import type { Alert, Commit, Deploy, ErrorSignature, LogEvent } from './types.js';

const readJsonl = <T>(path: string): T[] =>
  existsSync(path)
    ? readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l) as T]; } catch { return []; } })
    : [];

export const readLogs = (path: string) => readJsonl<LogEvent>(path);
export const readDeploys = (path: string) => readJsonl<Deploy>(path);
export const readAlerts = (path: string) => readJsonl<Alert>(path);

export function git(repo: string, args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function readCommit(repo: string, sha: string): Commit {
  const SEP = '\u001f';
  const [full, short, author, date, subject, body] = git(repo, ['show', '-s', `--format=%H${SEP}%h${SEP}%an <%ae>${SEP}%cI${SEP}%s${SEP}%b`, sha]).split(SEP);
  const files = git(repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', sha]).split('\n').filter(Boolean);
  const diff = git(repo, ['show', '--format=', '--unified=3', sha]);
  return { sha: full, shortSha: short, author, date, subject, body: body ?? '', files, diff };
}

/** Commits reachable from `to` but not from `from` (oldest first). */
export function commitsBetween(repo: string, from: string | undefined, to: string): Commit[] {
  const range = from ? `${from}..${to}` : to;
  const shas = git(repo, ['rev-list', '--reverse', range]).split('\n').filter(Boolean);
  return shas.map((s) => readCommit(repo, s));
}

export function fileAt(repo: string, sha: string, path: string): string | null {
  // Exact bytes: git() trims output, which would drop a file's final newline.
  try { return execFileSync('git', ['show', `${sha}:${path}`], { cwd: repo, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }); } catch { return null; }
}

export function parentOf(repo: string, sha: string): string | null {
  try { return git(repo, ['rev-parse', `${sha}^`]); } catch { return null; }
}

/** Repo-relative files from a stack trace, innermost first, excluding node internals. */
export function stackFiles(stack: string | undefined, repo: string): string[] {
  if (!stack) return [];
  const out: string[] = [];
  for (const m of stack.matchAll(/\(?(?:file:\/\/)?(\/[^\s():]+\.(?:m?js|ts)):\d+:\d+\)?/g)) {
    const abs = m[1];
    if (!isAbsolute(abs)) continue;
    // Production paths may differ from the repo path; match on the repo-relative tail.
    const rel = abs.includes('/src/') ? abs.slice(abs.lastIndexOf('/src/') + 1) : relative(repo, abs);
    if (!rel.startsWith('..') && !out.includes(rel)) out.push(rel);
  }
  return out;
}

export function groupErrors(logs: LogEvent[], repo: string): ErrorSignature[] {
  const groups = new Map<string, ErrorSignature>();
  for (const e of logs) {
    if (!e.error || (e.status ?? 500) < 500) continue;
    const files = stackFiles(e.error.stack, repo);
    const key = `${e.error.name}:${e.error.code ?? ''}:${files[0] ?? '?'}`;
    let g = groups.get(key);
    if (!g) {
      g = { key, name: e.error.name, code: e.error.code, message: e.error.message, sampleStack: e.error.stack ?? '', count: 0, firstSeen: e.ts, lastSeen: e.ts, releases: {}, routes: {}, stackFiles: files };
      groups.set(key, g);
    }
    g.count++;
    if (e.ts < g.firstSeen) g.firstSeen = e.ts;
    if (e.ts > g.lastSeen) g.lastSeen = e.ts;
    g.releases[e.release] = (g.releases[e.release] ?? 0) + 1;
    if (e.route) g.routes[e.route] = (g.routes[e.route] ?? 0) + 1;
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

/** Request volume and error counts per release, for the traffic hypothesis. */
export function releaseStats(logs: LogEvent[]) {
  const stats: Record<string, { requests: number; errors5xx: number; first: string; last: string }> = {};
  for (const e of logs) {
    if (e.event !== 'request') continue;
    const s = (stats[e.release] ??= { requests: 0, errors5xx: 0, first: e.ts, last: e.ts });
    s.requests++;
    if ((e.status ?? 0) >= 500) s.errors5xx++;
    if (e.ts < s.first) s.first = e.ts;
    if (e.ts > s.last) s.last = e.ts;
  }
  return stats;
}
