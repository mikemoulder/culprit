#!/usr/bin/env node
// A stand-in payment provider for the demo, run as its own process. It accepts charges, and
// can be told to fail (HTTP 503) or hang (no response) to stage a real provider outage.
//   POST /charges        create a charge
//   POST /__mode         {"mode":"ok"|"error"|"timeout"}  (demo control, localhost only)
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';

const PORT = Number(process.env.GATEWAY_PORT ?? 4101);
let mode = process.env.GATEWAY_MODE ?? 'ok';

const read = async (req) => { let b = ''; for await (const c of req) b += c; return b ? JSON.parse(b) : {}; };
const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

createServer(async (req, res) => {
  try {
    if (req.method === 'POST' && req.url === '/__mode') {
      mode = (await read(req)).mode ?? 'ok';
      return send(res, 200, { mode });
    }
    if (req.method === 'POST' && req.url === '/charges') {
      const body = await read(req);
      if (mode === 'timeout') return; // never answer: the client times out
      if (mode === 'error') return send(res, 503, { error: 'service_unavailable', message: 'Upstream acquirer is not responding' });
      if (!Number.isInteger(body.amount) || body.amount <= 0) return send(res, 400, { error: 'invalid_amount' });
      return send(res, 201, { id: `ch_${randomUUID().slice(0, 12)}`, status: 'succeeded', amount: body.amount });
    }
    send(res, 404, { error: 'not_found' });
  } catch (err) {
    send(res, 500, { error: 'internal', message: err.message });
  }
}).listen(PORT, '127.0.0.1', () => console.log(`gateway on http://127.0.0.1:${PORT} (mode ${mode})`));
