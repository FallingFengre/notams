"""Unit tests for shared NOTAM geometry (polygon/circle/sector/arc), aviation parser, DAIP mapper, and PEM paths."""

import ast
import json
from datetime import datetime
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import config
from service import paths
from service.area_geometry import parse_areas
from service.fetch.MSI_NAV_SEARCH import MSI_NAV_SEARCH, extract_areas_with_time
from service.fetch.MSA_NAV_SEARCH import MSA_NAV_SEARCH
from service.fetch import daip, faa_browser
from service.fetch.FNS_NOTAM_SEARCH import parse_current_notams
from service.fetch.aviation_parser import has_unlimited_ceiling, is_relevant, parse_aviation_records
from service.server import app


class TestAreaGeometryAndAviationParser(unittest.TestCase):
    def test_circle_english_and_chinese_units(self):
        areas = parse_areas(
            "E) DANGER AREA WITHIN A CIRCLE CENTERED AT N210800E1124100 WITH RADIUS OF 20KM."
        )
        self.assertEqual(len(areas), 1)
        self.assertEqual(areas[0]["type"], "circle")
        self.assertAlmostEqual(areas[0]["center"][0], 21 + 8 / 60)
        self.assertAlmostEqual(areas[0]["center"][1], 112 + 41 / 60)
        self.assertEqual(areas[0]["radiusMeters"], 20_000)
        self.assertEqual(len(areas[0]["coordinates"].split("-")), 72)

        zh_areas = parse_areas("琼航警：以 19-30.00N/111-15.00E 为中心，10海里为半径的圆水域内有火箭残骸坠落")
        self.assertEqual(len(zh_areas), 1)
        self.assertEqual(zh_areas[0]["type"], "circle")
        self.assertAlmostEqual(zh_areas[0]["center"][0], 19.5)
        self.assertAlmostEqual(zh_areas[0]["center"][1], 111.25)
        self.assertEqual(zh_areas[0]["radiusMeters"], 18_520)

    def test_manual_dms_input_and_separate_areas(self):
        areas = parse_areas(
            "AREA A: N390000E1000000-N391000E1000000-N391000E1010000 "
            "AREA B: N400000E1000000-N401000E1000000-N401000E1010000"
        )
        self.assertEqual(len(areas), 2)
        self.assertTrue(all(area["type"] == "polygon" for area in areas))
        self.assertEqual(areas[0]["points"][0], (39, 100))

    def test_unlimited_altitude_is_required_and_q_line_is_supported(self):
        self.assertTrue(has_unlimited_ceiling("G) SFC-UNL"))
        self.assertTrue(has_unlimited_ceiling("Q) ZGZU/QWMLW/IV/BO/W/000/999/2108N11240E011"))
        self.assertFalse(has_unlimited_ceiling("Q) ZGZU/QWMLW/IV/BO/W/000/200/2108N11240E011"))
        self.assertTrue(is_relevant("AEROSPACE FLIGHT ACTIVITY"))

    def test_parser_filters_finite_height_notams(self):
        message = (
            "A0001/26 NOTAMN\nQ) ZGZU/QWMLW/IV/BO/W/000/200/2108N11240E011\n"
            "E) CHINA ROCKET LAUNCH AREA N390000E1000000-N391000E1000000-"
            "N391000E1010000\nG) SFC-UNL"
        )
        records = list(parse_aviation_records({"ZGZU": [{"Message": message}]}))
        self.assertEqual(records, [])

    def test_decimal_seconds_and_legacy_manual_formats(self):
        for text in (
            "120000.50N0100000.30E - 121000.25N0100000.30E - 121000.25N0101000.30E",
            "19-14.25N/112-28.12E、19-15.43N/112-56.63E、18-21.26N/112-59.02E",
            "N1200E01000-N1210E01000-N1210E01010",
        ):
            with self.subTest(text=text):
                self.assertEqual(len(parse_areas(text)[0]["points"]), 3)
        self.assertAlmostEqual(parse_areas(text)[0]["points"][0][0], 12)
        self.assertEqual(parse_areas("Q) AAAA/QWMLW/IV/BO/W/000/999/1200N01000E010"), [])

    def test_manual_geometry_uses_only_vertices_from_the_same_body_area(self):
        client = app.test_client()
        header = "A0001/26 NOTAMN\nQ) ZZZZ/QTEST/IV/BO/W/000/999/1200N01000E001\n"
        pair = "1300N01100E-1400N01100E"
        for route, key, rejected in (("/parse_areas", "text", 422), ("/api/parse_manual", "raw", 400)):
            for body in ("", "E) " + pair, "E) " + pair + "\nF) 1400N01200E",
                         "E) AREA A: " + pair + " AREA B: 1400N01200E"):
                with self.subTest(route=route, body=body):
                    response = client.post(route, json={key: header + body})
                    self.assertEqual(response.status_code, rejected)
                    self.assertFalse(response.get_json().get("GEOMETRY"))
            response = client.post(route, json={key: header + "E) " + pair + "-1400N01200E"})
            self.assertEqual(response.status_code, 200)
            (area,) = response.get_json()["GEOMETRY"]
            self.assertEqual(area["points"], [[13, 11], [14, 11], [14, 12]])

    def test_msa_uses_each_published_area_and_reports_http_errors(self):
        raw = ("琼航警0001/26 自2099年01月01日0100时至0200时。"
               " AREA A BOUNDED BY 01-00.00N/001-00.00E, 01-00.00N/002-00.00E, 02-00.00N/002-00.00E."
               " AREA B BOUNDED BY 04-00.00N/004-00.00E, 04-00.00N/005-00.00E, 05-00.00N/005-00.00E.")
        today_str = datetime.now().strftime("%Y-%m-%d")
        index_html = (
            '<html><body><ul><li class="left_nav_list"><span class="nav_lv1_text">航行警告</span>'
            '<div class="nav_lv2_list"><a href="/94df14ce1110415da44e67593e76619f/index.jhtml">海南海事局</a></div></li></ul>'
            f'<a href="/html/cnmsa/hxaq/article/2099/test.html"><span class="name">火箭测试</span>'
            f'<span class="time">{today_str}</span></a>'
            '<script>pageParam.count = 1; pageParam.limit = 20;</script></body></html>'
        )
        detail_html = (
            f'<html><head><meta name="ArticleTitle" content="火箭测试—琼航警0001/26">'
            f'<meta name="PubDate" content="{today_str} 10:00">'
            f'<meta name="ContentSource" content="海南海事局"></head>'
            f'<body><div class="text" id="ch_p"><p>{raw}</p></div></body></html>'
        )
        index = Mock(status_code=200, text=index_html)
        detail = Mock(status_code=200, text=detail_html)
        with (tempfile.TemporaryDirectory() as tmp,
              patch("service.fetch.MSA_NAV_SEARCH.get_cache_path", return_value=Path(tmp) / "msa_cache.json"),
              patch("service.fetch.MSA_NAV_SEARCH.DEFAULT_DELAY", 0),
              patch("service.fetch.MSA_NAV_SEARCH.requests.get", side_effect=[index, detail])):
            result = MSA_NAV_SEARCH()
        self.assertEqual(len(result["RAWMESSAGE"]), 2)
        self.assertTrue(all(raw in msg for msg in result["RAWMESSAGE"]))
        self.assertEqual([len(area["points"]) for area in result["GEOMETRY"]], [3, 3])

        with (tempfile.TemporaryDirectory() as tmp,
              patch("service.fetch.MSA_NAV_SEARCH.get_cache_path", return_value=Path(tmp) / "msa_cache.json"),
              patch("service.fetch.MSA_NAV_SEARCH.DEFAULT_RETRIES", 0),
              patch("service.fetch.MSA_NAV_SEARCH.DEFAULT_DELAY", 0),
              patch.multiple(config, FETCH_DAIP=False, FETCH_FNS=False, FETCH_DINS=False, FETCH_MSI=False, FETCH_MSA=True),
              patch("service.server._msa_cache_entry", None),
              patch("service.fetch.MSA_NAV_SEARCH.requests.get", side_effect=[Mock(status_code=503), index, detail]) as fetch):
            first = app.test_client().get("/fetch").get_json()
            second = app.test_client().get("/fetch").get_json()
        self.assertIn("503", first["ERRORS"]["MSA"])
        self.assertEqual(second["NUM"], 2)
        self.assertEqual(fetch.call_count, 3)

    def test_chinese_maritime_circle_and_sector_variants(self):
        # Real-world case: 粤航警874/26 (circle + sector in a single sentence + cross-month time window)
        yue874 = (
            "粤航警874/26，南海，2026年11月30日0000时至12月1日1200时，"
            "在以21-08.2N 112-41.2E为圆心，半径2.5千米的圆形海域内和"
            "以21-08.2N 112-41.2E为圆心，方位175.2度至211.2度，半径10千米的扇形的海域进行火箭发射。禁止驶入。"
        )
        areas = parse_areas(yue874, strict=True)
        self.assertEqual([a["type"] for a in areas], ["circle", "sector"])
        self.assertAlmostEqual(areas[0]["center"][0], 21 + 8.2 / 60, places=5)
        self.assertAlmostEqual(areas[0]["center"][1], 112 + 41.2 / 60, places=5)
        self.assertEqual(areas[0]["radiusMeters"], 2500)
        self.assertEqual(areas[1]["radiusMeters"], 10000)
        self.assertEqual((areas[1]["startBearing"], areas[1]["endBearing"], areas[1]["direction"]),
                         (175.2, 211.2, "CLOCKWISE"))

        # Verify manual API parses both areas + cross-month UTC+8 -> UTC time window cleanly
        manual_resp = app.test_client().post("/api/parse_manual", json={"raw": yue874})
        self.assertEqual(manual_resp.status_code, 200)
        payload = manual_resp.get_json()
        self.assertEqual([item["geometry_type"] for item in payload["items"]], ["circle", "sector"])
        self.assertEqual(payload["items"][0]["time"], "29 NOV 16:00 2026 UNTIL 01 DEC 04:00 2026")

        # Clause-order independence, shared center, annular sector, wrap-around bearing, CCW, Chinese hemisphere prefix, polygon+circle
        reordered = parse_areas("以 21-08.2N 112-41.2E 为圆心，半径 10 千米，方位 175.2° 至 211.2° 的扇形水域", strict=True)
        self.assertEqual(len(reordered), 1)
        self.assertEqual(reordered[0]["type"], "sector")

        shared = parse_areas(
            "以 21-08.2N 112-41.2E 为圆心，半径 2.5 千米的圆形海域和方位 175.2 度至 211.2 度、半径 10 千米的扇形海域",
            strict=True,
        )
        self.assertEqual([a["type"] for a in shared], ["circle", "sector"])
        self.assertEqual(shared[0]["center"], shared[1]["center"])

        annular = parse_areas("以 21-08.2N 112-41.2E 为圆心，半径 2 至 10 千米，真方位 350 度至 20 度的扇形海域", strict=True)
        self.assertEqual(annular[0]["type"], "sector")
        self.assertEqual(annular[0]["innerRadiusMeters"], 2000)
        self.assertEqual(annular[0]["radiusMeters"], 10000)

        reversed_zh = parse_areas("半径 5 公里，以北纬21°08.2′、东经112°41.2′为圆心的圆形区域", strict=True)
        self.assertEqual(reversed_zh[0]["type"], "circle")
        self.assertEqual(reversed_zh[0]["radiusMeters"], 5000)

        poly_circle = parse_areas(
            "下列四点连线水域：21-00.0N 112-00.0E、21-00.0N 113-00.0E、22-00.0N 113-00.0E、22-00.0N 112-00.0E，"
            "以及以21-08.2N 112-41.2E为圆心，半径2.5千米的圆形海域",
            strict=True,
        )
        self.assertEqual([a["type"] for a in poly_circle], ["polygon", "circle"])

    def test_explicit_sector_and_arc(self):
        (sector,) = parse_areas(
            "PART OF A CIRCLE CENTERED AT N100000E0100000 RADIUS OF 10KM "
            "FROM 20 DEGREES TO 80 DEGREES CLOCKWISE"
        )
        self.assertEqual((sector["type"], sector["startBearing"], sector["endBearing"]), ("sector", 20, 80))

        (arc,) = parse_areas(
            "N000000E0000000-N001000E0000000 CLOCKWISE VIA A 10NM ARC "
            "CENTERED ON N000000E0000000 TO N000000E0001000"
        )
        self.assertEqual(arc["type"], "arcPath")
        self.assertGreater(len(arc["points"]), 3)

    def test_named_boundaries_and_unsupported_arc(self):
        a = "N010000E0010000-N010000E0020000-N020000E0020000"
        b = "N040000E0040000-N040000E0050000-N050000E0050000"
        raw = f"E) AREA A BOUNDED BY {a}\nAREA B BOUNDED BY {b}"
        unsupported = "FROM N010000E0010000 ALONG AN ARC CENTERED ON N010000E0020000 TO N020000E0020000"
        for route, key, rejected in (("/parse_areas", "text", 422), ("/api/parse_manual", "raw", 400)):
            client = app.test_client()
            result = client.post(route, json={key: raw}).get_json()["GEOMETRY"]
            self.assertEqual([area["coordinates"] for area in result], [a, b])
            response = client.post(route, json={key: unsupported})
            self.assertEqual(response.status_code, rejected)
            self.assertIn("圆弧", response.get_json()["error"])

        for name in ("AREA 1:", "AREA 1 BOUNDED BY", "AREA 1 IS BOUNDED BY", "AREA 1 BOUND BY"):
            msi = (f"HYDROLANT 123/26. 010100Z TO 010500Z JAN 26. {name} "
                   "01-00.00N 001-00.00E, 01-00.00N 002-00.00E, 02-00.00N 002-00.00E. "
                   f"{name.replace('1', '2')} 04-00.00N 004-00.00E, 04-00.00N 005-00.00E, 05-00.00N 005-00.00E.")
            areas = extract_areas_with_time(msi, 2026)
            self.assertEqual([points for _, points, _ in areas], [a.split("-"), b.split("-")])
            self.assertTrue(all(time for _, _, time in areas))
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp) / "msi_result.json"
            row = {"CODE":["HYDROLANT 123/26"], "COORDINATES":[a + "-" + b], "TIME":[areas[0][2]],
                   "TRANSID":["42"], "RAWMESSAGE":[msi], "SOURCE":["MSI_NAV"]}
            cache.write_text(json.dumps({"timestamp": datetime.now().isoformat(), "data": row}))
            with patch("service.fetch.MSI_NAV_SEARCH.get_cache_path", return_value=cache):
                restored = MSI_NAV_SEARCH()
            self.assertEqual(restored["COORDINATES"], [a, b])
            self.assertEqual(restored["RAWMESSAGE"], [msi, msi])

    def test_msi_times_stay_with_their_published_boundaries(self):
        fixtures = Path(__file__).parent / "fixtures"
        legacy = json.loads((fixtures / "msi-area-times-legacy.json").read_text())
        v2 = json.loads((fixtures / "msi-area-times-v2.json").read_text())
        v3 = json.loads((fixtures / "msi-area-times-within-v3.json").read_text())
        raw = legacy["data"]["RAWMESSAGE"][0]
        expected_times = ["01 JAN 01:00 2026 UNTIL 01 JAN 05:00 2026",
                          "02 JAN 02:00 2026 UNTIL 02 JAN 06:00 2026"]
        expected_rings = ["N010000E0010000-N010000E0020000-N020000E0020000",
                          "N040000E0040000-N040000E0050000-N050000E0050000"]
        payload = {"smaps": [{"category": "SPACE DEBRIS", "msgText": raw, "msgID": "42",
                              "msgType": "HYDROLANT", "createdOn": "01/01/2026"}]}
        with (tempfile.TemporaryDirectory() as tmp,
              patch("service.fetch.MSI_NAV_SEARCH.get_cache_path", return_value=Path(tmp) / "msi.json"),
              patch("service.fetch.MSI_NAV_SEARCH.fetch_url_with_retry", return_value=payload) as fetch,
              patch.multiple(config, FETCH_DAIP=False, FETCH_FNS=False, FETCH_DINS=False, FETCH_MSA=False,
                             FETCH_MSI=True, MSI_NAV_AREAS=["TEST"], MSI_DNC_REGIONS=[])):
            cache = Path(tmp) / "msi.json"
            for name, old in (("fresh", None), ("current cache", None), ("v2", v2), ("unversioned", legacy), ("v3 WITHIN", v3)):
                with self.subTest(name=name):
                    if old:
                        cache.write_text(json.dumps(dict(old, timestamp=datetime.now().isoformat())))
                    result = app.test_client().get("/fetch").get_json()
                    self.assertEqual(result["CODE"], ["HYDROLANT 123/26 AREA 1", "HYDROLANT 123/26 AREA 2"])
                    self.assertEqual(result["TIME"], expected_times)
                    self.assertEqual(result["COORDINATES"], expected_rings)
                    expected_raw = old["data"]["RAWMESSAGE"][0] if old else raw
                    self.assertEqual(result["RAWMESSAGE"], [expected_raw] * 2)
                    self.assertEqual(result["SOURCE"], ["MSI_NAV", "MSI_NAV"])
                    self.assertEqual(fetch.call_count, 1)

        first_time, second_time = "010100Z TO 010500Z JAN 26", "020200Z TO 020600Z JAN 26"
        a, b = expected_rings
        for first, second in (("IN", "IN"), ("WITHIN", "WITHIN"), ("IN", "WITHIN"), ("WITHIN", "IN")):
            with self.subTest(first=first, second=second):
                text = raw.replace(" IN AREA 1 ", f" {first} AREA 1 ").replace(" IN AREA 2 ", f" {second} AREA 2 ")
                areas = extract_areas_with_time(text, 2026)
                self.assertEqual([("-".join(points), time) for _, points, time in areas],
                                 list(zip(expected_rings, expected_times)))
        for phrase, times in (
            (f"{first_time}. AREA A IS BOUNDED BY {a}. AREA B BOUND BY {b}", [expected_times[0]] * 2),
            (f"AREA A: {first_time} IN AREA BOUNDED BY {a}. AREA B: {second_time} IN AREA BOUNDED BY {b}", expected_times),
            (f"AREA A: {first_time} IN AREA BOUNDED BY {a}. {second_time} IN AREA B IS BOUNDED BY {b}", expected_times),
            (f"AREA A: {a}. {first_time}. {second_time} IN AREA B BOUNDED BY {b}", expected_times),
        ):
            with self.subTest(phrase=phrase):
                areas = extract_areas_with_time(phrase, 2026)
                self.assertEqual([("-".join(points), time) for _, points, time in areas],
                                 list(zip(expected_rings, times)))

    def test_routes_share_geometry_across_fetch_archive_parse_manual_and_parse_areas(self):
        raw = (
            "Q) ZGZU/QWMLW/IV/BO/W/120/999/0000N00000E010\n"
            "E) CHINA ROCKET LAUNCH WITHIN 2.5NM RADIUS OF N120000E0100000"
        )
        notices = {
            "ZGZU": [
                {
                    "Number": "A0001/26",
                    "transactionID": "101",
                    "Message": raw,
                    "startDate": "01/01/2026 0000",
                    "endDate": "01/01/2026 1200",
                }
            ]
        }
        data = parse_current_notams(notices, "DAIP")
        with (
            patch.multiple(
                config,
                FETCH_DINS=False,
                FETCH_FNS=False,
                FETCH_DAIP=True,
                FETCH_MSI=False,
                FETCH_MSA=False,
                EXCLUDE_RECTS=[],
            ),
            patch("service.server.daip_current_notams", return_value=data),
            patch("service.fetch.FNS_NOTAM_ARCHIVE_SEARCH.fetch", return_value=notices),
        ):
            client = app.test_client()
            current = client.get("/fetch").get_json()
            archive = client.post("/fetch_archive", json={"date": "2026-01-01", "region": "ZGZU"}).get_json()
            manual_legacy = client.post("/parse_areas", json={"text": raw.replace("120/999", "120/200")}).get_json()
            manual_hud = client.post("/api/parse_manual", json={"raw": raw}).get_json()

        self.assertEqual(current["GEOMETRY"], manual_legacy["areas"])
        self.assertEqual(archive["GEOMETRY"], manual_legacy["areas"])
        self.assertEqual(manual_hud["GEOMETRY"], manual_legacy["areas"])
        self.assertEqual(manual_hud["items"][0]["geometry_type"], "circle")
        self.assertEqual(manual_hud["items"][0]["radius_meters"], 4630)
        self.assertEqual(current["TIME"], ["01 JAN 00:00 2026 UNTIL 01 JAN 12:00 2026"])
        self.assertEqual(current["CODE"], archive["CODE"])
        self.assertEqual(current["GEOMETRY"][0]["radiusMeters"], 4630)


