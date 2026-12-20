// Wording for the terminal: counts with the right plural, the served-models line and the final
// summary line. Pure functions over the report, so they can be tested without running the CLI.
import { OUTCOME_LABEL } from './proof.js';
import type { LlmCall, Report } from './types.js';

/** "1 commit", "3 commits". */
export function plural(n: number, word: string, many = `${word}s`): string {
  return `${n} ${n === 1 ? word : many}`;
}

const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/**
 * One line naming the models that served this run's calls, from report.llmCalls: the served-model
 * name from the response header and the call's duration. Nothing else from a call is printed.
 * Call times are summed; hedged calls run side by side, so the sum can exceed the wall time.
 */
export function modelsLine(calls: LlmCall[], totalMs: number): string | null {
  if (!calls.length) return null;
  const counts = new Map<string, number>();
  for (const c of calls) counts.set(c.servedModel || 'unknown', (counts.get(c.servedModel || 'unknown') ?? 0) + 1);
  const list = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([m, n]) => `${m} ×${n}`).join(', ');
  const auto = calls.every((c) => c.requestedModel === 'auto');
  const modelMs = calls.reduce((t, c) => t + c.ms, 0);
  return `${auto ? 'Nexus Auto served' : 'Models served'}: ${list} (${plural(calls.length, 'call')}, ${secs(modelMs)} of model time summed, in a ${secs(totalMs)} run)`;
}

/** "FIX VERIFIED · 679cc82 by Ana Lima · 18.4 s", or "INCONCLUSIVE · no commit confirmed · 4.9 s". */
export function finalLine(r: Report): string {
  const o = r.outcome;
  const label = OUTCOME_LABEL[o.status].toUpperCase();
  const who = r.suspectAuthor ? ` by ${r.suspectAuthor}` : '';
  const what = o.confirmedSha ? `${o.confirmedSha.slice(0, 7)}${who}`
    : o.suspectedSha ? `${o.suspectedSha.slice(0, 7)} suspected, not proven`
    : 'no commit confirmed';
  return `${label} · ${what} · ${secs(r.durationMs)}`;
}
