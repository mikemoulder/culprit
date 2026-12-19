// Culprit server: alert webhook in, live investigation stream out (Server-Sent Events).
//
//   POST /api/alerts                    start an investigation for an alert (webhook)
//   GET  /api/investigations            list investigations, newest first
//   GET  /api/investigations/:id        one investigation (alert, events, report)
//   GET  /api/investigations/:id/stream SSE: replays past events, then streams live ones
//   GET  /api/stream                    SSE: announces new investigations
//   POST /api/sentry/webhook            Sentry issue-alert webhook (signed; needs SENTRY_CLIENT_SECRET)
//   POST /api/demo/incident             run a demo scenario against the Ember Goods shop
//   GET  /*                             the built board (apps/board/dist)
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BodyTooLarge, loadRegistry, parseAlert, readBodyCapped, requestGuard } from './intake.js';
import { sentryToAlert, verifySentrySignature } from './sentry.js';
import { notificationText, notifyPayload, sendNotification } from './notify.js';
import { buildBundle, tarGz, archiveRevision, correctLegacyEvidence, restateEvents, restateHypotheses, investigate, revisionWhere, normalizeEvents, normalizeReport, openFixPr, prBlocker, refreshRemoteHead, githubRemote, type Alert, type InvestigationEvent, type Report, type PrResult } from '@culprit/investigator';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const DATA = join(ROOT, '.culprit/investigations');
const DIST = join(ROOT, 'apps/board/dist');
// Incident revisions live here, outside .culprit/demo, so a demo reset cannot delete them.
const ARCHIVE = join(ROOT, '.culprit/archive.git');
const PORT = Number(process.env.PORT ?? 4300);
mkdirSync(DATA, { recursive: true });

interface Investigation {
  id: string;
  alert: Alert;
  startedAt: string;
  status: 'running' | 'done' | 'failed';
  events: (InvestigationEvent & { at: number })[];
  report?: Report;
  error?: string;
  pr?: PrResult;
}

const investigations = new Map<string, Investigation>();
const watchers = new Map<string, Set<ServerResponse>>();
const lobby = new Set<ServerResponse>();

// Load past investigations so the board can replay them.
for (const f of readdirSync(DATA).filter((f) => f.endsWith('.json'))) {
  try {
    const inv = JSON.parse(readFileSync(join(DATA, f), 'utf8')) as Investigation;
    if (inv.status === 'running') inv.status = 'failed';
    // Reports saved before the outcome model get one rebuilt from their recorded runs (in memory only).
    if (inv.report) {
      inv.report = normalizeReport(inv.report, inv.events);
      for (const e of inv.events) if (e.type === 'report') e.report = normalizeReport(e.report, inv.events);
      inv.events = normalizeEvents(inv.events, inv.report) as Investigation['events'];
      const r = inv.report;
      r.hypotheses = r.hypotheses.map((h) => correctLegacyEvidence(h, r, inv.events));
      // Card titles state what was checked; older saves showed the model's wording instead (in memory only).
      r.hypotheses = restateHypotheses(r.hypotheses, r.timeline);
      for (const e of inv.events) if (e.type === 'report') e.report.hypotheses = restateHypotheses(e.report.hypotheses, e.report.timeline);
      inv.events = restateEvents(inv.events);
    }
    // Keep what is still available: a case saved before the archive existed is archived on first load.
    const d = inv.report?.deploySha;
    if (d && revisionWhere(inv.alert.repo, ARCHIVE, d) === 'repo') archiveRevision(inv.alert.repo, ARCHIVE, inv.id, d);
    investigations.set(inv.id, inv);
  } catch {}
}
// Learn each GitHub remote's default branch in the background, so the PR button can say early whether
// a case still shares history with it; nothing on the request path waits for the network.
for (const repo of new Set([...investigations.values()].map((i) => i.alert.repo))) if (githubRemote(repo)) void refreshRemoteHead(repo);

