"""Клієнт сайту hoe.com.ua (АТ «Хмельницькобленерго»).

Вміє:
  * завантажувати й розбирати графік погодинних відключень (ГПВ);
  * шукати підчергу за адресою (так само, як форма https://hoe.com.ua/shutdown/queue).
"""
from __future__ import annotations

import html
import re
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta, tzinfo

import httpx

USER_AGENT = "Mozilla/5.0 (compatible; GPV-notify-bot)"
BASE_URL = "https://hoe.com.ua"
SCHEDULE_PATH = "/page/pogodinni-vidkljuchennja"
SCHEDULE_URL = BASE_URL + SCHEDULE_PATH
QUEUE_LOOKUP_URL = BASE_URL + "/shutdown/queue"

# 6 черг по 2 підчерги: 1.1, 1.2, ... 6.2
SUBQUEUES = [f"{q}.{s}" for q in range(1, 7) for s in (1, 2)]

# Інтервал відключення у хвилинах від початку доби: (початок, кінець).
# Кінець може дорівнювати 1440 (24:00) або бути більшим, якщо інтервал переходить через північ.
Interval = tuple[int, int]

MONTHS = {
    "січня": 1, "лютого": 2, "березня": 3, "квітня": 4, "травня": 5, "червня": 6,
    "липня": 7, "серпня": 8, "вересня": 9, "жовтня": 10, "листопада": 11, "грудня": 12,
}

_DATE_NUM = re.compile(r"\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b")
_DATE_WORD = re.compile(r"\b(\d{1,2})\s+(" + "|".join(MONTHS) + r")(?:\s+(\d{4}))?", re.IGNORECASE)
_SUBQ_LINE = re.compile(r"^\s*Підчерга\s+(\d)\s*\.\s*(\d)\s*[–—:-]?\s*(.*)$", re.IGNORECASE)
_RANGE = re.compile(r"(\d{1,2})[:.](\d{2})\s*[–—-]\s*(\d{1,2})[:.](\d{2})")
# Блок «Додаткові години відсутності електроенергії» доповнює основний графік на ту саму дату
_EXTRA_HOURS = re.compile(r"додатков\w*\s+годин", re.IGNORECASE)


@dataclass
class DaySchedule:
    day: date
    queues: dict[str, list[Interval]]  # "3.1" -> [(360, 480), ...]; порожній словник = підчерг не знайдено
    text: str  # текст блоку з сайту як є (показуємо, якщо підчерги не розпізнані)


# ---------------------------------------------------------------- розбір HTML

def _html_to_lines(fragment: str) -> list[str]:
    s = re.sub(r"(?is)<(script|style)\b.*?</\1>", " ", fragment)
    s = re.sub(r"(?i)<br\s*/?>|</p>|</div>|</li>|</h\d>|<hr\s*/?>", "\n", s)
    s = re.sub(r"<[^>]+>", " ", s)
    s = html.unescape(s).replace("\xa0", " ")
    lines = (re.sub(r"[ \t\r]+", " ", line).strip() for line in s.splitlines())
    return [line for line in lines if line]


def _main_content(page: str) -> str:
    """Вирізає з сторінки лише блок із графіком, щоб не чіпляти дати з новин у сайдбарі."""
    start = page.find('<div class="post"')
    if start == -1:
        start = page.find("<h1")
    if start == -1:
        start = 0
    end = len(page)
    for marker in ("/shutdown/queue", "Файли співставлення", 'class="btn-bubble-icon"', "</main>"):
        pos = page.find(marker, start)
        if pos != -1:
            end = min(end, pos)
    return page[start:end]


def _find_date(line: str, today: date) -> date | None:
    m = _DATE_NUM.search(line)
    if m:
        d, mo, y = map(int, m.groups())
        try:
            return date(y, mo, d)
        except ValueError:
            return None
    m = _DATE_WORD.search(line)
    if m and ("граф" in line.lower() or "гпв" in line.lower()):
        d, mo = int(m.group(1)), MONTHS[m.group(2).lower()]
        y = int(m.group(3)) if m.group(3) else today.year
        if not m.group(3) and mo == 1 and today.month == 12:
            y += 1
        try:
            return date(y, mo, d)
        except ValueError:
            return None
    return None


def parse_intervals(text: str) -> list[Interval]:
    result: list[Interval] = []
    for h1, m1, h2, m2 in _RANGE.findall(text):
        start = int(h1) * 60 + int(m1)
        end = int(h2) * 60 + int(m2)
        if end <= start:  # напр. 22:00-02:00 — переходить через північ
            end += 1440
        result.append((start, end))
    return sorted(result)


def merge_intervals(items: list[Interval]) -> list[Interval]:
    merged: list[Interval] = []
    for start, end in sorted(items):
        if merged and start <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], end))
        else:
            merged.append((start, end))
    return merged


