// Scenario: an innocent deploy during a payment provider outage. The provider (a separate
// process) starts returning 503s while the previous release is still serving; a harmless
// checkout change ships moments later. The errors line up with the deploy, but no commit is
// guilty: Culprit should say so, name the outage as the leading explanation, and open no PR.
export const scenario = {
  id: 'payment-outage',
  title: 'Checkout failing: payment errors spiking',
  outage: { mode: 'error', leadSeconds: 4 },
  commits: [
    {
      author: 'Marco Rossi <marco@embergoods.dev>',
      message: 'checkout: pass the region to the payment client for fraud scoring\n\nThe provider uses it to score risk. Unused by our client for now.',
      edit(files) {
        files['src/checkout.js'] = files['src/checkout.js'].replace(
          'const payment = await chargeFn({ amountCents: q.totalCents, currency: q.currency, orderId });',
          'const payment = await chargeFn({ amountCents: q.totalCents, currency: q.currency, orderId, region });',
        );
      },
    },
  ],
};
