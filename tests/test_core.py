"""Offline unit tests for NOTAM parsing, geometry, cross-platform paths, manual API, and stdlib dedup."""

import ast
import io
import os
import runpy
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
from contextlib import redirect_stdout
from pathlib import Path

from shapely.geometry import Polygon

from service import paths
from service.fetch.FNS_NOTAM_SEARCH import extract_rows_from_results, finalize_notam_records
from service.notam import NotamParser, is_area_overlap, raw as sample_notam_raw, str_to_point
from service.server import (
    PrintCapture,
    app,
    classify_data,
    extract_altitude,
    log_capture,
    parse_point,
    should_deduplicate,
)


class TestNotamParserAndGeometry(unittest.TestCase):
    """Verify ICAO NOTAM parsing, invalid-format guards, and Shapely geometry logic."""

    def test_notam_parser_multi_area_icao(self):
        parser = NotamParser(sample_notam_raw)
        parser.parse()

        self.assertEqual(parser.notam_id, "B1145/14")
        self.assertEqual(parser.notam_type, "N")
        self.assertEqual(parser.location, ["RPHI", "XXXX", "YYYY"])
        self.assertEqual(parser.lower_limit, 0)
        self.assertEqual(parser.upper_limit, 666)
        self.assertTrue(parser.is_probably_aerospace_notam)
        self.assertEqual(len(parser.sized_areas), 2)

    def test_notam_parser_rejects_non_icao_fdc(self):
        parser = NotamParser("!FDC 4/1234 ZBW PART 1 OF 2")
        buf = io.StringIO()
        with redirect_stdout(buf):
            parser.parse()

        self.assertIsNone(parser.notam_id)
        self.assertEqual(parser.areas, [])
        self.assertIn("not ICAO format", buf.getvalue())

    def test_self_intersection_repair_and_antimeridian_overlap(self):
        bowtie_notam = (
            "A9999/25 NOTAMN\n"
            "Q) RPHI/QWMLW/IV/BO /W /000/999/0005N00005E\n"
            "A) RPHI B) 2512201100 C) 2512201300\n"
            "E) SPECIAL OPS WI: 000000N0000000E-001000N0001000E-"
            "000000N0001000E-001000N0000000E\n"
            "F) SFC G) UNL"
        )
        parser = NotamParser(bowtie_notam)
        parser.parse()
        self.assertEqual(len(parser.sized_areas), 1)
        repaired = Polygon(parser.sized_areas[0])
        self.assertTrue(repaired.is_valid)
        self.assertGreater(repaired.area, 0)

        lon, lat = str_to_point("S1230W04515")
        self.assertAlmostEqual(lat, -12.5)
        self.assertAlmostEqual(lon, -45.25)

        poly_east = [(179.0, 10.0), (179.8, 10.0), (179.8, 12.0), (179.0, 12.0)]
        poly_wrapped = [(-180.5, 10.5), (-180.2, 10.5), (-180.2, 11.5), (-180.5, 11.5)]
        poly_disjoint = [(100.0, 20.0), (101.0, 20.0), (101.0, 21.0), (100.0, 21.0)]

        self.assertTrue(is_area_overlap(poly_east.copy(), poly_wrapped.copy()))
        self.assertFalse(is_area_overlap(poly_east.copy(), poly_disjoint.copy()))


