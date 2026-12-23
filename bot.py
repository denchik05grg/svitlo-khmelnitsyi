"""Telegram-бот: стежить за графіком погодинних відключень (ГПВ) на hoe.com.ua і попереджає про відключення.

Запуск:  python bot.py   (токен бота — у файлі .env, див. .env.example)
"""
from __future__ import annotations

import asyncio
import html
import logging
import math
import os
from datetime import date, datetime, time, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import httpx
from telegram import (
    BotCommand,
    CallbackQuery,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    LinkPreviewOptions,
    Message,
    ReplyKeyboardMarkup,
    Update,
)
from telegram.constants import ParseMode
from telegram.error import BadRequest, Forbidden, TelegramError
from telegram.ext import (
    Application,
    CallbackQueryHandler,
    CommandHandler,
    ContextTypes,
    Defaults,
    MessageHandler,
    filters,
)

from hoe import QUEUE_LOOKUP_URL, SCHEDULE_URL, SUBQUEUES, DaySchedule, HoeClient, Interval, merge_intervals, merged_outages
from storage import Storage, User

BASE_DIR = Path(__file__).resolve().parent


def load_env(path: Path) -> None:
    """Мінімальний читач .env (рядки KEY=VALUE). Уже задані змінні середовища не перезаписує."""
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


load_env(BASE_DIR / ".env")

TZ = ZoneInfo("Europe/Kyiv")
POLL_INTERVAL = int(os.getenv("POLL_INTERVAL", "300"))  # як часто перевіряти сайт, секунд
DB_PATH = os.getenv("DB_PATH", str(BASE_DIR / "bot.db"))
LEAD_OPTIONS = (15, 30, 60)                             # варіанти «попереджати за N хвилин»
POWER_ON_LEAD = timedelta(minutes=5)                    # за скільки до увімкнення світла повідомляти

logging.basicConfig(format="%(asctime)s %(levelname)s %(name)s: %(message)s", level=logging.INFO)
logging.getLogger("httpx").setLevel(logging.WARNING)
log = logging.getLogger("gpv-bot")

storage: Storage
hoe: HoeClient

BTN_TODAY = "📅 Сьогодні"
BTN_TOMORROW = "📆 Завтра"
BTN_QUEUE = "🔢 Моя підчерга"
BTN_ADDRESS = "🏠 Знайти за адресою"
BTN_ALL = "📋 Весь графік"
BTN_SETTINGS = "⚙️ Налаштування"
MAIN_KEYBOARD = ReplyKeyboardMarkup(
    [[BTN_TODAY, BTN_TOMORROW], [BTN_QUEUE, BTN_ADDRESS], [BTN_ALL, BTN_SETTINGS]],
    resize_keyboard=True,
)
CANCEL_ROW = [InlineKeyboardButton("✖️ Скасувати", callback_data="addr:cancel")]
SOURCE_LINK = f'<a href="{SCHEDULE_URL}">Графік на сайті hoe.com.ua</a>'
WEEKDAYS = ["понеділок", "вівторок", "середа", "четвер", "пʼятниця", "субота", "неділя"]


# =============================================================== форматування часу

def now() -> datetime:
    return datetime.now(TZ)


def fmt_min(m: int) -> str:
    if m == 1440:
        return "24:00"
    h, mm = divmod(m % 1440, 60)
    return f"{h:02d}:{mm:02d}"


def fmt_interval(i: Interval) -> str:
    return f"{fmt_min(i[0])}–{fmt_min(i[1])}"


def fmt_day(d: date, capital: bool = True) -> str:
    weekday = WEEKDAYS[d.weekday()]
    return f"{weekday.capitalize() if capital else weekday}, {d:%d.%m.%Y}"


def fmt_duration(minutes: int) -> str:
    h, m = divmod(minutes, 60)
    if not h:
        return f"{m} хв"
    return f"{h} год {m} хв" if m else f"{h} год"


def fmt_lead(minutes: int) -> str:
    return "вимкнено" if minutes == 0 else f"за {fmt_duration(minutes)}"


