"""End-to-end UI test with Playwright against a local server and a mocked Worker.

    python3 test/ui.test.py            (needs: pip install playwright; a Chrome/Chromium)

Serves ./site on :8000, fakes the Worker at https://worker.test via request routing,
and walks through: load board → keep pins → next batch → kept view → PDF + PNG export.
"""
import http.server
import json
import os
import socketserver
import sys
import threading
import urllib.parse
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
SITE = ROOT / "site"
OUT = ROOT / "test" / "out"
OUT.mkdir(exist_ok=True)

def _png(w, h, rgb):
    import struct, zlib
    raw = b"".join(b"\x00" + bytes(rgb) * w for _ in range(h))
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


PNG = _png(60, 80, (190, 120, 90))

N_PINS = 137


def pins_page(bookmark):
    start = int(bookmark or 0)
    pins = []
    for i in range(start, min(start + 50, N_PINS)):
        u = f"https://i.pinimg.com/736x/aa/bb/cc/{i:032x}.png"
        pins.append({"id": f"e1_test{i}", "w": 600, "h": 600 + (i % 4) * 150, "s": u, "m": u, "l": u, "o": u,
                     "t": f"Study pin {i} ünïcødé 🎨", "c": "#cfa"})
    nxt = start + 50
    return {"pins": pins, "bookmark": str(nxt) if nxt < N_PINS else None, "raw": len(pins)}


API = {"enabled": False, "calls": []}


def handle_worker(route):
    url = urllib.parse.urlparse(route.request.url)
    q = urllib.parse.parse_qs(url.query)
    cors = {"Access-Control-Allow-Origin": "*"}
    if url.path == "/":
        return route.fulfill(json={"ok": True, "pinterestApi": API["enabled"]}, headers=cors)
    if url.path.startswith("/pinterest/"):
        method = route.request.method
        path = url.path[len("/pinterest/"):]
        assert route.request.headers.get("authorization") == "Bearer TESTTOKEN"
        API["calls"].append((method, path))
        if path == "user_account":
            return route.fulfill(json={"username": "Robin"}, headers=cors)
        if path == "boards" and method == "POST":
            body = json.loads(route.request.post_data)
            return route.fulfill(status=201, json={"id": "555", "name": body["name"]}, headers=cors)
        if path == "boards/777/pins":
            items = [{"id": str(50000 + i), "media": {"images": {"150x150": {"url": f"https://i.pinimg.com/150x150/aa/bb/cc/{i:032x}.png"}}}}
                     for i in range(N_PINS)]
            return route.fulfill(json={"items": items, "bookmark": None}, headers=cors)
        if path.startswith("pins/") and (path.endswith("/save") or method == "DELETE"):
            return route.fulfill(status=201 if method == "POST" else 204, body="" if method == "DELETE" else "{}", headers=cors)
        return route.fulfill(status=403, json={"error": "unexpected " + path}, headers=cors)
    if url.path == "/api/board":
        assert q["url"][0] == "https://pin.it/7d5FV7lGt", q
        return route.fulfill(json={"id": "777", "name": "Style & Inspiration", "username": "robin", "slug": "style",
                                   "path": "/robin/style/", "url": "https://www.pinterest.com/robin/style/",
                                   "pinCount": N_PINS, "sectionCount": 0}, headers=cors)
    if url.path == "/api/pins":
        return route.fulfill(json=pins_page(q.get("bookmark", [None])[0]), headers=cors)
    if url.path == "/img":
        return route.fulfill(body=PNG, headers={**cors, "Content-Type": "image/png"})
    return route.fulfill(status=404, json={"error": "nope"}, headers=cors)


def handle_pinimg(route):
    # no CORS header → forces the app to use the Worker image proxy for export
    return route.fulfill(body=PNG, headers={"Content-Type": "image/png"})


