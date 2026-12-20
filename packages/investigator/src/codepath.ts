// Which repository files a production stack trace runs through, and which files those import.
//
// Both answers can be incomplete, and incomplete must stay "unknown": a commit may be ruled out for
// not being on the failing path only when every app frame maps to exactly one tracked file and every
// import from those files resolves.
import { posix } from 'node:path';

/** Code files Node runs: .js .cjs .mjs .ts .cts .mts .jsx .tsx */
export const CODE_FILE = /\.[cm]?[jt]sx?$/;
/** Built output: frames here point at generated code, not the source a commit changes. */
const COMPILED_DIR = /(^|\/)(dist|build|out|\.next|\.output)\//;

export interface StackPath {
  /** Tracked files on the stack, innermost first. */
  files: string[];
  /** App frames seen (node internals and node_modules excluded). */
  frames: number;
  /** Frame paths that match no tracked file. */
  unmapped: string[];
  /** Frame paths that match several tracked files equally well. */
  ambiguous: { path: string; candidates: string[] }[];
  /** Frame paths in built output (dist/, build/...), which are not the source a commit changes. */
  compiled: string[];
  /** True only when every app frame mapped to exactly one source file. */
  complete: boolean;
}

/** Absolute file paths of the stack's frames, innermost first, without node internals or node_modules. */
export function framePaths(stack: string | undefined): string[] {
  if (!stack) return [];
  const out: string[] = [];
  for (const m of stack.matchAll(/\(?(?:file:\/\/)?(\/[^\s():]+\.[cm]?[jt]sx?):\d+(?::\d+)?\)?/g)) {
    const p = m[1];
    if (p.includes('/node_modules/')) continue;
    out.push(p);
  }
  return out;
}

/**
 * Map each frame to the tracked file whose path shares the longest run of trailing segments with it
 * (/srv/app/lib/quote.js → lib/quote.js; /srv/app/src/h.js → packages/api/src/h.js). A tie is ambiguous.
 */
export function mapStack(stack: string | undefined, tracked: string[]): StackPath {
  const byBase = new Map<string, string[]>();
  for (const f of tracked) {
    if (!CODE_FILE.test(f)) continue;
    const b = f.slice(f.lastIndexOf('/') + 1);
    (byBase.get(b) ?? byBase.set(b, []).get(b)!).push(f);
  }
  const res: StackPath = { files: [], frames: 0, unmapped: [], ambiguous: [], compiled: [], complete: false };
  const seen = new Set<string>();
  for (const abs of framePaths(stack)) {
    if (seen.has(abs)) continue;
    seen.add(abs);
    res.frames++;
    const segs = abs.split('/').filter(Boolean);
    const cands = byBase.get(segs.at(-1)!) ?? [];
    let best = 0, top: string[] = [];
    for (const f of cands) {
      const fs = f.split('/');
      let k = 0;
      while (k < fs.length && k < segs.length && fs[fs.length - 1 - k] === segs[segs.length - 1 - k]) k++;
      if (k > best) { best = k; top = [f]; } else if (k === best) top.push(f);
    }
    if (!top.length) { (COMPILED_DIR.test(abs) ? res.compiled : res.unmapped).push(abs); continue; }
    if (top.length > 1) { res.ambiguous.push({ path: abs, candidates: top }); continue; }
    if (COMPILED_DIR.test(top[0])) { res.compiled.push(abs); continue; }
    if (!res.files.includes(top[0])) res.files.push(top[0]);
  }
  res.complete = res.frames > 0 && !res.unmapped.length && !res.ambiguous.length && !res.compiled.length;
  return res;
}

/** Why the failing path is not fully known, in one clause; null when it is. */
export function pathGap(p: StackPath): string | null {
  if (p.complete) return null;
  if (!p.frames) return 'the stack trace names no file (no stack, or only Node internals and node_modules)';
  if (!p.files.length && p.compiled.length && !p.unmapped.length && !p.ambiguous.length) return `the stack trace runs through built output (${p.compiled[0]}) that cannot be mapped to source without source maps`;
  if (!p.files.length && !p.ambiguous.length && !p.compiled.length) return `the stack trace names no file in this repository (${p.unmapped[0]})`;
  const parts: string[] = [];
  if (p.unmapped.length) parts.push(`${p.unmapped.length} frame${p.unmapped.length === 1 ? '' : 's'} outside the repository (${p.unmapped[0]})`);
  if (p.ambiguous.length) parts.push(`${p.ambiguous[0].path} matches ${p.ambiguous[0].candidates.join(' and ')}`);
  if (p.compiled.length) parts.push(`built output that cannot be mapped (${p.compiled[0]})`);
  return `part of the stack trace cannot be mapped: ${parts.join('; ')}`;
}

// ── imports ─────────────────────────────────────────────────────────────────