def when(dt: datetime, ref: datetime) -> str:
    """«о 14:00» / «завтра о 06:00» / «о 24:00» відносно моменту ref."""
    days = (dt.date() - ref.date()).days
    if days == 0:
        return f"о {dt:%H:%M}"
    if days == 1 and dt.hour == 0 and dt.minute == 0:
        return "о 24:00"
    if days == 1:
        return f"завтра о {dt:%H:%M}"
    return f"{dt:%d.%m} о {dt:%H:%M}"


def outages(schedules: dict[date, DaySchedule], sq: str) -> list[tuple[datetime, datetime]]:
    return merged_outages(schedules, sq, TZ)


# =============================================================== тексти повідомлень

def day_bar(intervals: list[Interval]) -> str:
    """Дві смуги по 12 годин: 🟩 світло є, 🟥 немає, 🟨 частину години немає."""
    rows = []
    for first_hour in (0, 12):
        cells = []
        for h in range(first_hour, first_hour + 12):
            lo, hi = h * 60, h * 60 + 60
            off = sum(max(0, min(hi, e) - max(lo, s)) for s, e in intervals)
            cells.append("🟥" if off >= 60 else "🟩" if off == 0 else "🟨")
        rows.append(f"<code>{first_hour:02d}</code> " + "".join(cells))
    return "\n".join(rows)


def status_line(schedules: dict[date, DaySchedule], sq: str, moment: datetime) -> str:
    today = schedules.get(moment.date())
    known = today is not None and sq in today.queues
    for start, end in outages(schedules, sq):
        if start <= moment < end:
            return f"🔴 Зараз світла немає, за графіком зʼявиться {when(end, moment)}"
        if start > moment and known:
            return f"🟢 Зараз світло є. Наступне відключення {when(start, moment)}"
    return "🟢 Зараз світло є. Більше відключень у графіку немає" if known else ""


def day_intervals(sched: DaySchedule, sq: str, previous: DaySchedule | None = None) -> list[Interval]:
    """Частини відключень у межах доби, включно з тими, які почалися напередодні."""
    ranges = [(s, min(e, 1440)) for s, e in sched.queues.get(sq, [])]
    if previous is not None:
        ranges.extend((0, e - 1440) for _, e in previous.queues.get(sq, []) if e > 1440)
    return merge_intervals(ranges)


def subqueue_block(sched: DaySchedule, sq: str, status: str | None = None, *, previous: DaySchedule | None = None) -> str:
    lines = [f"<b>Підчерга {sq}</b>"]
    if status:
        lines.append(status)
    intervals = day_intervals(sched, sq, previous)
    if sq not in sched.queues:
        if intervals:
            lines.append(f"🔴 {fmt_interval(intervals[0])} за графіком попереднього дня")
        lines.append("❔ Даних про цю підчергу на решту доби немає" if intervals else "❔ Цієї підчерги немає в графіку")
    elif not intervals:
        lines.append("✅ Відключень не заплановано")
    else:
        lines += [f"🔴 {fmt_interval(i)}" for i in intervals]
        for _, end in sched.queues[sq]:
            if end > 1440:
                lines.append(f"Продовжиться до {fmt_min(end)} наступного дня")
        lines.append(f"Без світла: {fmt_duration(sum(e - s for s, e in intervals))}")
        lines.append(day_bar(intervals))
    return "\n".join(lines)


def render_day(day: date, user: User, schedules: dict[date, DaySchedule]) -> str:
    header = f"📅 <b>{fmt_day(day)}</b>"
    sched = schedules.get(day) or DaySchedule(day, {}, "")
    previous = schedules.get(day - timedelta(days=1))
    moment = now()
    parts = [header]
    if not sched.queues:
        parts.append(html.escape(sched.text) or "Немає свіжого графіка на цей день.")
    for sq in user.subqueues:
        if not sched.queues and not day_intervals(sched, sq, previous):
            continue
        status = status_line(schedules, sq, moment) if day == moment.date() else None
        parts.append(subqueue_block(sched, sq, status, previous=previous))
    parts.append(SOURCE_LINK)
    return "\n\n".join(parts)


