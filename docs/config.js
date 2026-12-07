// Налаштування веб-застосунку.

// Імʼя вашого Telegram-бота без «@» (напр. 'svitlo_khm_bot'). Якщо задано, застосунок покаже посилання на бота.
// Порожній рядок: не показувати.
export const TELEGRAM_BOT = '';

// Власний сервер (папка worker/, безкоштовний Cloudflare Worker), напр. 'https://svitlo.<ваш-субдомен>.workers.dev'.
// Він надсилає push-сповіщення, навіть коли застосунок закрито (на iPhone теж), і завантажує для застосунку
// сторінки hoe.com.ua та новинних сайтів. Порожній рядок: сервера немає, застосунок працює через LIVE_RELAY.
export const SERVER_URL = 'https://svitlo.sitessssssss.workers.dev';

// Публічний ключ сервера для push-сповіщень (VAPID). Його друкує `npm run keys` у папці worker/.
export const VAPID_PUBLIC_KEY = 'BFkmFnt6rx2Xc0eyx_G-HeYIRaqsTy5aF1072gtaDQzFmRMGCNyznwixUZzoEes8xtyo5pkEVi62b_nrBvus9ik';

// Публічний посередник, через який браузер читає чужі сайти, якщо SERVER_URL не задано: напряму сайти цього
// не дозволяють (немає CORS). Це Jina Reader: без реєстрації, до 20 запитів на хвилину з однієї IP-адреси,
// а Telegram він інколи тимчасово блокує. Порожній рядок вимикає його.
export const LIVE_RELAY = 'https://r.jina.ai/';
