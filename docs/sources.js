// Джерела стрічки новин. Без DOM: цей файл читає і застосунок, і сервер (worker/), щоб знати, які сайти дозволено.
//   group: world (найбільші світові медіа) | ua (незалежні українські) | ru (незалежні російськомовні, не державні)
//   rss: адреса RSS; tg: імʼя публічного Telegram-каналу (читається сторінка t.me/s/<імʼя>)
//   lang: мова видання (uk — не перекладаємо; для своїх каналів мову визначає перекладач)
//   on: чи ввімкнене джерело за замовчуванням (кожне можна ввімкнути чи вимкнути в налаштуваннях)

export const NEWS_GROUPS = [
  ['all', 'Усе'],
  ['world', 'Світ'],
  ['ua', 'Україна'],
  ['ru', 'Росія'],
  ['own', 'Мої'],
];

export const SOURCES = [
  { id: 'bbc', name: 'BBC News', group: 'world', lang: 'en', rss: 'https://feeds.bbci.co.uk/news/world/rss.xml', on: true },
  { id: 'nyt', name: 'The New York Times', group: 'world', lang: 'en', rss: 'https://rss.nytimes.com/services/xml/rss/nyt/World.xml', on: true },
  { id: 'guardian', name: 'The Guardian', group: 'world', lang: 'en', rss: 'https://www.theguardian.com/world/rss', on: true },
  { id: 'aljazeera', name: 'Al Jazeera', group: 'world', lang: 'en', rss: 'https://www.aljazeera.com/xml/rss/all.xml', on: true },
  { id: 'bbc-ua', name: 'BBC News Україна', group: 'world', lang: 'uk', rss: 'https://feeds.bbci.co.uk/ukrainian/rss.xml', on: true },
  { id: 'dw-ua', name: 'DW Українська', group: 'world', lang: 'uk', rss: 'https://rss.dw.com/xml/rss-ukr-all', on: true },
  { id: 'dw', name: 'DW', group: 'world', lang: 'en', rss: 'https://rss.dw.com/xml/rss-en-world', on: false },
  { id: 'france24', name: 'France 24', group: 'world', lang: 'en', rss: 'https://www.france24.com/en/rss', on: false },
  { id: 'wapo', name: 'The Washington Post', group: 'world', lang: 'en', rss: 'https://feeds.washingtonpost.com/rss/world', on: false },

  { id: 'suspilne', name: 'Суспільне', group: 'ua', lang: 'uk', rss: 'https://suspilne.media/rss/all.rss', on: true },
  { id: 'up', name: 'Українська правда', group: 'ua', lang: 'uk', rss: 'https://www.pravda.com.ua/rss/view_news/', on: true },
  { id: 'svoboda-ua', name: 'Радіо Свобода', group: 'ua', lang: 'uk', rss: 'https://www.radiosvoboda.org/api/zrqiteuuir', on: true },
  { id: 'kyivindependent', name: 'The Kyiv Independent', group: 'ua', lang: 'en', rss: 'https://kyivindependent.com/news-archive/rss/', on: true },
  { id: 'hromadske', name: 'hromadske', group: 'ua', lang: 'uk', tg: 'hromadske_ua', on: true },
  { id: 'babel', name: 'Бабель', group: 'ua', lang: 'uk', tg: 'babel', on: false },
  { id: 'zn', name: 'Дзеркало тижня', group: 'ua', lang: 'uk', rss: 'https://zn.ua/rss/full.rss', on: false },

  { id: 'meduza', name: 'Медуза', group: 'ru', lang: 'ru', rss: 'https://meduza.io/rss/all', on: true },
  { id: 'tvrain', name: 'Дождь', group: 'ru', lang: 'ru', rss: 'https://tvrain.tv/export/rss/all.xml', on: true },
  { id: 'bbc-ru', name: 'BBC Русская служба', group: 'ru', lang: 'ru', rss: 'https://feeds.bbci.co.uk/russian/rss.xml', on: true },
  { id: 'novaya', name: 'Новая газета Европа', group: 'ru', lang: 'ru', rss: 'https://novayagazeta.eu/feed/rss', on: true },
  { id: 'mediazona', name: 'Медиазона', group: 'ru', lang: 'ru', rss: 'https://zona.media/rss', on: true },
  { id: 'insider', name: 'The Insider', group: 'ru', lang: 'ru', rss: 'https://theins.ru/feed', on: false },
  { id: 'istories', name: 'Важные истории', group: 'ru', lang: 'ru', tg: 'istories_media', on: false },
];

/** Сайти, які сервер погоджується завантажувати для застосунку (а Telegram-канали — будь-які публічні). */
export const PROXY_HOSTS = ['hoe.com.ua', 't.me', ...new Set(SOURCES.filter((s) => s.rss).map((s) => new URL(s.rss).hostname))];

/** «@name», «t.me/name», «https://t.me/s/name» → «name» або null. */
export function telegramName(input) {
  const m = String(input).trim().match(/^(?:@|(?:https?:\/\/)?(?:www\.)?t(?:elegram)?\.me\/(?:s\/)?)?([A-Za-z][A-Za-z0-9_]{3,31})\/?$/);
  return m ? m[1] : null;
}