const persist = (inv: Investigation) => writeFileSync(join(DATA, `${inv.id}.json`), JSON.stringify(inv));
const sse = (res: ServerResponse, event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
const summary = (i: Investigation) => {
  const gh = githubRemote(i.alert.repo);
  const r = i.report;
  const o = r?.outcome;
  const s7 = (sha?: string) => sha?.slice(0, 7);
  const row = (label: string, run?: { sha: string; passed: boolean }) => (run ? [{ label, sha: s7(run.sha)!, passed: run.passed }] : []);
  return {
    id: i.id, alert: i.alert, startedAt: i.startedAt, status: i.status, durationMs: r?.durationMs,
    outcome: o ? {
      status: o.status, headline: o.headline, reasons: o.reasons, leading: o.leading, nextChecks: o.nextChecks, causeConfidence: o.causeConfidence, fixReadiness: o.fixReadiness,
      confirmed: s7(o.confirmedSha), suspected: s7(o.suspectedSha), legacy: o.legacy ?? false,
    } : null,
    suspectSubject: r?.suspectSubject, suspectAuthor: r?.suspectAuthor, parent: s7(r?.parentSha),
    // The proof as recorded: each row is a run that happened, with its real result.
    proof: o?.proof ? [
      ...row('Repro test on the parent', o.proof.parent),
      ...row('Repro test on the confirmed commit', o.proof.suspect),
      ...(o.proof.deploy.sha !== o.proof.suspect.sha ? row('Repro test on the failing deploy', o.proof.deploy) : []),
      ...row('Repro test with the fix, clean checkout', o.fixCheck?.repro),
      ...row(`Full suite with the fix, clean checkout${o.fixCheck ? ` (${o.fixCheck.suiteTests} tests)` : ''}`, o.fixCheck?.suite),
    ] : [],
    github: gh ? `${gh.owner}/${gh.name}` : null,
    pr: i.pr ?? null,
    prBlocker: r ? prBlocker(i.alert.repo, r, ARCHIVE) : null,
  };
};
const prInFlight = new Map<string, Promise<PrResult>>();

function startInvestigation(alert: Alert): Investigation {
  const existing = investigations.get(alert.id);
  if (existing) return existing;
  const inv: Investigation = { id: alert.id, alert, startedAt: new Date().toISOString(), status: 'running', events: [] };
  investigations.set(inv.id, inv);
  const t0 = Date.now();
  for (const res of lobby) sse(res, 'investigation', summary(inv));

  const emit = (e: InvestigationEvent) => {
    const stamped = { ...e, at: Date.now() - t0 };
    inv.events.push(stamped);
    for (const res of watchers.get(inv.id) ?? []) sse(res, 'event', stamped);
  };

  investigate(alert, emit, { archiveDir: ARCHIVE })
    .then((report) => { inv.report = report; inv.status = 'done'; })
    .catch((err: Error) => { inv.error = err.message; inv.status = 'failed'; console.error(`[${inv.id}]`, err); })
    .finally(() => {
      persist(inv);
      const hook = process.env.CULPRIT_NOTIFY_URL;
      if (hook && inv.report) {
        const link = `${process.env.CULPRIT_PUBLIC_URL ?? `http://127.0.0.1:${PORT}`}/#/i/${inv.id}`;
        void sendNotification(hook, notifyPayload(hook, notificationText(inv.alert, inv.report, link))).then((why) => console.log(`[${inv.id}] notification ${why ? `failed: ${why}` : 'sent'}`));
      }
      for (const res of watchers.get(inv.id) ?? []) sse(res, 'end', { status: inv.status, error: inv.error });
      for (const res of lobby) sse(res, 'investigation', summary(inv));
    });
  console.log(`[${inv.id}] investigating: ${alert.title}`);
  return inv;
}

const list = (v?: string) => (v ?? '').split(',').map((x) => x.trim()).filter(Boolean);
const ALLOWED_HOSTS = list(process.env.CULPRIT_ALLOWED_HOSTS);
const ALLOWED_ORIGINS = list(process.env.CULPRIT_ALLOWED_ORIGINS);
const MAX_BODY = Number(process.env.CULPRIT_MAX_BODY ?? 64 * 1024);
class BadJson extends Error {}
async function readBody(req: IncomingMessage): Promise<any> {
  const raw = (await readBodyCapped(req, MAX_BODY)).toString('utf8');
  try { return raw ? JSON.parse(raw) : {}; } catch { throw new BadJson('the body is not valid JSON'); }
}

// Which services Culprit may investigate, and where their code, logs, deploys and tests live.
const SERVICES = process.env.CULPRIT_SERVICES ?? join(ROOT, 'culprit.services.json');
const registry = loadRegistry(SERVICES);

function json(res: ServerResponse, status: number, payload: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function openStream(req: IncomingMessage, res: ServerResponse) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
  req.on('close', () => clearInterval(ping));
}

let demoRunning = false;

const MIME: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
  const path = url.pathname;
  const refused = requestGuard(req.method ?? 'GET', req.headers, { hosts: ALLOWED_HOSTS, origins: ALLOWED_ORIGINS });
  if (refused) return json(res, 403, { error: refused });
  try {
    if (req.method === 'POST' && path === '/api/alerts') {
      const parsed = parseAlert(await readBody(req), registry);
      if (!parsed.ok) return json(res, 400, { error: parsed.error });
      if (investigations.has(parsed.alert.id)) return json(res, 409, { error: `alert ${parsed.alert.id} is already under investigation` });
      return json(res, 202, summary(startInvestigation(parsed.alert)));
    }
    if (req.method === 'POST' && path === '/api/sentry/webhook') {
      const secret = process.env.SENTRY_CLIENT_SECRET ?? '';
      if (!secret) return json(res, 503, { error: 'Sentry webhooks are not configured: set SENTRY_CLIENT_SECRET' });
      const raw = await readBodyCapped(req, MAX_BODY);
      // Verify the exact bytes received before parsing anything.
      if (!verifySentrySignature(raw, req.headers['sentry-hook-signature'], secret)) return json(res, 401, { error: 'invalid Sentry-Hook-Signature' });
      let payload: unknown;
      try { payload = JSON.parse(raw.toString('utf8')); } catch { return json(res, 400, { error: 'the body is not valid JSON' }); }
      const resource = req.headers['sentry-hook-resource'];
      const mapped = sentryToAlert(typeof resource === 'string' ? resource : undefined, payload, registry);
      if (mapped.kind === 'ignored') return json(res, 202, { ignored: mapped.reason });
      if (mapped.kind === 'error') return json(res, 422, { error: mapped.error });
      const parsed = parseAlert(mapped.body, registry);
      if (!parsed.ok) return json(res, 422, { error: parsed.error });
      if (investigations.has(parsed.alert.id)) return json(res, 200, { duplicate: parsed.alert.id });
      return json(res, 202, summary(startInvestigation(parsed.alert)));
    }
    if (req.method === 'GET' && path === '/api/investigations') {
      return json(res, 200, [...investigations.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).map(summary));
    }
    if (req.method === 'GET' && path === '/api/stream') {
      openStream(req, res);
      lobby.add(res);
      req.on('close', () => lobby.delete(res));
      return;
    }
    const bm = path.match(/^\/api\/investigations\/([\w-]+)\/bundle$/);
    if (req.method === 'GET' && bm) {
      const inv = investigations.get(bm[1]);
      if (!inv?.report) return json(res, 404, { error: 'no finished case with that id' });
      const root = `culprit-${inv.id}`;
      const body = tarGz(buildBundle({ id: inv.id, alert: inv.alert, report: inv.report, events: inv.events }), root);
      res.writeHead(200, { 'content-type': 'application/gzip', 'content-disposition': `attachment; filename="${root}.tar.gz"`, 'content-length': body.length });
      return res.end(body);
    }
    const m = path.match(/^\/api\/investigations\/([\w-]+)(\/stream)?$/);
    if (req.method === 'GET' && m) {
      const inv = investigations.get(m[1]);
      if (!inv) return json(res, 404, { error: 'not found' });
      if (!m[2]) return json(res, 200, inv);
      openStream(req, res);
      sse(res, 'meta', summary(inv));
      for (const e of inv.events) sse(res, 'event', e);
      if (inv.status !== 'running') { sse(res, 'end', { status: inv.status, error: inv.error }); return; }
      const set = watchers.get(inv.id) ?? new Set();
      set.add(res); watchers.set(inv.id, set);
      req.on('close', () => set.delete(res));
      return;
    }
    const pm = path.match(/^\/api\/investigations\/([\w-]+)\/pr$/);
    if (req.method === 'POST' && pm) {
      const inv = investigations.get(pm[1]);
      if (!inv) return json(res, 404, { error: 'not found' });
      if (inv.pr) return json(res, 200, inv.pr);
      // Ask the remote now (asynchronously), so the history check is current before anything is pushed.
      const remote = githubRemote(inv.alert.repo) ? await refreshRemoteHead(inv.alert.repo) : null;
      const blocker = prBlocker(inv.alert.repo, inv.report, ARCHIVE, remote);
      if (blocker) return json(res, 409, { error: blocker });
      // One PR per investigation, even if the button is clicked twice.
      const job = prInFlight.get(inv.id) ?? openFixPr(inv.alert.repo, inv.report!, join(ROOT, '.culprit/work'), ARCHIVE);
      prInFlight.set(inv.id, job);
      try {
        inv.pr = await job;
        persist(inv);
        for (const r of lobby) sse(r, 'investigation', summary(inv));
        return json(res, inv.pr.created ? 201 : 200, inv.pr);
      } catch (err) {
        return json(res, 502, { error: (err as Error).message });
      } finally {
        prInFlight.delete(inv.id);
      }
    }
    if (req.method === 'POST' && path === '/api/demo/incident') {
      if (demoRunning) return json(res, 409, { error: 'a demo incident is already running' });
      const { scenario = 'rounding', reset = true } = await readBody(req);
      if (!/^[a-z-]+$/.test(scenario) || !existsSync(join(ROOT, 'scripts/scenarios', `${scenario}.mjs`))) return json(res, 400, { error: `Unknown scenario "${scenario}"` });
      demoRunning = true;
      const env = { ...process.env, CULPRIT_WEBHOOK: `http://localhost:${PORT}/api/alerts` };
      const run = (args: string[]) => new Promise<number>((ok) => spawn(process.execPath, [join(ROOT, 'scripts/demo.mjs'), ...args], { env, stdio: 'inherit' }).on('close', (c) => ok(c ?? 1)));
      (async () => {
        try {
          if (reset) { await run(['reset']); await run(['seed']); }
          await run(['incident', scenario]);
        } finally { demoRunning = false; }
      })();
      return json(res, 202, { started: scenario });
    }
    if (req.method === 'GET' && !path.startsWith('/api/')) {
      if (!existsSync(DIST)) return json(res, 503, { error: 'board not built: run npm run board:build, or use npm run board:dev' });
      let file = join(DIST, path === '/' ? 'index.html' : path);
      if (!file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) file = join(DIST, 'index.html');
      res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
      return res.end(readFileSync(file));
    }
    json(res, 404, { error: 'not found' });
  } catch (err) {
    if (err instanceof BodyTooLarge) return json(res, 413, { error: `request body over ${MAX_BODY} bytes` });
    if (err instanceof BadJson) return json(res, 400, { error: err.message });
    json(res, 500, { error: (err as Error).message });
  }
});

// Loopback only by default: the board and webhooks can start work on this machine. Set HOST to expose it deliberately.
const HOST = process.env.HOST ?? '127.0.0.1';
server.listen(PORT, HOST, () => console.log(`Culprit server on http://${HOST}:${PORT}  (webhook: POST /api/alerts; services: ${[...registry.keys()].join(', ')})`));
