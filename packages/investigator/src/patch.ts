import { posix } from 'node:path';

/**
 * What a model-written fix may touch. A fix must not be able to change the evidence that judges it,
 * so tests, runner configuration and manifests are off limits, and every path stays inside the repo.
 */

/** A clean repo-relative path, or null when it is absolute, escapes the repo, or points into .git. */
export function safeRelPath(p: string): string | null {
  if (!p || /[\0\\]/.test(p) || p.startsWith('/') || /^[a-zA-Z]:/.test(p)) return null;
  const n = posix.normalize(p);
  if (n === '.' || n.startsWith('../') || n === '..' || n.split('/').some((seg) => seg === '..' || seg === '.git')) return null;
  return n;
}

const TEST_PATH = /(^|\/)(test|tests|__tests__|spec|specs|fixtures?)\/|\.(test|spec)\.[cm]?[jt]sx?$/;
const RUNNER_CONFIG = /(^|\/)[^/]*\.config\.[cm]?[jt]s$|(^|\/)\.(mocharc|nycrc|c8rc)/;
const SOURCE = /\.[cm]?[jt]sx?$/;

export const isTestPath = (p: string) => TEST_PATH.test(p);

/** Application source a fix may edit: code, not tests, runner config or manifests. */
export function isProductionSource(p: string): boolean {
  return SOURCE.test(p) && !TEST_PATH.test(p) && !RUNNER_CONFIG.test(p);
}

/** Existing files a fix may edit: production source the guilty commit changed or the failing stack runs through. */
export function fixAllowlist(suspectFiles: string[], stackFiles: string[]): string[] {
  return [...new Set([...suspectFiles, ...stackFiles])].filter((p) => safeRelPath(p) === p && isProductionSource(p));
}

export interface PathCheck { ok: string[]; rejected: { path: string; why: string }[] }

/**
 * Splits a reply's files into allowed and rejected. Allowed: a file on the allowlist, or a new
 * production source file in a directory that already holds an allowlisted file. `exists` says
 * whether a path is tracked at the deploy, so an existing file outside the allowlist cannot be
 * passed off as new.
 */
export function checkFixPaths(paths: string[], allow: string[], exists: (p: string) => boolean): PathCheck {
  const dirs = new Set(allow.map((p) => posix.dirname(p)));
  const out: PathCheck = { ok: [], rejected: [] };
  for (const raw of paths) {
    const p = safeRelPath(raw);
    if (!p) { out.rejected.push({ path: raw, why: 'the path leaves the repository' }); continue; }
    if (allow.includes(p)) { out.ok.push(p); continue; }
    if (isTestPath(p)) { out.rejected.push({ path: p, why: 'tests may not change' }); continue; }
    if (!isProductionSource(p)) { out.rejected.push({ path: p, why: 'only application source may change, not manifests or configuration of the test runner' }); continue; }
    if (exists(p)) { out.rejected.push({ path: p, why: 'it is not part of the guilty commit or the failing stack' }); continue; }
    if (!dirs.has(posix.dirname(p))) { out.rejected.push({ path: p, why: `new files may only be added next to ${[...dirs].join(', ')}` }); continue; }
    out.ok.push(p);
  }
  return out;
}
