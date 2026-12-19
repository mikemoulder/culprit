// Scenario: discount codes get normalized for mobile clients. The new guard handles undefined
// and '' but not null, which the iOS app sends when the field is cleared. About one checkout
// in seven crashes with a TypeError. Tests cover undefined and '' only, so CI is green.
export const scenario = {
  id: 'discount-null',
  title: 'Checkout errors: 500s on a subset of orders',
  commits: [
    {
      author: 'Lena Fischer <lena@embergoods.dev>',
      guilty: true,
      message: 'discounts: normalize codes from mobile clients\n\nThe apps send codes with stray whitespace and mixed case.\nNormalize once at the boundary.',
      edit: editDiscounts,
    },
  ],
};

export function editDiscounts(files) {
  files['src/discounts.js'] = files['src/discounts.js'].replace(
    /export function lookupDiscount\(code\) \{[\s\S]*$/,
    `const normalize = (code) => code.trim().toUpperCase();

export function lookupDiscount(code) {
  if (code === undefined || code === '') return null;
  const normalized = normalize(code);
  const discount = CODES[normalized];
  if (!discount) throw new HttpError(400, 'invalid_discount', \`Unknown discount code "\${code}"\`);
  return { code: normalized, ...discount };
}
`,
  );
}