def render_full(user: User, schedules: dict[date, DaySchedule]) -> str:
    today = now().date()
    days = {d for d in schedules if d >= today}
    for d, sched in schedules.items():
        following = d + timedelta(days=1)
        if following >= today and any(e > 1440 for intervals in sched.queues.values() for _, e in intervals):
            days.add(following)
    if not days:
        return f"Немає актуальних даних.\n\n{SOURCE_LINK}"
    parts = []
    for day in sorted(days):
        sched = schedules.get(day) or DaySchedule(day, {}, "")
        previous = schedules.get(day - timedelta(days=1))
        lines = [f"📅 <b>{fmt_day(day)}</b>"]
        if not sched.queues and sched.text:
            lines.append(html.escape(sched.text))
        for sq in SUBQUEUES:
            intervals = day_intervals(sched, sq, previous)
            if not intervals and sq not in sched.queues and (not sched.queues or sq not in user.subqueues):
                continue
            text = ", ".join(map(fmt_interval, intervals))
            if sq not in sched.queues:
                text = f"{text}, далі немає даних" if text else "немає даних"
            elif not text:
                text = "без відключень"
            line = f"{sq} — {text}"
            lines.append(f"<b>👉 {line}</b>" if sq in user.subqueues else line)
        parts.append("\n".join(lines))
    parts.append(SOURCE_LINK)
    return "\n\n".join(parts)


def settings_text(user: User) -> str:
    subqueues = ", ".join(user.subqueues) or "не обрано"
    return (
        "⚙️ <b>Налаштування</b>\n\n"
        f"Підчерги: <b>{subqueues}</b> (змінити — /queue)\n"
        f"⏰ Попереджати про відключення: <b>{fmt_lead(user.lead_min)}</b>\n"
        f"🔌 Повідомляти, коли повертається світло: <b>{'так' if user.notify_on else 'ні'}</b>\n"
        f"📅 Повідомляти про новий / змінений графік: <b>{'так' if user.notify_changes else 'ні'}</b>"
    )


def saved_text(user: User) -> str:
    if not user.subqueues:
        return "Ви не обрали жодної підчерги, тому сповіщень не буде. Обрати — /queue"
    return (
        f"✅ Збережено. Ваші підчерги: <b>{', '.join(user.subqueues)}</b>\n"
        f"Попередження про відключення: {fmt_lead(user.lead_min)}. Змінити — /settings"
    )


# =============================================================== клавіатури

def queue_keyboard(selected: list[str]) -> InlineKeyboardMarkup:
    rows = [
        [
            InlineKeyboardButton(("✅ " if sq in selected else "") + sq, callback_data=f"q:t:{sq}")
            for sq in (f"{q}.1", f"{q}.2")
        ]
        for q in range(1, 7)
    ]
    rows.append([
        InlineKeyboardButton("🏠 Знайти за адресою", callback_data="addr:start"),
        InlineKeyboardButton("💾 Готово", callback_data="q:done"),
    ])
    return InlineKeyboardMarkup(rows)


def settings_keyboard(user: User) -> InlineKeyboardMarkup:
    lead_row = [
        InlineKeyboardButton(("• " if user.lead_min == n else "") + fmt_duration(n), callback_data=f"s:lead:{n}")
        for n in LEAD_OPTIONS
    ]
    lead_row.append(InlineKeyboardButton(("• " if user.lead_min == 0 else "") + "Вимк.", callback_data="s:lead:0"))
    return InlineKeyboardMarkup([
        lead_row,
        [InlineKeyboardButton(f"🔌 Про увімкнення світла: {'так' if user.notify_on else 'ні'}",
                              callback_data="s:on")],
        [InlineKeyboardButton(f"📅 Про зміни графіка: {'так' if user.notify_changes else 'ні'}",
                              callback_data="s:chg")],
    ])


def buttons_grid(buttons: list[InlineKeyboardButton], per_row: int) -> list[list[InlineKeyboardButton]]:
    return [buttons[i:i + per_row] for i in range(0, len(buttons), per_row)]


async def safe_edit(q: CallbackQuery, text: str | None = None, markup: InlineKeyboardMarkup | None = None) -> None:
    try:
        if text is None:
            await q.edit_message_reply_markup(markup)
        else:
            await q.edit_message_text(text, reply_markup=markup)
    except BadRequest as exc:
        if "not modified" not in str(exc).lower():
            raise