class TestServerAggregationHelpers(unittest.TestCase):
    """Verify point decoding, altitude conversion, deduplication, and window clustering."""

    def test_server_parse_point_and_altitude(self):
        lat1, lon1 = parse_point("N392852E0955438")
        self.assertAlmostEqual(lat1, 39 + 28 / 60 + 52 / 3600)
        self.assertAlmostEqual(lon1, 95 + 54 / 60 + 38 / 3600)

        lat2, lon2 = parse_point("S1230W04515")
        self.assertAlmostEqual(lat2, -12.5)
        self.assertAlmostEqual(lon2, -45.25)

        self.assertEqual(
            extract_altitude(["Q) RPHI/QWMLW/IV/BO /W /000/999/1921N11902E"]),
            ["0 ~ INF 米"],
        )

    def test_server_deduplicate_and_time_classify(self):
        t_win = "20 DEC 11:00 2025 UNTIL 20 DEC 13:00 2025"
        c_outer = "N390000E0960000-N393000E0960000-N393000E0963000-N390000E0963000-N390000E0960000"
        c_inner = "N390200E0960200-N392800E0960200-N392800E0962800-N390200E0962800-N390200E0960200"
        c_far = "N200000E1100000-N203000E1100000-N203000E1103000-N200000E1103000-N200000E1100000"

        self.assertTrue(
            should_deduplicate(
                (c_outer, t_win, "FNS_NOTAM", "A1001/25"),
                (c_inner, t_win, "MSA_NAV", "MSA001"),
            )
        )
        self.assertFalse(
            should_deduplicate(
                (c_outer, t_win, "FNS_NOTAM", "A1001/25"),
                (c_far, t_win, "MSA_NAV", "MSA002"),
            )
        )

        clustered = classify_data({
            "CODE": ["A1", "A2", "B1"],
            "TIME": [
                t_win,
                "20 DEC 11:10 2025 UNTIL 20 DEC 13:05 2025",
                "25 DEC 02:00 2025 UNTIL 25 DEC 04:00 2025",
            ],
        })
        self.assertEqual(sorted(clustered.values(), key=len, reverse=True), [["A1", "A2"], ["B1"]])


class TestPandasFreeSortAndDedup(unittest.TestCase):
    """Verify pure-Python sorting by TRANSID and order-preserving CODE deduplication."""

    def test_no_pandas_or_numpy_imports_in_fetch_modules(self):
        repo_root = paths.get_project_root()
        targets = [
            repo_root / "service" / "fetch" / "FNS_NOTAM_SEARCH.py",
            repo_root / "service" / "fetch" / "FNS_NOTAM_ARCHIVE_SEARCH.py",
            repo_root / "service" / "fetch" / "dinsQueryWeb.py",
        ]
        for file_path in targets:
            tree = ast.parse(file_path.read_text(encoding="utf-8"))
            imported = set()
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        imported.add(alias.name.split(".")[0])
                elif isinstance(node, ast.ImportFrom) and node.module:
                    imported.add(node.module.split(".")[0])
            self.assertNotIn("pandas", imported, f"{file_path.name} still imports pandas")
            self.assertNotIn("numpy", imported, f"{file_path.name} still imports numpy")

    def test_finalize_notam_records_transid_ascending_and_code_dedup(self):
        rows = [
            ("A2002/26", "COORD_2", "TIME_2", 82000200, "RAW_2"),
            ("A1001/26", "COORD_LATE", "TIME_LATE", 82000300, "RAW_LATE"),
            ("A1001/26", "COORD_EARLY", "TIME_EARLY", 81000050, "RAW_EARLY"),
            ("B3003/26_AREA1", "COORD_3A", "TIME_3", 81500000, "RAW_3"),
            ("B3003/26_AREA2", "COORD_3B", "TIME_3", 81500000, "RAW_3"),
            ("Z9999/26", "COORD_UNK", "TIME_U", "UNKNOWN", "RAW_U"),
        ]
        out = finalize_notam_records(rows, source="FNS_NOTAM", sort_by_transid=True, dedup_by="CODE")
        self.assertEqual(
            set(out.keys()),
            {"CODE", "COORDINATES", "TIME", "TRANSID", "RAWMESSAGE", "SOURCE"},
        )
        # Sorted by TRANSID ascending (81000050 -> 81500000 AREA1 -> 81500000 AREA2 -> 82000200 -> UNKNOWN)
        self.assertEqual(
            out["CODE"],
            ["A1001/26", "B3003/26_AREA1", "B3003/26_AREA2", "A2002/26", "Z9999/26"],
        )
        # Duplicate A1001/26 kept the earlier TRANSID (81000050 -> COORD_EARLY)
        self.assertEqual(out["COORDINATES"][0], "COORD_EARLY")
        self.assertEqual(out["TRANSID"][0], "81000050")
        self.assertEqual(out["SOURCE"], ["FNS_NOTAM"] * 5)

    def test_extract_rows_from_results_multi_area(self):
        mock_results = {
            "RPHI": [
                {
                    "Number": "B3623/26",
                    "Message": (
                        "B3623/26 NOTAMN\nE) SPECIAL OPS (AEROSPACE FLT ACT) WI:\n"
                        "192900N 1184000E - 192400N 1194400E - 184700N 1193900E - 185200N 1183700E\n"
                        "AND SECOND AREA BOUNDED BY:\n"
                        "185100N 1252200E - 184300N 1262400E - 180000N 1261900E - 180800N 1251700E"
                    ),
                    "startDate": "08/24/2026 0000",
                    "endDate": "08/31/2026 0400",
                    "transactionID": 81830454,
                }
            ]
        }
        rows = extract_rows_from_results(mock_results)
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0][0], "B3623/26_AREA1")
        self.assertEqual(rows[1][0], "B3623/26_AREA2")