def _split_blocks(page: str, today: date) -> list[tuple[DaySchedule, list[str]]]:
    """Ділить сторінку на блоки «дата + підчерги» у порядку на сайті (новіші зверху)."""
    blocks: list[tuple[DaySchedule, list[str]]] = []
    for line in _html_to_lines(_main_content(page)):
        sq = _SUBQ_LINE.match(line)
        if sq:
            if blocks:
                block, lines = blocks[-1]
                block.queues.setdefault(f"{sq.group(1)}.{sq.group(2)}", parse_intervals(sq.group(3)))
                lines.append(line)
            continue
        found = _find_date(line, today)
        if found is not None:
            blocks.append((DaySchedule(day=found, queues={}, text=""), [line]))
        elif blocks:
            blocks[-1][1].append(line)
    return blocks


def parse_schedule(page: str, today: date | None = None) -> dict[date, DaySchedule]:
    """Повертає графіки з сторінки ГПВ: {дата: DaySchedule}.

    На одну дату на сайті буває кілька блоків (новіші зверху):
      * блок «Додаткові години відсутності електроенергії» додає інтервали до основного графіка;
      * інший блок задає графік підчерг; якщо підчерга згадана в кількох таких блоках, діє найновіший.
    """
    today = today or date.today()
    combined: dict[date, dict] = {}
    for block, lines in _split_blocks(page, today):
        text = "\n".join(lines)
        acc = combined.setdefault(block.day, {"base": {}, "extra": {}, "texts": []})
        acc["texts"].append(text)
        if _EXTRA_HOURS.search(text):
            for sq, intervals in block.queues.items():
                acc["extra"].setdefault(sq, []).extend(intervals)
        else:
            for sq, intervals in block.queues.items():
                acc["base"].setdefault(sq, intervals)

    result: dict[date, DaySchedule] = {}
    for day, acc in combined.items():
        base, extra = acc["base"], acc["extra"]
        queues = {
            sq: merge_intervals(base.get(sq, []) + extra.get(sq, []))
            for sq in SUBQUEUES
            if sq in base or sq in extra
        }
        result[day] = DaySchedule(day=day, queues=queues, text="\n\n".join(acc["texts"]))
    return result


def merged_outages(schedules: dict[date, DaySchedule], sq: str, tz: tzinfo) -> list[tuple[datetime, datetime]]:
    """Усі відключення підчерги як проміжки часу; сусідні (напр. 23:00–24:00 і 00:00–02:00) зливаються."""
    def at(day: date, minutes: int) -> datetime:
        return datetime.combine(day, time(0), tz) + timedelta(minutes=minutes)

    return merge_intervals([(at(day, s), at(day, e)) for day, sched in schedules.items() for s, e in sched.queues.get(sq, [])])


def _parse_address_result(page: str) -> tuple[list[str], list[str], str]:
    gpv: list[str] = []
    gav: list[str] = []
    for block in re.findall(r'(?is)<div[^>]*class="[^"]*alert[^"]*"[^>]*>(.*?)</div>', page):
        strong = re.search(r"(?is)<strong>(.*?)</strong>", block)
        if not strong:
            continue
        items = list(dict.fromkeys(re.findall(r"\d+(?:\.\d+)?", strong.group(1))))
        if "ГПВ" in block:
            gpv = items
        elif "ГАВ" in block:
            gav = items
    plain = " ".join(_html_to_lines(page))
    return gpv, gav, plain


# ---------------------------------------------------------------- HTTP-клієнт

class HoeClient:
    def __init__(self, timeout: float = 20.0) -> None:
        self._http = httpx.AsyncClient(
            base_url=BASE_URL,
            timeout=timeout,
            follow_redirects=True,
            headers={"User-Agent": USER_AGENT},
        )
        self._ajax = {"X-Requested-With": "XMLHttpRequest"}

    async def close(self) -> None:
        await self._http.aclose()

    async def fetch_schedule(self) -> dict[date, DaySchedule]:
        resp = await self._http.get(SCHEDULE_PATH)
        resp.raise_for_status()
        return parse_schedule(resp.text)

    async def search_settlements(self, term: str) -> list[tuple[int, str]]:
        resp = await self._http.get("/settlements/", params={"term": term, "q": term, "_type": "query"},
                                    headers=self._ajax)
        resp.raise_for_status()
        return [(int(x["id"]), str(x["text"])) for x in resp.json()]

    async def search_streets(self, settlement_id: int, term: str) -> list[tuple[int, str]]:
        resp = await self._http.get(f"/streets/{settlement_id}", params={"term": term, "q": term, "_type": "query"},
                                    headers=self._ajax)
        resp.raise_for_status()
        return [(int(x["id"]), str(x["text"])) for x in resp.json()]

    async def houses(self, street_id: int) -> list[str]:
        resp = await self._http.get(f"/houses/{street_id}", headers=self._ajax)
        resp.raise_for_status()
        return [str(x) for x in resp.json()]

    async def address_queues(self, street_id: int, house: str) -> tuple[list[str], list[str], str]:
        """Повертає (підчерги ГПВ, черги ГАВ, текст відповіді сайту)."""
        resp = await self._http.post("/shutdown-queues", data={"streetId": str(street_id), "house": house},
                                     headers=self._ajax)
        resp.raise_for_status()
        return _parse_address_result(resp.text)
