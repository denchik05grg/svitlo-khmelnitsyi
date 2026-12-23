// Push-сповіщення через власний сервер (папка worker/, Cloudflare Workers).
// Сервер сам стежить за графіком і надсилає попередження, тож вони приходять, навіть коли застосунок закрито
// (на iPhone — коли застосунок додано на початковий екран).
import { SERVER_URL, VAPID_PUBLIC_KEY } from './config.js?v=15';

export const pushConfigured = Boolean(SERVER_URL && VAPID_PUBLIC_KEY);
export const pushSupported = () => pushConfigured && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

function keyBytes(b64url) {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)), (c) => c.charCodeAt(0));
}

function sameKey(buffer, b64url) {
  if (!buffer) return true;
  const a = new Uint8Array(buffer), b = keyBytes(b64url);
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

async function post(path, body) {
  const res = await fetch(SERVER_URL.replace(/\/$/, '') + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout?.(20_000),
  });
  if (!res.ok) throw new Error(`сервер відповів ${res.status}`);
  return res.json().catch(() => ({}));
}

export async function getSubscription() {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}

/** Підписує пристрій (дозвіл уже має бути наданий) і передає серверу налаштування. */
export async function subscribe(prefs) {
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameKey(sub.options?.applicationServerKey, VAPID_PUBLIC_KEY)) {
    await sub.unsubscribe(); // ключ сервера змінився — стара підписка вже не працює
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(VAPID_PUBLIC_KEY) });
  await sync(sub, prefs);
  return sub;
}

export const sync = (sub, prefs) => post('/subscribe', { subscription: sub.toJSON(), ...prefs });

export const sendTest = (sub) => post('/test', { endpoint: sub.endpoint });

export async function unsubscribe(sub) {
  if (!sub) return;
  // Вимикаємо підписку в браузері навіть коли сервер зараз недоступний.
  const [device] = await Promise.allSettled([sub.unsubscribe(), post('/unsubscribe', { endpoint: sub.endpoint })]);
  if (device.status === 'rejected') throw device.reason;
}
