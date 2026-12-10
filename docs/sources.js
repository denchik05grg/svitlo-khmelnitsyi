// Джерела стрічки новин. Без DOM: цей файл читає і застосунок, і сервер (worker/), щоб знати, які сайти дозволено.
//   group: khm (Хмельницький і область) | world (найбільші світові медіа) | ua (незалежні українські) | tech (техніка) | ai (штучний інтелект) | games (ігри)
//   rss: адреса RSS; tg: імʼя публічного Telegram-каналу (читається сторінка t.me/s/<імʼя>)
//   lang: мова видання (uk не перекладаємо; для своїх каналів мову визначає перекладач, російську теж не перекладаємо)
//   on: чи ввімкнене джерело за замовчуванням (кожне можна ввімкнути чи вимкнути в налаштуваннях)

export const NEWS_GROUPS = [
  ['all', 'Усе'],
  ['khm', 'Хмельницький'],
  ['world', 'Світ'],
  ['ua', 'Україна'],
  ['tech', 'Техніка'],
  ['ai', 'ШІ'],
  ['games', 'Ігри'],
  ['own', 'Мої'],
];

export const SOURCES = [
  { id: 'khm-suspilne', name: 'Суспільне Хмельницький', group: 'khm', lang: 'uk', tg: 'suspilnekhmelnytskyi', on: true },
  { id: 'khm-council', name: 'Хмельницька міська рада', group: 'khm', lang: 'uk', tg: 'khmcitycouncil', on: true },
  { id: 'khm-vsim', name: 'Vsim.ua', group: 'khm', lang: 'uk', tg: 'vsimnews', on: true },
  { id: 'khm-oda', name: 'Голова Хмельницької ОВА', group: 'khm', lang: 'uk', tg: 'khmelnytskaODA', on: true },
  { id: 'khm-vpo', name: 'Штаб допомоги ВПО', group: 'khm', lang: 'uk', tg: 'Khmelnytskyi_Dopomoga', on: false },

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

  { id: 'itc', name: 'ITC.ua', group: 'tech', lang: 'uk', rss: 'https://itc.ua/ua/feed/', on: true },
  { id: 'devua', name: 'dev.ua', group: 'tech', lang: 'uk', rss: 'https://dev.ua/rss', on: true },
  { id: 'mezha', name: 'Межа', group: 'tech', lang: 'uk', rss: 'https://mezha.ua/feed/', on: true },
  { id: 'verge', name: 'The Verge', group: 'tech', lang: 'en', rss: 'https://www.theverge.com/rss/index.xml', on: true },
  { id: 'ars', name: 'Ars Technica', group: 'tech', lang: 'en', rss: 'https://feeds.arstechnica.com/arstechnica/index', on: false },
  { id: 'techcrunch', name: 'TechCrunch', group: 'tech', lang: 'en', rss: 'https://techcrunch.com/feed/', on: false },
  { id: 'ain', name: 'AIN.UA', group: 'tech', lang: 'uk', rss: 'https://ain.ua/feed/', on: false },
  { id: 'engadget', name: 'Engadget', group: 'tech', lang: 'en', rss: 'https://www.engadget.com/rss.xml', on: false },
  { id: 'wired', name: 'Wired', group: 'tech', lang: 'en', rss: 'https://www.wired.com/feed/rss', on: false },

  { id: 'ain-ai', name: 'AIN.UA · ШІ', group: 'ai', lang: 'uk', rss: 'https://ain.ua/tag/shtuchnyj-intelekt/feed/', on: true },
  { id: 'verge-ai', name: 'The Verge · ШІ', group: 'ai', lang: 'en', rss: 'https://www.theverge.com/rss/ai-artificial-intelligence/index.xml', on: true },
  { id: 'techcrunch-ai', name: 'TechCrunch · ШІ', group: 'ai', lang: 'en', rss: 'https://techcrunch.com/category/artificial-intelligence/feed/', on: true },
  { id: 'mit-ai', name: 'MIT Technology Review', group: 'ai', lang: 'en', rss: 'https://www.technologyreview.com/topic/artificial-intelligence/feed', on: true },
  { id: 'openai', name: 'OpenAI', group: 'ai', lang: 'en', rss: 'https://openai.com/news/rss.xml', on: true },
  { id: 'deepmind', name: 'Google DeepMind', group: 'ai', lang: 'en', rss: 'https://deepmind.google/blog/rss.xml', on: true },
  { id: 'huggingface', name: 'Hugging Face', group: 'ai', lang: 'en', rss: 'https://huggingface.co/blog/feed.xml', on: false },
  { id: 'ars-ai', name: 'Ars Technica · ШІ', group: 'ai', lang: 'en', rss: 'https://arstechnica.com/ai/feed/', on: false },

  { id: 'itc-games', name: 'ITC.ua · Ігри', group: 'games', lang: 'uk', rss: 'https://itc.ua/ua/igri/feed/', on: true },
  { id: 'playua', name: 'PlayUA', group: 'games', lang: 'uk', rss: 'https://playua.net/feed/', on: true },
  { id: 'ign', name: 'IGN', group: 'games', lang: 'en', rss: 'https://www.ign.com/rss/articles/feed', on: true },
  { id: 'pcgamer', name: 'PC Gamer', group: 'games', lang: 'en', rss: 'https://www.pcgamer.com/rss/', on: true },
  { id: 'eurogamer', name: 'Eurogamer', group: 'games', lang: 'en', rss: 'https://www.eurogamer.net/feed', on: false },
  { id: 'gamespot', name: 'GameSpot', group: 'games', lang: 'en', rss: 'https://www.gamespot.com/feeds/mashup/', on: false },
  { id: 'polygon', name: 'Polygon', group: 'games', lang: 'en', rss: 'https://www.polygon.com/feed/', on: false },
  { id: 'rps', name: 'Rock Paper Shotgun', group: 'games', lang: 'en', rss: 'https://www.rockpapershotgun.com/feed', on: false },
];

/** Сайти, які сервер погоджується завантажувати для застосунку (а Telegram-канали — будь-які публічні). */
export const PROXY_HOSTS = ['hoe.com.ua', 't.me', ...new Set(SOURCES.filter((s) => s.rss).map((s) => new URL(s.rss).hostname))];

/** «@name», «t.me/name», «https://t.me/s/name» → «name» або null. */
export function telegramName(input) {
  const m = String(input).trim().match(/^(?:@|(?:https?:\/\/)?(?:www\.)?t(?:elegram)?\.me\/(?:s\/)?)?([A-Za-z][A-Za-z0-9_]{3,31})\/?$/);
  return m ? m[1] : null;
}
