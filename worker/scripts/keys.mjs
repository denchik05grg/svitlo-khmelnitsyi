// Створює ключі VAPID для push-сповіщень. Запуск: npm run keys (у папці worker/)
//   публічний ключ → docs/config.js (VAPID_PUBLIC_KEY) і wrangler.toml (VAPID_PUBLIC_KEY)
//   приватний ключ → файл .dev.vars (не потрапляє в git), звідти: npx wrangler secret put VAPID_PRIVATE_JWK
import { existsSync, writeFileSync } from 'node:fs';
import { generateVapidKeys } from '../src/webpush.js';

const file = new URL('../.dev.vars', import.meta.url);
if (existsSync(file) && !process.argv.includes('--force')) {
  console.error('Файл .dev.vars уже є: ключі створено раніше. Нові ключі зламають наявні підписки. Якщо все ж треба: npm run keys -- --force');
  process.exit(1);
}
const { publicKey, privateJwk } = await generateVapidKeys();
writeFileSync(file, `VAPID_PRIVATE_JWK=${privateJwk}\n`);
console.log(`Публічний ключ (VAPID_PUBLIC_KEY):\n${publicKey}\n\nПриватний ключ записано у worker/.dev.vars`);
