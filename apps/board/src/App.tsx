import { useEffect, useRef, useState } from 'react';
import { Board } from './components/Board';
import { Lobby } from './components/Lobby';
import { useInvestigation, useInvestigations } from './useInvestigation';

// Routes: #/ (lobby), #/i/<id> (live or finished), #/i/<id>/replay (play back at original pace)
function parse(hash: string) {
  const m = hash.match(/^#\/i\/([\w-]+)(\/replay)?/);
  return { id: m?.[1] ?? null, replay: Boolean(m?.[2]) };
}

export function App() {
  const [route, setRoute] = useState(() => parse(location.hash));
  useEffect(() => {
    const on = () => setRoute(parse(location.hash));
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  const { list, error } = useInvestigations();
  const state = useInvestigation(route.id, route.replay);

  // When a new investigation starts, follow it.
  const seen = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (seen.current === null) { if (list.length || !error) seen.current = new Set(list.map((i) => i.id)); return; }
    const fresh = list.find((i) => i.status === 'running' && !seen.current!.has(i.id));
    list.forEach((i) => seen.current!.add(i.id));
    if (fresh) location.hash = `#/i/${fresh.id}`;
  }, [list, error]);

  if (!route.id) return <Lobby list={list} error={error} onOpen={(id) => (location.hash = `#/i/${id}`)} />;
  return <Board s={state} summary={list.find((i) => i.id === route.id)} onBack={() => (location.hash = '#/')} />;
}
