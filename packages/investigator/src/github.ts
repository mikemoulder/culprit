import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { restoreRevision, revisionWhere } from './archive.js';
import { OUTCOME_LABEL } from './proof.js';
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

export interface RemoteHead { branch: string; head: string }

/**
 * Can a branch from `deploySha` become a PR against the remote's default branch? Only if they share
 * history: reseeding the demo rewrites the mirror's history, so a case from an earlier seed cannot.
 */
export function historyBlocker(repoPath: string, deploySha: string, remote: RemoteHead | null): string | null {
  if (!remote) return 'Could not read origin\'s default branch to check that the fix shares its history.';
  const has = (sha: string) => { try { git(repoPath, ['cat-file', '-e', `${sha}^{commit}`]); return true; } catch { return false; } };
  if (!has(remote.head)) return `origin/${remote.branch} is at ${remote.head.slice(0, 7)}, which is not in the local repository; fetch it before opening a PR.`;
  try { git(repoPath, ['merge-base', deploySha, remote.head]); return null; } catch {
    return `The failing deploy ${deploySha.slice(0, 7)} shares no history with origin/${remote.branch} (${remote.head.slice(0, 7)}): the remote's history was rewritten after this case (a demo reseed does this), so GitHub could not open a PR from it. Run the incident again to get a case that can.`;
  }
}

const remoteCache = new Map<string, { at: number; value: RemoteHead | null }>();
/** origin's default branch and head, from `git ls-remote` (cached for a minute). */
const remoteInFlight = new Map<string, Promise<RemoteHead | null>>();

/** Ask origin for its default branch and head without blocking the event loop. Cached for 60 s. */
export function refreshRemoteHead(repoPath: string): Promise<RemoteHead | null> {
  const hit = remoteCache.get(repoPath);
  if (hit && Date.now() - hit.at < 60_000) return Promise.resolve(hit.value);
  const pending = remoteInFlight.get(repoPath);
  if (pending) return pending;
  const job = new Promise<RemoteHead | null>((resolve) => {
    execFile('git', ['ls-remote', '--symref', 'origin', 'HEAD'], { cwd: repoPath, encoding: 'utf8', timeout: 8000 }, (err, out) => {
      const branch = err ? undefined : out.match(/^ref: refs\/heads\/(\S+)\s+HEAD$/m)?.[1];
      const head = err ? undefined : out.match(/^([0-9a-f]{40})\s+HEAD$/m)?.[1];
      const value = branch && head ? { branch, head } : null; // null: unreachable, reported by historyBlocker
      remoteCache.set(repoPath, { at: Date.now(), value });
      remoteInFlight.delete(repoPath);
      resolve(value);
    });
  });
  remoteInFlight.set(repoPath, job);
  return job;
}

/** The last known answer (refreshed in the background when stale), or undefined if none yet. Never blocks. */
export function remoteHead(repoPath: string): RemoteHead | null | undefined {
  const hit = remoteCache.get(repoPath);
  if (!hit || Date.now() - hit.at >= 60_000) void refreshRemoteHead(repoPath);
  return hit?.value;
}

/**
 * Why a PR cannot be opened for this report, or null when it can. Never touches the network: the
 * remote's history is compared only when it is already known (pass a fresh `remote` from
 * refreshRemoteHead before acting); openFixPr checks again after fetching.
 */
export function prBlocker(repoPath: string, report?: Report, archive?: string, remote: RemoteHead | null | undefined = remoteHead(repoPath)): string | null {
  if (!report) return 'The investigation has not finished.';
  const o = report.outcome;
  if (!o || o.status !== 'verified_fix') return `Only a verified fix can become a PR. This case is "${o ? OUTCOME_LABEL[o.status] : 'unknown'}"${o?.reasons.at(-1) ? `: ${o.reasons.at(-1)}` : '.'}`;
  if (!o.fixCheck?.treeHash || !report.fix || !report.reproTest) return 'The verified tree is missing from the report.';
  if (!report.deploySha) return 'The failing deploy is unknown.';
  if (!revisionWhere(repoPath, archive, report.deploySha)) return `The failing deploy ${report.deploySha.slice(0, 7)} is no longer in the local repository${archive ? ' or the incident archive' : ''}.`;
  if (!githubRemote(repoPath)) return 'This repository has no GitHub remote named origin.';
  if (!githubToken()) return 'No GitHub token: set GITHUB_TOKEN or sign in with `gh auth login`.';
  // A revision kept only in the archive is restored (a local fetch) so its history can be compared.
  if (archive && revisionWhere(repoPath, archive, report.deploySha) === 'archive' && !restoreRevision(repoPath, archive, report.deploySha)) return `Could not restore ${report.deploySha.slice(0, 7)} from the incident archive.`;
  return remote === undefined ? null : historyBlocker(repoPath, report.deploySha, remote);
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
  return `Fix regression from ${r.outcome.confirmedSha!.slice(0, 7)}: ${r.suspectSubject}`.slice(0, 120);
}

/** The model's summary is phrasing, not proof: say who wrote it wherever it is shown. */
export function summaryLabel(r: Report): string {
  return r.rootCauseDeterministic ? 'Summary (written from the recorded facts; the model was unavailable)' : "Model's summary (written by the model from the recorded facts)";
}

