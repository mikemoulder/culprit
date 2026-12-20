import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildDemo } from './demo.js';
import { EXIT, checkInputs, exitCodeFor, parseCommandLine, type CaseInput } from './inputs.js';

const HERE = dirname(fileURLToPath(import.meta.url));

// A repository with two deploys and a log that has server errors on the second.
const made: string[] = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'culprit-inputs-'));
  made.push(dir);
  const repo = join(dir, 'svc');
  mkdirSync(join(repo, 'src'), { recursive: true });
  const g = (...a: string[]) => execFileSync('git', a, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' } }).trim();
  g('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'src/a.js'), 'export const a = 1;\n');
  g('add', '-A'); g('commit', '-qm', 'one');
  const one = g('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'src/a.js'), 'export const a = 2;\n');
  g('add', '-A'); g('commit', '-qm', 'two');
  const two = g('rev-parse', 'HEAD');
  const deploys = join(dir, 'deploys.jsonl');
  writeFileSync(deploys, [{ ts: '2026-12-20T10:00:00Z', sha: one.slice(0, 7) }, { ts: '2026-12-20T11:00:00Z', sha: two }].map((x) => JSON.stringify(x)).join('\n') + '\n');
  const logs = join(dir, 'app.jsonl');
  const line = (ts: string, release: string, status: number, error?: object) => JSON.stringify({ ts, release, event: 'request', route: 'POST /checkout', status, ...(error ? { error } : {}) });
  writeFileSync(logs, [
    line('2026-12-20T10:30:00Z', one.slice(0, 7), 201),
    line('2026-12-20T11:05:00+01:00', two.slice(0, 7), 201), // an offset, normalized to UTC
    line('2026-12-20T11:10:00Z', two, 500, { name: 'TypeError', message: 'x is null', stack: 'TypeError: x\n    at f (/srv/app/src/a.js:1:1)' }),
  ].join('\n') + '\n');
  const input: CaseInput = { repo, logs, deploys, title: 'Checkout failing', test: ['git', '--version'], at: '2026-12-20T12:00:00Z' };
  return { dir, repo, one, two, logs, deploys, input };
}

const opts = { allowUnsandboxed: true, requireKey: false };
const messages = (c: ReturnType<typeof checkInputs>) => c.problems.map((p) => `${p.file ? `${p.file.split('/').pop()}${p.line ? `:${p.line}` : ''} ` : ''}${p.message}`);

test('command line: the full form, with the test command kept as an argument list', () => {
  const cl = parseCommandLine(['investigate', '--logs', 'app.jsonl', '--deploys=deploys.jsonl', '--title', 'Checkout failing', '--route', 'POST /checkout', '--json', '--', 'npm', 'test', '--', 'a;b', '$(x)']);
  assert.equal(cl.command, 'investigate');
  assert.deepEqual(cl.errors, []);
  assert.equal(cl.input.deploys, 'deploys.jsonl');
  assert.equal(cl.input.route, 'POST /checkout');
  assert.equal(cl.json, true);
  assert.deepEqual(cl.input.test, ['npm', 'test', '--', 'a;b', '$(x)']);
});

test('command line: missing and unknown arguments are reported, not guessed', () => {
  const cl = parseCommandLine(['investigate', '--logs', '--deploys', 'd.jsonl', '--bogus', 'stray']);
  assert.ok(cl.errors.includes('--logs needs a value'), cl.errors.join('|'));
  assert.ok(cl.errors.includes('unknown option --bogus'));
  assert.ok(cl.errors.some((e) => e.startsWith('unexpected argument "stray"')));
  assert.ok(cl.errors.includes('--title is required'));
  assert.ok(cl.errors.some((e) => e.startsWith('the test command is required')));
  assert.equal(cl.input.deploys, 'd.jsonl');
});

test('command line: help, version and unknown commands', () => {
  assert.equal(parseCommandLine([]).command, 'help');
  assert.equal(parseCommandLine(['--help']).command, 'help');
  assert.equal(parseCommandLine(['investigate', '-h']).command, 'help');
  assert.equal(parseCommandLine(['--version']).command, 'version');
  assert.deepEqual(parseCommandLine(['bisect']).errors, ['unknown command "bisect"; use "culprit investigate", "culprit demo" or "culprit --help"']);
});

test('exit codes: 0 proven, 3 not proven, 1 stopped early', () => {
  assert.equal(exitCodeFor('verified_fix', false), 0);
  assert.equal(exitCodeFor('cause_confirmed', false), 0);
  assert.equal(exitCodeFor('correlated', false), 3);
  assert.equal(exitCodeFor('inconclusive', false), 3);
  assert.equal(exitCodeFor('inconclusive', true), 1);
  assert.deepEqual(EXIT, { proven: 0, failure: 1, badInput: 2, notProven: 3 });
});

test('good input passes and comes back normalized', () => {
  const f = fixture();
  const c = checkInputs(f.input, opts);
  assert.deepEqual(messages(c), []);
  assert.equal(c.releaseDeploy?.sha, f.two);
  assert.equal(c.previousDeploy?.sha, f.one);
  assert.equal(c.candidates, 1);
  assert.equal(c.route, 'POST /checkout');
  assert.equal(c.serverErrors, 1);
  assert.equal(c.logs[1].ts, '2026-12-20T10:05:00.000Z');
  assert.equal(c.logs[2].release, f.two.slice(0, 7), 'a full SHA in the logs is matched to the deploy');
});

test('bad input names the file, the line and the fix', () => {
  const f = fixture();
  writeFileSync(f.deploys, `{"ts":"2026-12-20T10:00:00Z","sha":"${f.one}"}\n{"ts":"yesterday","sha":"${f.two}"}\n{"ts":"2026-12-20T11:00:00Z","sha":"deadbeefdeadbeef"}\n`);
  writeFileSync(f.logs, `[{"ts":"2026-12-20T10:00:00Z"}]\n{"ts":"2026-12-20T10:00:00Z","release":"${f.one.slice(0, 7)}","status":"500"}\n{"release":"x"}\n`);
  const c = checkInputs({ ...f.input, test: [] }, opts);
  const m = messages(c);
  assert.ok(m.includes('deploys.jsonl:2 "ts" "yesterday" is not a time'), m.join('\n'));
  assert.ok(m.some((x) => x.startsWith('deploys.jsonl:3 "sha" deadbeefdeadbeef is not a commit')), m.join('\n'));
  assert.ok(m.includes('app.jsonl:1 not a JSON object'));
  assert.ok(m.includes('app.jsonl:2 "status" "500" is not a number'));
  assert.ok(m.includes('app.jsonl:3 missing "ts"'));
  assert.ok(m.includes('no test command'));
  assert.ok(c.problems.every((p) => p.fix.length > 10));
  assert.equal(c.ok, false);
});

test('missing files, unknown release, unknown route and a bad time', () => {
  const f = fixture();
  const m1 = messages(checkInputs({ ...f.input, logs: join(f.dir, 'nope.jsonl') }, opts));
  assert.ok(m1.includes('nope.jsonl logs file not found'), m1.join('\n'));
  const m2 = messages(checkInputs({ ...f.input, release: 'abc1234' }, opts));
  assert.ok(m2.some((x) => x.includes('--release abc1234 is not a commit')), m2.join('\n'));
  const c3 = checkInputs({ ...f.input, route: 'GET /nope' }, opts);
  assert.ok(messages(c3).includes('app.jsonl no log line has route "GET /nope"'));
  assert.match(c3.problems[0].fix, /"POST \/checkout"/);
  const m4 = messages(checkInputs({ ...f.input, at: 'soon' }, opts));
  assert.ok(m4.includes('--at "soon" is not a time'));
  assert.ok(messages(checkInputs({ ...f.input, at: '20 Dec' }, opts)).includes('--at "20 Dec" is not a time'), 'Date.parse would read this as 2001');
  assert.ok(messages(checkInputs({ ...f.input, at: '2026-12-20T12:00:00' }, opts)).includes('--at "2026-12-20T12:00:00" is not a time'), 'no time zone');
  const m5 = messages(checkInputs({ ...f.input, repo: f.dir }, opts));
  assert.ok(m5.some((x) => x.includes('not a git repository')), m5.join('\n'));
  const m6 = messages(checkInputs({ ...f.input, test: ['no-such-command-xyz'] }, opts));
  assert.ok(m6.includes('test command "no-such-command-xyz" was not found on PATH'));
});

test('without a sandbox Culprit refuses unless allowed', () => {
  const f = fixture();
  const prev = process.env.CULPRIT_SANDBOX;
  process.env.CULPRIT_SANDBOX = 'env';
  try {
    const refused = checkInputs(f.input, { requireKey: false });
    assert.equal(refused.ok, false);
    assert.equal(refused.sandbox, 'unavailable');
    assert.match(refused.problems[0].message, /^no sandbox: CULPRIT_SANDBOX=env/);
    assert.match(refused.problems[0].fix, /--allow-unsandboxed/);
    const allowed = checkInputs(f.input, { requireKey: false, allowUnsandboxed: true });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.sandbox, 'unsandboxed');
  } finally {
    if (prev === undefined) delete process.env.CULPRIT_SANDBOX; else process.env.CULPRIT_SANDBOX = prev;
  }
});

// The command itself, end to end, for the paths that never reach a model.
const cli = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, ['--import', 'tsx', join(HERE, 'bin.ts'), ...args], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 30_000 });

