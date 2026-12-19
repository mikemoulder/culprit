// Alert intake: who may ask Culprit to investigate what. The caller names a service; where its code,
// logs, deploys and tests live is server-side configuration, never part of the request.
import { existsSync, readFileSync, statSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Alert } from '@culprit/investigator';

export interface ServiceConfig {
  repo: string;
  logs: { file: string };
  deploys: { file: string };
  /** The full test suite, as argv. Default: npm test --silent. */
  testCommand?: string[];
  /** Sentry project slugs that map to this service. */
  sentryProjects?: string[];
}
export type Registry = Map<string, Required<Pick<ServiceConfig, 'repo' | 'logs' | 'deploys'>> & ServiceConfig>;

export function loadRegistry(path: string): Registry {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as { services?: Record<string, ServiceConfig> };
  if (!raw || typeof raw.services !== 'object') throw new Error(`${path}: expected {"services": {...}}`);
  const base = dirname(resolve(path));
  const abs = (p: string) => (isAbsolute(p) ? p : join(base, p));
  const reg: Registry = new Map();
  for (const [name, s] of Object.entries(raw.services)) {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)) throw new Error(`service name "${name}" must be lowercase letters, digits, dot, dash or underscore`);
    if (typeof s?.repo !== 'string' || typeof s.logs?.file !== 'string' || typeof s.deploys?.file !== 'string') throw new Error(`${name}: needs repo, logs.file and deploys.file`);
    if (s.testCommand && (!Array.isArray(s.testCommand) || !s.testCommand.length || s.testCommand.some((a) => typeof a !== 'string'))) throw new Error(`${name}: testCommand must be a non-empty array of strings`);
    const repo = abs(s.repo);
    // The demo repo is created by `demo.mjs seed`; a configured repo that does not exist yet is allowed, a non-repo is not.
    if (existsSync(repo) && !(statSync(repo).isDirectory() && existsSync(join(repo, '.git')))) throw new Error(`${name}: repo ${repo} is not a git repository`);
    reg.set(name, { ...s, repo, logs: { file: abs(s.logs.file) }, deploys: { file: abs(s.deploys.file) } });
  }
  return reg;
}

type Parsed = { ok: true; alert: Alert } | { ok: false; error: string };
const str = (v: unknown, max: number) => typeof v === 'string' && v.length > 0 && v.length <= max;

/** Validate an alert payload and bind it to a registered service. */
export function parseAlert(body: unknown, reg: Registry, receivedAt: Date = new Date()): Parsed {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'the alert must be a JSON object' };
  const b = body as Record<string, any>;
  for (const k of ['repo', 'logFile', 'deploysFile', 'testCommand', 'evidenceUntil']) {
    if (k in b) return { ok: false, error: k === 'evidenceUntil' ? 'evidenceUntil is set by the server when the alert arrives' : `${k} is set by the server's service registry and may not be sent in an alert; send "service" instead` };
  }
  if (!str(b.id, 64) || !/^[\w-]+$/.test(b.id)) return { ok: false, error: 'id must be 1-64 letters, digits, dash or underscore' };
  if (!str(b.service, 64)) return { ok: false, error: 'service is required' };
  const svc = reg.get(b.service);
  if (!svc) return { ok: false, error: `unknown service "${b.service}"; registered: ${[...reg.keys()].join(', ') || 'none'}` };
  if (!str(b.ts, 40) || Number.isNaN(Date.parse(b.ts))) return { ok: false, error: 'ts must be an ISO 8601 timestamp' };
  if (!str(b.title, 300)) return { ok: false, error: 'title must be 1-300 characters' };
  if (!str(b.release, 64) || !/^[\w.-]+$/.test(b.release)) return { ok: false, error: 'release must be 1-64 letters, digits, dot, dash or underscore' };
  const sig = b.signal ?? {};
  if (typeof sig !== 'object' || Array.isArray(sig)) return { ok: false, error: 'signal must be an object' };
  if (sig.route !== undefined && !str(sig.route, 200)) return { ok: false, error: 'signal.route must be a string up to 200 characters' };
  for (const k of ['errorRate', 'threshold']) if (sig[k] !== undefined && (typeof sig[k] !== 'number' || !Number.isFinite(sig[k]))) return { ok: false, error: `signal.${k} must be a number` };
  if (sig.window !== undefined && !str(sig.window, 20)) return { ok: false, error: 'signal.window must be a short string' };
  const s = b.signature;
  if (s !== undefined && (typeof s !== 'object' || ['name', 'code', 'message'].some((k) => s[k] !== undefined && !str(s[k], 500)))) return { ok: false, error: 'signature must be {name?, code?, message?} strings' };
  const severity = ['critical', 'high', 'medium', 'low'].includes(b.severity) ? b.severity : 'high';
  const env = str(b.env, 40) ? b.env : 'production';
  return {
    ok: true,
    alert: {
      id: b.id, ts: new Date(b.ts).toISOString(), evidenceUntil: new Date(Math.max(Date.parse(b.ts), receivedAt.getTime())).toISOString(), service: b.service, env, severity, title: b.title, release: b.release,
      signal: { route: sig.route, errorRate: sig.errorRate ?? 0, window: sig.window ?? '', threshold: sig.threshold ?? 0 },
      ...(s ? { signature: { name: s.name, code: s.code, message: s.message } } : {}),
      repo: svc.repo, logFile: svc.logs.file, deploysFile: svc.deploys.file, testCommand: svc.testCommand,
    },
  };
}

export class BodyTooLarge extends Error {}

/** Read a request body, refusing more than `max` bytes. */
export async function readBodyCapped(req: IncomingMessage, max: number): Promise<Buffer> {
  const declared = Number(req.headers?.['content-length'] ?? 0);
  if (declared > max) throw new BodyTooLarge(`body over ${max} bytes`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new BodyTooLarge(`body over ${max} bytes`);
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];
const DEV_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];

/**
 * Loopback binding does not stop a web page in the user's browser from sending requests here.
 * Every request must name an allowed host (a loopback name unless configured), which defeats DNS
 * rebinding; a state-changing request must not come from another site's page.
 */
export function requestGuard(method: string, headers: Record<string, string | string[] | undefined>, allow: { hosts?: string[]; origins?: string[] } = {}): string | null {
  const host = String(headers.host ?? '');
  const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0];
  if (![...LOOPBACK, ...(allow.hosts ?? [])].includes(hostname.toLowerCase())) return `host "${hostname}" is not allowed; set CULPRIT_ALLOWED_HOSTS to serve under another name`;
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return null;
  const origin = headers.origin === undefined ? undefined : String(headers.origin);
  if (headers['sec-fetch-site'] === 'cross-site') return 'refused: the request came from another site';
  if (origin === undefined) return null; // servers and webhooks send no Origin
  let same = false;
  try { same = new URL(origin).host === host; } catch { /* "null" or malformed */ }
  if (same || [...DEV_ORIGINS, ...(allow.origins ?? [])].includes(origin)) return null;
  return `refused: the request came from another site (${origin.slice(0, 100)})`;
}
