// Scenario: a "readability" refactor moves pricing math to floating-point dollars.
// Existing tests tolerate +/-1 cent and stub the payment gateway, so CI stays green.
// In production the gateway rejects non-integer amounts and checkouts fail with 502s.
export const scenario = {
  id: 'rounding',
  title: 'Checkout failing: payment gateway rejects amounts',
  commits: [
    {
      author: 'Priya Natarajan <priya@embergoods.dev>',
      guilty: true,
      message: 'refactor(pricing): compute totals in dollars for readability\n\nWorking in cents everywhere made the pricing code hard to review.\nConvert to dollars once, do the math, convert back at the end.',
      edit(files) {
        files['src/pricing.js'] = files['src/pricing.js'].replace(
          /export function quote\([\s\S]*$/,
          `const toDollars = (cents) => cents / 100;
const toCents = (dollars) => dollars * 100;

export function quote({ items, discountCode, region }) {
  const lines = resolveLines(items);
  const discount = lookupDiscount(discountCode);
  const subtotal = lines.reduce((sum, l) => sum + toDollars(l.lineCents), 0);

  let discountAmount = 0;
  if (discount?.kind === 'percent') discountAmount = subtotal * (discount.percent / 100);
  if (discount?.kind === 'fixed') discountAmount = Math.min(toDollars(discount.amountCents), subtotal);

  const taxable = subtotal - discountAmount;
  const tax = taxable * taxRate(region);

  const freeShipping = discount?.kind === 'free_shipping' || toCents(taxable) >= config.freeShippingThresholdCents;
  const shipping = freeShipping ? 0 : toDollars(config.shippingFlatCents);

  const total = taxable + tax + shipping;
  return {
    lines,
    discount,
    subtotalCents: toCents(subtotal),
    discountCents: toCents(discountAmount),
    taxCents: toCents(tax),
    shippingCents: toCents(shipping),
    totalCents: toCents(total),
    currency: config.currency,
  };
}
`,
        );
      },
    },
  ],
};
