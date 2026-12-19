// Scenario: a config refactor makes currency overridable for an EU launch, but the default is
// lowercase. The gateway only accepts ISO 4217 uppercase codes, so every charge is rejected.
// Existing tests stub the gateway in checkout and pass 'USD' explicitly to charge(), so CI is green.
export const scenario = {
  id: 'currency',
  title: 'Checkout failing: payment gateway rejects currency',
  commits: [
    {
      author: 'Marco Rossi <marco@embergoods.dev>',
      guilty: true,
      message: 'config: allow overriding store currency via env for EU launch\n\nThe EU storefront will run the same build with CURRENCY=eur.',
      edit(files) {
        files['src/config.js'] = files['src/config.js'].replace(
          "  currency: 'USD',",
          "  currency: process.env.CURRENCY ?? 'usd',",
        );
      },
    },
  ],
};
