"""Browser regressions using local fixtures (requires Playwright Chromium)."""
import threading

import pytest
from flask import Flask, jsonify, send_from_directory
from pathlib import Path
from werkzeug.serving import make_server
from service.server import index

pw = pytest.importorskip('playwright.sync_api')
WEB = Path(__file__).resolve().parents[1] / 'web'
RAW = 'A6096/26 NOTAMN\nQ)ZLHW/QRTCA/IV/BO/W/000/999/4115N10034E055\nA)ZLHW\n' + (
    'E) TEST LINE <sample> & coordinates\n' * 24) + 'F)SFC G)UNL\nCREATED: 20 NOV 2026 03:03\nSOURCE: ZBBBYNYX'
RING = [[35, 102], [35, 104], [37, 104], [37, 102]]


@pytest.fixture(scope='module')
def local_map():
    site = Flask(__name__, template_folder=str(WEB / 'templates'))
    site.add_url_rule('/', view_func=index)
    site.add_url_rule('/scripts/<path:f>', 'scripts', lambda f: send_from_directory(WEB / 'scripts', f))
    site.add_url_rule('/statics/<path:f>', 'statics', lambda f: send_from_directory(WEB / 'static', f))
    site.add_url_rule('/fetch', 'fetch', lambda: jsonify({
        'NUM': 1, 'CODE': ['A6096/26'], 'CLASSIFY': {}, 'TIME': [''], 'ALTITUDE': ['UNL'],
        'COORDINATES': [''], 'GEOMETRY': [{'type': 'polygon', 'points': RING}], 'RAWMESSAGE': [RAW]
    }))
    server = make_server('127.0.0.1', 0, site, threaded=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f'http://127.0.0.1:{server.server_port}'
    finally:
        server.shutdown()
        thread.join()


@pytest.mark.parametrize('touch', [False, True], ids=['desktop', 'portrait-touch'])
def test_map_tools_and_copies(local_map, touch):
    with pw.sync_playwright() as runtime:
        if not Path(runtime.chromium.executable_path).exists():
            pytest.fail('Install Chromium with python -m playwright install chromium')
        browser = runtime.chromium.launch(executable_path=runtime.chromium.executable_path)
        context = browser.new_context(viewport={'width': 390 if touch else 1280, 'height': 820},
                                      has_touch=touch, is_mobile=touch, permissions=['clipboard-read', 'clipboard-write'])
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.route('**/*', lambda r: r.continue_() if r.request.url.startswith(local_map) else r.abort())
        page.goto(local_map)
        page.set_default_timeout(6000)
        page.wait_for_function('typeof polygonAuto !== "undefined" && polygonAuto[0]')
        page.evaluate('toggleInspectorDrawer(false)')
        button = lambda name: page.get_by_role('button', name=name, exact=True)
        def click_geo(lat, lng, offset=0):
            x, y = page.evaluate('p => {const v = map.latLngToContainerPoint(p); return [v.x, v.y]}', [lat, lng])
            (page.touchscreen.tap if touch else page.mouse.click)(x + offset, y)

        page.evaluate('map.setView([36, 823], 6, {animate:false})')
        click_geo(36, 823)
        popup = page.locator('.leaflet-popup .hud-popup-card')
        assert 'ZLHW' in popup.locator('.hud-popup-section').inner_text()
        assert 240 <= popup.bounding_box()['width'] <= 340
        button('固定弹窗').click()
        button('查看原始航警').click()
        original = popup.locator('pre')
        assert original.inner_text() == RAW
        assert original.evaluate('e => e.scrollHeight > e.clientHeight')
        assert not popup.locator('.hud-popup-section').is_visible()
        popup.get_by_role('button', name='复制原始航警').click()
        assert page.evaluate('navigator.clipboard.readText()').replace('\r\n', '\n') == RAW
        page.mouse.click(105, 570)
        assert original.is_visible()
        button('返回').click()
        button('取消固定').click()
        page.mouse.click(105, 570)
        popup.wait_for(state='detached', timeout=2000)

        button('显示经纬度').click()
        page.locator('#btnToggleMeasure').click()
        page.evaluate('map.setView([36, -617], 6, {animate:false})')
        assert page.locator('.measure-target, .measure-point, .leaflet-snap-guides-pane').count() == 0
        click_geo(35, -618, 5)
        if not touch:
            pos = page.evaluate('() => map.latLngToContainerPoint([36,-617])')
            page.mouse.move(pos['x'] + 5, pos['y'])
            page.wait_for_selector('.measure-preview-line', state='attached')
            assert page.locator('.measure-target').count() == 1
            assert page.locator('.measure-preview-line').first.get_attribute('stroke-dasharray')
        click_geo(36, -617, 5)
        popup.wait_for(state='detached', timeout=2000)
        rows = page.locator('.measure-seg-item')
        assert rows.count() == 1
        assert page.locator('.measure-preview-line').count() == 0
        center = page.evaluate('polygonAuto[0].getCenter()')
        expected = page.evaluate('p => geodesic.Geodesic.WGS84.Inverse(35,102,p.lat,p.lng).s12 / 1000', center)
        assert abs(float(rows.first.locator('.measure-seg-dist').inner_text().split()[0]) - expected) < .051
        km_text = rows.first.locator('.measure-seg-dist').inner_text().split(' / ')[0]
        assert km_text in page.locator('.measure-label span').first.inner_text()
        label = page.locator('.measure-label span').first
        assert label.evaluate('''el => {
            const pane = map.getPane('measureLabels');
            return pane.contains(el) && Number(getComputedStyle(pane).zIndex) >
                Number(getComputedStyle(map.getPane('measurement')).zIndex);
        }''')
        assert label.evaluate('el => getComputedStyle(el).backgroundColor') != 'rgba(0, 0, 0, 0)'
        coords = page.locator('.map-coordinate-tooltip')
        assert 'E' in coords.inner_text() and coords.is_visible()
        box = coords.bounding_box()
        if touch:
            assert 460 < box['y'] < 720
        else:
            assert abs(box['x'] - pos['x']) < 35 and abs(box['y'] - pos['y']) < 30
        click_geo(37, -616, 5)
        assert rows.count() == 2
        assert rows.first.get_attribute('style') != rows.last.get_attribute('style')
        button('撤销上一点').click()
        assert rows.count() == 1
        page.keyboard.press('Escape')
        resume = page.locator('#btnMeasureResume')
        assert resume.is_visible()
        before = rows.all_text_contents()
        count = page.locator('.measure-point').count()
        click_geo(33, -618)
        assert rows.all_text_contents() == before and page.locator('.measure-point').count() == count
        pos = page.evaluate('map.latLngToContainerPoint([35,-618])')
        x, y = pos['x'], pos['y']
        destination = page.evaluate('map.latLngToContainerPoint([37,-618])')
        dx, dy = destination['x'] + 5, destination['y']
        if touch:
            cdp = context.new_cdp_session(page)
            center_before = page.evaluate('map.getCenter()')
            def finger(kind, px=None, py=None):
                pts = [] if px is None else [{'x': px, 'y': py, 'id': 1}]
                cdp.send('Input.dispatchTouchEvent', {'type': kind, 'touchPoints': pts})
            finger('touchStart', x, y)
            finger('touchMove', dx, dy)
            assert page.locator('.measure-point.editing').count() > 0
            finger('touchEnd')
            assert page.locator('.measure-point.editing').count() == 0
            assert center_before == page.evaluate('map.getCenter()')
            assert page.evaluate('map.dragging.enabled() && map.touchZoom.enabled()')
            moved = page.locator('.measure-point').evaluate_all('els => els.map(e => e.getBoundingClientRect().toJSON())')
            assert any(abs(r['x'] + r['width'] / 2 - (dx - 5)) < 2 and
                       abs(r['y'] + r['height'] / 2 - dy) < 2 for r in moved)
        else:
            page.mouse.click(x, y)
            page.mouse.move(dx, dy)
            assert page.locator('.measure-point.editing').count() == 0
            assert rows.all_text_contents() == before
            center_before = page.evaluate('map.getCenter()')
            page.mouse.move(x, y)
            page.mouse.down()
            page.mouse.move(dx, dy, steps=4)
            page.wait_for_function("old => document.querySelector('.measure-seg-item').innerText !== old", arg=before[0])
            page.keyboard.press('Escape')
            page.mouse.up()
            assert rows.all_text_contents() == before
            page.mouse.move(x, y)
            page.mouse.down()
            page.mouse.move(dx, dy, steps=4)
            page.mouse.up()
            assert rows.all_text_contents() != before
            assert page.locator('.measure-point.editing').count() == 0
            assert center_before == page.evaluate('map.getCenter()')
            assert page.evaluate('map.dragging.enabled()')
            moved = page.locator('.measure-point').evaluate_all('els => els.map(e => e.getBoundingClientRect().toJSON())')
            assert any(abs(r['x'] + r['width'] / 2 - (dx - 5)) < 2 and
                       abs(r['y'] + r['height'] / 2 - dy) < 2 for r in moved)
        assert resume.is_visible()
        resume.click()
        assert page.locator('#allmap').evaluate("e => e.classList.contains('measure-picking')")
        for lat in [34, 35, 36, 37]:
            click_geo(lat, -615)
        page.keyboard.press('Escape')
        assert rows.count() == 4
        lengths = rows.locator('.measure-seg-dist').all_text_contents()
        page.get_by_title('删除第 3 段').click()
        assert rows.locator('.measure-seg-dist').all_text_contents() == lengths[:2] + lengths[3:]
        button('显示经纬网').click()
        canvas = page.locator('.leaflet-graticule-pane canvas')
        assert canvas.evaluate('c => c.getContext("2d").getImageData(0,0,c.width,c.height).data.some(x=>x)')
        button('显示经纬网').click()
        assert canvas.count() == 0
        page.locator('#btnMeasureClear').click()
        page.locator('#btnToggleMeasure').click()
        click_geo(36, -617)
        button('关闭弹窗').click()
        popup.wait_for(state='detached', timeout=2000)
        # Open an archive polygon straddling the date line from a different world.
        page.evaluate('''() => {
            map.setView([0, 540], 6, {animate:false});
            archiveDict = {NUM:1, CODE:['TEST/26'], COORDINATES:[''], TIME:[''],
                RAWMESSAGE:['Q)EGTT/QRTCA'], GEOMETRY:[{
                    type:'polygon', points:[[-1,179],[-1,-179],[1,-179],[1,179]]
                }]};
            drawAllArchiveNotams();
        }''')
        click_geo(0, 540)
        assert popup.get_by_text('历史航警').is_visible()
        button('固定弹窗').click()
        click_geo(2, 540)
        assert 'EGTT' in popup.locator('.hud-popup-section').inner_text()
        page.evaluate('clearArchiveNotams()')
        popup.wait_for(state='detached')

        # Marker popups remain clickable where a repeated world is visible.
        lat, lng = page.evaluate('''() => {
            const p = landingZoneMarkers[0].getLatLng();
            map.setView([p.lat, p.lng + 1080], 8, {animate:false});
            return [p.lat, p.lng + 1080];
        }''')
        click_geo(lat, lng)
        assert page.locator('.leaflet-popup .hud-popup-card').is_visible()
        route = page.evaluate('''() => {
            const seg = measureGeodesic(L.latLng(60,150), L.latLng(60,-150));
            return [seg.meters, seg.anchor.lat, seg.parts[0].map(p => p.lng)];
        }''')
        assert route[0] == pytest.approx(3231376.13, abs=1)
        assert route[1] > 63 and len(route[2]) > 3
        assert route[2][0] == 150 and abs(route[2][-1] - 210) < 1e-8
        assert not errors
        browser.close()


def test_globe_popup_and_hud_refinements(local_map):
    with pw.sync_playwright() as runtime:
        if not Path(runtime.chromium.executable_path).exists():
            pytest.fail('Install Chromium with python -m playwright install chromium')
        browser = runtime.chromium.launch(executable_path=runtime.chromium.executable_path)
        page = browser.new_page(viewport={'width': 1280, 'height': 820})
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.route('**/*', lambda r: r.continue_() if r.request.url.startswith(local_map) else r.abort())
        page.goto(local_map)
        page.set_default_timeout(6000)
        page.wait_for_function('typeof polygonAuto !== "undefined" && polygonAuto[0]')

        # Switch to light theme and verify sidebar refinements.
        page.evaluate('''() => {
            document.body.setAttribute('data-theme', 'light');
            updateSidebar();
        }''')
        assert page.locator('.timeline-title').inner_text() == '航警时间轴'
        assert page.locator('#notamList .cluster-title').all_text_contents() == ['航警组1 · 1个航警']
        assert page.locator('#notamList .fir-tag').all_text_contents() == ['ZLHW']

        # FIR tag stays next to zone-code; source pill is right-aligned; colored left border in light theme.
        code_box = page.locator('#notamList .zone-code').first.bounding_box()
        fir_box = page.locator('#notamList .fir-tag').first.bounding_box()
        badges_box = page.locator('#notamList .zone-badges').first.bounding_box()
        assert 0 <= fir_box['x'] - (code_box['x'] + code_box['width']) <= 12
        assert badges_box['x'] > fir_box['x'] + fir_box['width'] + 20
        left_border_color = page.locator('#notamList .cluster-card').first.evaluate(
            'el => getComputedStyle(el).borderLeftColor'
        )
        right_border_color = page.locator('#notamList .cluster-card').first.evaluate(
            'el => getComputedStyle(el).borderRightColor'
        )
        assert left_border_color != right_border_color

        # 2D popup content and terminology checks.
        page.evaluate('toggleInspectorDrawer(false)')
        page.evaluate('polygonAuto[0].openPopup()')
        popup2d = page.locator('.leaflet-popup .hud-popup-card')
        popup2d.wait_for(state='visible')
        text2d = popup2d.inner_text()
        assert '生效时间' in text2d and '生效时间窗口' not in text2d
        assert '飞行情报区' in text2d and '飞航情报区' not in text2d
        assert '落区尺寸' in text2d and '范围尺度' not in text2d
        assert popup2d.locator('.hud-popup-swatch').count() == 0
        assert popup2d.locator('.src-pill').count() == 0

        # Enter 3D Globe view and open notice popup.
        page.locator('#btnToggleGlobe').click()
        page.wait_for_function('GlobeView.isActive()')
        page.evaluate('GlobeView.focusPolygon(polygonAuto[0], true)')
        popup3d = page.locator('.globe-popup-wrapper .hud-popup-card')
        popup3d.wait_for(state='visible')
        assert page.locator('.globe-popup-close').count() == 0

        # Copy, pin, and close buttons must sit cleanly side-by-side with no overlap.
        copy_box = popup3d.get_by_role('button', name='复制原始航警').bounding_box()
        pin_box = popup3d.get_by_role('button', name='固定弹窗').bounding_box()
        close_box = popup3d.get_by_role('button', name='关闭弹窗').bounding_box()
        assert copy_box['x'] + copy_box['width'] <= pin_box['x'] + 1
        assert pin_box['x'] + pin_box['width'] <= close_box['x'] + 1
        assert abs(copy_box['y'] - close_box['y']) <= 2

        # Area below/right of the popup (the old un-transformed popupHost box) must be draggable.
        wrapper_box = page.locator('.globe-popup-wrapper').bounding_box()
        test_x = wrapper_box['x'] + wrapper_box['width'] * 0.75
        test_y = wrapper_box['y'] + wrapper_box['height'] + 36
        hit_id = page.evaluate('([x, y]) => document.elementFromPoint(x, y)?.id || ""', [test_x, test_y])
        assert hit_id == 'globeOverlayCanvas'

        cam_before = page.evaluate('GlobeView.getCameraState()')
        page.mouse.move(test_x, test_y)
        page.mouse.down()
        page.mouse.move(test_x - 90, test_y + 35, steps=6)
        page.mouse.up()
        cam_after = page.evaluate('GlobeView.getCameraState()')
        assert abs(cam_after['lng'] - cam_before['lng']) > 2 or abs(cam_after['lat'] - cam_before['lat']) > 1

        # Pinning keeps the 3D Globe popup open on outside clicks; unpinning allows dismissal.
        popup3d.get_by_role('button', name='固定弹窗').click()
        assert popup3d.get_by_role('button', name='取消固定').get_attribute('aria-pressed') == 'true'
        page.mouse.click(180, 420)
        assert popup3d.is_visible()
        popup3d.get_by_role('button', name='取消固定').click()
        page.mouse.click(180, 420)
        popup3d.wait_for(state='detached', timeout=2000)

        # Marine notices share the same solid outline as NOTAMs; only archive uses a dashed border.
        assert page.evaluate("getSourceMeta('MSA_NAV').dashArray === null && getSourceMeta('MSI_NAV').dashArray === null")
        assert page.evaluate("getSourceMeta('ARCHIVE').dashArray === '6, 5'")

        # In 3D Globe with ruler open & finished (not picking), clicking a drop zone must open its popup.
        page.locator('#btnToggleMeasure').click()
        page.evaluate('''() => {
            HudRuler.addWaypoint(30, 100);
            HudRuler.addWaypoint(32, 108);
            HudRuler.finishRoute();
        }''')
        assert page.evaluate('HudRuler.isOpen() && !HudRuler.isPicking()')
        zone_pt = page.evaluate('''() => {
            const c = polygonAuto[0]._hudMeta.centroid;
            const s = GlobeView.latLngToScreen(c[0], c[1]);
            const rect = GlobeView.getViewportEl().getBoundingClientRect();
            return { x: rect.left + s.x, y: rect.top + s.y };
        }''')
        page.mouse.click(zone_pt['x'], zone_pt['y'])
        popup3d.wait_for(state='visible')
        assert 'A6096/26' in popup3d.inner_text()

        # Top-bar UTC+8 clock visibility follows actual bar width (shown on 390px mobile, hidden if too narrow).
        page.set_viewport_size({'width': 390, 'height': 820})
        page.wait_for_function('() => !document.getElementById("telemetryPill").classList.contains("clock-hidden")')
        assert page.locator('#clockBjt').is_visible()
        assert page.evaluate('''() => {
            const row = document.querySelector('#telemetryPill .telemetry-main-row');
            return row.scrollWidth <= row.clientWidth + 1;
        }''')
        page.set_viewport_size({'width': 240, 'height': 820})
        page.wait_for_function('() => document.getElementById("telemetryPill").classList.contains("clock-hidden")')
        assert not page.locator('#clockBjt').is_visible()
        page.set_viewport_size({'width': 390, 'height': 820})
        page.wait_for_function('() => !document.getElementById("telemetryPill").classList.contains("clock-hidden")')
        assert page.locator('#clockBjt').is_visible()

        # Desktop bottom-right Leaflet controls stay anchored at bottom unless they actually collide with #commandDock.
        page.set_viewport_size({'width': 1440, 'height': 820})
        page.evaluate('toggleInspectorDrawer(true); syncBottomRightClearance();')
        assert not page.evaluate('document.body.classList.contains("dock-lift-br")')
        page.wait_for_function('() => getComputedStyle(document.querySelector("#allmap .leaflet-bottom.leaflet-right")).marginBottom === "8px"')
        page.set_viewport_size({'width': 900, 'height': 820})
        page.evaluate('syncBottomRightClearance();')
        assert page.evaluate('document.body.classList.contains("dock-lift-br")')

        # Timeline defaults to expanded on desktop, collapsed on mobile, and toggles cleanly on click.
        page.evaluate('''() => {
            dict.TIME = ['10 DEC 07:00 2026 UNTIL 13 DEC 10:00 2026'];
            updateSidebar();
        }''')
        assert page.locator('#miniTimelineBody').is_visible()
        page.set_viewport_size({'width': 390, 'height': 820})
        page.wait_for_function('() => document.getElementById("miniTimelineWrap").classList.contains("is-collapsed")')
        assert not page.locator('#miniTimelineBody').is_visible()
        page.locator('#btnToggleTimeline').click()
        assert page.locator('#miniTimelineBody').is_visible()
        page.locator('#btnToggleTimeline').click()
        assert not page.locator('#miniTimelineBody').is_visible()
        page.set_viewport_size({'width': 1280, 'height': 820})
        page.wait_for_function('() => !document.getElementById("miniTimelineWrap").classList.contains("is-collapsed")')
        assert page.locator('#miniTimelineBody').is_visible()

        assert not errors
        browser.close()
