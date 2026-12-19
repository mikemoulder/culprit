#!/usr/bin/env node
// Demo environment for Culprit: a real git repo for the Ember Goods shop, a "production"
// server, deploy records and real traffic. Everything lives under .culprit/demo/.
//
//   node scripts/demo.mjs seed                 fresh repo with a week of history, deployed, healthy traffic
//   node scripts/demo.mjs incident <scenario>  push + deploy the bad commit(s), traffic, then fire the alert
//   node scripts/demo.mjs traffic [seconds]    send traffic to the running release
//   node scripts/demo.mjs reset                delete .culprit/demo
import { spawn, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE = join(ROOT, 'demo/shop');
const DEMO = join(ROOT, '.culprit/demo');
const REPO = join(DEMO, 'shop');
const LOG_FILE = join(DEMO, 'logs/shop.jsonl');
const DEPLOYS = join(DEMO, 'deploys.jsonl');
const ALERTS = join(DEMO, 'alerts.jsonl');
const PORT = Number(process.env.SHOP_PORT ?? 4100);
const GATEWAY_PORT = Number(process.env.GATEWAY_PORT ?? 4101);
// Ground truth for scripts/reliability.sh: which commit really caused each incident (or none).
// The investigator never reads it. It lives outside .culprit/demo so it survives resets.
const TRUTH = join(ROOT, '.culprit/truth.jsonl');

// Optional GitHub mirror of the demo repo, so Culprit can open real fix PRs.
// Set DEMO_REMOTE (env or the project .env), e.g. https://github.com/you/ember-goods.git
function envFromFile(name) {
  try {
    const line = readFileSync(join(ROOT, '.env'), 'utf8').split('\n').find((l) => l.startsWith(`${name}=`));
    return line ? line.slice(name.length + 1).trim().replace(/^["']|["']$/g, '') : undefined;
  } catch { return undefined; }
}
const DEMO_REMOTE = process.env.DEMO_REMOTE ?? envFromFile('DEMO_REMOTE');

function githubToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try { return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
}

/** Mirror main to GitHub. The token is passed per command, never stored in git config. */
function pushMirror(force) {
  if (!DEMO_REMOTE) return;
  const token = githubToken();
  if (!token) { console.warn('DEMO_REMOTE set but no GitHub token; skipping push'); return; }
  const auth = Buffer.from(`x-access-token:${token}`).toString('base64');
  try {
    git(['-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${auth}`, 'push', '-q', ...(force ? ['--force'] : []), 'origin', 'main']);
    console.log(`  pushed main to ${DEMO_REMOTE}`);
  } catch (e) {
    console.warn(`  push to ${DEMO_REMOTE} failed: ${e.message.split('\n')[0]}`);
  }
}

const git = (args, env = {}) =>
  execFileSync('git', args, { cwd: REPO, env: { ...process.env, ...env }, encoding: 'utf8' }).trim();

function commit(message, author, date, committedAt = date) {
  const [, name, email] = author.match(/^(.*) <(.*)>$/);
  git(['add', '-A']);
  git(['commit', '-q', '-m', message], {
    GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_DATE: committedAt,
  });
  return git(['rev-parse', 'HEAD']);
}

function recordDeploy(sha, note) {
  const entry = { ts: new Date().toISOString(), sha, shortSha: sha.slice(0, 7), env: 'production', note };
  appendFileSync(DEPLOYS, JSON.stringify(entry) + '\n');
  return entry;
}

function readTree() {
  const files = {};
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const p = join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else files[relative(REPO, p)] = readFileSync(p, 'utf8');
    }
  };
  walk(REPO);
  return files;
}

function writeTree(before, after) {
  for (const [path, content] of Object.entries(after)) {
    if (before[path] !== content) {
      mkdirSync(dirname(join(REPO, path)), { recursive: true });
      writeFileSync(join(REPO, path), content);
    }
  }
}

const daysAgo = (d, h = 10) => {
  const t = new Date(Date.now() - d * 86400000);
  t.setUTCHours(h, Math.floor(Math.random() * 59), 0, 0);
  return t.toISOString();
};

// A week of ordinary, healthy history before the incident.
const HISTORY = [
  {
    author: 'Sam Okafor <sam@embergoods.dev>', date: daysAgo(6, 9),
    message: 'docs: add local dev and deploy notes',
    edit: (f) => { f['README.md'] += '\n## Deploys\n\nEvery merge to `main` is deployed to production. Logs are JSON lines; each line carries the `release` SHA.\n'; },
  },
  {
    author: 'Lena Fischer <lena@embergoods.dev>', date: daysAgo(4, 14),
    message: 'catalog: restock Blaze Hoodie for the winter drop',
    edit: (f) => { f['src/catalog.js'] = f['src/catalog.js'].replace("priceCents: 5995, stock: 30", "priceCents: 5995, stock: 75"); },
  },
  {
    author: 'Sam Okafor <sam@embergoods.dev>', date: daysAgo(2, 16),
    message: 'discounts: add EMBER25 holiday code',
    edit: (f) => { f['src/discounts.js'] = f['src/discounts.js'].replace("  WELCOME10: { kind: 'percent', percent: 10 },\n", "  WELCOME10: { kind: 'percent', percent: 10 },\n  EMBER25: { kind: 'percent', percent: 25 },\n"); },
  },
  {
    author: 'Marco Rossi <marco@embergoods.dev>', date: daysAgo(1, 11),
    message: 'logging: document log line format',
    edit: (f) => { f['src/logger.js'] = f['src/logger.js'].replace('// Structured JSON-lines logger.', '// Structured JSON-lines logger (one event per line, includes release SHA).'); },
  },
];

let server = null;
let gateway = null;

/** The payment provider runs as its own process, so an outage is real to the shop. */
async function startGateway() {
  if (gateway) return;
  gateway = spawn(process.execPath, [join(ROOT, 'scripts/gateway.mjs')], { env: { ...process.env, GATEWAY_PORT: String(GATEWAY_PORT) }, stdio: ['ignore', 'ignore', 'inherit'] });
  for (let i = 0; i < 50; i++) {
    try { await setGatewayMode('ok'); return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('gateway did not start');
}
async function setGatewayMode(mode) {
  const res = await fetch(`http://127.0.0.1:${GATEWAY_PORT}/__mode`, { method: 'POST', body: JSON.stringify({ mode }) });
  if (!res.ok) throw new Error(`gateway mode: ${res.status}`);
}
async function stopGateway() {
  if (!gateway) return;
  const g = gateway; gateway = null;
  g.kill(); await new Promise((r) => g.once('exit', r));
}

async function startShop() {
  await stopShop();
  await startGateway();
  const sha = git(['rev-parse', 'HEAD']);
  server = spawn(process.execPath, ['src/server.js'], {
    cwd: REPO,
    env: { ...process.env, PORT: String(PORT), LOG_FILE, RELEASE_SHA: sha.slice(0, 7), PAYMENT_GATEWAY_URL: `http://127.0.0.1:${GATEWAY_PORT}`, PAYMENT_TIMEOUT_MS: '1500' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`http://localhost:${PORT}/health`)).ok) return sha; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('shop did not start');
}

async function stopShop() {
  if (!server) return;
  const s = server; server = null;
  s.kill(); await new Promise((r) => s.once('exit', r));
}

const SKUS = ['MUG-EMBER', 'TEE-SPARK', 'CAP-FLARE', 'STK-PACK', 'HOOD-BLAZE', 'NOTE-CINDER'];
const REGIONS = ['US-CA', 'US-NY', 'US-TX', 'EU-DE', 'UK'];
const CODES = [undefined, undefined, undefined, 'WELCOME10', 'FREESHIP', 'FIVEOFF', null];
const pick = (a) => a[Math.floor(Math.random() * a.length)];

async function traffic(seconds, rps = 8) {
  const stats = { ok: 0, clientErr: 0, serverErr: 0 };
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    await Promise.all(Array.from({ length: rps }, async () => {
      const items = Array.from({ length: 1 + Math.floor(Math.random() * 3) }, () => ({ sku: pick(SKUS), qty: 1 + Math.floor(Math.random() * 2) }));
      const body = { items, region: pick(REGIONS) };
      const code = pick(CODES);
      if (code !== undefined) body.discountCode = code;
      const res = await fetch(`http://localhost:${PORT}/checkout`, { method: 'POST', body: JSON.stringify(body) }).catch(() => null);
      if (!res || res.status >= 500) stats.serverErr++; else if (res.status >= 400) stats.clientErr++; else stats.ok++;
    }));
    await new Promise((r) => setTimeout(r, 1000));
  }
  return stats;
}

function fireAlert(scenarioTitle, stats, release) {
  const total = stats.ok + stats.clientErr + stats.serverErr;
  const alert = {
    id: `alert_${Date.now().toString(36)}`,
    ts: new Date().toISOString(),
    service: 'ember-goods',
    env: 'production',
    severity: 'critical',
    title: scenarioTitle,
    signal: { route: 'POST /checkout', errorRate: +(stats.serverErr / Math.max(total, 1)).toFixed(3), window: '60s', threshold: 0.05 },
    release,
    repo: REPO,
    logFile: LOG_FILE,
    deploysFile: DEPLOYS,
  };
  appendFileSync(ALERTS, JSON.stringify(alert) + '\n');
  return alert;
}

async function seed() {
  rmSync(DEMO, { recursive: true, force: true });
  mkdirSync(dirname(LOG_FILE), { recursive: true });
  cpSync(TEMPLATE, REPO, { recursive: true, filter: (src) => !src.includes('node_modules') });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: REPO });
  // The holiday code arrives later in the history.
  const dPath = join(REPO, 'src/discounts.js');
  writeFileSync(dPath, readFileSync(dPath, 'utf8').replace("  EMBER25: { kind: 'percent', percent: 25 },\n", ''));
  commit('Ember Goods v1.4: catalog, pricing, checkout, payments', 'Sam Okafor <sam@embergoods.dev>', daysAgo(8, 10));
  for (const step of HISTORY) {
    const before = readTree(); const after = { ...before };
    step.edit(after); writeTree(before, after);
    commit(step.message, step.author, step.date);
  }
  if (DEMO_REMOTE) git(['remote', 'add', 'origin', DEMO_REMOTE]);
  pushMirror(true);
  const sha = await startShop();
  recordDeploy(sha, 'routine deploy');
  console.log(`seeded ${REPO}\n  ${git(['log', '--oneline']).split('\n').length} commits, deployed ${sha.slice(0, 7)}`);
  const stats = await traffic(Number(process.env.HEALTHY_SECONDS ?? 12));
  console.log(`  healthy traffic: ${JSON.stringify(stats)}`);
  await stopShop();
}

async function incident(name) {
  if (!existsSync(REPO)) await seed();
  const { scenario } = await import(join(ROOT, 'scripts/scenarios', `${name}.mjs`));
  await startShop();
  const pre = await traffic(Number(process.env.PRE_SECONDS ?? 5));
  console.log(`pre-incident traffic: ${JSON.stringify(pre)}`);
  if (scenario.outage) {
    // The provider starts failing while the previous release is still serving.
    await setGatewayMode(scenario.outage.mode);
    const during = await traffic(Number(process.env.OUTAGE_LEAD_SECONDS ?? scenario.outage.leadSeconds ?? 4));
    console.log(`payment provider ${scenario.outage.mode}: ${JSON.stringify(during)}`);
  }
  // Bad commits were authored a little while ago and merged now, like a real PR.
  let minutesAgo = 20 + 7 * scenario.commits.length;
  let guilty = null;
  for (const c of scenario.commits) {
    const before = readTree(); const after = { ...before };
    c.edit(after); writeTree(before, after);
    // Authored a while ago, merged to main just now (committer date = merge time).
    const sha = commit(c.message, c.author, new Date(Date.now() - minutesAgo * 60000).toISOString(), new Date().toISOString());
    minutesAgo -= 7;
    if (c.guilty) guilty = sha;
    console.log(`committed ${sha.slice(0, 7)} ${c.message.split('\n')[0]}`);
  }
  pushMirror(false);
  const sha = await startShop();
  const deploy = recordDeploy(sha, 'merge to main');
  console.log(`deployed ${deploy.shortSha}`);
  const stats = await traffic(Number(process.env.POST_SECONDS ?? 10));
  console.log(`post-deploy traffic: ${JSON.stringify(stats)}`);
  await stopShop();
  const alert = fireAlert(scenario.title, stats, deploy.shortSha);
  appendFileSync(TRUTH, JSON.stringify({ alertId: alert.id, scenario: name, expect: guilty }) + '\n');
  console.log(`ALERT ${alert.id}: ${alert.title} (error rate ${alert.signal.errorRate})`);
  const webhook = process.env.CULPRIT_WEBHOOK;
  // The webhook names the service only; the server's registry knows where its repo, logs and deploys are.
  const { repo: _r, logFile: _l, deploysFile: _d, ...payload } = alert;
  if (webhook) await fetch(webhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }).catch((e) => console.error('webhook failed:', e.message));
  return alert;
}

const [cmd, arg] = process.argv.slice(2);
try {
  if (cmd === 'seed') await seed();
  else if (cmd === 'incident') await incident(arg ?? 'rounding');
  else if (cmd === 'traffic') { await startShop(); console.log(await traffic(Number(arg ?? 10))); await stopShop(); }
  else if (cmd === 'reset') rmSync(DEMO, { recursive: true, force: true });
  else { console.log('usage: demo.mjs seed | incident <scenario> | traffic [s] | reset'); process.exitCode = 1; }
} finally {
  await stopShop();
  await stopGateway();
}