const SPEC = [
  /\bimport\s+(?:type\s+)?(?:[\w*\s{},$]+?\s+from\s+)?['"]([^'"\n]+)['"]/g, // import x from 'a'; import 'a'; import { a } from 'a'
  /\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s+from\s+['"]([^'"\n]+)['"]/g, // re-exports
  /\brequire\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g,
  /\bimport\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g,
];
const DYNAMIC = /\b(?:require|import)\s*\(\s*(?!['"\s)])/;

/** Module specifiers in a source file, and whether it loads modules by computed names. */
export function specifiers(src: string): { specs: string[]; dynamic: boolean } {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');
  const specs = new Set<string>();
  for (const re of SPEC) for (const m of code.matchAll(re)) specs.add(m[1]);
  return { specs: [...specs], dynamic: DYNAMIC.test(code) };
}

const EXTS = ['.js', '.cjs', '.mjs', '.ts', '.cts', '.mts', '.jsx', '.tsx', '.json'];
const TS_FOR = { '.js': ['.ts', '.tsx'], '.cjs': ['.cts'], '.mjs': ['.mts'], '.jsx': ['.tsx'] } as Record<string, string[]>;

/** The tracked file a relative specifier loads, or null. */
export function resolveSpec(from: string, spec: string, tracked: Set<string>): string | null {
  const base = posix.normalize(posix.join(posix.dirname(from), spec));
  const tries = [base, ...EXTS.map((e) => base + e), ...EXTS.map((e) => `${base}/index${e}`)];
  const ext = posix.extname(base);
  for (const alt of TS_FOR[ext] ?? []) tries.push(base.slice(0, -ext.length) + alt); // TypeScript ESM: './a.js' is a.ts
  return tries.find((t) => tracked.has(t)) ?? null;
}

export interface ImportReach {
  /** File → how many imports away from the stack it is (0: on the stack). */
  reach: Map<string, number>;
  /** Why the graph is incomplete; empty when every import resolved within the bound. */
  unresolved: string[];
  depth: number;
  /** File → the file whose import first reached it (absent for the stack files themselves). */
  via: Map<string, string>;
}

/** The import chain from a stack file to `file`, as importReach found it: [stack file, ..., file]. */
export function importChain(r: ImportReach, file: string): string[] {
  const chain = [file];
  for (let f = r.via.get(file); f !== undefined && chain.length <= r.reach.size; f = r.via.get(f)) chain.unshift(f);
  return chain;
}

/**
 * Files reachable from the stack files through imports, up to `maxDepth` levels and `maxFiles` files.
 * Relative imports must resolve to tracked files. Bare imports of npm packages are outside the repo and
 * ignored; bare imports that name a package of this repository (a workspace), path aliases and
 * computed requires leave the graph unresolved.
 */
export function importReach(read: (p: string) => string | null, tracked: string[], roots: string[], workspaces: string[], maxDepth = 4, maxFiles = 200): ImportReach {
  const all = new Set(tracked);
  const reach = new Map<string, number>(roots.map((r) => [r, 0]));
  const unresolved: string[] = [];
  const via = new Map<string, string>();
  let frontier = [...roots];
  let depth = 0;
  while (frontier.length && depth < maxDepth) {
    const next: string[] = [];
    for (const f of frontier) {
      if (!CODE_FILE.test(f)) continue;
      const src = read(f);
      if (src === null) { unresolved.push(`${f} could not be read`); continue; }
      const { specs, dynamic } = specifiers(src);
      if (dynamic) unresolved.push(`${f} loads a module by a computed name`);
      for (const s of specs) {
        let target: string | null = null;
        if (s.startsWith('.')) {
          target = resolveSpec(f, s, all);
          if (!target) { unresolved.push(`${f} imports ${s}, which is not a tracked file`); continue; }
        } else if (s.startsWith('node:')) continue;
        else if (/^[@~#]\//.test(s) || s.startsWith('#')) { unresolved.push(`${f} imports ${s} through a path alias`); continue; }
        else {
          const pkg = s.startsWith('@') ? s.split('/').slice(0, 2).join('/') : s.split('/')[0];
          if (workspaces.includes(pkg)) unresolved.push(`${f} imports ${pkg}, a package of this repository`);
          continue;
        }
        if (!reach.has(target)) {
          reach.set(target, depth + 1);
          via.set(target, f);
          next.push(target);
          if (reach.size >= maxFiles) { unresolved.push(`more than ${maxFiles} files are imported`); return { reach, unresolved, depth: depth + 1, via }; }
        }
      }
    }
    frontier = next;
    depth++;
  }
  // The files at the bound were reached but not read: the graph is incomplete only if they import more.
  if (frontier.some((f) => { const src = CODE_FILE.test(f) ? read(f) : ''; if (src === null) return true; const sp = specifiers(src); return sp.dynamic || sp.specs.some((x) => x.startsWith('.') || x.startsWith('#') || /^[@~]\//.test(x)); })) unresolved.push(`imports go deeper than ${maxDepth} levels`);
  return { reach, unresolved, depth, via };
}

/** Names of the packages in this repository (from every tracked package.json), for workspace imports. */
export function workspaceNames(read: (p: string) => string | null, tracked: string[]): string[] {
  const names: string[] = [];
  for (const f of tracked.filter((x) => /(^|\/)package\.json$/.test(x) && !x.includes('node_modules/'))) {
    try { const n = JSON.parse(read(f) ?? '{}').name; if (typeof n === 'string') names.push(n); } catch {}
  }
  return names;
}

/** Changes that cannot alter what production runs: documentation and tests only. */
const DOC_FILE = /\.(md|mdx|markdown|txt|rst|adoc)$|(^|\/)(LICENSE|LICENCE|CHANGELOG|AUTHORS|CODEOWNERS|CONTRIBUTING)(\.[\w]+)?$|(^|\/)docs?\/[^/]+\.(md|mdx|png|jpe?g|svg|gif)$/i;
export const isDocFile = (f: string) => DOC_FILE.test(f);
