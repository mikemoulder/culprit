import { randomUUID } from 'node:crypto';
import { quote } from './pricing.js';
import { charge } from './payments.js';

export async function checkout({ items, discountCode, region }, { chargeFn = charge } = {}) {
  const orderId = `ord_${randomUUID().slice(0, 8)}`;
  const q = quote({ items, discountCode, region });
  const payment = await chargeFn({ amountCents: q.totalCents, currency: q.currency, orderId });
  return { orderId, ...q, payment };
}
