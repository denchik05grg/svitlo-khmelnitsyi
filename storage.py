"""Збереження користувачів, графіків і надісланих сповіщень у SQLite."""
from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass
from datetime import date, datetime

from hoe import SUBQUEUES, DaySchedule

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    chat_id        INTEGER PRIMARY KEY,
    subqueues      TEXT    NOT NULL DEFAULT '',
    lead_min       INTEGER NOT NULL DEFAULT 30,
    notify_on      INTEGER NOT NULL DEFAULT 0,
    notify_changes INTEGER NOT NULL DEFAULT 1,
    created_at     TEXT    NOT NULL
);
CREATE TABLE IF NOT EXISTS schedules (
    day        TEXT PRIMARY KEY,
    queues     TEXT NOT NULL,
    text       TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sent (
    key     TEXT PRIMARY KEY,
    sent_at TEXT NOT NULL
);
"""


@dataclass
class User:
    chat_id: int
    subqueues: list[str]
    lead_min: int        # за скільки хвилин попереджати про відключення (0 = не попереджати)
    notify_on: bool      # повідомляти, коли за графіком повертається світло
    notify_changes: bool # повідомляти про новий / змінений графік


def _sort_subqueues(items) -> list[str]:
    return sorted({s for s in items if s in SUBQUEUES}, key=SUBQUEUES.index)


class Storage:
    def __init__(self, path: str) -> None:
        self.conn = sqlite3.connect(path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA)
        self.conn.commit()

    # ------------------------------------------------------------ users
    @staticmethod
    def _user(row: sqlite3.Row) -> User:
        return User(
            chat_id=row["chat_id"],
            subqueues=[s for s in row["subqueues"].split(",") if s],
            lead_min=row["lead_min"],
            notify_on=bool(row["notify_on"]),
            notify_changes=bool(row["notify_changes"]),
        )

    def get_user(self, chat_id: int) -> User:
        """Повертає користувача, створюючи запис за потреби."""
        self.conn.execute(
            "INSERT OR IGNORE INTO users (chat_id, created_at) VALUES (?, ?)",
            (chat_id, datetime.now().isoformat(timespec="seconds")),
        )
        self.conn.commit()
        row = self.conn.execute("SELECT * FROM users WHERE chat_id = ?", (chat_id,)).fetchone()
        return self._user(row)

    def all_users(self) -> list[User]:
        rows = self.conn.execute("SELECT * FROM users WHERE subqueues != ''").fetchall()
        return [self._user(r) for r in rows]

    def set_subqueues(self, chat_id: int, subqueues) -> list[str]:
        clean = _sort_subqueues(subqueues)
        self.get_user(chat_id)
        self.conn.execute("UPDATE users SET subqueues = ? WHERE chat_id = ?", (",".join(clean), chat_id))
        self.conn.commit()
        return clean

    def update_settings(self, chat_id: int, **fields) -> User:
        allowed = {"lead_min", "notify_on", "notify_changes"}
        self.get_user(chat_id)
        for name, value in fields.items():
            if name not in allowed:
                raise ValueError(name)
            self.conn.execute(f"UPDATE users SET {name} = ? WHERE chat_id = ?", (int(value), chat_id))
        self.conn.commit()
        return self.get_user(chat_id)

    def delete_user(self, chat_id: int) -> None:
        self.conn.execute("DELETE FROM users WHERE chat_id = ?", (chat_id,))
        self.conn.commit()

    # ------------------------------------------------------------ schedules
    def get_schedules(self) -> dict[date, DaySchedule]:
        result: dict[date, DaySchedule] = {}
        for row in self.conn.execute("SELECT * FROM schedules"):
            day = date.fromisoformat(row["day"])
            queues = {k: [tuple(i) for i in v] for k, v in json.loads(row["queues"]).items()}
            result[day] = DaySchedule(day=day, queues=queues, text=row["text"])
        return result

    def has_any_schedule(self) -> bool:
        return self.conn.execute("SELECT 1 FROM schedules LIMIT 1").fetchone() is not None

    def save_schedule(self, sched: DaySchedule) -> None:
        self.conn.execute(
            "INSERT OR REPLACE INTO schedules (day, queues, text, updated_at) VALUES (?, ?, ?, ?)",
            (sched.day.isoformat(), json.dumps(sched.queues), sched.text,
             datetime.now().isoformat(timespec="seconds")),
        )
        self.conn.commit()

    # ------------------------------------------------------------ sent notifications
    def is_sent(self, key: str) -> bool:
        return self.conn.execute("SELECT 1 FROM sent WHERE key = ?", (key,)).fetchone() is not None

    def mark_sent(self, key: str) -> bool:
        """Позначає сповіщення як надіслане. Повертає False, якщо воно вже було надіслане раніше."""
        cur = self.conn.execute(
            "INSERT OR IGNORE INTO sent (key, sent_at) VALUES (?, ?)",
            (key, datetime.now().isoformat(timespec="seconds")),
        )
        self.conn.commit()
        return cur.rowcount == 1

    def cleanup(self, keep_from: date) -> None:
        self.conn.execute("DELETE FROM schedules WHERE day < ?", (keep_from.isoformat(),))
        self.conn.execute("DELETE FROM sent WHERE sent_at < ?", (keep_from.isoformat(),))
        self.conn.commit()
