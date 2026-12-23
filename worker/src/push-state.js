// Один Durable Object для всіх пристроїв. Читання, перевірка ліміту й запис
// відбуваються послідовно навіть для запитів із різних дата-центрів.
import * as L from '../../docs/logic.js?v=15';

const MAX_SUBS = 50;
const MIN = 60_000;

// Цей внутрішній виклик недоступний через HTTP-маршрути застосунку.
export async function pushState(env, action, params = {}) {
  const stub = env.PUSH_STATE.getByName('subscriptions');
  const response = await stub.fetch('https://push.internal/', {
    method: 'POST', body: JSON.stringify({ action, ...params }),
  });
  if (!response.ok) throw new Error('Сховище підписок недоступне');
  return response.json();
}

export class PushState {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const input = await request.json();
    return this.ctx.blockConcurrencyWhile(async () => {
      const store = this.ctx.storage;
      let subs = await store.get('subs');
      if (subs === undefined) {
        // Одноразове перенесення. Збережений порожній обʼєкт теж означає, що
        // імпорт завершено, інакше відписані телефони зʼявилися б знову.
        subs = (await this.env.KV.get('subs', 'json')) ?? {};
        // Для нового сервера відразу дозволяємо відновлення після пропуску.
        if (!Object.keys(subs).length) await store.put('sent', {});
        await store.put('subs', subs);
      }
      switch (input.action) {
        case 'list': return Response.json(subs);
        case 'subscribe': {
          const { id, entry } = input;
          if (!subs[id] && Object.keys(subs).length >= MAX_SUBS) return Response.json({ full: true });
          if (JSON.stringify(subs[id]) !== JSON.stringify(entry)) {
            subs[id] = entry;
            await store.put('subs', subs);
          }
          return Response.json({ ok: true });
        }
        case 'remove': {
          let changed = false;
          for (const [id, previous] of input.entries) {
            // Запізніла відповідь 410 не повинна видалити нову підписку.
            if (!subs[id] || (previous && JSON.stringify(subs[id]) !== JSON.stringify(previous))) continue;
            delete subs[id];
            changed = true;
          }
          if (changed) await store.put('subs', subs);
          return Response.json({ ok: true });
        }
        case 'tick': {
          const reminders = await reserveReminders(store, subs, input.data, input.nowMs);
          return Response.json({ subs, reminders });
        }
        default: return new Response(null, { status: 400 });
      }
    });
  }
}

// Перевіряємо весь проміжок до події. Якщо cron пропустив хвилину,
// dueNotifications обчислить фактичний залишок часу, включно з TTL.
async function reserveReminders(store, subs, data, nowMs) {
  if (!data || !Object.keys(subs).length) return [];
  const previous = await store.get('sent');
  const sent = previous ?? {};
  const pending = [];
  // Повторно використовуємо розрахунок для однакових налаштувань.
  const byQueue = new Map();
  let changed = previous === undefined;
  for (const [id, sub] of Object.entries(subs)) {
    for (const sq of sub.subqueues) {
      const group = [sq, sub.leadMin, sub.notifyOn].join('|');
      if (!byQueue.has(group)) byQueue.set(group, L.dueNotifications(data, [sq], sub, nowMs));
      for (const n of byQueue.get(group)) {
        const key = `${id}|${n.key}`;
        if (sent[key]) continue;
        sent[key] = n.expires;
        changed = true;
        // На першій перевірці старий Worker міг уже надіслати нагадування.
        const lead = n.key.startsWith('on:') ? L.POWER_ON_LEAD_MIN : sub.leadMin;
        if (!previous && n.expires - lead * MIN < Math.floor(nowMs / MIN) * MIN) continue;
        pending.push([id, { title: n.title, body: n.body, tag: n.key, ttl: Math.floor((n.expires - nowMs) / 1000) }]);
      }
    }
  }
  if (changed) {
    // Один запис на весь пакет перед відправкою. Зберігаємо маркери ще
    // годину після події, якщо старі запуски завершаться в іншому порядку.
    for (const [key, expires] of Object.entries(sent)) if (expires <= nowMs - 60 * MIN) delete sent[key];
    await store.put('sent', sent);
  }
  return pending;
}