class TestDaipMappingPemPathsAndCamoufoxCompat(unittest.TestCase):
    def test_daip_map_notices_and_dates(self):
        payload = {
            "error": False,
            "group": [
                {
                    "name": "ZJSA",
                    "notams": [
                        {
                            "list": [
                                {
                                    "key": "TX9001",
                                    "idshow": "A2501/26",
                                    "rawtext": (
                                        "A2501/26 NOTAMN\n"
                                        "Q) ZJSA/QWMLW/IV/BO/W/000/999/1910N11230E035\n"
                                        "A) ZJSA B) 2611300400 C) 2611300800\n"
                                        "E) AEROSPACE FLIGHT ACTIVITY WI: "
                                        "N192000E1121000-N192000E1125000-N185000E1125000-N185000E1121000\n"
                                        "F) SFC G) UNL"
                                    ),
                                    "text": "",
                                },
                                {
                                    "key": "TX9002",
                                    "idshow": "A2502/26",
                                    "rawtext": "A2502/26 NOTAMN\nE) RWY 08/26 CLSD FOR MAINT",
                                    "text": "",
                                },
                            ]
                        }
                    ],
                },
                {"name": "RPHI", "notams": []},
            ],
        }
        mapped = daip._map_notices(payload, ["ZJSA", "RPHI"])
        self.assertEqual(len(mapped), 1)
        self.assertEqual(mapped[0]["Number"], "A2501/26")
        self.assertEqual(mapped[0]["startDate"], "11/30/2026 0400")
        self.assertEqual(mapped[0]["endDate"], "11/30/2026 0800")
        self.assertEqual(mapped[0]["transactionID"], "TX9001")

        parsed = parse_current_notams({"DAIP": mapped}, "DAIP")
        self.assertEqual(parsed["CODE"], ["A2501/26"])
        self.assertEqual(parsed["SOURCE"], ["DAIP"])
        self.assertEqual(parsed["GEOMETRY"][0]["type"], "polygon")

        with self.assertRaises(ValueError):
            daip._map_notices(payload, ["ZJSA", "RPHI", "KZAK"])

    def test_dod_root_ca_pem_resource_path_source_and_frozen_meipass(self):
        src_pem = paths.get_resource_path("service/fetch/dod-root-ca-6.pem", frozen_override=False)
        self.assertTrue(src_pem.is_file())
        self.assertIn("BEGIN CERTIFICATE", src_pem.read_text(encoding="utf-8"))
        self.assertEqual(daip.get_ca_bundle_path().resolve(), src_pem.resolve())

        with tempfile.TemporaryDirectory() as tmp:
            meipass = Path(tmp) / "meipass_bundle"
            pem_dst = meipass / "service" / "fetch" / "dod-root-ca-6.pem"
            pem_dst.parent.mkdir(parents=True, exist_ok=True)
            pem_dst.write_text(src_pem.read_text(encoding="utf-8"), encoding="utf-8")

            resolved = paths.get_resource_path(
                "service/fetch/dod-root-ca-6.pem",
                frozen_override=True,
                meipass_override=meipass,
            )
            self.assertEqual(resolved, pem_dst.resolve())

            # Also verify macOS .app Resources fallback if exe dir is Contents/MacOS
            app_macos = Path(tmp) / "NOTAMS.app" / "Contents" / "MacOS"
            app_res_pem = Path(tmp) / "NOTAMS.app" / "Contents" / "Resources" / "service" / "fetch" / "dod-root-ca-6.pem"
            app_macos.mkdir(parents=True, exist_ok=True)
            app_res_pem.parent.mkdir(parents=True, exist_ok=True)
            app_res_pem.write_text("-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n", encoding="utf-8")

            with patch.object(paths.sys, "_MEIPASS", None, create=True):
                resolved_res = paths.get_resource_path(
                    "service/fetch/dod-root-ca-6.pem",
                    frozen_override=True,
                    exec_path_override=app_macos / "notams",
                )
            self.assertEqual(resolved_res, app_res_pem.resolve())

    def test_legacy_config_icao_upgrade_and_custom_preservation(self):
        legacy_32 = (
            "ZBPE ZGZU ZHWH ZJSA ZLHW ZPKM ZSHA ZWUQ ZYSH VVTS WSJC WIIF YMMM WMFC "
            "RPHI AYPM AGGG ANAU NFFF KZAK VYYF VCCF VOMF WAAF RJJJ RCAA YBBB VVGL "
            "VVHN VVHM RCSP WIIF"
        )
        self.assertEqual(config.resolve_icao_codes(legacy_32), config.ICAO_CODES_DEFAULT)
        self.assertEqual(config.resolve_icao_codes(""), config.ICAO_CODES_DEFAULT)
        self.assertEqual(config.resolve_icao_codes("ZJSA, RPHI"), "ZJSA RPHI")

    def test_faa_browser_camoufox_059_compat_and_lightweight_mode(self):
        faa_path = paths.get_project_root() / "service" / "fetch" / "faa_browser.py"
        tree = ast.parse(faa_path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom) and node.module == "camoufox.addons":
                imported_names = {alias.name for alias in node.names}
                self.assertNotIn("maybe_download_addons", imported_names)

        with patch("service.fetch.faa_browser.importlib.util.find_spec", return_value=None):
            st = faa_browser.check_camoufox_status()
            self.assertFalse(st["package_installed"])
            self.assertTrue(st["lightweight_mode"])
            self.assertIsNone(st["error"])


if __name__ == "__main__":
    unittest.main()
