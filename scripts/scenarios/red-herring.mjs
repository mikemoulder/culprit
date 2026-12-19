// Scenario: two commits ship in one deploy. A harmless catalog rename (which touches a file the
// failing request path imports) and the discount null bug. Correlation alone cannot separate
// them; Culprit has to bisect with its repro test.
import { editDiscounts } from './discount-null.mjs';

export const scenario = {
  id: 'red-herring',
  title: 'Checkout errors after the winter catalog release',
  commits: [
    {
      author: 'Lena Fischer <lena@embergoods.dev>',
      guilty: true,
      message: 'discounts: normalize codes from mobile clients\n\nThe apps send codes with stray whitespace and mixed case.\nNormalize once at the boundary.',
      edit: editDiscounts,
    },
    {
      author: 'Sam Okafor <sam@embergoods.dev>',
      message: 'catalog: rename products for the winter catalog',
      edit(files) {
        files['src/catalog.js'] = files['src/catalog.js']
          .replace("name: 'Ember Mug'", "name: 'Ember Mug, 12 oz'")
          .replace("name: 'Spark Tee'", "name: 'Spark Tee, Winter Edition'")
          .replace("name: 'Blaze Hoodie'", "name: 'Blaze Hoodie, Heavyweight'");
      },
    },
  ],
};
