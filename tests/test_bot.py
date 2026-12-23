"""Локальні перевірки повідомлень без запуску Telegram, мережі чи бази. python tests/test_bot.py"""
import asyncio
import sys
import unittest
from datetime import date, datetime
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from hoe import DaySchedule, parse_schedule  # noqa: E402
from storage import User  # noqa: E402

exists = Path.exists
with patch.object(Path, "exists", lambda p: p.name != ".env" and exists(p)):
    import bot


class TestSchedule(unittest.TestCase):
    def setUp(self):
        self.day = date(2026, 12, 31)
        self.next = date(2027, 1, 1)
        page = (ROOT / "tests" / "fixtures" / "2026-12-30.html").read_text(encoding="utf-8")
        self.schedule = parse_schedule(page, today=self.day)
        self.user = User(1, ["1.2"], 30, False, True)

    def test_missing_queue(self):
        self.user.subqueues = ["3.1"]
        with patch.object(bot, "now", return_value=datetime(2026, 12, 31, 9, 30, tzinfo=bot.TZ)):
            message = bot.render_day(self.day, self.user, self.schedule)
            self.assertIn("Цієї підчерги немає", message)
            self.assertNotIn("світло є", message)
            self.assertIn("3.1 — немає даних", bot.render_full(self.user, self.schedule))
            self.user.subqueues = ["2.1"]
            self.assertIn("Відключень не заплановано", bot.render_day(self.day, self.user, self.schedule))

    def test_overnight_without_today(self):
        data = {self.day: self.schedule[self.day]}
        with patch.object(bot, "now", return_value=datetime(2027, 1, 1, 1, tzinfo=bot.TZ)):
            message = bot.render_day(self.next, self.user, data)
            self.assertIn("зʼявиться о 02:00", message)
            self.assertIn("00:00–02:00", message)
            self.assertIn("00:00–02:00", bot.render_full(self.user, data))
            self.assertNotIn("ще не опубліковано", message)
        with patch.object(bot, "now", return_value=datetime(2027, 1, 1, 2, tzinfo=bot.TZ)):
            message = bot.render_day(self.next, self.user, data)
            self.assertNotIn("Зараз світла немає", message)
            self.assertNotIn("Зараз світло є", message)

    def test_overnight_overlap(self):
        self.schedule[self.next] = DaySchedule(self.next, {"1.2": [(30, 180), (780, 900)]}, "")
        with patch.object(bot, "now", return_value=datetime(2027, 1, 1, 1, tzinfo=bot.TZ)):
            evening = bot.render_day(self.day, self.user, self.schedule)
            morning = bot.render_day(self.next, self.user, self.schedule)
            self.assertIn("22:00–24:00", evening)
            self.assertIn("Без світла: 2 год", evening)
            self.assertIn("зʼявиться о 03:00", morning)
            self.assertIn("00:00–03:00", morning)
            self.assertIn("Без світла: 5 год", morning)
            self.assertIn("00:00–03:00, 13:00–15:00", bot.render_full(self.user, self.schedule))

    def test_missing_in_change_notice(self):
        self.user.subqueues = ["3.1"]
        partial = self.schedule[self.day]
        full = DaySchedule(self.day, {**partial.queues, "3.1": []}, "")
        db = Mock()
        db.all_users.return_value = [self.user]
        with patch.object(bot, "storage", db, create=True), patch.object(bot, "send", new_callable=AsyncMock) as send:
            asyncio.run(bot.notify_schedule(None, full, partial))
            self.assertIn("Було: немає даних", send.await_args.args[2])
            asyncio.run(bot.notify_schedule(None, partial, full))
            self.assertIn("Цієї підчерги немає", send.await_args.args[2])
            self.assertIn("Було: без відключень", send.await_args.args[2])


if __name__ == "__main__":
    unittest.main()
