import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkFixPaths, fixAllowlist, safeRelPath, applyEdits, parseEdits } from './patch.js';
import { Sandbox } from './sandbox.js';

test('safeRelPath refuses paths that leave the repo', () => {
  for (const p of ['../x.js', '/etc/passwd', 'src/../../x.js', 'src/..', '.git/config', 'a\\..\\b', '']) assert.equal(safeRelPath(p), null, p);
  assert.equal(safeRelPath('src/./a.js'), 'src/a.js');
});

const allow = fixAllowlist(['src/discounts.js', 'test/discounts.test.js', 'package.json', 'README.md'], ['src/checkout.js', 'src/server.js']);

test('the allowlist holds only production source', () => {
  assert.deepEqual(allow, ['src/discounts.js', 'src/checkout.js', 'src/server.js']);
});

test('a fix may not edit tests, manifests, runner config or other files, or escape', () => {
  const tracked = new Set(['src/discounts.js', 'src/checkout.js', 'src/catalog.js', 'test/x.test.js', 'package.json']);
  const r = checkFixPaths(['src/discounts.js', 'test/x.test.js', 'package.json', 'vitest.config.ts', 'src/catalog.js', '../evil.js', 'lib/new.js', 'src/money.js'], allow, (p) => tracked.has(p));
  assert.deepEqual(r.ok, ['src/discounts.js', 'src/money.js']);
  assert.deepEqual(r.rejected.map((x) => x.path), ['test/x.test.js', 'package.json', 'vitest.config.ts', 'src/catalog.js', '../evil.js', 'lib/new.js']);
});

function tempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'culprit-sbx-'));
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, 'test'), { recursive: true });
  const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo, stdio: 'pipe' });
  g('init', '-q');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test test/' } }));
  g('add', '.'); g('commit', '-qm', 'init');
  return { dir, repo, sha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim() };
}

test('Sandbox.write refuses ../ and symlinks that leave the checkout', () => {
  const { dir, repo, sha } = tempRepo();
  try {
    const sb = new Sandbox(repo, join(dir, 'work'));
    const wt = sb.checkout(sha, 'w');
    assert.throws(() => sb.write(wt, '../escaped.js', 'x'), /outside the checkout/);
    assert.equal(existsSync(join(dir, 'work', 'escaped.js')), false);
    symlinkSync(dir, join(wt, 'link'));
    assert.throws(() => sb.write(wt, 'link/out.js', 'x'), /leaves the checkout/);
    assert.equal(existsSync(join(dir, 'out.js')), false);
    sb.write(wt, 'src/ok.js', 'ok');
    assert.equal(readFileSync(join(wt, 'src/ok.js'), 'utf8'), 'ok');
    sb.cleanup();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('exportPatch includes new files, and the patch applies to a clean checkout', () => {
  const { dir, repo, sha } = tempRepo();
  try {
    const sb = new Sandbox(repo, join(dir, 'work'));
    const a = sb.checkout(sha, 'a');
    sb.write(a, 'src/new.js', 'export const x = 1;\n');
    const patch = sb.exportPatch(a, ['src/new.js']);
    assert.match(patch, /new file mode/);
    const b = sb.checkout(sha, 'b');
    sb.applyPatch(b, patch);
    assert.equal(readFileSync(join(b, 'src/new.js'), 'utf8'), 'export const x = 1;\n');
    assert.equal(sb.treeHash(a, []), sb.treeHash(b, []));
    sb.cleanup();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('test processes get no secrets, and a hung test is killed with its children', async () => {
  const { dir, repo, sha } = tempRepo();
  process.env.GITHUB_TOKEN_CANARY = 'canary-secret';
  try {
    const sb = new Sandbox(repo, join(dir, 'work'));
    const wt = sb.checkout(sha, 'w');
    const env = await sb.runTestFile(wt, 'test/env.test.js', { label: 'env', sha, content: "import test from 'node:test';\ntest('env', () => console.log('ENV=' + JSON.stringify(process.env)));\n" });
    assert.ok(env.passed, env.output);
    assert.doesNotMatch(env.output, /canary-secret|FIREWORKS_API_KEY|ANTHROPIC/);
    const t0 = Date.now();
    const hung = await sb.runTestFile(wt, 'test/hang.test.js', { label: 'hang', sha, timeoutMs: 1500, content: "import test from 'node:test';\nimport { spawn } from 'node:child_process';\ntest('hang', () => { spawn('sleep', ['30']); return new Promise(() => setInterval(() => {}, 1000)); });\n" });
    assert.equal(hung.passed, false);
    assert.equal(hung.timedOut, true);
    assert.ok(Date.now() - t0 < 10_000);
    const bad = await sb.run(wt, ['/nonexistent/binary'], { label: 'x', sha });
    assert.equal(bad.passed, false);
    assert.ok(bad.spawnError || bad.exitCode !== 0);
    sb.cleanup();
  } finally {
    delete process.env.GITHUB_TOKEN_CANARY;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EDIT blocks: search/replace edits parse per file and apply when each search text occurs exactly once', () => {
  const reply = 'Guard the global lookup.\nEDIT: index.js\n<<<<<<< SEARCH\n    if (obj === global) {\n=======\n    if (typeof global !== "undefined" && obj === global) {\n>>>>>>> REPLACE\n<<<<<<< SEARCH\nvar a = 1;\n=======\nvar a = 2;\n>>>>>>> REPLACE\n';
  const edits = parseEdits(reply);
  assert.deepEqual(Object.keys(edits), ['index.js']);
  assert.equal(edits['index.js'].length, 2);
  const src = 'var a = 1;\nfunction f(obj) {\n    if (obj === global) {\n        return 1;\n    }\n}\n';
  const r = applyEdits(src, edits['index.js']);
  assert.ok('content' in r);
  assert.equal(r.content, 'var a = 2;\nfunction f(obj) {\n    if (typeof global !== "undefined" && obj === global) {\n        return 1;\n    }\n}\n');
});

test('EDIT blocks: a search text that is missing or occurs twice is refused with a reason', () => {
  const missing = applyEdits('a\nb\n', [{ search: 'c\n', replace: 'd\n' }]);
  assert.ok('error' in missing && /not found/.test(missing.error));
  const twice = applyEdits('x\nx\n', [{ search: 'x\n', replace: 'y\n' }]);
  assert.ok('error' in twice && /2 times/.test(twice.error));
  assert.deepEqual(parseEdits('no edits here'), {});
});
