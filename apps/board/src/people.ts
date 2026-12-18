// Fictional Ember Goods teammates. Portraits: Unsplash License, see public/people/CREDITS.md.
const PORTRAITS: Record<string, string> = {
  'Priya Natarajan': '/people/priya.jpg',
  'Sam Okafor': '/people/sam.jpg',
  'Lena Fischer': '/people/lena.jpg',
  'Marco Rossi': '/people/marco.jpg',
};

export function portrait(name?: string): string | null {
  return name ? PORTRAITS[name] ?? null : null;
}

export function initials(name?: string): string {
  return (name ?? '?').split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase();
}
