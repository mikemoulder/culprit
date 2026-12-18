import { HttpError } from './errors.js';

const CODES = {
  WELCOME10: { kind: 'percent', percent: 10 },
  EMBER25: { kind: 'percent', percent: 25 },
  FIVEOFF: { kind: 'fixed', amountCents: 500 },
  FREESHIP: { kind: 'free_shipping' },
};

// Returns the discount for a code, or null when no code was given.
export function lookupDiscount(code) {
  if (code === undefined || code === null || code === '') return null;
  const normalized = String(code).trim().toUpperCase();
  const discount = CODES[normalized];
  if (!discount) throw new HttpError(400, 'invalid_discount', `Unknown discount code "${code}"`);
  return { code: normalized, ...discount };
}
