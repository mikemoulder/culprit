import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { git } from './sources.js';

/**
 * Incident revisions are kept in a bare repository outside the investigated checkout, one ref per
 * incident (refs/culprit/<alert id>/deploy). The deploy commit carries its parents, so the suspect,
 * its parent and the whole range stay inspectable after the checkout is reset or rewritten.
 */

const has = (gitDirArgs: string[], sha: string) => {
  try { git(process.cwd(), [...gitDirArgs, 'cat-file', '-e', `${sha}^{commit}`]); return true; } catch { return false; }
};

/** Where a revision can be found: the repo itself, the archive, or nowhere. */
export function revisionWhere(repo: string, archive: string | undefined, sha: string): 'repo' | 'archive' | null {
  if (existsSync(repo) && has(['-C', repo], sha)) return 'repo';
  if (archive && existsSync(archive) && has([`--git-dir=${archive}`], sha)) return 'archive';
  return null;
}

/** Stores the deploy commit (and so its history) under the incident's ref. Returns an error message, or null. */
export function archiveRevision(repo: string, archive: string, alertId: string, sha: string): string | null {
  try {
    if (!existsSync(archive)) {
      mkdirSync(dirname(archive), { recursive: true });
      git(process.cwd(), ['init', '-q', '--bare', archive]);
    }
    git(repo, ['push', '-q', '--force', archive, `${sha}:refs/culprit/${alertId.replace(/[^\w-]/g, '_')}/deploy`]);
    return null;
  } catch (err) {
    return (err as Error).message.split('\n')[0];
  }
}

/** Fetches an archived revision back into the repo. True when the repo has it afterwards. */
export function restoreRevision(repo: string, archive: string, sha: string): boolean {
  if (revisionWhere(repo, undefined, sha) === 'repo') return true;
  try { git(repo, ['fetch', '-q', archive, 'refs/culprit/*:refs/culprit/*']); } catch { return false; }
  return revisionWhere(repo, undefined, sha) === 'repo';
}
