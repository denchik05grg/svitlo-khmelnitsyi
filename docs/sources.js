// Джерела стрічки новин. Без DOM: цей файл читає і застосунок, і сервер (worker/), щоб знати, які сайти дозволено.
//   group: world (найбільші світові медіа) | ua (незалежні українські) | ru (незалежні російськомовні, не державні)
//   rss: адреса RSS; tg: імʼя публічного Telegram-каналу (читається сторінка t.me/s/<імʼя>)
//   on: чи ввімкнене джерело за замовчуванням (кожне можна ввімкнути чи вимкнути в налаштуваннях)

export const NEWS_GROUPS = [
  ['all', 'Усе'],
  ['world', 'Світ'],
  ['ua', 'Україна'],
  ['ru', 'Росія'],
  ['own', 'Мої'],
];

export const SOURCES = [
  { id: 'bbc', name: 'BBC News', group: 'world', rss: 'https://feeds.bbci.co.uk/news/world/rss.xml', on: true },
  { id: 'nyt', name: 'The New York Times', group: 'world', rss: 'https://rss.nytimes.com/services/xml/rss/nyt/World.xml', on: true },
  { id: 'guardian', name: 'The Guardian', group: 'world', rss: 'https://www.theguardian.com/world/rss', on: true },
  { id: 'aljazeera', name: 'Al Jazeera', group: 'world', rss: 'https://www.aljazeera.com/xml/rss/all.xml', on: true },
  { id: 'bbc-ua', name: 'BBC News Україна', group: 'world', rss: 'https://feeds.bbci.co.uk/ukrainian/rss.xml', on: true },
  { id: 'dw-ua', name: 'DW Українська', group: 'world', rss: 'https://rss.dw.com/xml/rss-ukr-all', on: true },
  { id: 'dw', name: 'DW', group: 'world', rss: 'https://rss.dw.com/xml/rss-en-world', on: false },
  { id: 'france24', name: 'France 24', group: 'world', rss: 'https://www.france24.com/en/rss', on: false },
  { id: 'wapo', name: 'The Washington Post', group: 'world', rss: 'https://feeds.washingtonpost.com/rss/world', on: false },

  { id: 'suspilne', name: 'Суспільне', group: 'ua', rss: 'https://suspilne.media/rss/all.rss', on: true },
  { id: 'up', name: 'Українська правда', group: 'ua', rss: 'https://www.pravda.com.ua/rss/view_news/', on: true },
  { id: 'svoboda-ua', name: 'Радіо Свобода', group: 'ua', rss: 'https://www.radiosvoboda.org/api/zrqiteuuir', on: true },
  { id: 'kyivindependent', name: 'The Kyiv Independent', group: 'ua', rss: 'https://kyivindependent.com/news-archive/rss/', on: true },
  { id: 'hromadske', name: 'hromadske', group: 'ua', tg: 'hromadske_ua', on: true },
  { id: 'babel', name: 'Бабель', group: 'ua', tg: 'babel', on: false },
  { id: 'zn', name: 'Дзеркало тижня', group: 'ua', rss: 'https://zn.ua/rss/full.rss', on: false },

  { id: 'meduza', name: 'Медуза', group: 'ru', rss: 'https://meduza.io/rss/all', on: true },
  { id: 'tvrain', name: 'Дождь', group: 'ru', rss: 'https://tvrain.tv/export/rss/all.xml', on: true },
  { id: 'bbc-ru', name: 'BBC Русская служба', group: 'ru', rss: 'https://feeds.bbci.co.uk/russian/rss.xml', on: true },
  { id: 'novaya', name: 'Новая газета Европа', group: 'ru', rss: 'https://novayagazeta.eu/feed/rss', on: true },
  { id: 'mediazona', name: 'Медиазона', group: 'ru', rss: 'https://zona.media/rss', on: true },
  { id: 'insider', name: 'The Insider', group: 'ru', rss: 'https://theins.ru/feed', on: false },
  { id: 'istories', name: 'Важные истории', group: 'ru', tg: 'istories_media', on: false },
];

/** Сайти, які сервер погоджується завантажувати для застосунку (а Telegram-канали — будь-які публічні). */
export const PROXY_HOSTS = ['hoe.com.ua', 't.me', ...new Set(SOURCES.filter((s) => s.rss).map((s) => new URL(s.rss).hostname))];

/** «@name», «t.me/name», «https://t.me/s/name» → «name» або null. */
export function telegramName(input) {
  const m = String(input).trim().match(/^(?:@|(?:https?:\/\/)?(?:www\.)?t(?:elegram)?\.me\/(?:s\/)?)?([A-Za-z][A-Za-z0-9_]{3,31})\/?$/);
  return m ? m[1] : null;
}
