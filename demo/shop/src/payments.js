import { PaymentError } from './errors.js';

// Simulated payment gateway client. Like real gateways (Stripe, Adyen), it only
// accepts amounts as a positive integer number of the currency's minor unit.
export async function charge({ amountCents, currency, orderId }) {
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new PaymentError(
      'invalid_amount',
      `Gateway rejected charge for ${orderId}: amount must be a positive integer in minor units, got ${amountCents}`,
    );
  }
  if (currency !== 'USD') throw new PaymentError('unsupported_currency', `Unsupported currency ${currency}`);
  await new Promise((r) => setTimeout(r, 5));
  return { chargeId: `ch_${orderId}`, amountCents, currency, status: 'succeeded' };
}
