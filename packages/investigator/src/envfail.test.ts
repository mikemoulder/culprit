import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { Sandbox, errorDetail } from './sandbox.js';
import { describeFsError, probeTempDir } from './inputs.js';
import { FIXED, fix, makeRepo, run } from './testkit.js';

/**
 * A machine that fails (here: no room in the temp folder) is reported as a failure with the
 * underlying error, never as "0 candidate tests" or "candidate fixes failed". These tests patch
 * Sandbox.prototype.checkout, so they live in their own file (node runs each file in its own process).
 */
const QUOTA = Object.assign(new Error('Command failed: git worktree add --detach --force /tmp/w/bad1-abc1234 abc1234\nerror: copy-fd: write returned: Disk quota exceeded\nfatal: cannot copy'), {
  stderr: 'error: copy-fd: write returned: Disk quota exceeded\nfatal: cannot copy',
});
const original = Sandbox.prototype.checkout;
function failCheckouts(label: RegExp) {
  Sandbox.prototype.checkout = function (this: Sandbox, sha: string, l: string) {
    if (label.test(l)) {
      try { throw QUOTA; } catch (err) { throw new Error(`could not create a checkout in /tmp/w: ${errorDetail(err)}`); }
    }
    return original.call(this, sha, l);
  };
}
afterEach(() => { Sandbox.prototype.checkout = original; });

test('errorDetail picks the line that says what failed, not "Command failed"', () => {
  assert.equal(errorDetail(QUOTA), 'error: copy-fd: write returned: Disk quota exceeded');
  assert.equal(errorDetail(Object.assign(new Error('EDQUOT: disk quota exceeded, write'), { code: 'EDQUOT' })), 'EDQUOT: disk quota exceeded, write');
  assert.equal(errorDetail(new Error('Command failed: git x\nfatal: not a git repository')), 'fatal: not a git repository');
});

test('the real checkout error names its cause', () => {
  const sb = new Sandbox(mkdtempSync(join(tmpdir(), 'culprit-envfail-norepo-')), mkdtempSync(join(tmpdir(), 'culprit-envfail-work-')));
  assert.throws(() => sb.checkout('0000000000000000000000000000000000000000', 'bad1'), /^Error: could not create a checkout in .*: fatal: /);
});

test('no repro candidate can run (disk quota): the reproduce step fails with the cause, not "0 candidate tests"', async () => {
  failCheckouts(/^(bad|good)\d/);
  const c = makeRepo({ rename: false });
  const { report, events } = await run(c, {});
  const failed = events.find((e) => e.type === 'step' && e.step === 'reproduce' && e.status === 'failed') as { detail?: string } | undefined;
  assert.ok(failed, 'the reproduce step is marked failed');
  assert.match(failed!.detail!, /^could not run a candidate test: could not create a checkout in \/tmp\/w: error: copy-fd: write returned: Disk quota exceeded$/);
  const reasons = report.outcome.reasons.join(' ');
  assert.match(reasons, /stopped.*Disk quota exceeded/);
  assert.doesNotMatch(reasons, /candidate tests? (was|were) tested/);
  assert.equal(report.outcome.confirmedSha, undefined);
});

test('no fix candidate can run (disk quota): the cause stays proven and the fix step names the cause', async () => {
  failCheckouts(/^fix\d/);
  const c = makeRepo({ rename: false });
  const { report, events } = await run(c, { 'write fix': fix({ 'src/discounts.js': FIXED }) });
  // The fix step reports its own failures and keeps the proven cause (cause_confirmed, not a stopped run).
  const done = events.find((e) => e.type === 'step' && e.step === 'fix' && e.status === 'done') as { detail?: string } | undefined;
  assert.match(done?.detail ?? '', /^Fix generation failed: could not run a candidate fix: could not create a checkout in \/tmp\/w: error: copy-fd: write returned: Disk quota exceeded$/);
  assert.equal(report.outcome.status, 'cause_confirmed');
  assert.equal(report.outcome.confirmedSha, c.bug);
  assert.match(report.outcome.reasons.join(' '), /could not run a candidate fix: .*Disk quota exceeded/);
  assert.notEqual(report.outcome.fixReadiness, 'verified');
  assert.doesNotMatch(report.outcome.reasons.join(' '), /candidate fix(es)? ran/);
});

test('describeFsError: Node\'s UNKNOWN for a disk quota is named EDQUOT from its errno', () => {
  const quota = Object.assign(new Error('UNKNOWN: unknown error, write'), { code: 'UNKNOWN', errno: -122, syscall: 'write' });
  assert.deepEqual(describeFsError(quota), { code: 'EDQUOT', message: 'EDQUOT: disk quota exceeded, write' });
  const full = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', errno: -28, syscall: 'write' });
  assert.deepEqual(describeFsError(full), { code: 'ENOSPC', message: 'ENOSPC: no space left on device, write' });
});

test('probeTempDir: room → ok and nothing left behind; a missing folder → its error code', () => {
  const dir = mkdtempSync(join(tmpdir(), 'culprit-envfail-probe-'));
  assert.deepEqual(probeTempDir(dir, 2 * 1024 * 1024), { ok: true });
  assert.deepEqual(readdirSync(dir), []);
  const missing = probeTempDir(join(dir, 'nope'));
  assert.equal(missing.ok, false);
  assert.equal(!missing.ok && missing.code, 'ENOENT');
});

test('probeTempDir: a write that fails part-way is reported with its code, and the probe is removed', () => {
  // A 1 MB file-size limit makes the 32 MB probe fail after its first megabyte (EFBIG), like a full disk.
  const dir = mkdtempSync(join(tmpdir(), 'culprit-envfail-partial-'));
  const script = `process.on('SIGXFSZ', () => {}); import(${JSON.stringify(new URL('./inputs.ts', import.meta.url).href)}).then((m) => console.log(JSON.stringify(m.probeTempDir(${JSON.stringify(dir)}))));`;
  const r = spawnSync('bash', ['-c', `ulimit -f 1024; exec "${process.execPath}" --import tsx --input-type=module -e "$0"`, script], { encoding: 'utf8', cwd: process.cwd() });
  assert.equal(r.status, 0, r.stderr);
  const result = JSON.parse(r.stdout.trim().split('\n').at(-1)!);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'EFBIG');
  assert.deepEqual(readdirSync(dir), [], 'the probe folder is gone');
  assert.ok(existsSync(dir));
});
