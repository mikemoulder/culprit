// Model activity per step, from what a case recorded: served models, model time, tokens, retries and
// hedges, and test time kept separate. Sums, not wall time: hedged lanes and parallel test runs
// overlap, so a step's model and test time can exceed its wall time. Browser-safe (types only).
import type { LlmCall, TestRun } from './types.js';

export interface StepActivity {
  step: string; models: string[]; calls: number; retries: number; hedges: number;
  modelMs: number; tokensIn: number; tokensOut: number; testRuns: number; testMs: number; wallMs?: number;
}

const STEPS = ['hypotheses', 'reproduce', 'bisect', 'fix', 'report'] as const;

function stepOfCall(purpose: string): string {
  if (purpose.startsWith('propose hypotheses')) return 'hypotheses';
  if (purpose.startsWith('write repro test')) return 'reproduce';
  if (purpose.startsWith('write fix')) return 'fix';
  return 'report';
}

function stepOfRun(r: TestRun): string {
  if (r.role === 'bisect') return 'bisect';
  if (r.patched || r.role === 'baseline_suite' || r.role === 'clean_repro' || r.role === 'clean_suite') return 'fix';
  return 'reproduce';
}

export function activityByStep(calls: LlmCall[], runs: TestRun[], wall: Record<string, { start?: number; end?: number }> = {}): StepActivity[] {
  const empty = (step: string): StepActivity => ({ step, models: [], calls: 0, retries: 0, hedges: 0, modelMs: 0, tokensIn: 0, tokensOut: 0, testRuns: 0, testMs: 0 });
  const rows = new Map<string, StepActivity>(STEPS.map((s) => [s, empty(s)]));
  for (const c of calls) {
    const r = rows.get(stepOfCall(c.purpose))!;
    r.calls++; r.modelMs += c.ms; r.tokensIn += c.promptTokens ?? 0; r.tokensOut += c.completionTokens ?? 0;
    if (/retry/.test(c.purpose)) r.retries++;
    if (/hedge/.test(c.purpose)) r.hedges++;
    if (!r.models.includes(c.servedModel)) r.models.push(c.servedModel);
  }
  for (const t of runs) { const r = rows.get(stepOfRun(t))!; r.testRuns++; r.testMs += t.durationMs; }
  for (const [step, w] of Object.entries(wall)) { const r = rows.get(step); if (r && w.start != null && w.end != null) r.wallMs = w.end - w.start; }
  const list = [...rows.values()].filter((r) => r.calls || r.testRuns || r.wallMs);
  const total = list.reduce((t, r) => ({ ...t, calls: t.calls + r.calls, retries: t.retries + r.retries, hedges: t.hedges + r.hedges, modelMs: t.modelMs + r.modelMs, tokensIn: t.tokensIn + r.tokensIn, tokensOut: t.tokensOut + r.tokensOut, testRuns: t.testRuns + r.testRuns, testMs: t.testMs + r.testMs, models: [...new Set([...t.models, ...r.models])] }), empty('total'));
  return [...list, total];
}
