import { config } from './config.js';
import { findProduct } from './catalog.js';
import { lookupDiscount } from './discounts.js';
import { HttpError } from './errors.js';

// All money values are integer cents. Rounding happens once per component.

export function resolveLines(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new HttpError(400, 'empty_cart', 'Cart is empty');
  }
  return items.map(({ sku, qty }) => {
    const product = findProduct(sku);
    if (!product) throw new HttpError(400, 'unknown_sku', `Unknown SKU ${sku}`);
    if (!Number.isInteger(qty) || qty < 1) throw new HttpError(400, 'bad_qty', `Bad quantity for ${sku}`);
    if (qty > product.stock) throw new HttpError(409, 'out_of_stock', `Only ${product.stock} left of ${sku}`);
    return { sku, qty, unitCents: product.priceCents, lineCents: product.priceCents * qty };
  });
}

export function taxRate(region) {
  const rate = config.taxRates[region];
  if (rate === undefined) throw new HttpError(400, 'unsupported_region', `We don't ship to ${region} yet`);
  return rate;
}

export function quote({ items, discountCode, region }) {
  const lines = resolveLines(items);
  const discount = lookupDiscount(discountCode);
  const subtotalCents = lines.reduce((sum, l) => sum + l.lineCents, 0);

  let discountCents = 0;
  if (discount?.kind === 'percent') discountCents = Math.round((subtotalCents * discount.percent) / 100);
  if (discount?.kind === 'fixed') discountCents = Math.min(discount.amountCents, subtotalCents);

  const taxableCents = subtotalCents - discountCents;
  const taxCents = Math.round(taxableCents * taxRate(region));

  const freeShipping = discount?.kind === 'free_shipping' || taxableCents >= config.freeShippingThresholdCents;
  const shippingCents = freeShipping ? 0 : config.shippingFlatCents;

  const totalCents = taxableCents + taxCents + shippingCents;
  return { lines, discount, subtotalCents, discountCents, taxCents, shippingCents, totalCents, currency: config.currency };
}