# =============================================================== команди

async def cmd_start(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    user = storage.get_user(update.effective_chat.id)
    await update.effective_message.reply_text(
        "👋 Привіт! Я стежу за графіком погодинних відключень (ГПВ) на сайті Хмельницькобленерго "
        "(hoe.com.ua) і попереджаю, коли у вашої підчерги вимикатимуть світло.\n\n"
        "• повідомлю, щойно зʼявиться графік на завтра або зміниться поточний;\n"
        f"• попереджу перед кожним відключенням (зараз — {fmt_lead(user.lead_min)}).\n\n"
        "Довідка — /help",
        reply_markup=MAIN_KEYBOARD,
    )
    if not user.subqueues:
        await ask_queue(update.effective_message, user)


async def cmd_help(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    await update.effective_message.reply_text(
        "ℹ️ <b>Що вміє бот</b>\n"
        f"• кожні {fmt_duration(POLL_INTERVAL // 60 or 1)} перевіряє сторінку графіка ГПВ на hoe.com.ua;\n"
        "• повідомляє про новий або змінений графік для ваших підчерг;\n"
        "• попереджає за 15 / 30 / 60 хв до відключення;\n"
        "• за бажанням повідомляє, коли за графіком повертається світло.\n\n"
        "<b>Команди</b>\n"
        "/today — графік на сьогодні\n"
        "/tomorrow — графік на завтра\n"
        "/all — графік усіх підчерг\n"
        "/queue — обрати підчергу\n"
        "/address — знайти підчергу за адресою\n"
        "/settings — налаштування сповіщень\n"
        "/stop — відписатися\n\n"
        "⚠️ Графіки аварійних відключень (ГАВ) вводять без попередження, тому передбачити їх бот не може. "
        "Графік ГПВ — прогноз, енергетики можуть його змінювати.\n\n"
        f"Перевірити чергу на сайті: {QUEUE_LOOKUP_URL}",
    )


async def ask_queue(message: Message, user: User) -> None:
    await message.reply_text(
        "🔢 Оберіть свою підчергу (можна кілька).\n"
        "Не знаєте свою? Натисніть «🏠 Знайти за адресою».",
        reply_markup=queue_keyboard(user.subqueues),
    )


async def cmd_queue(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    await ask_queue(update.effective_message, storage.get_user(update.effective_chat.id))


async def show_day(update: Update, offset_days: int) -> None:
    user = storage.get_user(update.effective_chat.id)
    if not user.subqueues:
        await ask_queue(update.effective_message, user)
        return
    day = now().date() + timedelta(days=offset_days)
    await update.effective_message.reply_text(render_day(day, user, storage.get_schedules()))


async def cmd_today(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    await show_day(update, 0)


async def cmd_tomorrow(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    await show_day(update, 1)


async def cmd_all(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    user = storage.get_user(update.effective_chat.id)
    await update.effective_message.reply_text(render_full(user, storage.get_schedules()))


async def cmd_settings(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    user = storage.get_user(update.effective_chat.id)
    await update.effective_message.reply_text(settings_text(user), reply_markup=settings_keyboard(user))


async def cmd_stop(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    storage.delete_user(update.effective_chat.id)
    await update.effective_message.reply_text("🔕 Ви відписалися від сповіщень. Повернутися — /start")


# =============================================================== пошук підчерги за адресою

async def cmd_address(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    await start_address(update.effective_message, context)


async def start_address(message: Message, context: ContextTypes.DEFAULT_TYPE) -> None:
    context.user_data["addr"] = {"step": "settlement"}
    await message.reply_text(
        "🏠 <b>Пошук підчерги за адресою</b>\n\nВведіть назву населеного пункту (наприклад: <i>Хмельницький</i>):",
        reply_markup=InlineKeyboardMarkup([CANCEL_ROW]),
    )


async def address_text(update: Update, context: ContextTypes.DEFAULT_TYPE, addr: dict, text: str) -> None:
    message = update.effective_message
    step = addr["step"]
    if step in ("settlement", "street") and len(text) < 2:
        await message.reply_text("Введіть хоча б 2 літери.")
        return

    if step == "settlement":
        found = (await hoe.search_settlements(text))[:15]
        if not found:
            await message.reply_text("Нічого не знайдено. Перевірте назву й спробуйте ще раз.")
            return
        addr["names"] = {str(i): t for i, t in found}
        rows = [[InlineKeyboardButton(t, callback_data=f"addr:s:{i}")] for i, t in found]
        await message.reply_text("Оберіть населений пункт:", reply_markup=InlineKeyboardMarkup(rows + [CANCEL_ROW]))

    elif step == "street":
        found = (await hoe.search_streets(addr["settlement"], text))[:15]
        if not found:
            await message.reply_text("Вулицю не знайдено. Введіть назву без «вул.», «пров.» тощо.")
            return
        addr["names"] = {str(i): t for i, t in found}
        rows = [[InlineKeyboardButton(t, callback_data=f"addr:st:{i}")] for i, t in found]
        await message.reply_text("Оберіть вулицю:", reply_markup=InlineKeyboardMarkup(rows + [CANCEL_ROW]))

    elif step == "house":
        houses: list[str] = addr["houses"]
        norm = text.lower().replace(" ", "")
        exact = [i for i, h in enumerate(houses) if h.lower().replace(" ", "") == norm]
        if exact:
            await show_address_result(message, context, exact[0])
            return
        similar = [i for i, h in enumerate(houses) if h.lower().replace(" ", "").startswith(norm)][:30]
        if similar:
            buttons = [InlineKeyboardButton(houses[i], callback_data=f"addr:h:{i}") for i in similar]
            await message.reply_text("Оберіть будинок:",
                                     reply_markup=InlineKeyboardMarkup(buttons_grid(buttons, 5) + [CANCEL_ROW]))
        else:
            sample = ", ".join(houses[:60]) + (" …" if len(houses) > 60 else "")
            await message.reply_text(f"Будинку «{html.escape(text)}» немає в базі. Є такі:\n{html.escape(sample)}")


async def address_callback(q: CallbackQuery, context: ContextTypes.DEFAULT_TYPE, data: str) -> None:
    addr = context.user_data.get("addr")
    if addr is None:
        await q.answer("Пошук застарів, почніть знову: /address", show_alert=True)
        return

    if data.startswith("addr:s:"):
        sid = data.removeprefix("addr:s:")
        addr.update(step="street", settlement=int(sid), settlement_name=addr.get("names", {}).get(sid, ""))
        await q.answer()
        await safe_edit(q, f"📍 {html.escape(addr['settlement_name'])}\n\n"
                           "Введіть назву вулиці (без «вул.», наприклад: <i>Подільська</i>):",
                        InlineKeyboardMarkup([CANCEL_ROW]))

    elif data.startswith("addr:st:"):
        sid = data.removeprefix("addr:st:")
        await q.answer()
        houses = await hoe.houses(int(sid))
        addr.update(step="house", street=int(sid), street_name=addr.get("names", {}).get(sid, ""), houses=houses)
        place = f"📍 {html.escape(addr['settlement_name'])}, {html.escape(addr['street_name'])}"
        if not houses:
            context.user_data.pop("addr", None)
            await safe_edit(q, f"{place}\n\nДля цієї вулиці на сайті немає будинків. Спробуйте /address ще раз.")
            return
        rows = []
        if len(houses) <= 30:
            rows = buttons_grid([InlineKeyboardButton(h, callback_data=f"addr:h:{i}") for i, h in enumerate(houses)], 5)
        await safe_edit(q, f"{place}\n\nВведіть номер будинку" + (" або оберіть його:" if rows else ":"),
                        InlineKeyboardMarkup(rows + [CANCEL_ROW]))

    elif data.startswith("addr:h:"):
        await q.answer()
        idx = int(data.removeprefix("addr:h:"))
        if addr.get("step") == "house" and 0 <= idx < len(addr.get("houses", [])):
            await safe_edit(q, markup=None)
            await show_address_result(q.message, context, idx)


async def show_address_result(message: Message, context: ContextTypes.DEFAULT_TYPE, idx: int) -> None:
    addr = context.user_data.pop("addr")
    house = addr["houses"][idx]
    gpv, gav, plain = await hoe.address_queues(addr["street"], house)
    gpv = [sq for sq in gpv if sq in SUBQUEUES]
    title = f"🏠 <b>{html.escape(addr['settlement_name'])}, {html.escape(addr['street_name'])}, {html.escape(house)}</b>"
    if not gpv:
        await message.reply_text(f"{title}\n\nСайт не повернув підчергу ГПВ для цієї адреси.\n"
                                 f"<i>{html.escape(plain[:500])}</i>")
        return
    lines = [title, "", f"Підчерга ГПВ: <b>{', '.join(gpv)}</b>"]
    if gav:
        lines.append(f"Черга ГАВ (аварійні відключення): {', '.join(gav)}")
    buttons = [InlineKeyboardButton(f"✅ Обрати {sq}", callback_data=f"q:set:{sq}") for sq in gpv]
    rows = buttons_grid(buttons, 3)
    if len(gpv) > 1:
        lines.append("\nℹ️ Будинок має кілька приєднань, тому належить до кількох підчерг. "
                     "Підчергу саме вашої квартири можна уточнити в офіційному боті @KhmEnergobot.")
        rows.append([InlineKeyboardButton("✅ Обрати всі", callback_data="q:set:" + "|".join(gpv))])
    await message.reply_text("\n".join(lines), reply_markup=InlineKeyboardMarkup(rows))


# =============================================================== текст і кнопки

MENU = {
    BTN_TODAY: cmd_today,
    BTN_TOMORROW: cmd_tomorrow,
    BTN_QUEUE: cmd_queue,
    BTN_ADDRESS: cmd_address,
    BTN_ALL: cmd_all,
    BTN_SETTINGS: cmd_settings,
}


async def on_text(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    text = update.effective_message.text.strip()
    if text in MENU:
        context.user_data.pop("addr", None)
        await MENU[text](update, context)
        return
    addr = context.user_data.get("addr")
    if addr is None:
        await update.effective_message.reply_text("Скористайтеся кнопками меню 👇", reply_markup=MAIN_KEYBOARD)
        return
    try:
        await address_text(update, context, addr, text)
    except httpx.HTTPError as exc:
        log.warning("Помилка запиту до hoe.com.ua: %s", exc)
        await update.effective_message.reply_text("Сайт hoe.com.ua зараз не відповідає. Спробуйте трохи пізніше.")


async def on_callback(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    q = update.callback_query
    data = q.data or ""
    chat_id = update.effective_chat.id

    if data.startswith("q:t:"):
        sq = data.removeprefix("q:t:")
        selected = set(storage.get_user(chat_id).subqueues) ^ {sq}
        new = storage.set_subqueues(chat_id, selected)
        await q.answer(f"Підчерга {sq}: {'додано' if sq in new else 'прибрано'}")
        await safe_edit(q, markup=queue_keyboard(new))

    elif data == "q:done" or data.startswith("q:set:"):
        if data.startswith("q:set:"):
            storage.set_subqueues(chat_id, data.removeprefix("q:set:").split("|"))
        user = storage.get_user(chat_id)
        await q.answer("Збережено")
        if data == "q:done":
            await safe_edit(q, saved_text(user))
        else:
            await safe_edit(q, markup=None)
            await q.message.reply_text(saved_text(user))
        if user.subqueues:
            await q.message.reply_text(render_day(now().date(), user, storage.get_schedules()),
                                       reply_markup=MAIN_KEYBOARD)

    elif data == "addr:start":
        await q.answer()
        await start_address(q.message, context)

    elif data == "addr:cancel":
        context.user_data.pop("addr", None)
        await q.answer("Скасовано")
        await safe_edit(q, "Пошук за адресою скасовано.")

    elif data.startswith("addr:"):
        try:
            await address_callback(q, context, data)
        except httpx.HTTPError as exc:
            log.warning("Помилка запиту до hoe.com.ua: %s", exc)
            await q.message.reply_text("Сайт hoe.com.ua зараз не відповідає. Спробуйте трохи пізніше.")

    elif data.startswith("s:"):
        user = storage.get_user(chat_id)
        if data.startswith("s:lead:"):
            minutes = int(data.removeprefix("s:lead:"))
            if minutes in (0, *LEAD_OPTIONS):
                user = storage.update_settings(chat_id, lead_min=minutes)
        elif data == "s:on":
            user = storage.update_settings(chat_id, notify_on=not user.notify_on)
        elif data == "s:chg":
            user = storage.update_settings(chat_id, notify_changes=not user.notify_changes)
        await q.answer("Збережено")
        await safe_edit(q, settings_text(user), settings_keyboard(user))

    else:
        await q.answer()


# =============================================================== фонові задачі

async def send(bot, chat_id: int, text: str) -> bool:
    try:
        await bot.send_message(chat_id, text)
        await asyncio.sleep(0.05)  # не впиратися в ліміти Telegram при розсилці
        return True
    except Forbidden:
        log.info("Користувач %s заблокував бота — видаляю підписку", chat_id)
        storage.delete_user(chat_id)
    except TelegramError as exc:
        log.warning("Не вдалося надіслати повідомлення %s: %s", chat_id, exc)
    return False


async def notify_schedule(bot, new: DaySchedule, old: DaySchedule | None, previous: DaySchedule | None = None) -> None:
    """Розсилає підписникам новий або змінений графік (лише для їхніх підчерг)."""
    for user in storage.all_users():
        if not user.notify_changes:
            continue
        if not new.queues:
            text = f"📢 <b>{fmt_day(new.day)}</b>\n\n{html.escape(new.text)}\n\n{SOURCE_LINK}"
        else:
            changed = [sq for sq in user.subqueues if old is None or old.queues.get(sq) != new.queues.get(sq)]
            if not changed:
                continue
            if old is None or not old.queues:
                parts = [f"📅 Опубліковано графік на <b>{fmt_day(new.day, capital=False)}</b>"]
                parts += [subqueue_block(new, sq, previous=previous) for sq in user.subqueues]
            else:
                parts = [f"✏️ <b>Змінено графік на {fmt_day(new.day, capital=False)}</b>"]
                for sq in changed:
                    was = "немає даних"
                    if sq in old.queues:
                        was = ", ".join(map(fmt_interval, old.queues[sq])) or "без відключень"
                    parts.append(f"{subqueue_block(new, sq, previous=previous)}\n<i>Було: {was}</i>")
            parts.append(SOURCE_LINK)
            text = "\n\n".join(parts)
        await send(bot, user.chat_id, text)


async def poll_site(context: ContextTypes.DEFAULT_TYPE) -> None:
    """Завантажує графік із сайту, зберігає зміни й повідомляє про них."""
    try:
        fresh = await hoe.fetch_schedule()
    except Exception as exc:  # мережа, 5xx, тайм-аут — спробуємо наступного разу
        log.warning("Не вдалося завантажити графік: %s", exc)
        return
    if not fresh:
        log.warning("На сторінці не знайдено графіка — можливо, змінилася верстка сайту (%s)", SCHEDULE_URL)
        return

    first_run = not storage.has_any_schedule()  # при першому запуску нічого не розсилаємо
    stored = storage.get_schedules()
    today = now().date()
    for day in sorted(fresh):
        new, old = fresh[day], stored.get(day)
        if old is not None and old.queues == new.queues and (new.queues or old.text == new.text):
            continue
        storage.save_schedule(new)
        log.info("Графік на %s %s", day, "змінено" if old else "додано")
        if not first_run and day >= today:
            previous = day - timedelta(days=1)
            await notify_schedule(context.bot, new, old, fresh.get(previous) or stored.get(previous))


async def check_reminders(context: ContextTypes.DEFAULT_TYPE) -> None:
    """Щохвилини: попередження перед відключенням і (за бажанням) про повернення світла."""
    moment = now()
    schedules = storage.get_schedules()
    cache: dict[str, list[tuple[datetime, datetime]]] = {}
    for user in storage.all_users():
        for sq in user.subqueues:
            if sq not in cache:
                cache[sq] = [(s, e) for s, e in outages(schedules, sq) if e > moment]
            for start, end in cache[sq]:
                if user.lead_min and start - timedelta(minutes=user.lead_min) <= moment < start:
                    key = f"warn:{user.chat_id}:{sq}:{start.isoformat()}"
                    if not storage.is_sent(key):
                        left = math.ceil((start - moment).total_seconds() / 60)
                        text = (f"⚠️ <b>Підчерга {sq}</b>: через {fmt_duration(left)} відключення світла\n"
                                f"🔴 з {start:%H:%M} до {when(end, start).removeprefix('о ')}")
                        if await send(context.bot, user.chat_id, text):
                            storage.mark_sent(key)
                if user.notify_on and end - POWER_ON_LEAD <= moment < end:
                    key = f"on:{user.chat_id}:{sq}:{end.isoformat()}"
                    if not storage.is_sent(key):
                        text = f"🟢 <b>Підчерга {sq}</b>: за графіком світло зʼявиться {when(end, moment)}"
                        if await send(context.bot, user.chat_id, text):
                            storage.mark_sent(key)


async def cleanup_job(context: ContextTypes.DEFAULT_TYPE) -> None:
    storage.cleanup(now().date() - timedelta(days=3))


# =============================================================== запуск

async def post_init(app: Application) -> None:
    await app.bot.set_my_commands([
        BotCommand("today", "Графік на сьогодні"),
        BotCommand("tomorrow", "Графік на завтра"),
        BotCommand("all", "Графік усіх підчерг"),
        BotCommand("queue", "Обрати підчергу"),
        BotCommand("address", "Знайти підчергу за адресою"),
        BotCommand("settings", "Налаштування сповіщень"),
        BotCommand("help", "Довідка"),
        BotCommand("stop", "Відписатися від сповіщень"),
    ])
    me = await app.bot.get_me()
    log.info("Бот @%s запущено. Перевірка сайту кожні %s с", me.username, POLL_INTERVAL)


async def post_shutdown(app: Application) -> None:
    await hoe.close()


async def on_error(update: object, context: ContextTypes.DEFAULT_TYPE) -> None:
    log.error("Помилка під час обробки оновлення", exc_info=context.error)


def main() -> None:
    global storage, hoe
    token = os.getenv("BOT_TOKEN", "").strip()
    if not token:
        raise SystemExit("Не задано BOT_TOKEN. Скопіюйте .env.example у .env і впишіть токен від @BotFather.")

    storage = Storage(DB_PATH)
    hoe = HoeClient()

    app = (
        Application.builder()
        .token(token)
        .defaults(Defaults(parse_mode=ParseMode.HTML, tzinfo=TZ,
                           link_preview_options=LinkPreviewOptions(is_disabled=True)))
        .post_init(post_init)
        .post_shutdown(post_shutdown)
        .build()
    )
    app.add_handler(CommandHandler("start", cmd_start))
    app.add_handler(CommandHandler("help", cmd_help))
    app.add_handler(CommandHandler("today", cmd_today))
    app.add_handler(CommandHandler("tomorrow", cmd_tomorrow))
    app.add_handler(CommandHandler("all", cmd_all))
    app.add_handler(CommandHandler("queue", cmd_queue))
    app.add_handler(CommandHandler("address", cmd_address))
    app.add_handler(CommandHandler("settings", cmd_settings))
    app.add_handler(CommandHandler("stop", cmd_stop))
    app.add_handler(CallbackQueryHandler(on_callback))
    app.add_handler(MessageHandler(filters.TEXT & ~filters.COMMAND, on_text))
    app.add_error_handler(on_error)

    app.job_queue.run_repeating(poll_site, interval=POLL_INTERVAL, first=2, name="poll-site")
    app.job_queue.run_repeating(check_reminders, interval=60, first=20, name="reminders")
    app.job_queue.run_daily(cleanup_job, time=time(3, 0, tzinfo=TZ), name="cleanup")

    app.run_polling(allowed_updates=Update.ALL_TYPES)


if __name__ == "__main__":
    main()