test('the command: help exits 0 and says what is sent to Fireworks', () => {
  const r = cli(['--help']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /What is sent where/);
  assert.match(r.stdout, /log excerpts/);
});

test('the command: bad input exits 2 before anything runs', () => {
  const f = fixture();
  const r = cli(['investigate', '--logs', join(f.dir, 'missing.jsonl'), '--deploys', f.deploys, '--title', 't', '--repo', f.repo, '--', 'git', '--version']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /missing\.jsonl: logs file not found\n {2}fix: /);
  assert.equal(cli(['investigate', '--logs', 'x']).status, 2);
});

test('the command: sandbox refusal exits 2; --check passes once allowed', () => {
  const f = fixture();
  const args = ['investigate', '--logs', f.logs, '--deploys', f.deploys, '--title', 't', '--repo', f.repo, '--at', '2026-12-20T12:00:00Z', '--check', '--', 'git', '--version'];
  const refused = cli(args, { CULPRIT_SANDBOX: 'env' });
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /no sandbox/);
  const ok = cli([...args.slice(0, -3), '--allow-unsandboxed', '--', 'git', '--version'], { CULPRIT_SANDBOX: 'env' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^Inputs OK/);
});

test('a temp folder without room is a problem that names the folder, the error code and TMPDIR', () => {
  const f = fixture();
  const ok = checkInputs(f.input, opts);
  assert.equal(ok.temp?.ok, true);
  const gone = join(f.dir, 'no-such-temp');
  const c = checkInputs(f.input, { ...opts, tempDir: gone });
  assert.equal(c.ok, false);
  assert.deepEqual(c.temp, { dir: gone, ok: false, code: 'ENOENT' });
  const p = c.problems.find((x) => x.message.startsWith('the temp folder'))!;
  assert.match(p.message, new RegExp(`^the temp folder ${gone.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} has no room for Culprit's checkouts \\(ENOENT: `));
  assert.doesNotMatch(p.message, /ENOENT: ENOENT/, 'the code is not repeated');
  assert.match(p.fix!, /TMPDIR/);
  assert.equal(checkInputs(f.input, { ...opts, tempDir: false }).temp, undefined, 'not probed when the caller manages the work folder');
});

