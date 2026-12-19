// Runs a CommonJS library the way an edge runtime would (Cloudflare Workers, Vercel Edge): a fresh
// global scope that has globalThis but no Node-only `global`. Loads <repo>/index.js there, calls
// inspect() on request-shaped objects, and prints one JSON line per call with the real outcome.
// Usage (inside bubblewrap): node edge-sim.cjs <repo> <calls>
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const [repo, calls = '1'] = process.argv.slice(2);
const load = (file, ctx) => {
  const src = fs.readFileSync(file, 'utf8');
  const fn = vm.runInContext(`(function (module, exports, require) {${src}\n})`, ctx, { filename: file });
  const module = { exports: {} };
  const req = (id) => (id.startsWith('.') ? load(require.resolve(path.resolve(path.dirname(file), id)), ctx) : require(id));
  fn(module, module.exports, req);
  return module.exports;
};
const ctx = vm.createContext({});
const inspect = load(path.join(repo, 'index.js'), ctx);
for (let i = 0; i < Number(calls); i++) {
  const req = { method: 'POST', url: `/api/orders/${1000 + i}`, headers: { 'content-type': 'application/json' } };
  try {
    inspect(req);
    console.log(JSON.stringify({ ok: true }));
  } catch (err) {
    console.log(JSON.stringify({ ok: false, error: { name: err.name, message: err.message, stack: err.stack } }));
  }
}
