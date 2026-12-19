import { useEffect, useReducer, useState } from 'react';
import type { ErrorSignature, Hypothesis, InvestigationEvent, LlmCall, Report, Summary, TestRun, TimelineItem } from './types';

export const STEPS = [
  { id: 'gather', label: 'Gather evidence' },
  { id: 'timeline', label: 'Build timeline' },
  { id: 'hypotheses', label: 'Propose hypotheses' },
  { id: 'check', label: 'Check evidence' },
  { id: 'reproduce', label: 'Reproduce' },
  { id: 'bisect', label: 'Bisect' },
  { id: 'fix', label: 'Verify fix' },
  { id: 'report', label: 'Report' },
] as const;

export type StepStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

export interface BoardState {
  meta?: Summary;
  steps: Record<string, { status: StepStatus; detail?: string }>;
  /** When each step started and ended, in ms since the investigation started. */
  stepTimes: Record<string, { start?: number; end?: number }>;
  signatures: ErrorSignature[];
  timeline: TimelineItem[];
  hypotheses: Hypothesis[];
  runs: TestRun[];
  calls: LlmCall[];
  repro?: string;
  diff?: string;
  report?: Report;
  ended?: { status: string; error?: string };
  /** ms since the investigation started, of the latest event applied */
  lastAt: number;
  /** The case was running (or replaying) when it was opened: only then do state changes animate. */
  live: boolean;
  /** The event stream dropped; EventSource retries on its own. */
  disconnected: boolean;
}

type Stamped = InvestigationEvent & { at: number };
type Action = { type: 'reset' } | { type: 'conn'; ok: boolean } | { type: 'meta'; meta: Summary } | { type: 'event'; e: Stamped } | { type: 'end'; status: string; error?: string };

const initial: BoardState = { steps: {}, stepTimes: {}, signatures: [], timeline: [], hypotheses: [], runs: [], calls: [], lastAt: 0, live: false, disconnected: false };

function reduce(s: BoardState, a: Action): BoardState {
  if (a.type === 'reset') return initial;
  if (a.type === 'conn') return s.disconnected === !a.ok ? s : { ...s, disconnected: !a.ok };
  if (a.type === 'meta') return { ...s, meta: a.meta, live: s.meta ? s.live : a.meta.status === 'running' };
  if (a.type === 'end') return { ...s, ended: { status: a.status, error: a.error }, disconnected: false };
  const e = a.e;
  const next = { ...s, lastAt: Math.max(s.lastAt, e.at) };
  switch (e.type) {
    case 'step': {
      const t = s.stepTimes[e.step] ?? {};
      const stepTimes = { ...s.stepTimes, [e.step]: e.status === 'running' ? { start: e.at } : { start: t.start ?? e.at, end: e.at } };
      return { ...next, steps: { ...s.steps, [e.step]: { status: e.status, detail: e.detail } }, stepTimes };
    }
    case 'signatures': return { ...next, signatures: e.items };
    case 'timeline': return { ...next, timeline: e.items };
    case 'hypotheses': return { ...next, hypotheses: e.items };
    case 'hypothesis': return { ...next, hypotheses: s.hypotheses.map((h) => (h.id === e.item.id ? e.item : h)) };
    case 'test_run': return { ...next, runs: [...s.runs, e.run] };
    case 'llm_call': return { ...next, calls: [...s.calls, e.call] };
    case 'artifact': return e.name === 'repro_test' ? { ...next, repro: e.content } : { ...next, diff: e.content };
    case 'report': return { ...next, report: e.report };
  }
  return next;
}

/**
 * Subscribes to an investigation's event stream. With `replay`, a finished investigation is
 * played back at its original pace (events carry their offset in ms), for recording demos.
 */
export function useInvestigation(id: string | null, replay = false) {
  const [state, dispatch] = useReducer(reduce, initial);
  useEffect(() => {
    dispatch({ type: 'reset' });
    if (!id) return;
    const timers: number[] = [];
    const src = new EventSource(`/api/investigations/${id}/stream`);
    const t0 = performance.now();
    let lastAt = 0;
    src.addEventListener('meta', (m) => {
      const meta = JSON.parse((m as MessageEvent).data) as Summary;
      dispatch({ type: 'meta', meta: replay ? { ...meta, status: 'running', startedAt: new Date().toISOString() } : meta });
    });
    src.addEventListener('event', (m) => {
      const e = JSON.parse((m as MessageEvent).data) as Stamped;
      if (!replay) return dispatch({ type: 'event', e });
      lastAt = Math.max(lastAt, e.at);
      const delay = Math.max(0, e.at - (performance.now() - t0));
      timers.push(window.setTimeout(() => dispatch({ type: 'event', e }), delay));
    });
    src.onerror = () => { if (src.readyState !== EventSource.CLOSED) dispatch({ type: 'conn', ok: false }); };
    src.onopen = () => dispatch({ type: 'conn', ok: true });
    src.addEventListener('end', (m) => {
      const { status, error } = JSON.parse((m as MessageEvent).data);
      src.close();
      if (!replay) return dispatch({ type: 'end', status, error });
      // End the replay only after its last event has played.
      const delay = Math.max(0, lastAt - (performance.now() - t0)) + 50;
      timers.push(window.setTimeout(() => dispatch({ type: 'end', status, error }), delay));
    });
    return () => { src.close(); timers.forEach(clearTimeout); };
  }, [id, replay]);
  return state;
}

/** Investigations list, kept live through the lobby stream. */
export function useInvestigations() {
  const [list, setList] = useState<Summary[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    fetch('/api/investigations')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Server replied ${r.status}`))))
      .then((l: Summary[]) => alive && setList(l))
      .catch((e: Error) => alive && setError(e.message));
    const src = new EventSource('/api/stream');
    src.addEventListener('investigation', (m) => {
      const s = JSON.parse((m as MessageEvent).data) as Summary;
      setList((l) => [s, ...l.filter((x) => x.id !== s.id)].sort((a, b) => b.startedAt.localeCompare(a.startedAt)));
    });
    src.onerror = () => setError('Lost connection to the Culprit server. Retrying.');
    src.onopen = () => setError(null);
    return () => { alive = false; src.close(); };
  }, []);
  return { list, error };
}

export function useNow(active: boolean, intervalMs = 100) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [active, intervalMs]);
  return now;
}
