// What each hypothesis card claims. A status may only be attached to the claim that was tested, so
// every card's title is fixed by its check; the model's wording is kept beside it, unjudged.
import type { Hypothesis, HypothesisKind, TimelineItem } from './types.js';

export const CLAIM = {
  config_change: 'A configuration file in the repo changed in this deploy',
  dependency_change: 'A dependency manifest or lockfile changed in this deploy',
  traffic_or_data: 'Request volume rose enough to explain the errors',
  input_data: 'Failing requests share an input value that succeeding ones lack',
  infrastructure: 'A failing dependency explains the errors',
  code: (sha: string, subject: string) => `${sha.slice(0, 7)} “${subject}” caused this error`,
} as const;

/** Kinds that describe which requests trigger a failure, not why it fails: never a rival cause. */
export const CONDITION_KINDS: ReadonlySet<HypothesisKind> = new Set(['input_data']);

export function claimTitle(kind: HypothesisKind, commit?: { sha: string; subject: string }): string {
  if (kind === 'code_change') return CLAIM.code(commit?.sha ?? '0000000', commit?.subject ?? '(subject unknown)');
  return CLAIM[kind];
}

const BASELINE = /^(Baseline alternative|Shipped in the failing deploy)/;

/**
 * Restate saved hypotheses (from before claims were fixed by their checks): one card per check, the
 * deterministic claim as title, the model's titles as proposals, and "confirmed" only for a commit.
 */
export function restateHypotheses(hyps: Hypothesis[], timeline: TimelineItem[]): Hypothesis[] {
  const subjectOf = (sha: string) => {
    const t = timeline.find((i) => i.kind === 'commit' && (i.ref === sha || i.ref?.startsWith(sha)));
    return t ? t.title.replace(/^[0-9a-f]{7,40}\s+/, '') : undefined;
  };
  const out: Hypothesis[] = [];
  for (const h of hyps) {
    const title = h.kind === 'code_change' && h.suspectSha ? CLAIM.code(h.suspectSha, subjectOf(h.suspectSha) ?? '(subject unknown)') : claimTitle(h.kind);
    const proposal = !BASELINE.test(h.rationale ?? '') && h.title !== title ? h.title : undefined;
    const same = out.find((x) => x.kind === h.kind && (h.kind !== 'code_change' || x.suspectSha === h.suspectSha));
    if (same) { if (proposal && !same.proposals?.includes(proposal)) (same.proposals ??= []).push(proposal); continue; }
    out.push({
      ...h,
      title,
      proposals: [...(h.proposals ?? []), ...(proposal ? [proposal] : [])],
      status: h.status === 'confirmed' && h.kind !== 'code_change' ? 'supported' : h.status,
    });
  }
  return out;
}

/** Restate a saved event stream the same way, so the board's replay matches the report. */
export function restateEvents<E extends { type: string }>(events: E[]): E[] {
  const timeline = (events.find((e) => e.type === 'timeline') as any)?.items ?? [];
  const listEvent = events.find((e) => e.type === 'hypotheses') as any;
  if (!listEvent) return events;
  const cards = restateHypotheses(listEvent.items, timeline);
  const byId = new Map(cards.map((c) => [c.id, c]));
  const out: E[] = [];
  for (const e of events) {
    if (e === listEvent) { out.push({ ...e, items: cards } as E); continue; }
    if (e.type !== 'hypothesis') { out.push(e); continue; }
    const item = (e as any).item as Hypothesis;
    const card = byId.get(item.id);
    if (!card) continue; // merged into another card
    const [restated] = restateHypotheses([item], timeline);
    out.push({ ...e, item: { ...restated, proposals: card.proposals } } as E);
  }
  return out;
}
