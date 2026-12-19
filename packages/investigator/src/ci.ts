// Why CI missed it: which existing test came closest to the guilty change, and what in the test code
// let the change through. Every statement quotes a line of test code; nothing is inferred beyond it.
import { posix } from 'node:path';

import type { Allowance, CiGap } from './types.js';
export type { Allowance, CiGap };

/** Function names in a stack trace, innermost first, without receivers like "Object." or "async". */
export function stackFunctions(stack: string): string[] {
  const out: string[] = [];
  for (const m of stack.matchAll(/^\s*at (?:async )?([\w$.<>]+) \(/gm)) {
    const name = m[1].split('.').pop()!;
    if (/^<|^anonymous$/.test(name) || out.includes(name)) continue;
    out.push(name);
  }
  return out;
}

function imports(path: string, code: string, read: (p: string) => string | null): string[] {
  const dir = posix.dirname(path);
  const specs = [...code.matchAll(/(?:from\s+|import\s*\(\s*|import\s+|require\(\s*)['"](\.{1,2}(?:\/[^'"]*)?)['"]/g)].map((m) => m[1]);
  return [...new Set(specs.map((s) => {
    const p = posix.normalize(posix.join(dir, s));
    if (s.endsWith('/') || s === '.' || s === '..') return posix.join(p, 'index.js');
    return /\.[mc]?js$/.test(p) || read(p) !== null ? p : `${p}.js`;
  }))];
}

const TOLERANCE = /Math\.abs\([^)]*\)\s*<=?\s*[\d.]+|toBeCloseTo|closeTo\s*\(|\btolerance\b|\bepsilon\b/i;
const STUB = /\b(fake|stub|mock)[\w$]*\s*=|\b(sinon|jest\.fn|vi\.fn|mock\.fn|t\.mock)\b|\b\w+Fn\s*:/i;

export function whyCiMissed(read: (p: string) => string | null, testPaths: string[], changed: string[], stackFiles: string[], stackFns: string[], suite?: { passed: boolean; tests: number | null }): CiGap {
  const tests = testPaths.filter((t) => /\.(m?js|ts)$/.test(t) && !/culprit-repro/.test(t));
  const code = new Map(tests.map((t) => [t, read(t) ?? '']));
  const scored = tests.map((t) => {
    const imp = imports(t, code.get(t)!, read);
    const score = 2 * imp.filter((f) => changed.includes(f)).length + imp.filter((f) => stackFiles.includes(f)).length;
    return { path: t, imports: imp, score };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  const closest = scored[0] ? { path: scored[0].path, imports: scored[0].imports.filter((f) => changed.includes(f) || stackFiles.includes(f)) } : undefined;

  const allowances: Allowance[] = [];
  const lines = (file: string) => (code.get(file) ?? read(file) ?? '').split('\n');
  // Tolerances in the closest test and the helpers it imports.
  if (closest) {
    const helpers = scored[0].imports.filter((f) => tests.includes(f) || /(^|\/)(test|tests|__tests__)\//.test(f));
    for (const file of [closest.path, ...helpers]) {
      const i = lines(file).findIndex((l) => TOLERANCE.test(l));
      if (i >= 0) allowances.push({ kind: 'tolerance', file, line: i + 1, code: lines(file)[i].trim(), note: `${file === closest.path ? 'This test' : `A helper it uses (${file})`} accepts a difference instead of an exact value` });
    }
  }
  // Stubs that replace a function on the production stack, in any test.
  const fns = stackFns.map((f) => f.toLowerCase()).filter((f) => f.length > 2);
  for (const file of tests) {
    const ls = lines(file);
    const i = ls.findIndex((l) => STUB.test(l) && fns.some((f) => l.toLowerCase().includes(f)));
    if (i < 0) continue;
    const fn = fns.find((f) => ls[i].toLowerCase().includes(f))!;
    allowances.push({ kind: 'stub', file, line: i + 1, code: ls[i].trim(), note: `replaces ${fn}, which is on the production stack, so the real ${fn} never runs in this test` });
  }

  const parts: string[] = [];
  if (suite) parts.push(`The existing suite ${suite.passed ? 'passed' : 'failed'} on the failing deploy${suite.tests != null ? ` (${suite.tests} tests)` : ''}.`);
  if (closest) parts.push(`Closest existing test: ${closest.path}, which imports ${closest.imports.join(', ')}.`);
  else parts.push(`No existing test imports ${[...new Set([...changed, ...stackFiles])].join(', ')}.`);
  for (const a of allowances) parts.push(`${a.file}:${a.line} ${a.note}: \`${a.code.slice(0, 160)}\``);
  if (closest && !allowances.length) parts.push('Its code shows no tolerance or stub on the failing path; it does not exercise the failing case.');
  return { suite, closest, allowances, summary: parts.join(' ') };
}
