import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { investigate, type InvestigateOptions, type LlmClient } from './investigate.js';
import { extractJson, type ChatOptions } from './llm.js';
import type { Alert, InvestigationEvent, LlmCall } from './types.js';

/**
 * Fixtures for end-to-end tests: a real git repo with real test runs; only the model is fake.
 * By default the repo is the red-herring incident in miniature: a discounts change crashes on
 * null codes, and a harmless catalog change ships after it in the same deploy.
 */

export const ROOT = mkdtempSync(join(tmpdir(), 'culprit-it-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

export const FILES = {
  'package.json': JSON.stringify({ name: 'mini-shop', type: 'module', scripts: { test: 'node --test test/*.test.js' } }, null, 2) + '\n',
  'src/catalog.js': 'export const items = { mug: 1200 };\n',
  'src/discounts.js': "export function normalize(code) {\n  return code == null ? null : String(code).trim().toUpperCase();\n}\n",
  'src/checkout.js': "import { normalize } from './discounts.js';\nimport { items } from './catalog.js';\n\nexport function quote(sku, code) {\n  const c = normalize(code);\n  const price = items[sku];\n  return c === 'TEN' ? Math.round(price * 0.9) : price;\n}\n",
  'test/checkout.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { quote } from '../src/checkout.js';\n\ntest('ten percent off with TEN', () => assert.equal(quote('mug', ' ten '), 1080));\ntest('full price without a valid code', () => assert.equal(quote('mug', 'nope'), 1200));\n",
};
export const BUG = "export function normalize(code) {\n  return code.trim().toUpperCase();\n}\n";
export const FIXED = "export function normalize(code) {\n  if (code == null) return null;\n  return code.trim().toUpperCase();\n}\n";
export const REPRO = "Checks that a quote without a code works.\n```js\nimport test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { quote } from '../src/checkout.js';\n\ntest('quote without a discount code does not crash', () => assert.equal(quote('mug', null), 1200));\n```\n";

let n = 0;
export interface RepoOptions {
  /** Ship the harmless catalog change after the bug (default true). */
  rename?: boolean;
  /** Production errors on the new release (default true). */
  errors?: boolean;
  /** Innocent deploy during a payment outage: no bug commit; a harmless checkout change ships while
   *  the provider fails, starting on the previous release, with upstream status in the logs. */
  outage?: boolean;
  /** A louder, unrelated error on another route. */
  noise?: boolean;
  /** No requests at all on the previous release. */
  noBaseline?: boolean;
  /** Request logs carry the request's input shape (field -> value type), as the demo shop logs it. */
  inputs?: boolean;
  /** Override the alert's release (e.g. one with no deploy record). */
  release?: string;
}
export function makeRepo(o: RepoOptions = {}) {
  const rename = o.rename ?? true, errors = o.errors ?? true;
  const dir = join(ROOT, `case${++n}`);
  const repo = join(dir, 'shop');
  mkdirSync(repo, { recursive: true });
  const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=Sam Okafor', '-c', 'user.email=sam@example.com', ...a], { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
  const write = (files: Record<string, string>) => { for (const [p, c] of Object.entries(files)) { mkdirSync(join(repo, p, '..'), { recursive: true }); writeFileSync(join(repo, p), c); } };
  g('init', '-q', '-b', 'main');
  write(FILES); g('add', '.'); g('commit', '-qm', 'Ember Goods 1.4');
  const healthy = g('rev-parse', 'HEAD');
  if (o.outage) {
    write({ 'src/checkout.js': FILES['src/checkout.js'].replace('const price = items[sku];', 'const price = items[sku]; // looked up once per quote') });
    g('commit', '-qam', 'checkout: note the single price lookup');
  } else {
    write({ 'src/discounts.js': BUG }); g('commit', '-qam', 'discounts: normalize codes from mobile clients');
  }
  const bug = g('rev-parse', 'HEAD');
  if (rename && !o.outage) { write({ 'src/catalog.js': "export const items = { mug: 1200, beanie: 900 };\n" }); g('commit', '-qam', 'catalog: winter collection'); }
  const deploy = g('rev-parse', 'HEAD');
  const s7 = (s: string) => s.slice(0, 7);
  const t = (sec: number) => new Date(Date.UTC(2026, 11, 19, 12, 0, sec)).toISOString();
  writeFileSync(join(dir, 'deploys.jsonl'), [
    { ts: t(0), sha: healthy, shortSha: s7(healthy), env: 'production' },
    { ts: t(30), sha: deploy, shortSha: s7(deploy), env: 'production' },
  ].map((d) => JSON.stringify(d)).join('\n') + '\n');
  const route = 'POST /checkout';
  const logs: object[] = [];
  if (o.outage) {
    // The provider fails from t=20s, ten seconds before the deploy, and keeps failing.
    const stack = 'PaymentError: Payment provider returned 503\n    at charge (/srv/shop/src/payments.js:30:11)\n    at async checkout (/srv/shop/src/checkout.js:5:13)';
    for (let i = 0; i < 40; i++) {
      const sec = 1 + i, release = sec < 30 ? s7(healthy) : s7(deploy), down = sec >= 20 && i % 2 === 1;
      logs.push({ ts: t(sec), level: 'info', event: 'upstream', release, upstream: { service: 'payments', status: down ? 503 : 201, ms: 40 } });
      logs.push({ ts: t(sec), level: down ? 'error' : 'info', event: 'request', release, route, status: down ? 502 : 201,
        ...(down ? { error: { name: 'PaymentError', code: 'gateway_unavailable', message: 'Payment provider returned 503 for ord_1a2b3c4d', stack } } : {}) });
    }
  } else {
    const stack = "TypeError: Cannot read properties of null (reading 'trim')\n    at normalize (/srv/shop/src/discounts.js:2:15)\n    at quote (/srv/shop/src/checkout.js:5:13)";
    // Requests with a null discount code fail on the new release; on the old one every request succeeds.
    const input = (nullCode: boolean) => (o.inputs ? { input: { items: 'array', region: 'string', discountCode: nullCode ? 'null' : 'string' } } : {});
    if (!o.noBaseline) for (let i = 0; i < 10; i++) logs.push({ ts: t(1 + i), level: 'info', event: 'request', release: s7(healthy), route, status: 200, ...input(i % 2 === 1) });
    for (let i = 0; i < 10; i++) logs.push({ ts: t(31 + i), level: errors && i % 2 ? 'error' : 'info', event: 'request', release: s7(deploy), route, status: errors && i % 2 ? 500 : 200, ...input(i % 2 === 1), ...(errors && i % 2 ? { error: { name: 'TypeError', message: "Cannot read properties of null (reading 'trim')", stack } } : {}) });
  }
  if (o.noise) {
    // Twice as many errors as the incident, on a route the alert is not about, on both releases.
    const stack = 'RangeError: Invalid time value\n    at render (/srv/shop/src/catalog.js:1:1)';
    for (let i = 0; i < 24; i++) logs.push({ ts: t(2 + i * 1.5), level: 'error', event: 'request', release: i < 19 ? s7(healthy) : s7(deploy), route: 'GET /products', status: 500, error: { name: 'RangeError', message: 'Invalid time value', stack } });
  }
  logs.sort((a: any, b: any) => a.ts.localeCompare(b.ts));
  writeFileSync(join(dir, 'logs.jsonl'), logs.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const alert: Alert = {
    id: `alert_it${n}`, ts: t(50), service: 'ember-goods', env: 'production', severity: 'high', title: o.outage ? 'Checkout failing: payment errors' : 'Checkout errors',
    signal: { route, errorRate: 0.5, window: '1m', threshold: 0.05 }, release: o.release ?? s7(deploy),
    repo, logFile: join(dir, 'logs.jsonl'), deploysFile: join(dir, 'deploys.jsonl'),
  };
  return { dir, repo, alert, healthy, bug, deploy };
}

export type Reply = string | ((call: number, o: ChatOptions) => string);
/** A model that answers by purpose. Each purpose keeps its own call count (hedge lanes count too). */
export function fakeLlm(replies: Record<string, Reply>): LlmClient & { prompts: Record<string, string[]> } {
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

export const hypotheses = (bug: string, deploy: string) => JSON.stringify({ hypotheses: [
  { kind: 'code_change', title: 'normalize() assumes a code', rationale: 'stack', suspectSha: bug.slice(0, 7) },
  { kind: 'code_change', title: 'catalog rename broke lookups', rationale: 'deploy', suspectSha: deploy.slice(0, 7) },
  { kind: 'traffic_or_data', title: 'mobile clients send null codes', rationale: 'input' },
] });
export const fix = (files: Record<string, string>) => `Guard null codes.\n${Object.entries(files).map(([p, c]) => `FILE: ${p}\n\`\`\`js\n${c}\`\`\``).join('\n')}\n`;

export async function run(c: ReturnType<typeof makeRepo>, replies: Record<string, Reply>, extra: Partial<InvestigateOptions> = {}, onEvent?: (e: InvestigationEvent) => void) {
  const events: InvestigationEvent[] = [];
  const llm = fakeLlm({ 'propose hypotheses': hypotheses(c.bug, c.deploy), 'write repro test': REPRO, 'write root cause summary': 'Summary from the model.', ...replies });
  const report = await investigate(c.alert, (e) => { onEvent?.(e); events.push(e); }, { llm, workDir: join(c.dir, 'work'), keepSandboxes: false, ...extra });
  return { report, events, llm };
}


/**
 * A regression that shipped one deploy before the alerted release: deploys `healthy` (traffic, no
 * errors) → `bugDeploy` (the bug; errors start) → `deploy` (a harmless change; errors continue).
 * With quietRelease, an extra deploy with no traffic at all sits between healthy and bugDeploy.
 */
export function makeEarlierRepo(o: { quietRelease?: boolean } = {}) {
  const dir = join(ROOT, `case${++n}`);
  const repo = join(dir, 'shop');
  mkdirSync(repo, { recursive: true });
  const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=Sam Okafor', '-c', 'user.email=sam@example.com', ...a], { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
  const write = (files: Record<string, string>) => { for (const [p, c] of Object.entries(files)) { mkdirSync(join(repo, p, '..'), { recursive: true }); writeFileSync(join(repo, p), c); } };
  g('init', '-q', '-b', 'main');
  write(FILES); g('add', '.'); g('commit', '-qm', 'Ember Goods 1.4');
  const healthy = g('rev-parse', 'HEAD');
  let quiet: string | undefined;
  if (o.quietRelease) { write({ 'README.md': '# Ember Goods\n' }); g('add', '.'); g('commit', '-qm', 'docs: readme'); quiet = g('rev-parse', 'HEAD'); }
  write({ 'src/discounts.js': BUG }); g('commit', '-qam', 'discounts: normalize codes from mobile clients');
  const bug = g('rev-parse', 'HEAD');
  write({ 'src/catalog.js': "export const items = { mug: 1200, beanie: 900 };\n" }); g('commit', '-qam', 'catalog: winter collection');
  const deploy = g('rev-parse', 'HEAD');
  const s7 = (s: string) => s.slice(0, 7);
  const t = (sec: number) => new Date(Date.UTC(2026, 11, 19, 12, 0, sec)).toISOString();
  const deploys = [{ ts: t(0), sha: healthy }, ...(quiet ? [{ ts: t(15), sha: quiet }] : []), { ts: t(30), sha: bug }, { ts: t(60), sha: deploy }];
  writeFileSync(join(dir, 'deploys.jsonl'), deploys.map((d) => JSON.stringify({ ...d, shortSha: s7(d.sha), env: 'production' })).join('\n') + '\n');
  const route = 'POST /checkout';
  const stack = "TypeError: Cannot read properties of null (reading 'trim')\n    at normalize (/srv/shop/src/discounts.js:2:15)\n    at quote (/srv/shop/src/checkout.js:5:13)";
  const logs: object[] = [];
  for (let i = 0; i < 10; i++) logs.push({ ts: t(1 + i), level: 'info', event: 'request', release: s7(healthy), route, status: 200 });
  for (const [from, rel] of [[31, bug], [61, deploy]] as const) for (let i = 0; i < 10; i++) {
    const fail = i % 2 === 1;
    logs.push({ ts: t(from + i), level: fail ? 'error' : 'info', event: 'request', release: s7(rel), route, status: fail ? 500 : 200, ...(fail ? { error: { name: 'TypeError', message: "Cannot read properties of null (reading 'trim')", stack } } : {}) });
  }
  writeFileSync(join(dir, 'logs.jsonl'), logs.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const alert: Alert = {
    id: `alert_it${n}`, ts: t(80), service: 'ember-goods', env: 'production', severity: 'high', title: 'Checkout errors',
    signal: { route, errorRate: 0.5, window: '1m', threshold: 0.05 }, release: s7(deploy),
    repo, logFile: join(dir, 'logs.jsonl'), deploysFile: join(dir, 'deploys.jsonl'),
  };
  return { dir, repo, alert, healthy, quiet, bug, deploy };
}
