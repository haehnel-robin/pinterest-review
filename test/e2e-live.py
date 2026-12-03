"""Live end-to-end run: real Pinterest board → site → study sheet PDF/PNG.

Needs internet access, Chrome and a running local Worker:
    PORT=8787 node worker/test/serve.mjs &
    BOARD_URL=https://pin.it/7d5FV7lGt python3 test/e2e-live.py
Screenshots and the exported files land in test/out/.
"""
import http.server
import os
import socketserver
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "test" / "out"
OUT.mkdir(exist_ok=True)
BOARD = os.environ.get("BOARD_URL", "https://pin.it/7d5FV7lGt")
WORKER = os.environ.get("WORKER", "http://127.0.0.1:8787")


def serve():
    os.chdir(ROOT / "site")
    handler = http.server.SimpleHTTPRequestHandler
    handler.log_message = lambda *a: None
    socketserver.TCPServer.allow_reuse_address = True
    httpd = socketserver.TCPServer(("127.0.0.1", 8000), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def main():
    serve()
    errors = []
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=os.environ.get("CHROME", "/usr/bin/google-chrome"), args=["--no-sandbox"])
        ctx = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True,
                                  accept_downloads=True)
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
        page.goto("http://127.0.0.1:8000/")
        page.fill("#in-worker-quick", WORKER)
        page.click("#form-worker button")
        page.wait_for_selector("#no-worker", state="hidden")
        page.fill("#in-board", BOARD)
        page.check("#in-sections")
        page.click("#btn-load")
        page.wait_for_selector("#view-review:not([hidden])", timeout=240000)
        page.wait_for_timeout(4000)
        print("batch info:", page.inner_text("#batch-info"))
        page.screenshot(path=str(OUT / "live-01-batch.png"))
        tiles = page.locator("#grid .tile")
        for i in range(6):
            tiles.nth(i).click(position={"x": 25, "y": 25})
        page.wait_for_timeout(300)
        page.screenshot(path=str(OUT / "live-02-kept-ticks.png"))
        tiles.nth(2).locator(".zoom").click()
        page.wait_for_timeout(2500)
        page.screenshot(path=str(OUT / "live-03-viewer.png"))
        page.go_back()
        page.click("#nav-keep")
        page.wait_for_selector("#view-keep:not([hidden])")
        page.select_option("select[name=perPage]", "4")
        page.select_option("select[name=notes]", "small")
        page.click("#btn-export")
        page.wait_for_selector("#export-result:not([hidden])", timeout=120000)
        print("export:", page.inner_text("#export-result"))
        with page.expect_download() as dl:
            page.locator("#export-result a[download]").first.click()
        dl.value.save_as(OUT / "live-study.pdf")
        page.click("#form-export .seg label:nth-child(2)")
        page.click("#btn-export")
        page.wait_for_function("document.querySelector('#export-result').innerText.includes('.png')", timeout=120000)
        with page.expect_download() as dl:
            page.locator("#export-result a[download]").first.click()
        dl.value.save_as(OUT / "live-study.png")
        page.screenshot(path=str(OUT / "live-04-kept.png"), full_page=True)
        browser.close()
    print("errors:", errors or "none")
    assert not errors


if __name__ == "__main__":
    main()
