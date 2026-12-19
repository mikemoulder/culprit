import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { products } from './catalog.js';
import { quote } from './pricing.js';
import { checkout } from './checkout.js';
import { HttpError, PaymentError } from './errors.js';
import { log, errorFields, inputShape } from './logger.js';

async function readJson(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  try {
    const parsed = body ? JSON.parse(body) : {};
    req.inputShape = inputShape(parsed);
    return parsed;
  } catch {
    throw new HttpError(400, 'bad_json', 'Request body is not valid JSON');
  }
}

function send(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

const routes = {
  'GET /health': async () => [200, { ok: true }],
  'GET /products': async () => [200, { products }],
  'POST /quote': async (req) => [200, quote(await readJson(req))],
  'POST /checkout': async (req) => [201, await checkout(await readJson(req))],
};

export const server = createServer(async (req, res) => {
  const requestId = randomUUID().slice(0, 8);
  const route = `${req.method} ${req.url?.split('?')[0]}`;
  const started = performance.now();
  const handler = routes[route];
  try {
    if (!handler) throw new HttpError(404, 'not_found', `No route ${route}`);
    const [status, payload] = await handler(req);
    send(res, status, payload);
    log('info', 'request', { requestId, route, status, ms: Math.round(performance.now() - started), input: req.inputShape });
  } catch (err) {
    const status = err instanceof HttpError ? err.status : err instanceof PaymentError ? 502 : 500;
    send(res, status, { error: err.code ?? 'internal', message: status >= 500 ? 'Something went wrong' : err.message, requestId });
    log(status >= 500 ? 'error' : 'warn', 'request', {
      requestId, route, status, ms: Math.round(performance.now() - started), input: req.inputShape, ...errorFields(err),
    });
  }
});

if (import.meta.url === `file://${process.argv[1]}`) {
  server.listen(config.port, () => log('info', 'server.started', { port: config.port }));
}
