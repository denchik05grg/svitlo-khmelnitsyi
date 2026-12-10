// Відсіювання рекламних добірок знижок (docs/news.js). Запуск: node tests/test_news.mjs
import assert from 'node:assert/strict';
import { AD, isShopping, SHOPPING_GROUPS } from '../docs/news.js';

// Справжні заголовки зі стрічок IGN і The Verge (грудень 2026)
const ads = [
  'Save 65% Off One of the Coolest Desktop Charging Stations for Black Friday',
  'Get a 36V 500W Peak Adult Electric Bike for $212 Shipped With Pre-Christmas Delivery',
  "Save Up to 71% on Nike, New Balance, Saucony, and More in Snipes' Massive Sneaker Sale",
  'Save 30% On the LEGO Gingerbread AT-AT Walker and Score the True Find',
  "Anycubic's Beginner-Friendly 2026 Kobra 4 3D Printer Drops to $137 Shipped and Arrives Before Christmas",
  'Get a New, USA Model Nintendo Switch 2 Console for Less Than $400 Just in Time for the Holidays',
  'AirPods Pro 3 Plummet to $149 at Amazon, Returning to Their Black Friday Price',
  'The Just-Discounted Apple AirPods 5 Noise Canceling Earbuds Is the Best Gift Under $100',
  'Not Sure What Game to Get For a Switch 2 Gamer? Gift a Memory Card Instead and Save 30%',
  "Today’s Best Deals: Assassin's Creed Black Flag Resynced, AirPods, and MTG x Marvel Bundles",
];
const news = [
  'Nintendo Announces Holiday Sale With Discounts on Switch 2 Consoles and Games',
  'Nvidia’s secret deal with Beijing regulators helped Chinese AI labs catch up',
  'The PlayStation 5 is back in stock',
  'Bitcoin falls to $80,000 as markets slide',
  'The New York Times Company is buying Letterboxd for $330 million',
  'Twitch’s new CEO donated more than $160,000 to MAGA-aligned politicians',
  'Is it safe to use a cheap charger on your iPhones?',
];

const tests = {
  'рекламу знижок відкидає'() {
    for (const title of ads) assert.equal(isShopping(title), true, title);
  },
  'схожі на рекламу новини залишає'() {
    for (const title of news) assert.equal(isShopping(title), false, title);
  },
  'рубрики RSS: Deals і Gift Guides'() {
    assert.equal(isShopping('The Verge’s favorite holiday gifts that cost $50 or less', ['Gadgets', 'Gift Guides']), true);
    assert.equal(isShopping('Amazon’s Echo Time is back down to its Black Friday price', ['Deals', 'Gadgets']), true);
    assert.equal(isShopping('Sony confirms PS6 dev kits', ['Gaming', 'Sony']), false);
  },
  'рекламні пости кирилицею відкидає, а схожі новини — ні'() {
    for (const t of ['Реклама', 'Реклама: знижки тижня', '#реклама', 'Матеріал на правах реклами.', 'Партнерський матеріал', 'Партнерская публикация', 'промо', 'erid: 2SDnje']) {
      assert.equal(AD.test(t), true, t);
    }
    for (const t of ['Рада заборонила рекламу азартних ігор', 'Рекламація товару', 'Програма промоутерів', 'Україна і ЄС посилюють партнерські відносини', 'Новий промокод для ветеранів']) {
      assert.equal(AD.test(t), false, t);
    }
  },
  'лише для техніки, ШІ та ігор'() {
    assert.deepEqual([...SHOPPING_GROUPS].sort(), ['ai', 'games', 'tech']);
  },
};

for (const [name, fn] of Object.entries(tests)) {
  fn();
  console.log('ok ', name);
}
