"""Playwright browser E2E verification directly against the compiled Rust `notams` binary."""

from __future__ import annotations

import json
import os
import socket
import subprocess
import time
from pathlib import Path
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener

import pytest

pw = pytest.importorskip("playwright.sync_api")

REPO_ROOT = Path(__file__).resolve().parents[2]
RUST_BIN_RELEASE = REPO_ROOT / "rust" / "target" / "release" / ("notams.exe" if os.name == "nt" else "notams")
RUST_BIN_DEBUG = REPO_ROOT / "rust" / "target" / "debug" / ("notams.exe" if os.name == "nt" else "notams")

RAW = (
    "A0001/26 NOTAMN\nQ) ZGZU/QWMLW/IV/BO/W/000/999/0000N00000E010\n"
    "A) ZGZU\nE) AEROSPACE TEST\n"
    "AREA A BOUNDED BY N240000E1100000-N241000E1100000-N241000E1101000\n"
    "AREA B BOUNDED BY N260000E1100000-N261000E1100000-N261000E1101000\nG) UNL"
)
NOTICES = {
    "ZGZU": [
        {
            "Message": RAW,
            "Number": "A0001/26",
            "transactionID": "101",
            "startDate": "01/01/2026 0000",
            "endDate": "01/01/2026 1200",
        }
    ]
}


def _find_rust_binary() -> Path | None:
    for p in (RUST_BIN_RELEASE, RUST_BIN_DEBUG):
        if p.is_file():
            return p
    return None


def _launch_chromium(playwright):
    if Path(playwright.chromium.executable_path).exists():
        return playwright.chromium.launch()
    for candidate in (
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ):
        if Path(candidate).exists():
            return playwright.chromium.launch(executable_path=candidate)
    pytest.skip("No Playwright Chromium or system Chrome/Edge executable found")


@pytest.fixture
def rust_server(tmp_path):
    binary = _find_rust_binary()
    if binary is None:
        pytest.skip("Rust binary not built (run `cargo build --release` in rust/)")

    cache = tmp_path / "notam_results.json"
    cache.write_text(
        json.dumps({"timestamp": time.time(), "results": NOTICES, "stats": {"fail": 0}}),
        encoding="utf-8",
    )
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]

    env = dict(
        os.environ,
        NOTAMS_HOST="127.0.0.1",
        NOTAMS_PORT=str(port),
        NOTAMS_WEBVIEW_HOST="127.0.0.1",
        NOTAMS_DATA_DIR=str(tmp_path),
        NOTAMS_BROWSER_MODE="true",
        NOTAMS_NO_OPEN_BROWSER="1",
        NOTAMS_FETCH_DAIP="false",
        NOTAMS_FETCH_MSA="false",
        NOTAMS_FETCH_FNS="true",
    )
    proc = subprocess.Popen([str(binary)], cwd=str(REPO_ROOT), env=env)
    base = f"http://127.0.0.1:{port}"
    opener = build_opener(ProxyHandler({}))
    try:
        for _ in range(100):
            if proc.poll() is not None:
                raise RuntimeError(f"Rust server exited early ({proc.returncode})")
            try:
                with opener.open(base + "/api/runtime_status", timeout=0.5) as resp:
                    if resp.status == 200:
                        break
            except URLError:
                time.sleep(0.05)
        else:
            raise TimeoutError("Rust server did not become ready")
        yield base
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


@pytest.mark.parametrize("offline", [False, True])
def test_rust_service_full_ui_manual_globe_measure_and_boundaries(rust_server, offline):
    with pw.sync_playwright() as playwright:
        browser = _launch_chromium(playwright)
        page = browser.new_page(viewport={"width": 1280, "height": 820})
        page_errors = []
        page.on("pageerror", lambda err: page_errors.append(str(err)))
        page.route(
            "**/*",
            lambda r: r.continue_() if r.request.url.startswith(rust_server + "/") else r.abort(),
        )
        if offline:
            page.route("**/api/parse_manual", lambda r: r.abort())

        page.goto(rust_server)
        page.wait_for_function("typeof polygonAuto !== 'undefined' && polygonAuto.length === 2")

        # 1. Verify runtime status & lightweight archive state
        rt = page.evaluate("() => fetch('/api/runtime_status').then(r => r.json())")
        assert rt["runtime"] == "rust"
        assert rt["lightweight_bundle"] is True
        assert rt["archive_available"] is False

        # 2. Verify manual drawing rejects incomplete / Q-only / unsupported arc and accepts valid shapes
        page.locator("#tabBtnManual").click()
        header = "A0001/26 NOTAMN\nQ) ZZZZ/QTEST/IV/BO/W/000/999/1200N01000E001\nE) "
        pair = "1300N01100E-1400N01100E"
        warning = page.locator("#warningInput")
        draw = page.locator("#btnDrawManual")

        for body in (pair, "AREA A: " + pair + " AREA B: 1400N01200E"):
            warning.fill(header + body)
            draw.click()
            err_toast = page.locator(".toast-error").filter(has_text="区域几何").last
            err_toast.wait_for(state="visible")
            assert page.evaluate("manualNotams.length === 0 && collectAllVisibleDropZones().length === 2")
            err_toast.evaluate("el => el.remove()")

        valid = (
            header
            + "AREA A BOUNDED BY "
            + pair
            + "-1400N01200E AREA B BOUNDED BY 1500N01100E-1600N01100E-1600N01200E"
        )
        warning.fill(valid)
        draw.click()
        page.wait_for_function("manualNotams.length === 2 && collectAllVisibleDropZones().length === 4")
        rings = page.evaluate("manualNotams.map(n => n.GEOMETRY.points)")
        assert sorted(rings) == [[[13, 11], [14, 11], [14, 12]], [[15, 11], [16, 11], [16, 12]]]

        bad_arc = header + "FROM N010000E0010000 ALONG AN ARC CENTERED ON N010000E0020000 TO N020000E0020000"
        warning.fill(bad_arc)
        draw.click()
        page.locator(".toast-error").filter(has_text="圆弧").last.wait_for(state="visible")
        assert page.evaluate("manualNotams.length === 2")

        # Valid sector & circle
        sector_raw = (
            header
            + "PART OF A CIRCLE CENTERED AT N100000E0100000 RADIUS OF 10KM FROM 20 DEGREES TO 80 DEGREES CLOCKWISE"
        )
        warning.fill(sector_raw)
        draw.click()
        page.wait_for_function("raw => manualNotams[0].RAWMESSAGE === raw", arg=sector_raw)
        assert page.evaluate("manualNotams[0].GEOMETRY.type") == "sector"

        # 3. Verify offline 3D globe toggles cleanly (wait past entry transition guard)
        page.locator("#btnToggleGlobe").click()
        page.wait_for_function("window.GlobeView && window.GlobeView.isActive()")
        page.wait_for_timeout(700)
        page.locator("#btnToggleGlobe").click()
        page.wait_for_function("window.GlobeView && !window.GlobeView.isActive()")

        # 4. Verify manual geodesic measure tool activates & closes cleanly
        page.locator("#btnToggleMeasure").click()
        assert page.locator("#measureHudPanel").is_visible()
        page.keyboard.press("Escape")

        # 5. Verify no auto-trajectory / auto-launch-site inference elements exist
        assert page.evaluate("typeof drawTrajectory === 'undefined'")
        assert page_errors == [], f"Unexpected browser page errors: {page_errors}"
        browser.close()
