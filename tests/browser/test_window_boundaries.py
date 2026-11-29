"""End-to-end checks with two published areas in one window, independent of online sources."""

import json
import threading
from unittest.mock import patch

import pytest
from werkzeug.serving import make_server

import config
from service.fetch.faa_browser import CamoufoxKernelMissingError
from service.server import app

pw = pytest.importorskip("playwright.sync_api")

RAW = (
    "A0001/26 NOTAMN\nQ) ZGZU/QWMLW/IV/BO/W/000/999/0000N00000E010\n"
    "A) ZGZU\nE) AEROSPACE TEST\n"
    "AREA A: N240000E1100000-N241000E1100000-N241000E1101000\n"
    "AREA B: N260000E1100000-N261000E1100000-N261000E1101000\nG) UNL"
)
NOTICES = {"ZGZU": [{"Message": RAW, "Number": "A0001/26", "transactionID": "101",
                     "startDate": "01/01/2026 0000", "endDate": "01/01/2026 1200"}]}


@pytest.fixture
def cached_map(tmp_path):
    cache = tmp_path / "notam_results.json"
    cache.write_text(json.dumps({"timestamp": 1, "results": NOTICES, "stats": {"fail": 0}}))
    with (
        patch.multiple(config, FETCH_DAIP=False, FETCH_FNS=True, FETCH_DINS=False,
                       FETCH_MSA=False, FETCH_MSI=False, EXCLUDE_RECTS=[]),
        patch("service.fetch.FNS_NOTAM_SEARCH.get_cache_path", return_value=cache),
        patch("service.fetch.FNS_NOTAM_SEARCH.fetch", side_effect=CamoufoxKernelMissingError()),
        patch("service.fetch.FNS_NOTAM_ARCHIVE_SEARCH.fetch", return_value=NOTICES),
    ):
        server = make_server("127.0.0.1", 0, app, threaded=True)
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join()
            server.server_close()


@pytest.mark.parametrize("offline", [False, True])
def test_manual_draw_uses_published_body_areas(cached_map, offline):
    with pw.sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        page = browser.new_page(viewport={"width": 1200, "height": 800})
        page.route("**/*", lambda r: r.continue_() if r.request.url.startswith(cached_map + "/") else r.abort())
        if offline:
            page.route("**/api/parse_manual", lambda r: r.abort())
        page.goto(cached_map)
        page.wait_for_function("polygonAuto.length === 2")
        page.locator("#tabBtnManual").click()
        header = "A0001/26 NOTAMN\nQ) ZZZZ/QTEST/IV/BO/W/000/999/1200N01000E001\nE) "
        pair = "1300N01100E-1400N01100E"
        warning = page.locator("#warningInput")
        draw = page.locator("#btnDrawManual")
        for body in (pair, "AREA A: " + pair + " AREA B: 1400N01200E"):
            warning.fill(header + body)
            draw.click()
            error = page.locator(".toast-error").filter(has_text="区域几何").last
            error.wait_for(state="visible")
            assert page.evaluate("manualNotams.length === 0 && collectAllVisibleDropZones().length === 2")
            error.evaluate("element => element.remove()")

        valid = header + "AREA A: " + pair + "-1400N01200E AREA B: 1500N01100E-1600N01100E-1600N01200E"
        warning.fill(valid)
        draw.click()
        page.wait_for_function("manualNotams.length === 2 && collectAllVisibleDropZones().length === 4")
        rings = page.evaluate("manualNotams.map(n => n.GEOMETRY.points)")
        assert sorted(rings) == [[[13, 11], [14, 11], [14, 12]], [[15, 11], [16, 11], [16, 12]]]
        assert page.evaluate("raw => manualNotams.every(n => n.RAWMESSAGE === raw)", valid)
        browser.close()


