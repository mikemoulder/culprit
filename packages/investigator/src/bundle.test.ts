import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { buildBundle, scrub, tarGz } from './bundle.js';
import { FIXED, ROOT, fix, makeRepo, run } from './testkit.js';
import type { InvestigationEvent, Report } from './types.js';

function extract(files: ReturnType<typeof buildBundle>, dir: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'b.tar.gz'), tarGz(files, 'bundle'));
  execFileSync('tar', ['xzf', 'b.tar.gz'], { cwd: dir }); // the system tar must read it
  return join(dir, 'bundle');
}
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' });
const HOSTILE = 'Boom$(touch PWNED)`touch PWNED2`';

describe('evidence bundle', { concurrency: true }, () => {
  test('a verified case: verify.sh passes in a dirty clone without touching it, and fails when the patch does not apply', async () => {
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
    assert.match(files.find((f) => f.path === 'verify.sh')!.content, /without a sandbox/);
    assert.match(files.find((f) => f.path === 'README.md')!.content, /without a sandbox/);

    const dir = extract(files, join(c.dir, 'out'));
    const clone = join(c.dir, 'clone');
    git(c.dir, 'clone', '-q', c.repo, clone);
    // The engineer's own work in progress: an edit, and their own file at the repro test's path.
    writeFileSync(join(clone, 'src/discounts.js'), '// my uncommitted edit\n');
    mkdirSync(join(clone, 'test'), { recursive: true });
    writeFileSync(join(clone, report.reproTest!.path), '// my own file\n');
    const before = { status: git(clone, 'status', '--porcelain'), head: git(clone, 'rev-parse', 'HEAD'), branch: git(clone, 'branch', '--show-current') };
    const res = spawnSync('bash', [join(dir, 'verify.sh')], { cwd: clone, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /patched tree matches the verified tree/);
    assert.match(res.stdout, /, 0 failed/);
    assert.deepEqual({ status: git(clone, 'status', '--porcelain'), head: git(clone, 'rev-parse', 'HEAD'), branch: git(clone, 'branch', '--show-current') }, before);
    assert.equal(readFileSync(join(clone, 'src/discounts.js'), 'utf8'), '// my uncommitted edit\n');
    assert.equal(readFileSync(join(clone, report.reproTest!.path), 'utf8'), '// my own file\n');
    assert.equal(git(clone, 'worktree', 'list').trim().split('\n').length, 1, 'the temporary worktree is gone');

    writeFileSync(join(dir, 'fix.patch'), 'not a patch\n');
    const bad = spawnSync('bash', [join(dir, 'verify.sh')], { cwd: clone, encoding: 'utf8' });
    assert.equal(bad.status, 1, bad.stdout);
    assert.match(bad.stdout, /FAIL  fix\.patch applies/);
  });

  test('hostile recorded names cannot run commands, in either script', async () => {
    const c = makeRepo({ rename: false });
    const { report, events } = await run(c, { 'write fix': fix({ 'src/discounts.js': FIXED }) });
    assert.equal(report.outcome.status, 'verified_fix', 'precondition: a verified case');
    const evil = structuredClone(report) as Report;
    for (const r of evil.proofRuns ?? []) r.output = r.output.replace(/name: '[^']*'/g, `name: '${HOSTILE}'`);
    const evilEvents = structuredClone(events).map((e: InvestigationEvent) => e.type === 'signatures' ? { ...e, items: e.items.map((x) => ({ ...x, name: HOSTILE })) } : e);
    const proof = buildBundle({ id: c.alert.id, alert: c.alert, report: evil, events: evilEvents });
    assert.ok(proof.find((f) => f.path === 'verify.sh')!.content.includes('touch PWNED'), 'the hostile name is in the script, quoted');
    const refusal = buildBundle({ id: c.alert.id, alert: c.alert, report: { ...evil, outcome: { ...evil.outcome, status: 'inconclusive', confirmedSha: undefined } }, events: evilEvents });
    const work = join(c.dir, 'hostile');
    const clone = join(c.dir, 'clone');
    git(c.dir, 'clone', '-q', c.repo, clone);
    const p = extract(proof, join(work, 'p')), r = extract(refusal, join(work, 'r'));
    spawnSync('bash', [join(p, 'verify.sh')], { cwd: clone, encoding: 'utf8' });
    spawnSync('bash', [join(r, 'verify.sh'), c.alert.logFile], { cwd: work, encoding: 'utf8' });
    for (const d of [clone, work, p, r]) for (const f of ['PWNED', 'PWNED2']) assert.ok(!existsSync(join(d, f)), `${f} in ${d}`);
  });

  test('a repro test or patch that scrubbing would alter is left out and flagged, never shipped altered', async () => {
    const c = makeRepo({ rename: false });
    const { report, events } = await run(c, { 'write fix': fix({ 'src/discounts.js': FIXED }) });
    assert.equal(report.outcome.status, 'verified_fix', 'precondition: a verified case');
    const r1 = structuredClone(report) as Report;
    r1.fix!.diff = r1.fix!.diff.replace('+', '+// cache in /tmp/culprit-cache\n+');
    const withPatch = buildBundle({ id: c.alert.id, alert: c.alert, report: r1, events });
    assert.ok(!withPatch.some((f) => f.path === 'fix.patch'));
    assert.match(JSON.parse(withPatch.find((f) => f.path === 'manifest.json')!.content).fix.omitted, /left out/);
    assert.match(withPatch.find((f) => f.path === 'verify.sh')!.content, /SKIP  fix\.patch was left out/);

    const r2 = structuredClone(report) as Report;
    r2.reproTest!.code = `// fixture at /tmp/culprit-fixture\n${r2.reproTest!.code}`;
    const files = buildBundle({ id: c.alert.id, alert: c.alert, report: r2, events });
    assert.ok(!files.some((f) => f.path.startsWith('repro/')));
    const dir = extract(files, join(c.dir, 'out'));
    const clone = join(c.dir, 'clone');
    git(c.dir, 'clone', '-q', c.repo, clone);
    const res = spawnSync('bash', [join(dir, 'verify.sh')], { cwd: clone, encoding: 'utf8' });
    assert.equal(res.status, 2, res.stdout);
    assert.match(res.stdout, /SKIP  The repro test was left out/);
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