export function prBody(r: Report): string {
  const o = r.outcome;
  const short = (s?: string) => s?.slice(0, 7) ?? '';
  const res = (passed: boolean) => (passed ? 'passes' : 'fails');
  const eliminated = r.hypotheses.filter((h) => h.status === 'eliminated');
  const proven = r.hypotheses.filter((h) => h.status === 'confirmed');
  const p = o.proof!, f = o.fixCheck!;
  const lines = [
    `## Root cause`,
    '',
    o.headline,
    '',
    `**Confirmed cause:** ${short(o.confirmedSha)} ${r.suspectSubject}${r.suspectAuthor ? ` (${r.suspectAuthor})` : ''}`,
    `**Cause confidence:** ${o.causeConfidence}. **Fix:** verified on a clean checkout.`,
    '',
    `**${summaryLabel(r)}:** ${r.rootCause}`,
    '',
    `## Proof`,
    '',
    `Every row is a recorded run.`,
    '',
    `| Check | Commit | Result |`,
    `|---|---|---|`,
    `| Reproducing test on the parent | ${short(p.parent.sha)} | ${res(p.parent.passed)} |`,
    `| Reproducing test on the confirmed commit | ${short(p.suspect.sha)} | ${res(p.suspect.passed)} |`,
    ...(p.deploy.sha !== p.suspect.sha ? [`| Reproducing test on the failing deploy | ${short(p.deploy.sha)} | ${res(p.deploy.passed)} |`] : []),
    `| Existing suite on the failing deploy (baseline, ${f.baselineTests} tests) | ${short(f.baseline.sha)} | ${res(f.baseline.passed)} |`,
    `| Reproducing test with this patch, clean checkout | ${short(f.repro.sha)} | ${res(f.repro.passed)} |`,
    `| Existing suite with this patch, clean checkout (${f.suiteTests} tests) | ${short(f.suite.sha)} | ${res(f.suite.passed)} |`,
    '',
    `Why the failure counts: ${p.relevanceDetail}.`,
    '',
    `The reproducing test is added in \`${r.reproTest!.path}\` so this regression stays caught. This commit's tree is \`${f.treeHash}\`, the same tree that was verified.`,
    '',
    `## How the cause was found`,
    '',
    ...proven.flatMap((h) => [`- **Proven:** ${h.title}`, ...h.evidence.map((e) => `  - ${e.supports ? '+' : '-'} ${e.summary}`)]),
    ...eliminated.flatMap((h) => [`- **Ruled out:** ${h.title}`, ...h.evidence.filter((e) => !e.supports).map((e) => `  - ${e.summary}`)]),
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

/**
 * Builds the PR tree in `dir` (a fresh worktree at the deploy): the exported patch plus the repro
 * test, staged. Returns the tree hash, which must equal the verified one.
 */
export function buildPrTree(dir: string, r: Report): string {
  const patch = join(dir, '.culprit-fix.patch');
  writeFileSync(patch, r.fix!.diff.endsWith('\n') ? r.fix!.diff : r.fix!.diff + '\n');
  try { git(dir, ['apply', '--index', '--whitespace=nowarn', patch]); } finally { rmSync(patch, { force: true }); }
  mkdirSync(dirname(join(dir, r.reproTest!.path)), { recursive: true });
  writeFileSync(join(dir, r.reproTest!.path), r.reproTest!.code);
  git(dir, ['add', '--', r.reproTest!.path]);
  return git(dir, ['write-tree']);
}

export async function openFixPr(repoPath: string, r: Report, workRoot: string, archive?: string): Promise<PrResult> {
  const blocker = prBlocker(repoPath, r, archive);
  if (blocker) throw new Error(blocker);
  if (archive && !restoreRevision(repoPath, archive, r.deploySha!)) throw new Error(`Could not restore ${r.deploySha!.slice(0, 7)} from the incident archive.`);
  const gh = githubRemote(repoPath)!;
  const token = githubToken()!;
  const expected = r.outcome.fixCheck!.treeHash;
  const branch = `culprit/fix-${r.outcome.confirmedSha!.slice(0, 7)}-${r.alertId.replace(/^alert_/, '')}`;

  const existing = await api<{ html_url: string; number: number }[]>(token, 'GET', `/repos/${gh.owner}/${gh.name}/pulls?state=open&head=${gh.owner}:${encodeURIComponent(branch)}`);
  if (existing[0]) return { url: existing[0].html_url, number: existing[0].number, branch, created: false };

  const meta = await api<{ default_branch: string }>(token, 'GET', `/repos/${gh.owner}/${gh.name}`);
  // Check shared history against what the remote has right now, not the cached answer.
  git(repoPath, ['fetch', '-q', 'origin', `refs/heads/${meta.default_branch}`]);
  const shared = historyBlocker(repoPath, r.deploySha!, { branch: meta.default_branch, head: git(repoPath, ['rev-parse', 'FETCH_HEAD']) });
  if (shared) throw new Error(shared);
  const dir = join(workRoot, `pr-${r.alertId}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dirname(dir), { recursive: true });
  git(repoPath, ['worktree', 'add', '-B', branch, dir, r.deploySha!]);
  try {
    const tree = buildPrTree(dir, r);
    if (tree !== expected) throw new Error(`Refusing to open the PR: its tree ${tree.slice(0, 12)} differs from the verified tree ${expected.slice(0, 12)}.`);
    git(dir, ['-c', 'user.name=Culprit', '-c', 'user.email=culprit-bot@users.noreply.github.com', 'commit', '-q', '-m',
      `${prTitle(r)}\n\n${r.outcome.headline}\n\n${summaryLabel(r)}: ${r.rootCause}\n\nAdds ${r.reproTest!.path}, which fails on ${r.outcome.confirmedSha!.slice(0, 7)} and passes with this fix.`]);
    const committed = git(dir, ['rev-parse', 'HEAD^{tree}']);
    if (committed !== expected) throw new Error(`Refusing to push: the commit tree ${committed.slice(0, 12)} differs from the verified tree ${expected.slice(0, 12)}.`);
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
