import { appendFileSync } from 'node:fs';

// Structured JSON-lines logger. Writes to LOG_FILE when set, else stdout.
const file = process.env.LOG_FILE;
const release = process.env.RELEASE_SHA ?? 'dev';

export function log(level, event, fields = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, event, release, ...fields });
  if (file) appendFileSync(file, line + '\n');
  else console.log(line);
}

export function errorFields(err) {
  return { error: { name: err.name, code: err.code, message: err.message, stack: err.stack } };
}
