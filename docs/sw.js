// Service worker: робота офлайн (останній завантажений графік) і показ сповіщень на Android.
const CACHE = 'gpv-v2';
const SHELL = [
  './', './index.html', './style.css', './app.js', './logic.js', './parser.js', './config.js', './manifest.webmanifest',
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
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Спершу мережа, а без інтернету збережена копія. Запити до інших сайтів не чіпаємо.
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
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

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      for (const win of windows) if ('focus' in win) return win.focus();
      return self.clients.openWindow('./');
    }),
  );
});
