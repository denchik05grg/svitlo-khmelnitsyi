// Service worker: робота офлайн (останній завантажений графік), push-сповіщення від сервера і показ сповіщень на Android.
// Версія застосунку: міняйте разом із ?v=N у index.html та імпортах (тест tests/test_release.mjs звіряє).
// NOTES — коротко, що нового. Відкритий застосунок покаже це в підказці «Вийшла нова версія».
const CACHE = 'gpv-v15';
const NOTES = 'Карта будинків за графіком, поїздки А → Б і прогноз прибуття за свіжими GPS-даними.';
const SHELL = [
  './maps.css', './power-map.js', './city.js', './motion.js', './journey.js', './trip-ui.js',
  './', './index.html', './style.css', './app.js', './logic.js', './parser.js', './config.js', './news.js', './push.js',
  './sources.js', './translate.js', './weather.js', './manifest.webmanifest',
  './transport.js', './arrivals.js', './transport.css', './vendor/leaflet-1.9.4/leaflet.js', './vendor/leaflet-1.9.4/leaflet.css',
  './fonts/onest-cyrillic.woff2', './fonts/onest-latin.woff2',
  './icons/icon.svg', './icons/icon-192.png', './icons/icon-512.png', './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL.map((url) => new Request(url, { cache: 'reload' })))));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => /^gpv-v\d+$/.test(k) && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Спершу мережа, а без інтернету збережена копія. Запити до інших сайтів не чіпаємо.
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname === '/transport' || url.pathname === '/transport/stops') return;
  const cacheKey = url.origin + url.pathname; // без ?t=... щоб не накопичувати копії графіка
  // GitHub Pages дозволяє браузеру 10 хв не перевіряти файли. Після оновлення це змішало б старі й нові модулі,
  // тому завжди питаємо сервер, чи файл змінився.
  const fresh = request.mode === 'navigate' ? fetch(request) : fetch(request, { cache: 'no-cache' });
  event.respondWith(
    fresh
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          event.waitUntil(caches.open(CACHE).then((cache) => cache.put(cacheKey, copy)));
        }
        return response;
      })
      .catch(async () => (await caches.match(cacheKey))
        ?? (request.mode === 'navigate' ? caches.match('./index.html') : undefined)
        ?? Response.error()),
  );
});

// Push від сервера (worker/). iPhone вимагає показати сповіщення на кожен push, тому показуємо завжди.
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data?.json() ?? {}; } catch { data = { body: event.data?.text() ?? '' }; }
  event.waitUntil(self.registration.showNotification(data.title || 'Графік світла', {
    body: data.body || '',
    tag: data.tag,
    icon: 'icons/icon-192.png',
    badge: 'icons/icon-192.png',
    lang: 'uk',
    data: { url: data.url || './' },
  }));
});

// Дотик до сповіщення: відкритий застосунок переходить куди треба (напр. ./#recap — до підсумку дня), закритий відкривається там
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || './', self.registration.scope);
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      for (const win of windows) {
        if (!('focus' in win)) continue;
        if (target.hash) win.postMessage({ type: 'open', hash: target.hash });
        return win.focus();
      }
      return self.clients.openWindow(target.href);
    }),
  );
});