def test_window_boundaries_and_exports(cached_map):
    with pw.sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        page = browser.new_page(viewport={"width": 1200, "height": 800})
        errors = []
        page.on("pageerror", lambda exc: errors.append(str(exc)))
        page.route("**/*", lambda r: r.continue_() if r.request.url.startswith(cached_map + "/") else r.abort())
        page.goto(cached_map)
        page.wait_for_function("window.dict?.NUM === 2 && polygonAuto.length === 2")
        assert page.evaluate("dict.FROM_CACHE && dict.KERNEL_MISSING")
        assert page.locator("#notamList .cluster-title").all_text_contents() == ["ZGZU · 2 片落区"]
        assert page.locator("#btnToggleTrajectory").count() == 0

        # Older aggregate responses may contain only the published coordinate strings.
        page.evaluate("delete dict.GEOMETRY; drawAllAutoNotams(); updateSidebar()")
        page.evaluate("searchArchiveNotams('2026-01-01', 'ZGZU')")
        assert page.locator("#archiveListContainer .cluster-title").all_text_contents() == ["ZGZU · 2 片落区"]
        page.evaluate("raw => drawWarning(raw)", RAW)
        assert page.evaluate("collectAllVisibleDropZones().length") == 6
        for polygon in page.evaluate("""collectAllVisibleDropZones().map(layer => ({
            raw: layer._hudMeta.rawMessage, geo: JSON.parse(AeroGeo.buildGeoJSON(layer._hudMeta))
        }))"""):
            assert polygon["raw"] == RAW
            assert polygon["geo"]["geometry"]["type"] == "Polygon"
            (ring,) = polygon["geo"]["geometry"]["coordinates"]
            assert len(ring) == 4 and ring[0] == ring[-1]

        page.evaluate("flyToCluster(Object.keys(dict.CLASSIFY)[0]); map.stop()")
        assert page.evaluate("""() => {
            const lines = [];
            map.eachLayer(l => { if (l instanceof L.Polyline && !(l instanceof L.Polygon)) lines.push(l); });
            return lines.length;
        }""") == 0

        # Each globe arc must trace an edge of a published ring, including in the export renderer.
        page.evaluate("""() => {
            const edges = new Set();
            for (const layer of collectAllVisibleDropZones()) {
                const ring = layer._hudMeta.latlngs;
                ring.forEach((a, i) => edges.add(JSON.stringify([a, ring[(i + 1) % ring.length]])));
            }
            window.zoneEdgesDrawn = 0;
            const arc = AeroGeo.greatCircleArc;
            AeroGeo.greatCircleArc = function(a, b, steps) {
                if (!edges.has(JSON.stringify([a, b]))) throw Error('Unexpected line outside a published boundary');
                zoneEdgesDrawn++;
                return arc.call(this, a, b, steps);
            };
            document.getElementById('exportRange').value = 'full';
            document.getElementById('exportQuality').value = '1';
        }""")
        for globe in (False, True):
            if globe:
                page.locator("#btnToggleGlobe").click()
                page.wait_for_function("GlobeView.isActive() && window.zoneEdgesDrawn > 0")
            with page.expect_download() as download:
                page.evaluate("exportMapAsImage()")
            output = download.value
            assert ("GLOBE_" in output.suggested_filename) == globe
            assert output.path().read_bytes()[:8] == b"\x89PNG\r\n\x1a\n"
            if globe:
                state = page.evaluate("GlobeView.getCameraState()")
                assert state["lat"] == pytest.approx(25 + 5 / 60)
                assert state["lng"] == pytest.approx(110 + 5 / 60)
        # The desktop bridge can arrive after scripts have loaded.
        page.route("**/save_image", lambda r: r.fulfill(json={"success": True, "filePath": "map.png"}))
        page.evaluate("window.pywebview = {}")
        with page.expect_request("**/save_image") as saved:
            page.evaluate("saveOrDownloadCanvas(document.createElement('canvas'), 'png', 1)")
        assert saved.value.post_data_json["data_url"].startswith("data:image/png;base64,")
        assert not errors
        browser.close()
