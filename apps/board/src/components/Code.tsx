import type { ReactNode } from 'react';

const KEYWORDS = new Set(['import', 'from', 'export', 'const', 'let', 'var', 'function', 'return', 'await', 'async', 'if', 'else', 'for', 'of', 'new', 'throw', 'try', 'catch', 'true', 'false', 'null', 'undefined', 'test', 'assert']);
const TOKEN = /(\/\/.*$|\/\*[\s\S]*?\*\/)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`)|(\b\d[\d_.]*\b)|([A-Za-z_$][\w$]*)|([^\sA-Za-z_$\d'"`/]+|\/)/gm;

/** Quiet syntax: meaning by weight and value. Hue is reserved for pass and fail (DESIGN.md). */
export function highlight(line: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of line.matchAll(TOKEN)) {
    if (m.index! > last) out.push(line.slice(last, m.index));
    const [text, comment, str, num, word] = m;
    const cls = comment ? 'tok-c' : str ? 'tok-s' : num ? 'tok-n' : word ? (KEYWORDS.has(word) ? 'tok-k' : undefined) : 'tok-p';
    out.push(cls ? <span key={m.index} className={cls}>{text}</span> : text);
    last = m.index! + text.length;
  }
  if (last < line.length) out.push(line.slice(last));
  return out;
}

export function CodeBlock({ code, label }: { code: string; label: string }) {
  const lines = code.replace(/\n$/, '').split('\n');
  return (
    <pre className="code" aria-label={label} tabIndex={0}>
      {lines.map((l, i) => (
        <div className="ln" key={i}><i>{i + 1}</i><span>{highlight(l)}</span></div>
      ))}
    </pre>
  );
}

type DiffRow = { kind: 'file'; path: string } | { kind: 'hunk'; text: string } | { kind: 'add' | 'del' | 'ctx'; text: string; old?: number; new?: number };

/** A unified diff as rows with old and new line numbers, read from the hunk headers. */
export function parseDiff(diff: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let o = 0, n = 0;
  for (const l of diff.replace(/\n$/, '').split('\n')) {
    if (l.startsWith('diff --git') || l.startsWith('index ') || l.startsWith('--- ') || l.startsWith('new file') || l.startsWith('deleted file')) continue;
    if (l.startsWith('+++ ')) { rows.push({ kind: 'file', path: l.slice(4).replace(/^b\//, '') }); continue; }
    const h = l.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@\s?(.*)$/);
    if (h) { o = Number(h[1]); n = Number(h[2]); rows.push({ kind: 'hunk', text: l.replace(/\s+$/, '') }); continue; }
    if (l.startsWith('\\')) continue; // "\ No newline at end of file"
    if (l.startsWith('+')) rows.push({ kind: 'add', text: l.slice(1), new: n++ });
    else if (l.startsWith('-')) rows.push({ kind: 'del', text: l.slice(1), old: o++ });
    else rows.push({ kind: 'ctx', text: l.slice(1), old: o++, new: n++ });
  }
  return rows;
}

export function DiffBlock({ diff }: { diff: string }) {
  const rows = parseDiff(diff);
  const added = rows.filter((r) => r.kind === 'add').length, removed = rows.filter((r) => r.kind === 'del').length;
  return (
    <div className="diff">
      <div className="diff-file"><span className="mono">{rows.flatMap((r) => (r.kind === 'file' ? [r.path] : [])).join(', ')}</span><span><b className="tone-pass">+{added}</b> <b className="tone-fail">−{removed}</b></span></div>
      <pre className="code" aria-label={`Fix diff: ${added} lines added, ${removed} removed`} tabIndex={0}>
        {rows.map((r, i) => r.kind === 'file'
          ? null
          : r.kind === 'hunk'
            ? <div className="ln hunk" key={i}><i /><i /><b className="sign" /><span>{r.text}</span></div>
            : (
              <div className={`ln ${r.kind}`} key={i}>
                <i>{r.old ?? ''}</i><i>{r.new ?? ''}</i>
                <b className="sign" aria-label={r.kind === 'add' ? 'added' : r.kind === 'del' ? 'removed' : undefined}>{r.kind === 'add' ? '+' : r.kind === 'del' ? '−' : ''}</b>
                <span>{highlight(r.text)}</span>
              </div>
            ))}
      </pre>
    </div>
  );
}
