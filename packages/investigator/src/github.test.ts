import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { historyBlocker, refreshRemoteHead, remoteHead } from './github.js';

const repo = mkdtempSync(join(tmpdir(), 'culprit-gh-'));
const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: repo, encoding: 'utf8' }).trim();
g('init', '-q', '-b', 'main');
writeFileSync(join(repo, 'a.js'), '1\n'); g('add', '.'); g('commit', '-qm', 'first seed');
const deploy = g('rev-parse', 'HEAD');
writeFileSync(join(repo, 'a.js'), '2\n'); g('commit', '-qam', 'later on the same history');
const descendant = g('rev-parse', 'HEAD');
// A reseed rewrites history: a new root commit with no ancestor in common.
g('checkout', '-q', '--orphan', 'reseed'); writeFileSync(join(repo, 'a.js'), '1\n'); g('add', '.'); g('commit', '-qm', 'first seed, again');
const reseeded = g('rev-parse', 'HEAD');

test('a deploy on the remote branch history can become a PR', () => {
  assert.equal(historyBlocker(repo, deploy, { branch: 'main', head: descendant }), null);
});

test('a deploy from an earlier seed shares no history with the remote branch, and says so', () => {
  const why = historyBlocker(repo, deploy, { branch: 'main', head: reseeded });
  assert.match(why ?? '', /shares no history with origin\/main/);
  assert.match(why ?? '', /reseed|rewritten/);
});

test('an unknown or unreachable remote head is reported, not guessed', () => {
  assert.match(historyBlocker(repo, deploy, { branch: 'main', head: 'f'.repeat(40) }) ?? '', /not in the local repository/);
  assert.match(historyBlocker(repo, deploy, null) ?? '', /could not read origin/i);
});

test('the remote lookup never blocks: unknown at first, answered asynchronously, then cached', async () => {
  const clone = mkdtempSync(join(tmpdir(), 'culprit-gh-clone-'));
  execFileSync('git', ['clone', '-q', '-b', 'main', repo, clone]);
  // Two synchronous calls in a row both return "unknown": the lookup cannot have run inline.
  assert.equal(remoteHead(clone), undefined);
  assert.equal(remoteHead(clone), undefined);
  const fresh = await refreshRemoteHead(clone);
  assert.deepEqual(fresh, { branch: 'reseed', head: reseeded }); // the origin's HEAD, left on the reseed branch above
  assert.deepEqual(remoteHead(clone), fresh);
});
