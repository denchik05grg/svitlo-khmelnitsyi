"""Додаткова перевірка в Chrome. Потрібен Python-пакет playwright. Без зовнішньої мережі."""
import json
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
PAGE = (ROOT / "tests/fixtures/2026-12-30.html").read_text(encoding="utf-8")
MOCK = """
if (location.hostname === '127.0.0.1') {
  const native = window.fetch.bind(window);
  window.notices = [];
  window.requests = [];
  Object.defineProperty(window, 'Notification', {value:{permission:'granted'}});
  const sub = {endpoint:'https://example.com/test', toJSON(){return {endpoint:this.endpoint}},
    async unsubscribe(){localStorage.mockOff = 'yes'; return true}};
  PushManager.prototype.getSubscription = async () => localStorage.mockOff ? null : sub;
  PushManager.prototype.subscribe = async () => {localStorage.removeItem('mockOff'); return sub;};
  ServiceWorkerRegistration.prototype.showNotification = async (title) => notices.push(title);
  window.fetch = async (url, init) => {
    const u = new URL(url, location.href);
    if (u.pathname.endsWith('/transit-schedules.json')) return Response.json({
      updated:'2026-12-23', directions:[{id:1,type:'bus',route:'15',name:'Площа - Парк',
        stops:[{name:'Площа',id:2,minutes:0},{name:'Парк',id:3,minutes:4}],weekdays:[525],weekends:[]}]
    });
    if (u.pathname.endsWith('/transit-shapes.json')) return Response.json({directions:{
      1:{type:'bus',route:'15',lines:[[[49.42,27],[49.423,26.999],[49.43,27]]]}
    }});
    if (u.origin === location.origin) return native(url, init);
    requests.push(u.pathname);
    if (u.pathname === '/history') return Response.json({entries:[]});
    if (u.pathname === '/proxy' && u.href.includes('hoe.com.ua')) return new Response(FIXTURE);
    if (['/subscribe', '/unsubscribe'].includes(u.pathname)) return Response.json({ok:true});
    if (u.pathname === '/transport') {
      const bus = {name:'Парк', route:'15', type:'bus', time:Date.now(), lat:49.42, lon:27};
      return Response.json({vehicles:[bus, {...bus, type:'trolleybus', lon:26.975}]});
    }
    if (u.pathname === '/transport/stops') {
      return Response.json({stops:[{name:'Площа', lat:49.42, lon:27},{name:'Парк',lat:49.43,lon:27}]});
    }
    throw new TypeError('Offline test');
  };
}
""".replace("FIXTURE", json.dumps(PAGE))


class Static(SimpleHTTPRequestHandler):
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, ".js": "text/javascript"}

    def log_message(self, *args):
        pass


def check(browser, base):
    context = browser.new_context(viewport={"width": 360, "height": 740}, timezone_id="Europe/Kyiv")
    context.route("**/*", lambda route: route.continue_() if route.request.url.startswith(base) else route.abort())
    context.add_init_script(MOCK)
    context.set_default_timeout(7000)
    errors = []
    pages = []
    for _ in range(2):
        page = context.new_page()
        page.on("pageerror", lambda err: errors.append(str(err)))
        page.clock.set_fixed_time("2026-12-31T06:20:00Z")
        page.goto(base + "?q=1.1#settings")
        page.locator("[data-action=push-off]").wait_for()
        pages.append(page)

    page.locator("[data-action=push-off]").click()
    for tab in pages:
        tab.locator("#perm [data-action=enable]").wait_for()
        tab.clock.set_fixed_time("2026-12-31T06:40:00Z")
        tab.locator("[data-nav=power]").click()
        tab.locator("#refresh").click()
        tab.wait_for_function("document.querySelector('#dial').innerText.includes('20') && !document.querySelector('#refresh.spinning')")
        assert not tab.evaluate("notices.length")
    page.reload()
    page.wait_for_function("requests.includes('/history')")
    assert page.evaluate("localStorage['gpv.muted']==='true' && !notices.length && !requests.includes('/subscribe')")
    page.locator("[data-nav=settings]").click()
    page.locator("#perm [data-action=enable]").click()
    page.locator("[data-action=push-off]").wait_for()
    assert page.evaluate("localStorage['gpv.muted']==='false' && requests.includes('/subscribe')")
    print("ok  Вимкнення нагадувань, дві вкладки, перезапуск і повторна підписка")

    page.locator("[data-nav=transport]").click()
    page.locator(".tr-pin").first.wait_for()
    assert page.locator(".tr-row").count() == 2
    page.locator(".tr-star").first.click()
    page.locator("#tr-favs").click()
    assert page.locator(".tr-row").count() == 1
    page.locator(".tr-open").click()
    page.locator("#tr-reset").wait_for()
    page.locator("#tr-favs").click()
    page.locator("#tr-direction").select_option("1")
    page.locator("#tr-fit").wait_for()
    assert page.locator("#tr-sequence li").count() == 2
    page.locator("#tr-sequence button").first.click()
    assert page.locator(".tr-board > b").inner_text() == "Площа"
    assert page.locator("a[href*='khm.rozklad.in.ua']").count() == 0
    page.locator("#tr-fit").click()
    page.locator("[data-tr-view=stops]").click()
    page.locator("#tr-search").fill("площ")
    page.locator(".tr-open").click()
    assert page.locator(".tr-board > b").inner_text() == "Площа"
    assert page.locator(".tr-arrival strong").inner_text() == "5 хв"
    page.locator(".tr-arrival button.tr-badge").click()
    assert page.locator("#tr-direction").input_value() == "1"
    page.locator(".tr-board").wait_for(state="detached")
    assert "OpenStreetMap" in page.locator("#tr-path").inner_text()
    assert not errors, errors
    print("ok  Карта, фільтр обраного, вибір маршруту та зупинки")
    context.close()


if __name__ == "__main__":
    handler = partial(Static, directory=str(ROOT / "docs"))
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server, sync_playwright() as p:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            check(p.chromium.launch(channel="chrome"), f"http://127.0.0.1:{server.server_port}/")
        finally:
            server.shutdown()