test('the command: --check prints the temp folder; with TMPDIR on a missing folder it exits 2 and names it', () => {
  const f = fixture();
  const args = ['investigate', '--logs', f.logs, '--deploys', f.deploys, '--title', 't', '--repo', f.repo, '--at', '2026-12-20T12:00:00Z', '--allow-unsandboxed', '--check', '--', 'git', '--version'];
  const ok = cli(args, { CULPRIT_SANDBOX: 'env' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /\n {2}temp folder {2}\S+ \(room for 32 MB\)\n/);
  const bad = cli(args, { CULPRIT_SANDBOX: 'env', TMPDIR: join(f.dir, 'missing-tmp') });
  assert.equal(bad.status, 2, bad.stdout + bad.stderr);
  assert.match(bad.stderr, /the temp folder .*missing-tmp has no room for Culprit's checkouts \(ENOENT/);
  assert.match(bad.stderr, /fix: .*TMPDIR/);
});

test('the demo builds a repository and evidence that pass the input checks', () => {
  const d = buildDemo(new Date('2026-12-20T12:00:00Z'));
  made.push(d.dir);
  const c = checkInputs(d.input, opts);
  assert.deepEqual(messages(c), []);
  assert.equal(c.candidates, 2);
  assert.equal(c.route, 'POST /checkout');
  assert.equal(c.serverErrors, 24);
  assert.match(c.logs.find((l) => l.error)!.error!.stack!, /^TypeError: Cannot read properties of null \(reading 'trim'\)\n {4}at applyCoupon \(file:\/\/\/srv\/shop\/src\/coupons\.js:5:\d+\)\n {4}at cartTotal \(file:\/\/\/srv\/shop\/src\/cart\.js:9:\d+\)$/);
  const r = spawnSync('npm', ['test', '--silent'], { cwd: d.input.repo, encoding: 'utf8' });
  assert.equal(r.status, 0, 'the existing suite passes on the bad deploy: the bug is the gap');
});
