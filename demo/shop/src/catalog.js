// Product catalog. All prices are integer cents.
export const products = [
  { sku: 'MUG-EMBER', name: 'Ember Mug', priceCents: 1899, stock: 120 },
  { sku: 'TEE-SPARK', name: 'Spark Tee', priceCents: 2450, stock: 80 },
  { sku: 'CAP-FLARE', name: 'Flare Cap', priceCents: 2199, stock: 45 },
  { sku: 'STK-PACK', name: 'Sticker Pack', priceCents: 499, stock: 500 },
  { sku: 'HOOD-BLAZE', name: 'Blaze Hoodie', priceCents: 5995, stock: 30 },
  { sku: 'NOTE-CINDER', name: 'Cinder Notebook', priceCents: 1275, stock: 200 },
];

const bySku = new Map(products.map((p) => [p.sku, p]));

export function findProduct(sku) {
  return bySku.get(sku) ?? null;
}
