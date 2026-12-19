// Sentry issue-alert webhooks (Sentry-Hook-Resource: event_alert), per Sentry's integration-platform
// docs: the signature is the HMAC-SHA256 hex digest of the raw body, keyed with the Client Secret.
// The project is identified by the slug in data.event.url (/api/0/projects/{org}/{project}/events/...).
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Registry } from './intake.js';

export function verifySentrySignature(raw: Buffer, signature: string | string[] | undefined, secret: string): boolean {
  if (!secret || typeof signature !== 'string' || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const digest = Buffer.from(createHmac('sha256', secret).update(raw).digest('hex'));
  const given = Buffer.from(signature.toLowerCase());
  return digest.length === given.length && timingSafeEqual(digest, given);
}

type Mapped = { kind: 'alert'; body: Record<string, any> } | { kind: 'ignored'; reason: string } | { kind: 'error'; error: string };

/** Turn an issue-alert payload into an alert body for parseAlert, bound to a registered service. */
export function sentryToAlert(resource: string | undefined, payload: any, reg: Registry): Mapped {
  if (resource !== 'event_alert') return { kind: 'ignored', reason: `resource "${resource ?? ''}" is not an issue alert` };
  const e = payload?.data?.event;
  if (!e || typeof e !== 'object') return { kind: 'error', error: 'data.event is missing' };
  const slug = typeof e.url === 'string' ? e.url.match(/\/projects\/[^/]+\/([^/]+)\/events\//)?.[1] : undefined;
  if (!slug) return { kind: 'error', error: 'cannot read the project slug from data.event.url' };
  const service = [...reg].find(([, s]) => s.sentryProjects?.includes(slug))?.[0];
  if (!service) return { kind: 'error', error: `Sentry project "${slug}" is not mapped to a service in the registry (sentryProjects)` };
  const id = typeof e.event_id === 'string' && /^\w{1,56}$/.test(e.event_id) ? e.event_id : undefined;
  if (!id) return { kind: 'error', error: 'data.event.event_id is missing or malformed' };
  const ts = typeof e.datetime === 'string' && !Number.isNaN(Date.parse(e.datetime)) ? new Date(e.datetime).toISOString()
    : typeof e.timestamp === 'number' ? new Date(e.timestamp * 1000).toISOString() : undefined;
  if (!ts) return { kind: 'error', error: 'data.event has no datetime or timestamp' };
  const tagRelease = Array.isArray(e.tags) ? e.tags.find((t: unknown) => Array.isArray(t) && t[0] === 'release')?.[1] : undefined;
  const rel = typeof e.release === 'string' && e.release ? e.release : typeof tagRelease === 'string' ? tagRelease : undefined;
  // A release Culprit cannot match to a deploy is investigated against the latest deploy and flagged as such.
  const release = rel && /^[\w.-]{1,64}$/.test(rel) ? rel : 'unknown';
  const values = Array.isArray(e.exception?.values) ? e.exception.values : [];
  const ex = values.at(-1); // Sentry lists chained exceptions oldest first; the last is the one raised
  const signature = ex && typeof ex.type === 'string' ? { name: ex.type.slice(0, 500), ...(typeof ex.value === 'string' && ex.value ? { message: ex.value.slice(0, 500) } : {}) } : undefined;
  let route: string | undefined;
  try {
    if (typeof e.request?.method === 'string' && typeof e.request?.url === 'string') route = `${e.request.method.toUpperCase()} ${new URL(e.request.url).pathname}`.slice(0, 200);
  } catch { /* unparseable URL: no route scope */ }
  const rule = typeof payload.data.triggered_rule === 'string' ? payload.data.triggered_rule : '';
  const title = `${rule ? `${rule}: ` : ''}${typeof e.title === 'string' ? e.title : 'Sentry issue alert'}`.slice(0, 300);
  return {
    kind: 'alert',
    body: {
      id: `sentry_${id}`, ts, service, title, release, severity: e.level === 'fatal' ? 'critical' : 'high',
      ...(typeof e.environment === 'string' ? { env: e.environment.slice(0, 40) } : {}),
      signal: route ? { route } : {},
      ...(signature ? { signature } : {}),
    },
  };
}
