// Project shapes: the check step must never clear the guilty commit because it could not map the
// failing path, and must still clear an innocent commit when the evidence is real.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { importReach, mapStack, pathGap, specifiers, workspaceNames } from './codepath.js';
import { checkHypothesis, gather, investigate } from './investigate.js';
import { ROOT, fakeLlm } from './testkit.js';
import type { Alert, Hypothesis } from './types.js';

let n = 0;
interface Shape {
  name: string;
  files: Record<string, string>;
  /** The commit that breaks the code on the failing path. */
  guilty: Record<string, string>;
  /** A code change that is not on the failing path. */
  innocent: Record<string, string>;
  /** A change to a file the failing path imports (should be supported, never cleared). */
  imported?: Record<string, string>;
  /** The import chain the evidence for `imported` must name, stack file first. */
  chain?: string;
  /** The stack as production logs it; undefined for an error logged without one. */
  stack?: string;
  /** Is the evidence about the path complete, so the innocent commit can be cleared? */
  clearable: boolean;
  /** Words the unknown-path evidence must contain when not clearable. */
  gap?: RegExp;
}

function build(s: Shape) {
  const dir = join(ROOT, `shape${++n}`);
  const repo = join(dir, 'svc');
  mkdirSync(repo, { recursive: true });
  const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=Avery', '-c', 'user.email=a@example.com', ...a], { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
  const write = (files: Record<string, string>) => { for (const [p, c] of Object.entries(files)) { mkdirSync(join(repo, p, '..'), { recursive: true }); writeFileSync(join(repo, p), c); } };
  g('init', '-q', '-b', 'main');
  write(s.files); g('add', '-A'); g('commit', '-qm', 'base');
  const healthy = g('rev-parse', 'HEAD');
  write(s.guilty); g('add', '-A'); g('commit', '-qm', 'guilty change');
  const guilty = g('rev-parse', 'HEAD');
  let imported: string | undefined;
  if (s.imported) { write(s.imported); g('add', '-A'); g('commit', '-qm', 'change to an imported file'); imported = g('rev-parse', 'HEAD'); }
  write(s.innocent); g('add', '-A'); g('commit', '-qm', 'innocent change');
  const innocent = g('rev-parse', 'HEAD');
  const s7 = (x: string) => x.slice(0, 7);
  const t = (sec: number) => new Date(Date.UTC(2026, 11, 20, 12, 0, sec)).toISOString();
  writeFileSync(join(dir, 'deploys.jsonl'), [{ ts: t(0), sha: healthy, shortSha: s7(healthy), env: 'production' }, { ts: t(30), sha: innocent, shortSha: s7(innocent), env: 'production' }].map((x) => JSON.stringify(x)).join('\n') + '\n');
  const route = 'GET /quote';
  const logs: object[] = [];
  for (let i = 0; i < 10; i++) logs.push({ ts: t(1 + i), level: 'info', event: 'request', release: s7(healthy), route, status: 200 });
  for (let i = 0; i < 10; i++) logs.push({ ts: t(31 + i), level: i % 2 ? 'error' : 'info', event: 'request', release: s7(innocent), route, status: i % 2 ? 500 : 200,
    ...(i % 2 ? { error: { name: 'TypeError', message: "Cannot read properties of undefined (reading '12')", ...(s.stack ? { stack: s.stack } : {}) } } : {}) });
  writeFileSync(join(dir, 'logs.jsonl'), logs.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const alert: Alert = { id: `shape${n}`, ts: t(50), service: 'svc', env: 'production', severity: 'high', title: 'Quotes failing', signal: { route, errorRate: 0.5, window: '1m', threshold: 0.05 }, release: s7(innocent), repo, logFile: join(dir, 'logs.jsonl'), deploysFile: join(dir, 'deploys.jsonl') };
  return { dir, repo, alert, healthy, guilty, imported, innocent };
}

const hyp = (sha: string): Hypothesis => ({ id: sha, kind: 'code_change', title: '', proposals: [], rationale: '', suspectSha: sha, status: 'open', evidence: [] });

const CJS_QUOTE = "'use strict';\nconst { ROOMS } = require('./rooms.js');\nfunction quote({ room, from }) {\n  const r = ROOMS[room];\n  const month = new Date(from).getUTCMonth() + 1;\n  const factor = (r.seasonal && r.seasonal[month]) || 1;\n  return Math.round(r.rate * factor);\n}\nmodule.exports = { quote };\n";
const CJS_BAD = CJS_QUOTE.replace('(r.seasonal && r.seasonal[month]) || 1', 'r.seasonal[month] ?? 1');

const SHAPES: Shape[] = [
  {
    name: 'CommonJS service with its code in lib/, deployed to /srv/app',
    files: { 'package.json': '{"name":"booking","scripts":{"test":"node --test spec/"}}\n', 'lib/quote.js': CJS_QUOTE, 'lib/rooms.js': "module.exports = { ROOMS: { std: { rate: 8000 } } };\n", 'lib/report.js': "module.exports = { report: () => 'ok' };\n", 'lib/server.js': "const { quote } = require('./quote');\nmodule.exports = (req) => quote(req);\n" },
    guilty: { 'lib/quote.js': CJS_BAD },
    imported: { 'lib/rooms.js': "module.exports = { ROOMS: { std: { rate: 8000, name: 'Standard' } } };\n" },
    chain: 'lib/quote.js → lib/rooms.js',
    innocent: { 'lib/report.js': "module.exports = { report: () => 'fine' };\n" },
    stack: "TypeError: Cannot read properties of undefined (reading '12')\n    at quote (/srv/app/lib/quote.js:6:29)\n    at module.exports (/srv/app/lib/server.js:2:27)\n    at Layer.handle (/srv/app/node_modules/express/lib/router/layer.js:95:5)",
    clearable: true,
  },
  {
    name: 'code at the repository root (index.js), deployed to /app',
    files: { 'package.json': '{"name":"root-svc"}\n', 'index.js': "const { price } = require('./pricing');\nexports.handle = (q) => price(q);\n", 'pricing.js': "exports.price = (q) => q.items.length * 100;\n", 'util/format.js': "exports.fmt = (n) => String(n);\n" },
    guilty: { 'pricing.js': "exports.price = (q) => q.items.size * 100;\n" },
    innocent: { 'util/format.js': "exports.fmt = (n) => `${n}`;\n" },
    stack: "TypeError: Cannot read properties of undefined (reading '12')\n    at exports.price (/app/pricing.js:1:30)\n    at exports.handle (/app/index.js:2:30)",
    clearable: true,
  },
  {
    name: 'ES modules in src/, deployed to /srv/shop with file:// frames',
    files: { 'package.json': '{"name":"shop","type":"module"}\n', 'src/checkout.js': "import { normalize } from './discounts.js';\nexport * from './totals.js';\nexport const quote = (c) => normalize(c);\n", 'src/discounts.js': "export const normalize = (c) => (c ?? '').trim();\n", 'src/totals.js': "import './polyfill.js';\nexport const total = 1;\n", 'src/polyfill.js': "globalThis.x = 1;\n", 'src/admin.js': "export const admin = 1;\n" },
    guilty: { 'src/discounts.js': "export const normalize = (c) => c.trim();\n" },
    imported: { 'src/polyfill.js': "globalThis.x = 2;\n" },
    chain: 'src/checkout.js → src/totals.js → src/polyfill.js',
    innocent: { 'src/admin.js': "export const admin = 2;\n" },
    stack: "TypeError: Cannot read properties of undefined (reading '12')\n    at normalize (file:///srv/shop/src/discounts.js:1:33)\n    at quote (file:///srv/shop/src/checkout.js:3:31)",
    clearable: true,
  },
  {
    name: 'monorepo: packages/api/src deployed under /srv/app',
    files: { 'package.json': '{"name":"mono","private":true,"workspaces":["packages/*"]}\n', 'packages/api/package.json': '{"name":"@acme/api","type":"module"}\n', 'packages/api/src/handler.js': "import { price } from './price.js';\nexport const handle = (q) => price(q);\n", 'packages/api/src/price.js': "export const price = (q) => q.n * 2;\n", 'packages/web/package.json': '{"name":"@acme/web"}\n', 'packages/web/src/page.js': "export const page = 1;\n" },
    guilty: { 'packages/api/src/price.js': "export const price = (q) => q.n * q.rates[12];\n" },
    innocent: { 'packages/web/src/page.js': "export const page = 2;\n" },
    stack: "TypeError: Cannot read properties of undefined (reading '12')\n    at price (file:///srv/app/src/price.js:1:36)\n    at handle (file:///srv/app/src/handler.js:2:30)",
    clearable: true,
  },
  {
    name: 'two files with the same name, deployed flat',
    files: { 'package.json': '{"name":"same"}\n', 'lib/util.js': "exports.u = (x) => x.a;\n", 'admin/util.js': "exports.u = (x) => x.b;\n", 'lib/other.js': "exports.o = 1;\n" },
    guilty: { 'lib/util.js': "exports.u = (x) => x.a.b;\n" },
    innocent: { 'lib/other.js': "exports.o = 2;\n" },
    stack: "TypeError: Cannot read properties of undefined (reading '12')\n    at exports.u (/srv/app/util.js:1:25)",
    clearable: false, gap: /matches (lib\/util\.js and admin\/util\.js|admin\/util\.js and lib\/util\.js)/,
  },
  {
    name: 'TypeScript running from dist/ without source maps',
    files: { 'package.json': '{"name":"ts-svc","type":"module"}\n', 'src/handler.ts': "export const handle = (q: { n: number }) => q.n;\n", 'src/other.ts': "export const other = 1;\n" },
    guilty: { 'src/handler.ts': "export const handle = (q: any) => q.items.n;\n" },
    innocent: { 'src/other.ts': "export const other = 2;\n" },
    stack: "TypeError: Cannot read properties of undefined (reading '12')\n    at handle (file:///srv/app/dist/handler.js:1:38)\n    at file:///srv/app/dist/server.js:9:3",
    clearable: false, gap: /built output .*dist\/handler\.js.* source maps/,
  },
  {
    name: 'an error logged with no stack',
    files: { 'package.json': '{"name":"nostack"}\n', 'lib/a.js': "exports.a = 1;\n", 'lib/b.js': "exports.b = 1;\n" },
    guilty: { 'lib/a.js': "exports.a = undefined.x;\n" },
    innocent: { 'lib/b.js': "exports.b = 2;\n" },
    stack: undefined,
    clearable: false, gap: /names no file \(no stack/,
  },
];

for (const s of SHAPES) {
  test(`shape: ${s.name}`, () => {
    const c = build(s);
    const ctx = gather(c.alert);
    const sig = ctx.signatures[0];
    const guilty = hyp(c.guilty), innocent = hyp(c.innocent);
    checkHypothesis(guilty, ctx, sig);
    checkHypothesis(innocent, ctx, sig);
    const show = (h: Hypothesis) => `${h.status}: ${h.evidence.map((e) => `${e.unknown ? '?' : e.supports ? '+' : '-'} ${e.summary}`).join(' | ')}`;
    assert.notEqual(guilty.status, 'eliminated', `the guilty commit was cleared: ${show(guilty)}`);
    const onStack = guilty.evidence.find((e) => /in the failing stack trace/.test(e.summary));
    if (onStack) assert.match(onStack.summary, /^Changed [^,]+, which is in the failing stack trace$/);
    if (c.imported) {
      const imported = hyp(c.imported);
      checkHypothesis(imported, ctx, sig);
      assert.equal(imported.status, 'supported', `a change to an imported file: ${show(imported)}`);
      // The evidence names the import chain that was found, never the stack files in its place.
      const via = imported.evidence.find((e) => /failing code path imports/.test(e.summary));
      assert.equal(via?.summary, `Changed ${Object.keys(s.imported!)[0]}, which the failing code path imports (${s.chain})`, show(imported));
    }
    if (s.clearable) {
      assert.equal(sig.path?.complete, true, JSON.stringify(sig.path));
      assert.equal(innocent.status, 'eliminated', `an innocent commit on a fully known path should be cleared: ${show(innocent)}`);
      assert.match(show(innocent), /None of .* is on the failing code path or imported by it/);
    } else {
      assert.notEqual(innocent.status, 'eliminated', `nothing may be cleared on an unknown path: ${show(innocent)}`);
      const unknown = innocent.evidence.find((e) => e.unknown && /failing code path is unknown/.test(e.summary));
      assert.ok(unknown, show(innocent));
      assert.match(unknown!.summary, s.gap!);
    }
  });
}

test('mapStack: longest suffix wins; a tie is ambiguous; .cjs/.mts/.tsx are code; node_modules is skipped', () => {
  const tracked = ['lib/util.js', 'packages/x/util.js', 'src/a.cjs', 'src/b.mts', 'src/c.tsx', 'README.md'];
  const one = mapStack('E\n    at f (/srv/app/lib/util.js:1:1)\n    at g (/srv/app/src/a.cjs:2:2)\n    at h (/srv/app/src/b.mts:3:3)\n    at i (/srv/app/src/c.tsx:4:4)\n    at j (/srv/app/node_modules/x/y.js:1:1)', tracked);
  assert.deepEqual(one.files, ['lib/util.js', 'src/a.cjs', 'src/b.mts', 'src/c.tsx']);
  assert.equal(one.complete, true);
  const tie = mapStack('E\n    at f (/opt/util.js:1:1)', tracked);
  assert.deepEqual(tie.ambiguous, [{ path: '/opt/util.js', candidates: ['lib/util.js', 'packages/x/util.js'] }]);
  assert.equal(tie.complete, false);
  assert.match(pathGap(tie)!, /matches lib\/util\.js and packages\/x\/util\.js/);
  const outside = mapStack('E\n    at f (/srv/app/server.js:1:1)', tracked);
  assert.equal(pathGap(outside), 'the stack trace names no file in this repository (/srv/app/server.js)');
});

test('imports: require, dynamic import, side-effect import and re-exports; transitive within a bound', () => {
  assert.deepEqual(specifiers("const a = require('./a');\nimport('./b.js');\nimport './c.js';\nexport { d } from './d.js';\nexport * from './e.js';\nimport f, { g } from './f.js';\n// require('./commented')\n").specs.sort(), ['./a', './b.js', './c.js', './d.js', './e.js', './f.js']);
  assert.equal(specifiers("const m = require(name);").dynamic, true);
  const files: Record<string, string> = { 'a.js': "require('./b')", 'b.js': "import './c.js'", 'c.js': "export * from './d.ts'", 'd.ts': "import x from './e.js'", 'e.ts': '', 'z.js': '' };
  const read = (p: string) => files[p] ?? null;
  const r = importReach(read, Object.keys(files), ['a.js'], []);
  assert.deepEqual([...r.reach.entries()], [['a.js', 0], ['b.js', 1], ['c.js', 2], ['d.ts', 3], ['e.ts', 4]]);
  assert.deepEqual(r.unresolved, []);
  assert.equal(r.reach.has('z.js'), false);
  const shallow = importReach(read, Object.keys(files), ['a.js'], [], 2);
  assert.deepEqual(shallow.unresolved, ['imports go deeper than 2 levels']);
});

test('imports: a workspace package, a path alias, a computed require or a missing file leave the graph unresolved', () => {
  const files: Record<string, string> = { 'packages/api/package.json': '{"name":"@acme/api"}', 'packages/core/package.json': '{"name":"@acme/core"}', 'packages/api/h.js': "import { x } from '@acme/core';\nimport y from 'express';\nimport z from '@/lib/z';\nrequire(dyn);\nimport './gone.js';" };
  const read = (p: string) => files[p] ?? null;
  const r = importReach(read, Object.keys(files), ['packages/api/h.js'], workspaceNames(read, Object.keys(files)));
  assert.deepEqual(r.unresolved, [
    'packages/api/h.js loads a module by a computed name',
    'packages/api/h.js imports @acme/core, a package of this repository',
    'packages/api/h.js imports @/lib/z through a path alias',
    'packages/api/h.js imports ./gone.js, which is not a tracked file',
  ]);
});

// End to end with a scripted model: the shapes that must reach a proven cause.
const SUMMARY = 'Summary from the model.';
for (const shape of [SHAPES[0], SHAPES[3]]) {
  test(`end to end: ${shape.name} confirms the guilty commit, and the repro prompt names the real module type and layout`, async () => {
    const cjs = shape === SHAPES[0];
    const testFile: Record<string, string> = cjs
      ? { 'spec/quote.test.js': "const test = require('node:test'); const assert = require('node:assert');\nconst { quote } = require('../lib/quote.js');\ntest('std room', () => assert.equal(quote({ room: 'std', from: '2026-06-01' }), 8000));\n" }
      : { 'packages/api/test/price.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { price } from '../src/price.js';\ntest('price', () => assert.equal(price({ n: 2 }), 4));\n" };
    const c = build({ ...shape, files: { ...shape.files, ...testFile, 'package.json': cjs ? '{"name":"booking","scripts":{"test":"node --test spec/"}}\n' : shape.files['package.json'] } });
    const repro = cjs
      ? "Checks a standard room in December.\n```js\nconst test = require('node:test');\nconst assert = require('node:assert/strict');\nconst { quote } = require('../lib/quote.js');\n\ntest('a room without seasonal prices quotes in December', () => assert.equal(quote({ room: 'std', from: '2026-12-01' }), 8000));\n```\n"
      : "Checks a quote with items.\n```js\nimport test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { price } from '../src/price.js';\n\ntest('price works for a plain quantity', () => assert.equal(price({ n: 3 }), 6));\n```\n";
    const fixFile = cjs ? { 'lib/quote.js': CJS_QUOTE } : { 'packages/api/src/price.js': shape.files['packages/api/src/price.js'] };
    const llm = fakeLlm({
      'propose hypotheses': JSON.stringify({ hypotheses: [{ kind: 'code_change', title: 'the guilty change', rationale: 'stack', suspectSha: c.guilty.slice(0, 7) }, { kind: 'code_change', title: 'the innocent change', rationale: 'deploy', suspectSha: c.innocent.slice(0, 7) }] }),
      'write repro test': repro,
      'write fix': `Restore the guard.\n${Object.entries(fixFile).map(([p, s]) => `FILE: ${p}\n\`\`\`js\n${s}\`\`\``).join('\n')}\n`,
      'write root cause summary': SUMMARY,
    });
    const runs: string[] = [];
    const report = await investigate({ ...c.alert, testCommand: cjs ? ['node', '--test', 'spec/*.test.js'] : ['node', '--test', 'packages/api/test/*.test.js'] }, (e) => { if (e.type === 'test_run' && !e.run.passed) runs.push(`${e.run.label}: ${e.run.output.slice(0, 600)}`); }, { llm, workDir: join(c.dir, 'work'), hedgeMs: 0 });
    assert.equal(report.outcome.confirmedSha, c.guilty, `${report.outcome.status}: ${report.outcome.reasons.join(' | ')}\n${runs.join('\n')}`);
    assert.equal(report.outcome.status, 'verified_fix', `${report.outcome.reasons.join(' | ')}\n${runs.slice(-3).join('\n')}`);
    const prompt = llm.prompts['write repro test'][0];
    if (cjs) {
      assert.match(prompt, /This package is CommonJS \(no "type": "module" in package\.json\): use require\(\), not import\./);
      assert.match(prompt, /Write ONE test file at spec\/culprit-repro\.test\.js/);
      assert.match(prompt, /require\('\.\.\/lib\/quote\.js'\)/);
      assert.match(prompt, /--- spec\/quote\.test\.js ---/);
    } else {
      assert.match(prompt, /This package is ES modules \("type": "module" in packages\/api\/package\.json\)/);
      assert.match(prompt, /Write ONE test file at packages\/api\/test\/culprit-repro\.test\.js/);
      assert.match(prompt, /from '\.\.\/src\/price\.js'/);
    }
    assert.ok(!/'\.\.\/src\/\.\.\.'/.test(prompt), 'no hard-coded ../src/ example');
  });
}

test('a suite that passes nothing on the failing deploy is reported as the problem, not the fixes', async () => {
  const shape = SHAPES[0];
  const c = build({ ...shape, files: { ...shape.files, 'spec/quote.test.js': "const test = require('node:test'); const assert = require('node:assert');\nconst { quote } = require('../lib/quote.js');\ntest('std room', () => assert.equal(quote({ room: 'std', from: '2026-06-01' }), 8000));\n" } });
  const llm = fakeLlm({
    'propose hypotheses': JSON.stringify({ hypotheses: [{ kind: 'code_change', title: 'guilty', rationale: 'stack', suspectSha: c.guilty.slice(0, 7) }] }),
    'write repro test': "x\n```js\nconst test = require('node:test');\nconst assert = require('node:assert/strict');\nconst { quote } = require('../lib/quote.js');\ntest('december quote', () => assert.equal(quote({ room: 'std', from: '2026-12-01' }), 8000));\n```\n",
    'write fix': `Restore.\nFILE: lib/quote.js\n\`\`\`js\n${CJS_QUOTE}\`\`\`\n`,
    'write root cause summary': SUMMARY,
  });
  // node --test with a folder is not supported by Node 22: the suite fails on every commit.
  const report = await investigate({ ...c.alert, testCommand: ['node', '--test', 'spec/'] }, () => {}, { llm, workDir: join(c.dir, 'work'), hedgeMs: 0 });
  assert.equal(report.outcome.status, 'cause_confirmed');
  assert.equal(report.outcome.confirmedSha, c.guilty);
  assert.match(report.outcome.reasons.join(' '), /The full suite \(node --test spec\/\) passes no test on \w{7} even without a fix \(Error: Cannot find module 'spec'\), so no fix can be verified with it/);
  assert.ok(llm.prompts['write fix'].length <= 2, 'stops after the first attempt (two hedge lanes) once the suite is known to be unusable');
});
