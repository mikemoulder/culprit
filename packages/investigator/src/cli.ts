#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { investigate } from './investigate.js';
import { OUTCOME_LABEL } from './proof.js';
import { readAlerts } from './sources.js';
import type { InvestigationEvent } from './types.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const args = process.argv.slice(2);
const alertsFile = args.find((a) => a.startsWith('--alerts='))?.slice(9) ?? join(ROOT, '.culprit/demo/alerts.jsonl');
const keep = args.includes('--keep');
const verbose = args.includes('--verbose');

const c = { dim: '\x1b[2m', red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', cyan: '\x1b[36m', bold: '\x1b[1m', reset: '\x1b[0m' };
const t0 = performance.now();
const clock = () => `${c.dim}${((performance.now() - t0) / 1000).toFixed(1).padStart(5)}s${c.reset}`;

function print(e: InvestigationEvent) {
  switch (e.type) {
    case 'step':
      if (e.status === 'running') console.log(`${clock()} ${c.cyan}▶ ${e.step}${c.reset}`);
      else console.log(`${clock()} ${e.status === 'done' ? c.green + '✓' : e.status === 'skipped' ? c.yellow + '–' : c.red + '✗'} ${e.step}${c.reset}${e.detail ? ` ${c.dim}${e.detail}${c.reset}` : ''}`);
      break;
    case 'timeline':
      for (const i of e.items) console.log(`        ${c.dim}${i.ts.slice(11, 19)}${c.reset} ${i.kind.padEnd(11)} ${i.title}`);
      break;
    case 'hypotheses':
      for (const h of e.items) console.log(`        ${c.dim}${h.id}${c.reset} [${h.kind}] ${h.title}`);
      break;
    case 'hypothesis': {
      const col = h(e.item.status);
      console.log(`        ${col}${e.item.status.toUpperCase().padEnd(10)}${c.reset} ${e.item.title}`);
      if (verbose || e.item.status !== 'eliminated') for (const ev of e.item.evidence) console.log(`          ${ev.supports ? c.green + '+' : c.red + '−'}${c.reset} ${c.dim}${ev.summary}${c.reset}`);
      else console.log(`          ${c.dim}${e.item.evidence.filter((x) => !x.supports).map((x) => x.summary)[0] ?? ''}${c.reset}`);
      break;
    }
    case 'test_run':
      console.log(`        ${e.run.passed ? c.green + 'PASS' : c.red + 'FAIL'}${c.reset} ${e.run.label} @ ${e.run.sha.slice(0, 7)} ${c.dim}(${e.run.durationMs}ms)${c.reset}`);
      break;
    case 'llm_call':
      console.log(`        ${c.dim}⚡ ${e.call.purpose} → ${e.call.servedModel} · ${e.call.ms}ms · ${e.call.completionTokens ?? '?'} tok${e.call.finishReason === 'length' ? ' (truncated)' : ''}${c.reset}`);
      break;
    case 'artifact':
      if (verbose) console.log(`${c.dim}${e.content}${c.reset}`);
      break;
  }
}
const h = (s: string) => (s === 'confirmed' ? c.green + c.bold : s === 'supported' ? c.yellow : c.dim);

const alert = readAlerts(alertsFile).at(-1);
if (!alert) {
  console.error(`No alerts in ${alertsFile}. Run: node scripts/demo.mjs incident rounding`);
  process.exit(1);
}
console.log(`${c.bold}Culprit${c.reset} investigating ${c.red}${alert.title}${c.reset} (${alert.id}, release ${alert.release})\n`);
const report = await investigate(alert, print, { keepSandboxes: keep, archiveDir: join(ROOT, '.culprit/archive.git') });

const o = report.outcome;
const tone = o.status === 'verified_fix' || o.status === 'cause_confirmed' ? c.green : o.status === 'correlated' ? c.yellow : c.red;
console.log(`\n${c.bold}${tone}${OUTCOME_LABEL[o.status].toUpperCase()}${c.reset} (cause confidence ${o.causeConfidence}, ${(report.durationMs / 1000).toFixed(1)}s)`);
console.log(report.rootCause + (report.rootCauseDeterministic ? ` ${c.dim}(written from the recorded facts; the model was unavailable)${c.reset}` : ''));
if (o.confirmedSha) console.log(`\n${c.bold}Confirmed cause:${c.reset} ${o.confirmedSha.slice(0, 7)} ${report.suspectSubject}`);
else if (o.suspectedSha) console.log(`\n${c.bold}Suspected, not proven:${c.reset} ${o.suspectedSha.slice(0, 7)} ${report.suspectSubject}`);
for (const r of o.reasons) console.log(`${c.dim}  - ${r}${c.reset}`);
if (o.fixReadiness === 'verified' && report.fix) console.log(`\n${c.bold}Fix${c.reset} (${c.green}verified on a clean checkout${c.reset}, tree ${o.fixCheck?.treeHash.slice(0, 12)}): ${report.fix.summary}\n${c.dim}${report.fix.diff}${c.reset}`);
const models = report.llmCalls.reduce<Record<string, number>>((m, x) => ((m[x.servedModel] = (m[x.servedModel] ?? 0) + 1), m), {});
console.log(`\n${c.dim}Model calls via Nexus Auto: ${Object.entries(models).map(([k, v]) => `${k} ×${v}`).join(', ')}${c.reset}`);

const out = join(ROOT, '.culprit/reports', `${alert.id}.json`);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(report, null, 2));
console.log(`${c.dim}Report: ${out}${c.reset}`);