class TestCrossPlatformPaths(unittest.TestCase):
    """Verify frozen bundle assets and portable vs OS user-data directory fallback."""

    def test_bundle_dir_source_and_meipass(self):
        src_bundle = paths.get_bundle_dir(frozen_override=False)
        self.assertTrue((src_bundle / "web").is_dir())

        with tempfile.TemporaryDirectory() as tmp_meipass:
            frozen_bundle = paths.get_bundle_dir(
                frozen_override=True,
                meipass_override=tmp_meipass,
            )
            self.assertEqual(frozen_bundle, Path(tmp_meipass).resolve())

    def test_app_browser_mode_respects_ini_and_environment(self):
        with tempfile.TemporaryDirectory() as tmp:
            ini = Path(tmp) / "config.ini"
            ini.write_text("[SERVER]\nbrowser_mode=true\n", encoding="utf-8")
            with (patch("service.paths.get_config_path", return_value=ini),
                  patch.object(sys, "frozen", True, create=True), patch.object(sys, "platform", "darwin"),
                  patch.object(sys, "executable", "/Applications/NOTAMS.app/Contents/MacOS/notams")):
                for env, expected in (("", True), ("false", False)):
                    with patch.dict(os.environ, NOTAMS_BROWSER_MODE=env):
                        cfg = runpy.run_path(str(Path(__file__).resolve().parents[1] / "config.py"))
                    self.assertEqual(cfg["BROWSER_MODE"], expected)

    def test_native_startup_error_is_visible_to_the_launcher(self):
        import main
        webview = Mock(settings={}, start=Mock(side_effect=RuntimeError("test window unavailable")))
        with (patch.dict(sys.modules, webview=webview), patch.object(main.config, "BROWSER_MODE", False),
              patch.object(main, "_ensure_available_port"), patch.object(main.threading.Thread, "start"),
              patch.object(main, "wait_for_server", return_value=True)):
            with self.assertRaisesRegex(RuntimeError, "test window unavailable"):
                main.main()

    def test_explicit_env_override_and_portable_mode(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp).resolve()
            explicit_dir = tmp_path / "custom_data"
            resolved = paths.get_data_dir(env={"NOTAMS_DATA_DIR": str(explicit_dir)})
            self.assertEqual(resolved, explicit_dir)
            self.assertTrue(explicit_dir.is_dir())

            # Portable frozen mode when config.ini exists next to executable in writable folder
            portable_dir = tmp_path / "portable_bundle"
            portable_dir.mkdir()
            (portable_dir / "config.ini").write_text("[SERVER]\nport=5000\n", encoding="utf-8")
            resolved_portable = paths.get_data_dir(
                env={},
                frozen_override=True,
                exec_path_override=portable_dir / "notamChecker.exe",
                platform_name="win32",
                home_dir=tmp_path / "home",
            )
            self.assertEqual(resolved_portable, portable_dir)

    def test_readonly_install_locations_fallback_to_os_user_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve() / "mock_home"

            # macOS /Applications/*.app -> ~/Library/Application Support/notams
            mac_dir = paths.get_data_dir(
                env={},
                frozen_override=True,
                exec_path_override="/Applications/NOTAMS.app/Contents/MacOS/notams",
                platform_name="darwin",
                home_dir=home,
            )
            self.assertEqual(mac_dir, home / "Library" / "Application Support" / "notams")

            # Windows Program Files -> %APPDATA%/notams
            appdata = home / "AppData" / "Roaming"
            win_dir = paths.get_data_dir(
                env={"APPDATA": str(appdata), "ProgramFiles": r"C:\Program Files"},
                frozen_override=True,
                exec_path_override=r"C:\Program Files\NOTAMS\notamChecker.exe",
                platform_name="win32",
                home_dir=home,
            )
            self.assertEqual(win_dir, appdata / "notams")

            # Linux /opt & AppImage -> $XDG_CONFIG_HOME/notams
            xdg = home / ".xdg_cfg"
            lin_dir = paths.get_data_dir(
                env={"XDG_CONFIG_HOME": str(xdg), "APPIMAGE": "/opt/notams.AppImage"},
                frozen_override=True,
                exec_path_override="/opt/notams/notams",
                platform_name="linux",
                home_dir=home,
            )
            self.assertEqual(lin_dir, xdg / "notams")