def serve():
    os.chdir(SITE)
    handler = http.server.SimpleHTTPRequestHandler
    handler.log_message = lambda *a: None
    socketserver.TCPServer.allow_reuse_address = True
    httpd = socketserver.TCPServer(("127.0.0.1", 8000), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def main():
    httpd = serve()
    errors = []
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=os.environ.get("CHROME", "/usr/bin/google-chrome"), args=["--no-sandbox"])
        ctx = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True,
                                  accept_downloads=True)
        ctx.route("https://worker.test/**", handle_worker)
        ctx.route("https://i.pinimg.com/**", handle_pinimg)
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
        page.on("console", lambda m: m.type == "error" and errors.append(f"console: {m.text}"))

        page.goto("http://127.0.0.1:8000/")
        page.wait_for_selector("#no-worker:not([hidden])")
        page.screenshot(path=str(OUT / "01-setup-no-worker.png"))
        page.fill("#in-worker-quick", "https://worker.test")
        page.click("#form-worker button")
        page.wait_for_selector("#no-worker", state="hidden")
        assert page.input_value("#in-board") == "https://pin.it/7d5FV7lGt"
        page.fill("#in-batch", "20")
        page.click("#btn-load")
        page.wait_for_selector("#view-review:not([hidden])", timeout=15000)
        page.wait_for_timeout(500)
        tiles = page.locator("#grid .tile")
        assert tiles.count() == 20, tiles.count()
        assert "of 137" in page.inner_text("#batch-info"), page.inner_text("#batch-info")
        page.screenshot(path=str(OUT / "02-batch.png"))

        # keep 3 pins
        for i in (0, 3, 5):
            tiles.nth(i).click(position={"x": 30, "y": 30})
        assert page.locator("#grid .tile.kept").count() == 3
        assert page.inner_text("#kept-count") == "3"
        page.screenshot(path=str(OUT / "03-kept-ticks.png"))

        # lightbox
        tiles.nth(1).locator(".zoom").click()
        page.wait_for_selector("#lightbox:not([hidden])")
        page.click("#lb-keep")
        assert page.inner_text("#kept-count") == "4"
        page.click("#lb-next")
        assert page.inner_text("#lb-count").startswith("3 /")
        page.screenshot(path=str(OUT / "04-lightbox.png"))
        page.go_back()
        page.wait_for_selector("#lightbox", state="hidden")
        assert page.locator("#view-review").is_visible()

        # next batch: no repeats, kept stays
        first_batch = set(tiles.evaluate_all("els => els.map(e => e.dataset.id)"))
        page.click("#btn-next")
        page.wait_for_timeout(300)
        second = set(page.locator("#grid .tile").evaluate_all("els => els.map(e => e.dataset.id)"))
        assert len(second) == 20 and not (first_batch & second), (len(second), first_batch & second)
        page.locator("#grid .tile").nth(2).click(position={"x": 30, "y": 30})
        assert page.inner_text("#kept-count") == "5"

        # cycle through all → new round message, never shows kept pins
        for _ in range(7):
            page.click("#btn-next")
        kept_ids = set(page.evaluate("JSON.parse(localStorage.getItem('pinterest-review:v1')).reviews['777'].kept.map(p=>p.id)"))
        shown = set(page.locator("#grid .tile").evaluate_all("els => els.map(e => e.dataset.id)"))
        assert not (kept_ids & shown)

        # reload keeps state
        page.reload()
        page.wait_for_selector("#view-review:not([hidden])")
        assert page.inner_text("#kept-count") == "5"

        # kept view + export
        page.click("#nav-keep")
        page.wait_for_selector("#view-keep:not([hidden])")
        assert page.locator("#keep-grid .tile").count() == 5
        page.select_option("select[name=perPage]", "2")
        page.select_option("select[name=notes]", "medium")
        page.check("input[name=titles]")
        page.wait_for_timeout(200)
        assert "3 pages" in page.inner_text("#layout-count"), page.inner_text("#layout-count")
        page.screenshot(path=str(OUT / "05-keep.png"), full_page=True)
        page.click("#btn-export")
        page.wait_for_selector("#export-result:not([hidden])", timeout=30000)
        res = page.inner_text("#export-result")
        assert "Ready" in res and "could not" not in res, res
        with page.expect_download() as dl:
            page.locator("#export-result a[download]").first.click()
        pdf_path = OUT / "study.pdf"
        dl.value.save_as(pdf_path)
        data = pdf_path.read_bytes()
        assert data.startswith(b"%PDF") and data.count(b"/Type /Page\n") + data.count(b"/Type /Page\r") >= 1, data[:20]
        page.screenshot(path=str(OUT / "06-export-done.png"), full_page=True)

        # PNG
        page.click("#form-export .seg label:nth-child(2)")
        page.click("#btn-export")
        page.wait_for_function("document.querySelector('#export-result').innerText.includes('.png')", timeout=30000)
        with page.expect_download() as dl:
            page.locator("#export-result a[download]").first.click()
        png_path = OUT / "study.png"
        dl.value.save_as(png_path)
        assert png_path.read_bytes()[:4] == b"\x89PNG"

        # Pinterest API flow (mocked): save kept pins to a new board and remove them from the original
        API["enabled"] = True
        page.evaluate("""() => { const s = JSON.parse(localStorage.getItem('pinterest-review:v1'));
            s.pinterest = { token: 'TESTTOKEN', exp: Date.now() + 86400000 }; localStorage.setItem('pinterest-review:v1', JSON.stringify(s)); }""")
        page.reload()
        page.wait_for_selector("#form-pt")
        page.wait_for_function("document.querySelector('#pt-who').textContent.includes('@Robin')")
        assert not page.is_disabled("#form-pt input[name=remove]")
        kept_before = page.evaluate("JSON.parse(localStorage.getItem('pinterest-review:v1')).reviews['777'].kept.map(p=>p.id)")
        page.check("#form-pt input[name=remove]")
        page.once("dialog", lambda d: d.accept())
        page.click("#form-pt button[type=submit]")
        page.wait_for_function("document.querySelector('#pt-log').textContent.includes('Done:')", timeout=15000)
        log = page.inner_text("#pt-log")
        assert "5 saved" in log and "5 removed" in log, log
        saves = [c for c in API["calls"] if c[1].endswith("/save")]
        deletes = [c for c in API["calls"] if c[0] == "DELETE"]
        expected = {f"pins/{50000 + int(k.replace('e1_test', ''))}/save" for k in kept_before}
        assert {c[1] for c in saves} == expected, (saves, expected)
        assert len(deletes) == 5
        removed = page.evaluate("JSON.parse(localStorage.getItem('pinterest-review:v1')).reviews['777'].removed")
        assert sorted(removed) == sorted(kept_before), removed
        page.screenshot(path=str(OUT / "08-pinterest-saved.png"), full_page=True)

        # remove one kept, clear all
        page.locator("#keep-grid .tile .remove").first.click()
        assert page.locator("#keep-grid .tile").count() == 4
        page.on("dialog", lambda d: d.accept())
        page.click("#btn-clear-kept")
        page.wait_for_selector("#keep-empty:not([hidden])")
        assert page.inner_text("#kept-count") == "0"

        # desktop layout screenshot
        page2 = browser.new_page(viewport={"width": 1280, "height": 900})
        page2.goto("http://127.0.0.1:8000/")
        page2.evaluate("localStorage.clear()")
        page2.goto("http://127.0.0.1:8000/")
        page2.click("#btn-demo")
        page2.wait_for_selector("#view-review:not([hidden])")
        page2.wait_for_timeout(600)
        for i in (1, 4):
            page2.locator("#grid .tile").nth(i).click(position={"x": 30, "y": 30})
        page2.screenshot(path=str(OUT / "07-desktop-demo.png"))
        browser.close()
    httpd.shutdown()
    real_errors = [e for e in errors if "favicon" not in e]
    if real_errors:
        print("\n".join(real_errors))
        sys.exit(1)
    print("UI test passed")


if __name__ == "__main__":
    main()
