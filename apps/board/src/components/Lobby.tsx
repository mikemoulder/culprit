import { ScanSearch, Play, Clock, TriangleAlert, LoaderCircle } from 'lucide-react';
import { useState } from 'react';
import type { Summary } from '../types';

const ICON = { size: 14, strokeWidth: 1.5 } as const;

export function Lobby({ list, error, onOpen }: { list: Summary[]; error: string | null; onOpen: (id: string, replay?: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const simulate = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await fetch('/api/demo/incident', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scenario: 'rounding' }) });
      if (!r.ok) throw new Error((await r.json()).error ?? `Server replied ${r.status}`);
      setMsg('Deploying a bad commit to the Ember Goods shop. The board opens when the alert fires.');
    } catch (e) {
      setMsg((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <div className="lobby">
      <header className="topbar">
        <div className="wordmark"><ScanSearch size={18} strokeWidth={1.6} /> Culprit</div>
        <div className="crumbs"><span>/</span><b>ember-goods</b><span>/</span><b>production</b></div>
        <div className="spacer" />
        {error ? <span className="banner"><TriangleAlert {...ICON} /> {error}</span> : <span className="live"><span className="dot" /> Watching for alerts</span>}
      </header>
      <div className="lobby-body">
        <div>
          <div className="label" style={{ marginBottom: 16 }}>Incident detective</div>
          <h1>Find the commit that broke production. Prove it. Fix it.</h1>
          <p className="lede">When an alert fires, Culprit reads your logs, deploys and git history, rules out what the evidence rules out, and writes a test that fails on the guilty commit. You get the cause and a fix that already passes your suite.</p>
          <button className="btn lg primary" onClick={simulate} disabled={busy}>
            {busy ? <><LoaderCircle {...ICON} className="spin" /> Waiting for the alert</> : <><Play {...ICON} /> Break checkout on purpose</>}
          </button>
          {msg && <p className="muted" style={{ marginTop: 12, fontSize: 12 }}>{msg}</p>}
          <ol className="steps-list">
            <li>Groups the errors and builds the incident timeline</li>
            <li>Proposes competing causes and eliminates them with evidence</li>
            <li>Writes a test that fails on the guilty commit and passes on its parent</li>
            <li>Ships a fix only after it passes that test and your full suite</li>
          </ol>
        </div>
        <div className="history">
          <div className="history-head"><Clock {...ICON} /><span className="label">Past incidents</span></div>
          {list.length === 0 ? (
            <div className="empty">No incidents yet. Break checkout on purpose to watch an investigation.</div>
          ) : (
            <ul>
              {list.map((i) => (
                <li key={i.id}>
                  <a href={`#/i/${i.id}`} onClick={(e) => { e.preventDefault(); onOpen(i.id); }}>
                    <span className="t">{i.alert.title}</span>
                    <span className="m">{i.status === 'running' ? 'investigating' : i.status === 'failed' ? 'stopped' : `${i.confidence} · ${i.guilty ?? 'no commit'}`}</span>
                    <span className="m">{new Date(i.startedAt).toLocaleString('en-GB', { hour12: false })}</span>
                    <span className="m">{i.durationMs ? `${(i.durationMs / 1000).toFixed(1)}s` : ''}</span>
                  </a>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
