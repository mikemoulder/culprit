import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { archiveRevision, restoreRevision, revisionWhere } from './archive.js';
import { prBlocker } from './github.js';
import type { Report } from './types.js';

function repoWith(dir: string, content: string) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
  g('init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'a.js'), content);
  g('add', '.'); g('commit', '-qm', content);
  return g('rev-parse', 'HEAD');
}

test('an incident revision survives a demo reset in the archive and can be restored', () => {
  const root = mkdtempSync(join(tmpdir(), 'culprit-arch-'));
  try {
    const repo = join(root, 'shop'), archive = join(root, 'archive.git');
    const deploy = repoWith(repo, 'v1');
    assert.equal(archiveRevision(repo, archive, 'alert_x', deploy), null);
    assert.equal(revisionWhere(repo, archive, deploy), 'repo');

    // A reset recreates the demo repo with different history.
    repoWith(repo, 'v2');
    assert.equal(revisionWhere(repo, archive, deploy), 'archive');
    const report = { outcome: { status: 'verified_fix', fixCheck: { treeHash: 't' } }, fix: { diff: '' }, reproTest: { path: 'x', code: '' }, deploySha: deploy } as unknown as Report;
    assert.doesNotMatch(prBlocker(repo, report, archive) ?? '', /no longer/);
    assert.match(prBlocker(repo, report) ?? '', /no longer in the local repository/);

    assert.equal(restoreRevision(repo, archive, deploy), true);
    assert.equal(revisionWhere(repo, archive, deploy), 'repo');

    // Gone from both: reported as missing, never guessed.
    rmSync(archive, { recursive: true, force: true });
    repoWith(repo, 'v3');
    assert.equal(revisionWhere(repo, archive, deploy), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
