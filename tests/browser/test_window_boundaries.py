"""End-to-end checks with two published areas in one window, independent of online sources."""

import json
from io import BytesIO
import threading
from unittest.mock import patch

import pytest
from PIL import Image
from shapely.affinity import translate
from shapely.geometry import LineString, Polygon, shape
from shapely.ops import unary_union
from werkzeug.serving import make_server

import config
from service.fetch.faa_browser import CamoufoxKernelMissingError
from service.server import app

pw = pytest.importorskip("playwright.sync_api")

RAW = (
    "A0001/26 NOTAMN\nQ) ZGZU/QWMLW/IV/BO/W/000/999/0000N00000E010\n"
    "A) ZGZU\nE) AEROSPACE TEST\n"
    "AREA A BOUNDED BY N240000E1100000-N241000E1100000-N241000E1101000\n"
    "AREA B BOUNDED BY N260000E1100000-N261000E1100000-N261000E1101000\nG) UNL"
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

        valid = header + "AREA A BOUNDED BY " + pair + "-1400N01200E AREA B BOUNDED BY 1500N01100E-1600N01100E-1600N01200E"
        warning.fill(valid)
        draw.click()
        page.wait_for_function("manualNotams.length === 2 && collectAllVisibleDropZones().length === 4")
        rings = page.evaluate("manualNotams.map(n => n.GEOMETRY.points)")
        assert sorted(rings) == [[[13, 11], [14, 11], [14, 12]], [[15, 11], [16, 11], [16, 12]]]
        assert page.evaluate("raw => manualNotams.every(n => n.RAWMESSAGE === raw)", valid)

        bad_arc = header + "FROM N010000E0010000 ALONG AN ARC CENTERED ON N010000E0020000 TO N020000E0020000"
        warning.fill(bad_arc)
        draw.click()
        page.locator(".toast-error").filter(has_text="圆弧").last.wait_for(state="visible")
        assert page.evaluate("manualNotams.length") == 2
        for curve in ("PART OF A CIRCLE CENTERED AT N100000E0100000 RADIUS OF 10KM FROM 20 DEGREES TO 80 DEGREES CLOCKWISE",
                      "N000000E0000000-N001000E0000000 CLOCKWISE VIA A 10NM ARC CENTERED ON N000000E0000000 TO N000000E0001000"):
            raw = header + curve
            (reference,) = app.test_client().post("/parse_areas", json={"text": raw}).get_json()["GEOMETRY"]
            warning.fill(raw)
            draw.click()
            page.wait_for_function("raw => manualNotams[0].RAWMESSAGE === raw", arg=raw)
            rendered = page.evaluate("manualNotams[0].GEOMETRY")
            assert rendered["type"] == reference["type"]
            assert rendered["radiusMeters"] == reference["radiusMeters"]
            assert rendered["coordinates"] == reference["coordinates"]

        msi = "HYDROLANT 123/26 " + pair + "-1400N01200E"
        warning.fill(msi)
        draw.click()
        page.wait_for_function("raw => manualNotams[0].RAWMESSAGE === raw", arg=msi)
        assert page.evaluate("JSON.parse(AeroGeo.buildGeoJSON(manualNotams[0].polygon._hudMeta)).properties.source") == "MSI_NAV"
        browser.close()


def check_manual_partition_inputs(page):
    page.locator("#tabBtnManual").click()
    warning = page.locator("#warningInput")
    draw = page.locator("#btnDrawManual")
    a = "N010000E0010000-N010000E0020000-N020000E0020000"
    b = "N040000E0040000-N040000E0050000-N050000E0050000"
    for heading in ("IS BOUNDED BY", "BOUND BY", "BOUNDED BY"):
        raw = f"E) AREA A {heading} {a}\nAREA B {heading} {b}"
        warning.fill(raw)
        draw.click()
        page.wait_for_function("raw => manualNotams[0]?.RAWMESSAGE === raw", arg=raw)
        rings = page.evaluate("raw => manualNotams.filter(n => n.RAWMESSAGE === raw).map(n => n.COORDINATES)", raw)
        assert sorted(rings) == [a, b]

    count = page.evaluate("manualNotams.length")
    for invalid in ("N016100E0010000", "N010060E0010000", "N010000E0016000", "010000N0010060E",
                    "01-60.00N/001-00.00E", "N010000E1800001"):
        warning.fill(f"E) AREA A: {invalid}-{a}")
        draw.click()
        error = page.locator(".toast-error").filter(has_text="无效坐标").last
        error.wait_for(state="visible")
        assert page.evaluate("manualNotams.length") == count
        error.evaluate("e => e.remove()")
    valid = f"E) AREA A: N015959E0015959-{a}"
    warning.fill(valid)
    draw.click()
    page.wait_for_function("raw => manualNotams[0]?.RAWMESSAGE === raw", arg=valid)
    assert page.evaluate("manualNotams.length") == count + 1


def check_manual_mixed_coordinates(page):
    page.locator("#tabBtnManual").click()
    warning = page.locator("#warningInput")
    draw = page.locator("#btnDrawManual")
    triangle = "N010000E0010000-N010000E0020000-N020000E0020000"
    expected = [[1, 1], [1, 2], [2, 2], [2, 1]]
    for fourth in ("N020000E0010000", "N02 00 00 E001 00 00", "02 00 00N 001 00 00E",
                   "02-00.00N/001-00.00E", "02°00′00″N 001°00′00″E", "02N001E"):
        raw = f"E) AREA A: {triangle}-{fourth}"
        warning.fill(raw)
        draw.click()
        page.wait_for_function("raw => manualNotams[0]?.RAWMESSAGE === raw", arg=raw)
        assert page.evaluate("manualNotams[0].GEOMETRY.points") == expected
    count = page.evaluate("manualNotams.length")
    for fourth in ("N02 61 00 E001 00 00", "N02 ?? 00 E001 00 00", "N02 00 00 E001 ?? 00",
                   "02-00.??N/001-00.00E", "02-00.00N/001-00.??E"):
        warning.fill(f"E) AREA A: {triangle}-{fourth}")
        draw.click()
        error = page.locator(".toast-error").filter(has_text="无效坐标").last
        error.wait_for(state="visible")
        assert page.evaluate("manualNotams.length") == count
        error.evaluate("e => e.remove()")
    for incomplete in ("N02 00 00 E001 00 00", "N02 ?? 00 E001 00 00", "N02 00 00 E001 ?? 00",
                       "N02 00 00", "BOUNDARY NOT PROVIDED", ""):
        warning.fill(f"E) AREA A: {triangle}. AREA B: {incomplete}")
        draw.click()
        error = page.locator(".toast-error").last
        error.wait_for(state="visible")
        assert any(text in error.inner_text() for text in ("区域几何不完整", "无效坐标"))
        assert page.evaluate("manualNotams.length") == count
        error.evaluate("e => e.remove()")


def check_manual_notice_references(page):
    triangle = "N010000E0010000-N010000E0020000-N020000E0020000"
    quad = "N392852E0955438-N385637E0955854-N390118E0970056-N393335E0965708"
    summary = ("A1690/23 - A TEMPORARY DANGER AREA ESTABLISHED BOUNDED BY: " + quad +
               " BACK TO START. VERTICAL LIMITS:SFC-UNL. SFC - UNL, 06 JUL 03:18 2023 UNTIL 06 JUL 04:45 2023.")
    body = "A0001/26 NOTAMN\nQ) ZZZZ/QRTCA/IV/BO/W/000/999/0000N00000E010\nE) AREA A IS BOUNDED BY " + triangle
    cases = [(summary.replace("A1690", series + "1690"), quad) for series in ("A", "E", "N")]
    cases.extend((body + ending, triangle) for ending in (
        ". REF NOTAM A1234/26.", ". REF NOTAM E1234/26.", ". ATS RTE A12 CLSD.", ". ATS RTE W12 CLSD.",
        ", S2345/26.", ". AIRWAY N37.", ". RWY 12 AND HOLDING FIX N12.",
    ))
    page.locator("#tabBtnManual").click()
    for raw, expected in cases:
        page.locator("#warningInput").fill(raw)
        page.locator("#btnDrawManual").click()
        page.wait_for_function("raw => manualNotams[0]?.RAWMESSAGE === raw", arg=raw)
        (row,) = page.evaluate("raw => manualNotams.filter(n => n.RAWMESSAGE === raw).map(n => n.COORDINATES)", raw)
        assert row == expected


@pytest.mark.parametrize("offline", [False, True])
def test_manual_partition_inputs(cached_map, offline):
    with pw.sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        page = browser.new_page()
        page.route("**/*", lambda r: r.continue_() if r.request.url.startswith(cached_map + "/") else r.abort())
        if offline:
            page.route("**/api/parse_manual", lambda r: r.abort())
        page.goto(cached_map)
        check_manual_partition_inputs(page)
        check_manual_mixed_coordinates(page)
        check_manual_notice_references(page)
        browser.close()


def test_export_tiles_match_screen_at_native_and_scaled_zooms(cached_map):
    with pw.sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        page = browser.new_page(viewport={"width": 800, "height": 700})
        page.route("**/*", lambda r: r.continue_() if r.request.url.startswith(cached_map + "/") else r.abort())
        page.goto(cached_map)
        page.add_style_tag(content="#tile-check .leaflet-tile-pane { filter: none !important }")
        for zoom, lon, expected in ((2, 15, [3, 4, 3]), (4, 15, [4, 8, 7]), (5, 375, [4, 8, 7])):
            canvas = page.evaluate("""async ([zoom, lon]) => {
                const box = document.createElement('div');
                box.id = 'tile-check';
                box.style.cssText = 'position:fixed;top:0;left:0;width:200px;height:160px;z-index:99999';
                document.body.append(box);
                const view = L.map(box, {zoomAnimation:false, fadeAnimation:false, zoomControl:false,
                    attributionControl:false}).setView([10,lon], zoom);
                window.testTileMap = view;
                const tiles = L.tileLayer('local', {minNativeZoom:3, maxNativeZoom:4});
                tiles.getTileUrl = function(p) {
                    const tile = document.createElement('canvas');
                    tile.width = tile.height = 2;
                    const ctx = tile.getContext('2d');
                    ctx.fillStyle = 'rgb(' + [this._getZoomForUrl(),p.x,p.y].map(v=>v*10).join(',') + ')';
                    ctx.fillRect(0,0,2,2);
                    return tile.toDataURL();
                };
                const loaded = new Promise(resolve=>tiles.once('load', resolve));
                tiles.addTo(view);
                await loaded;
                const out = await new Promise(resolve=>leafletImageEnhanced(view, (_,image)=>resolve(image), {scale:1}));
                const ctx = out.getContext('2d');
                return [[100,80],[20,20],[180,140]].map(([x,y])=>Array.from(ctx.getImageData(x,y,1,1).data).slice(0,3));
            }""", [zoom, lon])
            screen = Image.open(BytesIO(page.locator("#tile-check").screenshot())).convert("RGB")
            pixels = [list(screen.getpixel(pos)) for pos in ((100, 80), (20, 20), (180, 140))]
            assert pixels[0] == [component * 10 for component in expected]
            assert canvas == pixels
            page.evaluate("testTileMap.remove(); document.getElementById('tile-check').remove()")
        browser.close()


def test_antimeridian_focus_and_geojson(cached_map):
    with pw.sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        page = browser.new_page()
        page.route("**/*", lambda r: r.continue_() if r.request.url.startswith(cached_map + "/") else r.abort())
        page.goto(cached_map)
        result = page.evaluate("""() => {
            const east = [[1,179],[1,179.5],[2,179.5]];
            const west = [[1,-179],[1,-179.5],[2,-179.5]];
            const layers = [east,west].map(latlngs=>Object.assign(L.polygon(latlngs), {_hudMeta:{latlngs}}));
            let captured;
            map.flyToBounds = bounds => { captured = bounds; };
            locateZoneGroup(layers);
            const ring = [[0,179],[0,-179],[2,-179],[2,179]];
            const concave = [[0,179],[0,-178],[1,-178],[1,179.5],[2,179.5],[2,-178],[3,-178],[3,179]];
            return {span:captured.getEast()-captured.getWest(), center:captured.getCenter().lng,
                geometries:[ring,[...ring].reverse(),concave].map(latlngs=>JSON.parse(AeroGeo.buildGeoJSON({latlngs})).geometry)};
        }""")
        assert result["span"] == pytest.approx(2)
        assert abs(result["center"]) == pytest.approx(180)
        for geom, pieces, area in zip(result["geometries"], (2, 2, 3), (4, 4, 6.5)):
            assert geom["type"] == "MultiPolygon" and len(geom["coordinates"]) == pieces
            assert shape(geom).is_valid and shape(geom).area == pytest.approx(area)
            for (ring,) in geom["coordinates"]:
                assert ring[0] == ring[-1] and all(-180 <= p[0] <= 180 for p in ring)
                assert all(abs(a[0] - b[0]) <= 180 for a, b in zip(ring, ring[1:]))
        browser.close()


def check_manual_geojson_copies(page):
    # Use continuous longitudes for the reference polygon and published E/W notation in the UI.
    samples = [
        ([(180, 0), (180, 1), (182, 2), (178, 4)], 2),
        ([(179, 0), (182, 0), (182, 1), (180, 1), (180, 2), (182, 2), (182, 3), (179, 3)], 3),
        ([(179, 0), (182, 0), (182, 1), (180, 2), (182, 3), (182, 4), (179, 4)], 3),
        ([(180, 0), (180, 1), (178, 2)], 1),
        ([(10, 0), (12, 0), (11, 2)], 1),
    ]
    seam = LineString([(180, -90), (180, 90)])
    page.locator("#tabBtnManual").click()
    for points, expected_count in samples:
        source = Polygon(points)
        for ring in (points, list(reversed(points))):
            fields = [
                f"N{lat:02d}0000" + (f"E{lon:03d}0000" if lon <= 180 else f"W{360-lon:03d}0000")
                for lon, lat in ring
            ]
            raw = "E) AREA A: " + "-".join(fields)
            page.locator("#warningInput").fill(raw)
            page.locator("#btnDrawManual").click()
            page.wait_for_function("raw => manualNotams[0]?.RAWMESSAGE === raw", arg=raw)
            page.locator("#manualListContainer .zone-row").first.click()
            popup = page.locator(".leaflet-popup").filter(has_text=raw)
            popup.get_by_role("button", name="GeoJSON", exact=True).click()
            feature = json.loads(page.evaluate("navigator.clipboard.readText()"))
            assert feature["type"] == "Feature"
            geometry = shape(feature["geometry"])
            assert geometry.is_valid, (raw, geometry.wkt)
            assert geometry.geom_type == ("Polygon" if expected_count == 1 else "MultiPolygon")
            parts = [geometry] if expected_count == 1 else list(geometry.geoms)
            assert len(parts) == expected_count
            restored = []
            for part in parts:
                assert part.exterior.is_ccw and -180 <= part.bounds[0] <= part.bounds[2] <= 180
                piece = translate(part, xoff=360) if part.bounds[2] < 0 else part
                assert piece.boundary.difference(source.boundary.union(seam)).is_empty
                restored.append(piece)
            assert sum(p.area for p in restored) == pytest.approx(source.area)
            assert unary_union(restored).equals(source)


def test_manual_geojson_copies_at_meridian(cached_map):
    with pw.sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        page = browser.new_page(permissions=["clipboard-read", "clipboard-write"])
        page.route("**/*", lambda r: r.continue_() if r.request.url.startswith(cached_map + "/") else r.abort())
        page.goto(cached_map)
        check_manual_geojson_copies(page)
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
        for status, body, message in ((500, {"error":"write failed"}, "保存失败：write failed"),
                                      (200, {"success":False,"message":"用户取消保存"}, "用户取消保存")):
            page.unroute("**/save_image")
            page.route("**/save_image", lambda r: r.fulfill(status=status, json=body))
            page.evaluate("saveOrDownloadCanvas(document.createElement('canvas'), 'png', 1)")
            page.locator(".hud-toast").filter(has_text=message).last.wait_for(state="visible")
        data = page.evaluate("dict")
        page.route("**/fetch?force=1", lambda r: r.fulfill(json={**data, "ERRORS":{"DAIP":"test failure"}}))
        page.evaluate("refetchData(true)")
        page.locator(".hud-toast.toast-warning").filter(has_text="DAIP").last.wait_for(state="visible")
        assert page.locator("#statusLabel").count() == 0
        assert not errors
        browser.close()
