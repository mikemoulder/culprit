// Runtime configuration, read from the environment at startup.
function intFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n)) throw new Error(`config: ${name} must be an integer, got "${raw}"`);
  return n;
}

export const config = {
  port: intFromEnv('PORT', 4100),
  currency: 'USD',
  shippingFlatCents: intFromEnv('SHIPPING_FLAT_CENTS', 599),
  freeShippingThresholdCents: intFromEnv('FREE_SHIPPING_THRESHOLD', 5000),
  taxRates: {
    'US-CA': 0.0725,
    'US-NY': 0.08875,
    'US-TX': 0.0625,
    'EU-DE': 0.19,
    UK: 0.2,
  },
};
