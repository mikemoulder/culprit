// Tell the team: when CULPRIT_NOTIFY_URL is set, each finished case is posted to a Slack or Discord
// incoming webhook. One short message: the outcome, the commit or the favoured explanation, a link.
import { OUTCOME_LABEL, scrub, type Report } from '@culprit/investigator';

export function notificationText(alert: { title: string; service: string }, r: Report, link: string): string {
  const o = r.outcome;
  const s7 = (s?: string) => s?.slice(0, 7) ?? '';
  const lines = [`*${OUTCOME_LABEL[o.status] ?? o.status}*: ${alert.title} (${alert.service}), ${(r.durationMs / 1000).toFixed(1)}s`];
  if (o.confirmedSha) {
    lines.push(`Cause: ${s7(o.confirmedSha)} "${r.suspectSubject ?? ''}"${r.suspectAuthor ? ` by ${r.suspectAuthor}` : ''}, proven by a test that fails on it and passes on its parent.`);
    lines.push(o.fixReadiness === 'verified' ? 'A fix passes the repro test and the full suite on a clean checkout.' : `No verified fix: ${o.reasons.at(-1) ?? ''}`);
  } else {
    lines.push(`No commit confirmed. ${o.reasons[0] ?? o.headline}`);
    if (o.leading) lines.push(`The evidence favours ${o.leading.title.toLowerCase()}: ${o.leading.evidence[0] ?? ''}`);
    if (o.nextChecks?.[0]) lines.push(`Next: ${o.nextChecks[0]}`);
  }
  lines.push(link);
  return scrub(lines.join('\n')).slice(0, 1900);
}

export function notifyPayload(url: string, text: string): Record<string, unknown> {
  const host = (() => { try { return new URL(url).hostname; } catch { return ''; } })();
  if (/(^|\.)discord(app)?\.com$/.test(host)) return { content: text.replace(/\*/g, '**'), allowed_mentions: { parse: [] } };
  // Slack reads <!channel>, <@user> and <url|label> as control sequences; escape untrusted text
  // (commit subjects, alert titles) as Slack documents: &, < and > only.
  return { text: text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') };
}

/** Post the payload. Returns null on success, or why it failed; never throws. */
export async function sendNotification(url: string, payload: Record<string, unknown>): Promise<string | null> {
  let u: URL;
  try { u = new URL(url); } catch { return 'CULPRIT_NOTIFY_URL is not a URL'; }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) return 'CULPRIT_NOTIFY_URL must use https (plain http only on loopback, for testing)';
  try {
    const res = await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(5000) });
    return res.ok ? null : `the webhook answered ${res.status}`;
  } catch (err) {
    return `could not reach the webhook: ${(err as Error).message}`;
  }
}