class TestManualParseAndRuntimeEndpoints(unittest.TestCase):
    """Verify POST /api/parse_manual and GET /api/runtime_status."""

    def setUp(self):
        self.client = app.test_client()

    def test_runtime_status_endpoint(self):
        resp = self.client.get("/api/runtime_status")
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertIn(body["mode"], ("source", "frozen"))
        self.assertIn("camoufox", body)
        self.assertIn("ready", body["camoufox"])
        self.assertTrue(body["ca_bundle_exists"])
        self.assertIn("DAIP", body["realtime_sources"])
        self.assertTrue(body["config_path"].endswith("config.ini"))

    def test_parse_manual_multi_area_icao(self):
        resp = self.client.post("/api/parse_manual", json={"raw": sample_notam_raw})
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertTrue(body["success"])
        self.assertEqual(body["count"], 2)
        self.assertEqual(body["items"][0]["code"], "B1145/14_AREA1")
        self.assertEqual(body["items"][1]["code"], "B1145/14_AREA2")
        self.assertEqual(body["fir"], "RPHI")
        self.assertIn("20300", body["altitude"])
        self.assertGreater(body["items"][0]["area_km2"], 1000)

    def test_parse_manual_summary_notam_and_msa_warning(self):
        summary_notam = (
            "A1690/23 - A TEMPORARY DANGER AREA ESTABLISHED BOUNDED BY: "
            "N392852E0955438-N385637E0955854-N390118E0970056-N393335E0965708 BACK TO START. "
            "VERTICAL LIMITS:SFC-UNL. SFC - UNL, 06 JUL 03:18 2023 UNTIL 06 JUL 04:45 2023."
        )
        r1 = self.client.post("/api/parse_manual", json={"raw": summary_notam})
        self.assertEqual(r1.status_code, 200)
        b1 = r1.get_json()
        self.assertEqual(b1["items"][0]["code"], "A1690/23")
        self.assertEqual(b1["items"][0]["vertex_count"], 4)
        self.assertEqual(b1["items"][0]["time"], "06 JUL 03:18 2023 UNTIL 06 JUL 04:45 2023")

        msa_text = (
            "琼航警0128/26 南海 自2026年11月28日1000时至1400时，"
            "在 19-14.25N/112-28.12E、19-15.43N/112-56.63E、"
            "18-21.26N/112-59.02E 和 18-20.09N/112-30.66E 诸点连线水域内有火箭残骸坠落，禁止驶入。"
        )
        r2 = self.client.post("/api/parse_manual", json={"raw": msa_text})
        self.assertEqual(r2.status_code, 200)
        b2 = r2.get_json()
        self.assertEqual(b2["items"][0]["code"], "琼航警0128/26")
        self.assertEqual(b2["items"][0]["source_type"], "MSA_NAV")
        self.assertEqual(b2["items"][0]["time"], "28 NOV 02:00 2026 UNTIL 28 NOV 06:00 2026")

    def test_parse_manual_antimeridian_and_bowtie_repair(self):
        antimeridian_bowtie = (
            "A8888/26 NOTAMN\n"
            "Q) KZAK/QWMLW/IV/BO /W /000/999/1100N17950E050\n"
            "A) KZAK B) 2611280400 C) 2611280800\n"
            "E) AEROSPACE DEBRIS AREA WI: "
            "100000N1790000E-120000N1790000W-100000N1790000W-120000N1790000E\n"
            "F) SFC G) UNL"
        )
        resp = self.client.post("/api/parse_manual", json={"raw": antimeridian_bowtie})
        self.assertEqual(resp.status_code, 200)
        item = resp.get_json()["items"][0]
        self.assertTrue(item["antimeridian_wrapped"])
        self.assertTrue(item["repaired"])
        lons = [pt[1] for pt in item["latlngs"]]
        # Unwrapped across 180 deg: span should be 2 deg (179..181), not 358 deg
        self.assertAlmostEqual(max(lons) - min(lons), 2.0, places=3)

        bad_resp = self.client.post("/api/parse_manual", json={"raw": "hello world"})
        self.assertEqual(bad_resp.status_code, 400)

    def test_hud_templates_and_static_assets_served(self):
        r_idx = self.client.get("/")
        self.assertEqual(r_idx.status_code, 200)
        html = r_idx.get_data(as_text=True)
        self.assertIn("telemetryPill", html)
        self.assertIn("commandDock", html)
        self.assertIn("inspectorDrawer", html)
        self.assertIn("btnToggleGlobe", html)
        self.assertIn("btnToggleMeasure", html)
        self.assertIn("measureHudPanel", html)
        self.assertNotIn("btnInstallKernel", html)
        self.assertNotIn("loadingModal", html)

        r_ph = self.client.get("/placeholder")
        self.assertEqual(r_ph.status_code, 200)
        ph_html = r_ph.get_data(as_text=True)
        self.assertIn("boot-panel", ph_html)
        self.assertIn("NOTAM落区查阅绘制工具", ph_html)
        self.assertNotIn("AERO TELEMETRY HUD", ph_html)

        for asset in (
            "/statics/styles.css",
            "/statics/leaflet/leaflet-image.js",
            "/statics/geographiclib/geographiclib-geodesic.min.js",
            "/statics/globe/world-topo.json",
            "/statics/globe/earth-satellite.jpg",
            "/scripts/notification.js",
            "/scripts/scripts.js",
            "/scripts/globeView.js",
            "/scripts/measureGeodesic.js",
            "/scripts/dataFetching.js",
            "/scripts/sidebar.js",
            "/scripts/archiveSearch.js",
            "/scripts/notamsDrawer.js",
            "/scripts/customAreaSelect.js",
            "/scripts/exportImage.js",
            "/scripts/buttons.js",
        ):
            r_asset = self.client.get(asset)
            self.assertEqual(r_asset.status_code, 200, f"Asset {asset} failed with {r_asset.status_code}")
            r_asset.close()

    def test_print_capture_handles_bytes_in_windowed_frozen_mode(self):
        cap = PrintCapture(None)
        written = cap.write(b" * Serving Flask app (frozen console=False)\n")
        self.assertGreater(written, 0)
        self.assertFalse(cap.isatty())
        self.assertTrue(any("Serving Flask app" in entry["message"] for entry in log_capture.get_logs()))

    def test_ui_settings_theme_persistence(self):
        with tempfile.TemporaryDirectory() as tmp:
            settings_file = Path(tmp) / "ui_settings.json"
            with patch("service.server.get_cache_path", return_value=settings_file):
                r_default = self.client.get("/api/ui_settings")
                self.assertEqual(r_default.status_code, 200)
                self.assertEqual(r_default.get_json(), {"theme": "system"})

                r_bad = self.client.post("/api/ui_settings", json={"theme": "neon"})
                self.assertEqual(r_bad.status_code, 400)

                r_save = self.client.post("/api/ui_settings", json={"theme": "light"})
                self.assertEqual(r_save.status_code, 200)
                self.assertEqual(r_save.get_json(), {"theme": "light"})
                self.assertTrue(settings_file.exists())

                r_get = self.client.get("/api/ui_settings")
                self.assertEqual(r_get.get_json(), {"theme": "light"})

                r_idx = self.client.get("/")
                self.assertIn('"theme": "light"', r_idx.get_data(as_text=True))


if __name__ == "__main__":
    unittest.main()
