"""Оновлює дані веб-застосунку з сайту hoe.com.ua.

Записує:
  docs/data/schedule.json      — графік ГПВ для веб-застосунку;
  docs/calendar/<підчерга>.ics — календар відключень для підписки (Google / Apple / Outlook).

Файли переписуються лише тоді, коли графік на сайті змінився.
Запускається GitHub Actions за розкладом (.github/workflows/update-schedule.yml), можна й вручну:
    python scripts/update_schedule.py
"""
from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import httpx  # noqa: E402

from hoe import SCHEDULE_URL, SUBQUEUES, USER_AGENT, DaySchedule, merged_outages, parse_schedule  # noqa: E402

TZ = ZoneInfo("Europe/Kyiv")
DATA_FILE = ROOT / "docs" / "data" / "schedule.json"
CALENDAR_DIR = ROOT / "docs" / "calendar"
ALARM_MINUTES = 30  # нагадування в календарі за 30 хв до відключення


def warn(message: str) -> None:
    # Формат ::warning:: GitHub Actions показує як попередження в журналі запуску
    print(f"::warning::{message}")


def days_payload(schedules: dict) -> list[dict]:
    return [
        {
            "date": day.isoformat(),
            "queues": {sq: [list(i) for i in sched.queues[sq]] for sq in SUBQUEUES if sq in sched.queues},
            # текст блоку потрібен лише тоді, коли підчерги не розпізнано (напр. «ГПВ не застосовуватимуться»)
            "text": "" if sched.queues else sched.text,
        }
        for day, sched in sorted(schedules.items())
    ]


# ------------------------------------------------------------------ календарі .ics

def _ics_text(value: str) -> str:
    return value.replace("\\", "\\\\").replace(";", "\\;").replace(",", "\\,").replace("\n", "\\n")


def _fold(line: str) -> str:
    """Розбиває рядок на частини до 75 байтів (вимога RFC 5545), не розрізаючи символи UTF-8."""
    parts, current, size = [], "", 0
    for ch in line:
        width = len(ch.encode("utf-8"))
        if size + width > 75:
            parts.append(current)
            current, size = " ", 1
        current += ch
        size += width
    parts.append(current)
    return "\r\n".join(parts)


def _utc(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def build_calendar(schedules: dict[object, DaySchedule], sq: str, stamp: datetime) -> str:
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//gpv-khmelnytskyi//schedule//UK",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
        f"X-WR-CALNAME:{_ics_text(f'Відключення світла · підчерга {sq}')}",
        "X-WR-TIMEZONE:Europe/Kyiv",
        "REFRESH-INTERVAL;VALUE=DURATION:PT1H",
        "X-PUBLISHED-TTL:PT1H",
    ]
    for start, end in merged_outages(schedules, sq, TZ):
        lines += [
            "BEGIN:VEVENT",
            f"UID:{sq}-{start:%Y%m%dT%H%M}@gpv-khmelnytskyi",
            f"DTSTAMP:{_utc(stamp)}",
            f"DTSTART:{_utc(start)}",
            f"DTEND:{_utc(end)}",
            f"SUMMARY:{_ics_text(f'🔴 Без світла (підчерга {sq})')}",
            f"DESCRIPTION:{_ics_text(f'Графік погодинних відключень, підчерга {sq}. Джерело: {SCHEDULE_URL}')}",
            "TRANSP:TRANSPARENT",
            "BEGIN:VALARM",
            "ACTION:DISPLAY",
            f"DESCRIPTION:{_ics_text(f'Через {ALARM_MINUTES} хв відключення світла (підчерга {sq})')}",
            f"TRIGGER:-PT{ALARM_MINUTES}M",
            "END:VALARM",
            "END:VEVENT",
        ]
    lines.append("END:VCALENDAR")
    return "\r\n".join(_fold(line) for line in lines) + "\r\n"


# ------------------------------------------------------------------ main

def main() -> int:
    try:
        resp = httpx.get(SCHEDULE_URL, timeout=30, follow_redirects=True, headers={"User-Agent": USER_AGENT})
        resp.raise_for_status()
    except httpx.HTTPError as exc:
        # Не валимо запуск: сайт іноді недоступний, спробуємо наступного разу
        warn(f"Не вдалося завантажити {SCHEDULE_URL}: {exc}")
        return 0

    now = datetime.now(TZ).replace(microsecond=0)
    schedules = parse_schedule(resp.text, today=now.date())
    if not schedules:
        warn("На сторінці не знайдено графіка — можливо, змінилася верстка сайту. Перевірте парсер у hoe.py")
        return 0

    days = days_payload(schedules)
    old = json.loads(DATA_FILE.read_text(encoding="utf-8")) if DATA_FILE.exists() else None
    calendars_missing = not all((CALENDAR_DIR / f"{sq}.ics").exists() for sq in SUBQUEUES)
    if old and old.get("days") == days and not calendars_missing:
        print("Графік не змінився:", ", ".join(d["date"] for d in days))
        return 0

    updated_at = now if not old or old.get("days") != days else datetime.fromisoformat(old["updated_at"])
    data = {"source": SCHEDULE_URL, "updated_at": updated_at.isoformat(), "subqueues": SUBQUEUES, "days": days}
    DATA_FILE.parent.mkdir(parents=True, exist_ok=True)
    DATA_FILE.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

    CALENDAR_DIR.mkdir(parents=True, exist_ok=True)
    for sq in SUBQUEUES:
        (CALENDAR_DIR / f"{sq}.ics").write_bytes(build_calendar(schedules, sq, updated_at).encode("utf-8"))

    print("Графік оновлено:", ", ".join(d["date"] for d in days))
    return 0


if __name__ == "__main__":
    sys.exit(main())
