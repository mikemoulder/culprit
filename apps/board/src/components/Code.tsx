import type { ReactNode } from 'react';

const KEYWORDS = new Set(['import', 'from', 'export', 'const', 'let', 'var', 'function', 'return', 'await', 'async', 'if', 'else', 'for', 'of', 'new', 'throw', 'try', 'catch', 'true', 'false', 'null', 'undefined', 'test', 'assert']);
const TOKEN = /(\/\/.*$|\/\*[\s\S]*?\*\/)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`)|(\b\d[\d_.]*\b)|([A-Za-z_$][\w$]*)|([^\sA-Za-z_$\d'"`/]+|\/)/gm;

/** Monochrome syntax: meaning by weight and value, never by hue. */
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

export function CodeBlock({ code }: { code: string }) {
  const lines = code.replace(/\n$/, '').split('\n');
  return (
    <pre className="code" aria-label="Reproducing test">
      {lines.map((l, i) => (
        <div className="ln" key={i}><i>{i + 1}</i><span>{highlight(l)}</span></div>
      ))}
    </pre>
  );
}

export function DiffBlock({ diff }: { diff: string }) {
  const lines = diff.split('\n').filter((l) => !/^(diff --git|index |--- |\+\+\+ )/.test(l));
  return (
    <pre className="code diff" aria-label="Fix diff">
      {lines.map((l, i) => {
        const kind = l.startsWith('@@') ? 'hunk' : l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : '';
        const mark = kind === 'add' ? '+' : kind === 'del' ? '−' : '';
        const body = kind === 'hunk' ? l.replace(/^@@.*?@@\s?/, '') : l.slice(1);
        return (
          <div className={`ln ${kind}`} key={i}>
            <i>{mark}</i>
            <span>{kind === 'hunk' ? <span className="tok-c">{body || '⋯'}</span> : highlight(body)}</span>
          </div>
        );
      })}
    </pre>
  );
}
