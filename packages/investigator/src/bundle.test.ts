import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { buildBundle, scrub, tarGz } from './bundle.js';
import { FIXED, ROOT, fix, makeRepo, run } from './testkit.js';

function extract(files: ReturnType<typeof buildBundle>, dir: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'b.tar.gz'), tarGz(files, 'bundle'));
  execFileSync('tar', ['xzf', 'b.tar.gz'], { cwd: dir }); // the system tar must read it
  return join(dir, 'bundle');
}

describe('evidence bundle', { concurrency: true }, () => {
  test('a verified case: verify.sh passes in a fresh clone, without Culprit', async () => {
    const c = makeRepo({ rename: false });
    const { report, events } = await run(c, { 'write fix': fix({ 'src/discounts.js': FIXED }) });
    assert.equal(report.outcome.status, 'verified_fix');
    const files = buildBundle({ id: c.alert.id, alert: c.alert, report, events });
    const names = files.map((f) => f.path);
    for (const p of ['postmortem.md', 'manifest.json', 'verify.sh', 'README.md', 'fix.patch', `repro/${report.reproTest!.path}`]) assert.ok(names.includes(p), p);
    const all = files.map((f) => f.content).join('\n');
    assert.ok(!all.includes(ROOT) && !all.includes(c.repo) && !all.includes(homedir()), 'no local paths');
    const m = JSON.parse(files.find((f) => f.path === 'manifest.json')!.content);
    assert.match(m.revisions.confirmed, /^[0-9a-f]{40}$/);
    assert.match(m.fix.treeHash, /^[0-9a-f]{40}$/);
    assert.ok(m.proofRuns.every((r: any) => r.command.length && r.output.startsWith('runs/')));
    const pm = files.find((f) => f.path === 'postmortem.md')!.content;
    for (const h of ['## Impact', '## Timeline', '## Cause', '## Fix', '## Prevention']) assert.ok(pm.includes(h), h);

    const dir = extract(files, join(c.dir, 'out'));
    const clone = join(c.dir, 'clone');
    execFileSync('git', ['clone', '-q', c.repo, clone]);
    const res = spawnSync('bash', [join(dir, 'verify.sh')], { cwd: clone, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /patched tree matches the verified tree/);
    assert.match(res.stdout, /0 failed/);
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: clone, encoding: 'utf8' }), '', 'the clone is left clean');
  });

  test('a refusal: the bundle has no fix, says why, and verify.sh checks the evidence from the logs', async () => {
    const c = makeRepo({ outage: true });
    const hyps = JSON.stringify({ hypotheses: [{ kind: 'code_change', title: 'checkout change', rationale: 'timing', suspectSha: c.bug.slice(0, 7) }] });
    const { report, events } = await run(c, { 'propose hypotheses': hyps });
    assert.equal(report.outcome.confirmedSha, undefined);
    const files = buildBundle({ id: c.alert.id, alert: c.alert, report, events });
    assert.ok(!files.some((f) => f.path === 'fix.patch'));
    const pm = files.find((f) => f.path === 'postmortem.md')!.content;
    assert.match(pm, /No commit is confirmed as the cause/);
    assert.match(pm, /The evidence favours/);
    const dir = extract(files, join(c.dir, 'out'));
    const res = spawnSync('bash', [join(dir, 'verify.sh'), c.alert.logFile], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /already occurs on the previous release/);
  });
});

test('scrub removes secrets and local paths', () => {
  process.env.FIREWORKS_API_KEY = 'fw_testkey_1234567890abcdef';
  const s = scrub(`key fw_testkey_1234567890abcdef token ghp_${'a'.repeat(30)} at /home/x/proj/.culprit-work/alert_1/bad1/src/a.js:1 in /srv/repo/src/b.js and /var/tmp/x/y.js`, '/srv/repo');
  assert.doesNotMatch(s, /fw_test|ghp_a|\.culprit-work|\/srv\/repo|\/var\/tmp/);
  assert.match(s, /<checkout>\/src\/a\.js/);
  assert.match(s, /<repo>\/src\/b\.js/);
  delete process.env.FIREWORKS_API_KEY;
});
