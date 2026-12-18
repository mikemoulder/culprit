import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { git } from './sources.js';
import type { Report } from './types.js';

/**
 * Opens a pull request with Culprit's verified fix: a branch from the failing deploy, the fix,
 * and the reproducing test, with the evidence in the description. Nothing is merged.
 */

export interface GithubRepo { owner: string; name: string }
export interface PrResult { url: string; number: number; branch: string; created: boolean }

export function githubRemote(repoPath: string, remote = 'origin'): GithubRepo | null {
  let url: string;
  try { url = git(repoPath, ['remote', 'get-url', remote]); } catch { return null; }
  const m = url.match(/github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  return m ? { owner: m[1], name: m[2] } : null;
}

export function githubToken(): string | null {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try { return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch { return null; }
}

/** Why a PR cannot be opened for this report, or null when it can. */
export function prBlocker(repoPath: string, report?: Report): string | null {
  if (!report) return 'The investigation has not finished.';
  if (!report.fix?.verified || !report.reproTest) return 'There is no verified fix to propose.';
  if (!report.deploySha) return 'The failing deploy is unknown.';
  if (!githubRemote(repoPath)) return 'This repository has no GitHub remote named origin.';
  if (!githubToken()) return 'No GitHub token: set GITHUB_TOKEN or sign in with `gh auth login`.';
  return null;
}

async function api<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'culprit' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`GitHub ${method} ${path}: ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res.json() as Promise<T>;
}

export function prTitle(r: Report): string {
  return `Fix regression from ${r.guiltySha!.slice(0, 7)}: ${r.guiltySubject}`.slice(0, 120);
}

export function prBody(r: Report): string {
  const short = (s?: string) => s?.slice(0, 7) ?? '';
  const eliminated = r.hypotheses.filter((h) => h.status === 'eliminated');
  const proven = r.hypotheses.filter((h) => h.status === 'confirmed');
  const lines = [
    `## Root cause`,
    '',
    r.rootCause,
    '',
    `**Guilty commit:** ${short(r.guiltySha)} ${r.guiltySubject}${r.guiltyAuthor ? ` (${r.guiltyAuthor})` : ''}`,
    `**Confidence:** ${r.confidence}. ${r.confidenceReason}`,
    '',
    `## Proof`,
    '',
    `| Check | Commit | Result |`,
    `|---|---|---|`,
    `| Reproducing test on the guilty commit | ${short(r.guiltySha)} | fails |`,
    `| Reproducing test on its parent | ${short(r.parentSha)} | passes |`,
    `| Reproducing test with this fix | ${short(r.deploySha)} | passes |`,
    `| Existing test suite with this fix | ${short(r.deploySha)} | passes |`,
    '',
    `The reproducing test is added in \`${r.reproTest!.path}\` so this regression stays caught.`,
    '',
    `## How the cause was found`,
    '',
    ...proven.flatMap((h) => [`- **Proven:** ${h.title}`, ...h.evidence.map((e) => `  - ${e.supports ? '+' : '-'} ${e.summary}`)]),
    ...eliminated.flatMap((h) => [`- **Eliminated:** ${h.title}`, ...h.evidence.filter((e) => !e.supports).map((e) => `  - ${e.summary}`)]),
    '',
    `<details><summary>Timeline</summary>`,
    '',
    ...r.timeline.map((t) => `- \`${t.ts.slice(11, 19)}\` ${t.title}${t.author ? ` (${t.author})` : ''}`),
    '',
    `</details>`,
    '',
    `## Fix`,
    '',
    r.fix!.summary,
    '',
    `---`,
    `Opened by Culprit for alert \`${r.alertId}\`. Investigation took ${(r.durationMs / 1000).toFixed(1)}s. Review before merging; Culprit never merges on its own.`,
  ];
  return lines.join('\n');
}

export async function openFixPr(repoPath: string, r: Report, workRoot: string): Promise<PrResult> {
  const blocker = prBlocker(repoPath, r);
  if (blocker) throw new Error(blocker);
  const gh = githubRemote(repoPath)!;
  const token = githubToken()!;
  const branch = `culprit/fix-${r.guiltySha!.slice(0, 7)}-${r.alertId.replace(/^alert_/, '')}`;

  const existing = await api<{ html_url: string; number: number }[]>(token, 'GET', `/repos/${gh.owner}/${gh.name}/pulls?state=open&head=${gh.owner}:${encodeURIComponent(branch)}`);
  if (existing[0]) return { url: existing[0].html_url, number: existing[0].number, branch, created: false };

  const meta = await api<{ default_branch: string }>(token, 'GET', `/repos/${gh.owner}/${gh.name}`);
  const dir = join(workRoot, `pr-${r.alertId}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dirname(dir), { recursive: true });
  git(repoPath, ['worktree', 'add', '-B', branch, dir, r.deploySha!]);
  try {
    const patch = join(dir, '.culprit-fix.patch');
    writeFileSync(patch, r.fix!.diff.endsWith('\n') ? r.fix!.diff : r.fix!.diff + '\n');
    git(dir, ['apply', '--index', patch]);
    rmSync(patch);
    mkdirSync(dirname(join(dir, r.reproTest!.path)), { recursive: true });
    writeFileSync(join(dir, r.reproTest!.path), r.reproTest!.code);
    git(dir, ['add', r.reproTest!.path]);
    git(dir, ['-c', 'user.name=Culprit', '-c', 'user.email=culprit-bot@users.noreply.github.com', 'commit', '-q', '-m',
      `${prTitle(r)}\n\n${r.rootCause}\n\nAdds ${r.reproTest!.path}, which fails on ${r.guiltySha!.slice(0, 7)} and passes with this fix.`]);
    // The token is passed per command, never written to git config.
    const auth = Buffer.from(`x-access-token:${token}`).toString('base64');
    git(dir, ['-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${auth}`, 'push', '--force', 'origin', `HEAD:refs/heads/${branch}`]);
  } finally {
    try { git(repoPath, ['worktree', 'remove', '--force', dir]); } catch { rmSync(dir, { recursive: true, force: true }); }
  }
  const pr = await api<{ html_url: string; number: number }>(token, 'POST', `/repos/${gh.owner}/${gh.name}/pulls`, {
    title: prTitle(r), head: branch, base: meta.default_branch, body: prBody(r), maintainer_can_modify: true,
  });
  return { url: pr.html_url, number: pr.number, branch, created: true };
}
