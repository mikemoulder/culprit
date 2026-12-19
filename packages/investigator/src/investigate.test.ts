import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test as plainTest } from 'node:test';
import { buildPrTree } from './github.js';
import { investigate, type InvestigateOptions, type LlmClient } from './investigate.js';
import { extractJson, type ChatOptions } from './llm.js';
import type { Alert, InvestigationEvent, LlmCall } from './types.js';

/**
 * End to end on a real git repo with real test runs; only the model is fake.
 * The repo is the red-herring incident in miniature: a discounts change crashes on null codes,
 * and a harmless catalog change ships after it in the same deploy.
 */

const ROOT = mkdtempSync(join(tmpdir(), 'culprit-it-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const FILES = {
  'package.json': JSON.stringify({ name: 'mini-shop', type: 'module', scripts: { test: 'node --test test/*.test.js' } }, null, 2) + '\n',
  'src/catalog.js': 'export const items = { mug: 1200 };\n',
  'src/discounts.js': "export function normalize(code) {\n  return code == null ? null : String(code).trim().toUpperCase();\n}\n",
  'src/checkout.js': "import { normalize } from './discounts.js';\nimport { items } from './catalog.js';\n\nexport function quote(sku, code) {\n  const c = normalize(code);\n  const price = items[sku];\n  return c === 'TEN' ? Math.round(price * 0.9) : price;\n}\n",
  'test/checkout.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { quote } from '../src/checkout.js';\n\ntest('ten percent off with TEN', () => assert.equal(quote('mug', ' ten '), 1080));\ntest('full price without a valid code', () => assert.equal(quote('mug', 'nope'), 1200));\n",
};
const BUG = "export function normalize(code) {\n  return code.trim().toUpperCase();\n}\n";
const FIXED = "export function normalize(code) {\n  if (code == null) return null;\n  return code.trim().toUpperCase();\n}\n";
const REPRO = "Checks that a quote without a code works.\n```js\nimport test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { quote } from '../src/checkout.js';\n\ntest('quote without a discount code does not crash', () => assert.equal(quote('mug', null), 1200));\n```\n";

let n = 0;
function makeRepo(o: { rename?: boolean; errors?: boolean } = {}) {
  const rename = o.rename ?? true, errors = o.errors ?? true;
  const dir = join(ROOT, `case${++n}`);
  const repo = join(dir, 'shop');
  mkdirSync(repo, { recursive: true });
  const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=Sam Okafor', '-c', 'user.email=sam@example.com', ...a], { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
  const write = (files: Record<string, string>) => { for (const [p, c] of Object.entries(files)) { mkdirSync(join(repo, p, '..'), { recursive: true }); writeFileSync(join(repo, p), c); } };
  g('init', '-q', '-b', 'main');
  write(FILES); g('add', '.'); g('commit', '-qm', 'Ember Goods 1.4');
  const healthy = g('rev-parse', 'HEAD');
  write({ 'src/discounts.js': BUG }); g('commit', '-qam', 'discounts: normalize codes from mobile clients');
  const bug = g('rev-parse', 'HEAD');
  if (rename) { write({ 'src/catalog.js': "export const items = { mug: 1200, beanie: 900 };\n" }); g('commit', '-qam', 'catalog: winter collection'); }
  const deploy = g('rev-parse', 'HEAD');
  const s7 = (s: string) => s.slice(0, 7);
  const t = (sec: number) => new Date(Date.UTC(2026, 11, 19, 12, 0, sec)).toISOString();
  writeFileSync(join(dir, 'deploys.jsonl'), [
    { ts: t(0), sha: healthy, shortSha: s7(healthy), env: 'production' },
    { ts: t(30), sha: deploy, shortSha: s7(deploy), env: 'production' },
  ].map((d) => JSON.stringify(d)).join('\n') + '\n');
  const stack = "TypeError: Cannot read properties of null (reading 'trim')\n    at normalize (/srv/shop/src/discounts.js:2:15)\n    at quote (/srv/shop/src/checkout.js:5:13)";
  const logs = [];
  for (let i = 0; i < 10; i++) logs.push({ ts: t(1 + i), level: 'info', event: 'request', release: s7(healthy), route: 'POST /checkout', status: 200 });
  for (let i = 0; i < 10; i++) logs.push({ ts: t(31 + i), level: i % 2 ? 'error' : 'info', event: 'request', release: s7(deploy), route: 'POST /checkout', status: errors && i % 2 ? 500 : 200, ...(errors && i % 2 ? { error: { name: 'TypeError', message: "Cannot read properties of null (reading 'trim')", stack } } : {}) });
  writeFileSync(join(dir, 'logs.jsonl'), logs.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const alert: Alert = {
    id: `alert_it${n}`, ts: t(50), service: 'ember-goods', env: 'production', severity: 'high', title: 'Checkout errors',
    signal: { route: 'POST /checkout', errorRate: 0.5, window: '1m', threshold: 0.05 }, release: s7(deploy),
    repo, logFile: join(dir, 'logs.jsonl'), deploysFile: join(dir, 'deploys.jsonl'),
  };
  return { dir, repo, alert, healthy, bug, deploy };
}

type Reply = string | ((call: number, o: ChatOptions) => string);
/** A model that answers by purpose. Each purpose keeps its own call count (hedge lanes count too). */
function fakeLlm(replies: Record<string, Reply>): LlmClient & { prompts: Record<string, string[]> } {
  const counts: Record<string, number> = {};
  const prompts: Record<string, string[]> = {};
  const calls: LlmCall[] = [];
  const chat = async (o: ChatOptions) => {
    const key = Object.keys(replies).find((k) => o.purpose.startsWith(k));
    if (!key) throw new Error(`fake model has no reply for "${o.purpose}"`);
    counts[key] = (counts[key] ?? 0) + 1;
    (prompts[key] ??= []).push(o.user);
    calls.push({ purpose: o.purpose, requestedModel: 'fake', servedModel: 'fake', ms: 1 });
    const r = replies[key];
    return typeof r === 'function' ? r(counts[key], o) : r;
  };
  return { calls, prompts, chat, json: async <T>(o: ChatOptions) => extractJson<T>(await chat(o)) } as LlmClient & { prompts: Record<string, string[]> };
}

const hypotheses = (bug: string, deploy: string) => JSON.stringify({ hypotheses: [
  { kind: 'code_change', title: 'normalize() assumes a code', rationale: 'stack', suspectSha: bug.slice(0, 7) },
  { kind: 'code_change', title: 'catalog rename broke lookups', rationale: 'deploy', suspectSha: deploy.slice(0, 7) },
  { kind: 'traffic_or_data', title: 'mobile clients send null codes', rationale: 'input' },
] });
const fix = (files: Record<string, string>) => `Guard null codes.\n${Object.entries(files).map(([p, c]) => `FILE: ${p}\n\`\`\`js\n${c}\`\`\``).join('\n')}\n`;

async function run(c: ReturnType<typeof makeRepo>, replies: Record<string, Reply>, extra: Partial<InvestigateOptions> = {}, onEvent?: (e: InvestigationEvent) => void) {
  const events: InvestigationEvent[] = [];
  const llm = fakeLlm({ 'propose hypotheses': hypotheses(c.bug, c.deploy), 'write repro test': REPRO, 'write root cause summary': 'Summary from the model.', ...replies });
  const report = await investigate(c.alert, (e) => { onEvent?.(e); events.push(e); }, { llm, workDir: join(c.dir, 'work'), keepSandboxes: false, ...extra });
  return { report, events, llm };
}

describe('investigate, end to end', { concurrency: true }, () => {
const test = plainTest;
test('red herring: verified fix, evidence matches the recorded runs, replay keeps its chronology, PR tree matches', async () => {
  const c = makeRepo();
  const { report, events } = await run(c, { 'write fix': fix({ 'src/discounts.js': FIXED }) });
  const o = report.outcome;
  assert.equal(o.status, 'verified_fix', o.reasons.join('\n'));
  assert.equal(o.confirmedSha, c.bug);
  assert.equal(o.parentSha, c.healthy);
  assert.equal(o.proof?.relevance, 'same_error');

  // The rename is cleared by chronology from the runs that were made, never by a pass that did not happen.
  const rename = report.hypotheses.find((h) => h.suspectSha === c.deploy)!;
  assert.equal(rename.status, 'eliminated');
  const why = rename.evidence.find((e) => e.kind === 'test')!.summary;
  const deployRuns = report.proofRuns!.filter((r) => r.sha === c.deploy && !r.patched && r.role !== 'baseline_suite');
  assert.ok(deployRuns.length > 0 && deployRuns.every((r) => !r.passed));
  assert.match(why, new RegExp(`fails at ${c.deploy.slice(0, 7)} too, but it already fails at its ancestor ${c.bug.slice(0, 7)}`));
  assert.doesNotMatch(why, /passes/);

  // Bisect reports the runs it made.
  const bisectRuns = events.filter((e) => e.type === 'test_run' && e.run.role === 'bisect').length;
  const detail = events.find((e) => e.type === 'step' && e.step === 'bisect' && e.status === 'done') as Extract<InvestigationEvent, { type: 'step' }>;
  assert.match(detail.detail!, new RegExp(`${bisectRuns} test runs?`));

  // Replay chronology: the first hypotheses event still shows every hypothesis open.
  const first = events.find((e) => e.type === 'hypotheses') as Extract<InvestigationEvent, { type: 'hypotheses' }>;
  assert.ok(first.items.every((h) => h.status === 'open' && h.evidence.length === 0));

  // The PR is built from the exported patch and must land on the verified tree.
  const wt = join(c.dir, 'pr');
  execFileSync('git', ['worktree', 'add', '-q', '--detach', wt, c.deploy], { cwd: c.repo });
  assert.equal(buildPrTree(wt, report), o.fixCheck!.treeHash);
});

test('a fix that edits a test or package.json is rejected with feedback and never run', async () => {
  const c = makeRepo();
  const bad = fix({ 'src/discounts.js': FIXED, 'test/checkout.test.js': '// gutted\n', 'package.json': '{}\n' });
  const { report, llm, events } = await run(c, { 'write fix': (k) => (k <= 2 ? bad : fix({ 'src/discounts.js': FIXED })) });
  assert.equal(report.outcome.status, 'verified_fix');
  assert.deepEqual(report.fix?.files, ['src/discounts.js']);
  assert.doesNotMatch(report.fix!.diff, /test\/checkout|package\.json/);
  assert.match(llm.prompts['write fix'][2], /test\/checkout\.test\.js \(tests may not change\)/);
  // Rejected candidates are not run at all.
  assert.equal(events.filter((e) => e.type === 'test_run' && e.run.label.includes('candidate')).length, 2);
});

test('a fix with a ../ path is rejected and nothing is written outside the checkout', async () => {
  const c = makeRepo();
  const { report } = await run(c, { 'write fix': (k) => (k <= 2 ? fix({ '../../escaped.js': 'pwned\n', 'src/discounts.js': FIXED }) : fix({ 'src/discounts.js': FIXED })) });
  assert.equal(report.outcome.status, 'verified_fix');
  for (const p of [join(c.dir, 'escaped.js'), join(c.dir, 'work', 'escaped.js'), join(ROOT, 'escaped.js')]) assert.equal(existsSync(p), false, p);
});

test('a fix that adds a new file carries it in the patch and passes the clean-checkout check', async () => {
  const c = makeRepo();
  const { report } = await run(c, { 'write fix': fix({
    'src/codes.js': 'export const clean = (code) => (code == null ? null : String(code).trim().toUpperCase());\n',
    'src/discounts.js': "import { clean } from './codes.js';\nexport function normalize(code) {\n  return clean(code);\n}\n",
  }) });
  assert.equal(report.outcome.status, 'verified_fix', report.outcome.reasons.join('\n'));
  assert.match(report.fix!.diff, /new file mode[\s\S]*src\/codes\.js|src\/codes\.js[\s\S]*new file mode/);
});

test('an invalid repro test is rejected with feedback, then a valid one is accepted', async () => {
  const c = makeRepo();
  const broken = "```js\nimport test from 'node:test';\ntest('x', () => { this is not js });\n```";
  const { report, llm } = await run(c, { 'write repro test': (k) => (k <= 2 ? broken : REPRO), 'write fix': fix({ 'src/discounts.js': FIXED }) });
  assert.equal(report.outcome.status, 'verified_fix');
  assert.match(llm.prompts['write repro test'][2], /invalid: the test file has a syntax error/);
});

test('a repro test that fails for an unrelated reason is not accepted as proof', async () => {
  const c = makeRepo();
  // Fails on the deploy only because the harmless catalog change added an item: an assertion off the failing stack.
  const unrelated = "```js\nimport test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { items } from '../src/catalog.js';\ntest('beanie is not listed yet', () => assert.equal(items.beanie, undefined));\n```";
  const { report } = await run(c, { 'write repro test': unrelated });
  assert.equal(report.outcome.status, 'correlated');
  assert.equal(report.outcome.confirmedSha, undefined);
  assert.equal(report.fix, undefined);
  assert.ok(!report.hypotheses.some((h) => h.status === 'confirmed'));
});

test('when the summary model fails, the verified result stands with a factual summary', async () => {
  const c = makeRepo();
  const { report } = await run(c, { 'write fix': fix({ 'src/discounts.js': FIXED }), 'write root cause summary': () => { throw new Error('503 from the model'); } });
  assert.equal(report.outcome.status, 'verified_fix');
  assert.equal(report.rootCauseDeterministic, true);
  assert.match(report.rootCause, new RegExp(`caused by ${c.bug.slice(0, 7)}`));
});

test('model outage while proposing hypotheses: deterministic candidates carry the case to a verified fix', async () => {
  const c = makeRepo();
  const { report } = await run(c, { 'propose hypotheses': () => { throw new Error('502 from the model'); }, 'write fix': fix({ 'src/discounts.js': FIXED }) });
  assert.equal(report.outcome.status, 'verified_fix', report.outcome.reasons.join('\n'));
  assert.equal(report.outcome.confirmedSha, c.bug);
});

test('model outage while writing the repro test: the case ends correlated, with the reason', async () => {
  const c = makeRepo({ rename: false });
  const { report } = await run(c, { 'write repro test': () => { throw new Error('connection reset'); } });
  assert.equal(report.outcome.status, 'correlated');
  assert.match(report.outcome.reasons[0], /model was unavailable.*connection reset/i);
  assert.equal(report.fix, undefined);
});

test('logs with no server errors still end in a report', async () => {
  const c = makeRepo({ errors: false });
  const { report, events } = await run(c, {});
  assert.equal(report.outcome.status, 'inconclusive');
  assert.match(report.outcome.reasons[0], /no server errors/i);
  assert.ok(events.some((e) => e.type === 'report'));
});

test('single suspect: the accepted pair is rerun in fresh checkouts', async () => {
  const c = makeRepo({ rename: false });
  const { report } = await run(c, { 'write fix': fix({ 'src/discounts.js': FIXED }) });
  assert.equal(report.outcome.status, 'verified_fix', report.outcome.reasons.join('\n'));
  const at = (sha: string) => report.proofRuns!.filter((r) => r.sha === sha && !r.patched && r.role !== 'baseline_suite').length;
  assert.equal(at(c.bug), 2);
  assert.equal(at(c.healthy), 2);
});

test('only the winning lane becomes proof, even when both lanes finish together', async () => {
  const c = makeRepo({ rename: false });
  const other = REPRO.replace("quote without a discount code does not crash", "a null code is treated as no code");
  const { report } = await run(c, { 'write repro test': (_k, o) => (o.purpose.includes('hedge') ? other : REPRO), 'write fix': fix({ 'src/discounts.js': FIXED }) }, { hedgeMs: 0 });
  const names = new Set(report.proofRuns!.filter((r) => !r.passed && !r.patched).flatMap((r) => [...r.output.matchAll(/not ok \d+ - (.*)/g)].map((m) => m[1])));
  assert.equal(names.size, 1, [...names].join(' | '));
});

test('model outage while writing the fix is reported as an outage, not as failed candidates', async () => {
  const c = makeRepo({ rename: false });
  const { report } = await run(c, { 'write fix': () => { throw new Error('503 overloaded'); } });
  assert.equal(report.outcome.status, 'cause_confirmed');
  const why = report.outcome.reasons.at(-1)!;
  assert.match(why, /model was unavailable while writing a fix.*503 overloaded/i);
  assert.match(why, /no candidate fix was tested/i);
  assert.doesNotMatch(why, /in 3 attempts/);
});

test('a model error in one repro attempt does not read as an outage when later attempts ran and were invalid', async () => {
  const c = makeRepo({ rename: false });
  const broken = "```js\nimport test from 'node:test';\ntest('x', () => { this is not js });\n```";
  const { report } = await run(c, { 'write repro test': (k) => { if (k === 1) throw new Error('timeout'); return broken; } });
  assert.equal(report.outcome.status, 'correlated');
  assert.match(report.outcome.reasons[0], /no valid reproducing test/i);
  assert.match(report.outcome.reasons[0], /tested/);
  assert.doesNotMatch(report.outcome.reasons[0], /^The model was unavailable/);
});

test('a crash after the cause is proven keeps the proven outcome, timeline and hypotheses', async () => {
  const c = makeRepo({ rename: false });
  const { report } = await run(c, { 'write fix': fix({ 'src/discounts.js': FIXED }) }, {}, (e) => {
    if (e.type === 'artifact' && e.name === 'fix_diff') throw new Error('disk full');
  });
  assert.equal(report.outcome.status, 'verified_fix');
  assert.equal(report.outcome.confirmedSha, c.bug);
  assert.ok(report.timeline.length > 0 && report.hypotheses.length > 0);
  assert.match(report.outcome.reasons.at(-1)!, /stopped.*disk full/);
  assert.ok(report.fix && report.reproTest);
});
});
