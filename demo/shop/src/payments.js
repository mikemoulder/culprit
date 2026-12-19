import { PaymentError } from './errors.js';
import { log } from './logger.js';

// Payment gateway client. Like real gateways (Stripe, Adyen), the provider only accepts
// amounts as a positive integer number of the currency's minor unit, so we check first.
// In production the provider is a separate HTTP service (PAYMENT_GATEWAY_URL); without it,
// for local development and tests, charges are simulated in-process.
const GATEWAY = process.env.PAYMENT_GATEWAY_URL;
const TIMEOUT_MS = Number(process.env.PAYMENT_TIMEOUT_MS ?? 2000);

export async function charge({ amountCents, currency, orderId }) {
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new PaymentError(
      'invalid_amount',
      `Gateway rejected charge for ${orderId}: amount must be a positive integer in minor units, got ${amountCents}`,
    );
  }
  if (currency !== 'USD') throw new PaymentError('unsupported_currency', `Unsupported currency ${currency}`);
  if (!GATEWAY) {
    await new Promise((r) => setTimeout(r, 5));
    return { chargeId: `ch_${orderId}`, amountCents, currency, status: 'succeeded' };
  }
  const started = performance.now();
  let res;
  try {
    res = await fetch(`${GATEWAY}/charges`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': orderId },
      body: JSON.stringify({ amount: amountCents, currency, reference: orderId }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const ms = Math.round(performance.now() - started);
    const timedOut = err.name === 'TimeoutError';
    log('warn', 'upstream', { upstream: { service: 'payments', ms, error: timedOut ? 'timeout' : err.cause?.code ?? err.name } });
    throw new PaymentError(timedOut ? 'gateway_timeout' : 'gateway_unreachable',
      timedOut ? `Payment provider did not respond within ${TIMEOUT_MS}ms for ${orderId}` : `Payment provider unreachable for ${orderId}`);
  }
  const ms = Math.round(performance.now() - started);
  log(res.ok ? 'info' : 'warn', 'upstream', { upstream: { service: 'payments', status: res.status, ms } });
  if (!res.ok) throw new PaymentError('gateway_unavailable', `Payment provider returned ${res.status} for ${orderId}`);
  const body = await res.json();
  return { chargeId: body.id, amountCents, currency, status: body.status };
}
