#!/usr/bin/env python3
"""Stage 0: Freeze Python API/parser golden fixtures and measure Python/Rust baselines.

Usage:
    python3 benchmarks/freeze_and_bench.py --freeze
    python3 benchmarks/freeze_and_bench.py --bench-python --out benchmarks/baseline_python.json
    python3 benchmarks/freeze_and_bench.py --bench-http http://127.0.0.1:PORT --label rust --out benchmarks/baseline_rust.json
    python3 benchmarks/freeze_and_bench.py --bench-binary ./path/to/bin --label rust --out benchmarks/baseline_rust.json
"""

from __future__ import annotations

import argparse
import json
import math
import os
import platform
import socket
import statistics
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List
from urllib.error import HTTPError, URLError
from urllib.request import ProxyHandler, Request, build_opener

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))

FIXTURE_PATH = REPO_ROOT / "tests" / "fixtures" / "rust_rewrite_golden.json"

SAMPLE_CASES = [
    {
        "id": "icao_multi_area",
        "kind": "valid",
        "raw": (
            "B1145/14 NOTAMN\n"
            "Q) RPHI/QWMLW/IV/BO /W /000/666/1921N11902E\n"
            "A)RPHI XXXX YYYY B) 1412201100 C) 1412221500 EST\n"
            "D) DAILY 0100-0430 0600-0900\n"
            "E)SPECIAL OPS (AEROSPACE FLT ACT) WILL BE CONDUCTED BY CHINA.\n"
            "EST FALL AREA OF UNBURNED DEBRIS WI:\n"
            "193600N 1183100E -\n"
            "193300N1193400E -\n"
            "19 06 00N 1193300E -\n"
            "1909N 118 3000E -\n"
            "19 36N 11831E\n"
            "(78NM NORTHWEST OF LAOAG AP).\n"
            "EST FALL AREA OF UNBURNED DEBRIS WI:\n"
            "191100N1241800E      190500N 1251500E;\n"
            "183900.00N 1251200E TO\n"
            "N18 44 00 E124 16 00 -\n"
            "N191100E124180000\n"
            "(158NM NORTHEAST OF TUGUEGARAO AP).\n"
            "F)SFC G) FT666\n"
        ),
    },
    {
        "id": "summary_notam",
        "kind": "valid",
        "raw": (
            "A1690/23 - A TEMPORARY DANGER AREA ESTABLISHED BOUNDED BY: "
            "N392852E0955438-N385637E0955854-N390118E0970056-N393335E0965708 BACK TO START. "
            "VERTICAL LIMITS:SFC-UNL. SFC - UNL, 06 JUL 03:18 2023 UNTIL 06 JUL 04:45 2023."
        ),
    },
    {
        "id": "msa_chinese_warning",
        "kind": "valid",
        "raw": (
            "琼航警0128/26 南海 自2026年11月28日1000时至1400时，"
            "在 19-14.25N/112-28.12E、19-15.43N/112-56.63E、"
            "18-21.26N/112-59.02E 和 18-20.09N/112-30.66E 诸点连线水域内有火箭残骸坠落，禁止驶入。"
        ),
    },
    {
        "id": "circle_en",
        "kind": "valid",
        "raw": (
            "Q) ZGZU/QWMLW/IV/BO/W/120/999/0000N00000E010\n"
            "E) CHINA ROCKET LAUNCH WITHIN 2.5NM RADIUS OF N120000E0100000"
        ),
    },
    {
        "id": "circle_zh",
        "kind": "valid",
        "raw": "琼航警：以 19-30.00N/111-15.00E 为中心，10海里为半径的圆水域内有火箭残骸坠落",
    },
    {
        "id": "sector_clockwise",
        "kind": "valid",
        "raw": (
            "A0001/26 NOTAMN\nQ) ZZZZ/QTEST/IV/BO/W/000/999/1200N01000E001\n"
            "E) PART OF A CIRCLE CENTERED AT N100000E0100000 RADIUS OF 10KM "
            "FROM 20 DEGREES TO 80 DEGREES CLOCKWISE"
        ),
    },
    {
        "id": "arc_path",
        "kind": "valid",
        "raw": (
            "A0001/26 NOTAMN\nQ) ZZZZ/QTEST/IV/BO/W/000/999/1200N01000E001\n"
            "E) N000000E0000000-N001000E0000000 CLOCKWISE VIA A 10NM ARC "
            "CENTERED ON N000000E0000000 TO N000000E0001000"
        ),
    },
    {
        "id": "antimeridian_bowtie",
        "kind": "valid",
        "raw": (
            "A8888/26 NOTAMN\n"
            "Q) KZAK/QWMLW/IV/BO /W /000/999/1100N17950E050\n"
            "A) KZAK B) 2611280400 C) 2611280800\n"
            "E) AEROSPACE DEBRIS AREA WI: "
            "100000N1790000E-120000N1790000W-100000N1790000W-120000N1790000E\n"
            "F) SFC G) UNL"
        ),
    },
    {
        "id": "named_two_areas",
        "kind": "valid",
        "raw": (
            "E) AREA A BOUNDED BY N010000E0010000-N010000E0020000-N020000E0020000\n"
            "AREA B BOUNDED BY N040000E0040000-N040000E0050000-N050000E0050000"
        ),
    },
    {
        "id": "reject_q_line_only",
        "kind": "reject",
        "raw": "A0001/26 NOTAMN\nQ) ZZZZ/QTEST/IV/BO/W/000/999/1200N01000E001\n",
    },
    {
        "id": "reject_two_vertices_body",
        "kind": "reject",
        "raw": "A0001/26 NOTAMN\nQ) ZZZZ/QTEST/IV/BO/W/000/999/1200N01000E001\nE) 1300N01100E-1400N01100E",
    },
    {
        "id": "reject_split_area_incomplete",
        "kind": "reject",
        "raw": (
            "A0001/26 NOTAMN\nQ) ZZZZ/QTEST/IV/BO/W/000/999/1200N01000E001\n"
            "E) AREA A: 1300N01100E-1400N01100E AREA B: 1400N01200E"
        ),
    },
    {
        "id": "reject_unsupported_arc",
        "kind": "reject",
        "raw": "FROM N010000E0010000 ALONG AN ARC CENTERED ON N010000E0020000 TO N020000E0020000",
    },
    {
        "id": "reject_invalid_coord",
        "kind": "reject",
        "raw": "N950000E1000000-N390000E1000000-N391000E1010000",
    },
    {
        "id": "reject_empty",
        "kind": "reject",
        "raw": "   ",
    },
]


def percentile(values: List[float], p: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    k = (len(ordered) - 1) * p
    f = math.floor(k)
    c = math.ceil(k)
    if f == c:
        return ordered[int(k)]
    return ordered[f] + (ordered[c] - ordered[f]) * (k - f)


def summarize_ms(samples_ms: List[float]) -> Dict[str, Any]:
    return {
        "n": len(samples_ms),
        "min_ms": round(min(samples_ms), 4),
        "p50_ms": round(percentile(samples_ms, 0.50), 4),
        "p95_ms": round(percentile(samples_ms, 0.95), 4),
        "p99_ms": round(percentile(samples_ms, 0.99), 4),
        "max_ms": round(max(samples_ms), 4),
        "mean_ms": round(statistics.fmean(samples_ms), 4),
    }


def freeze_golden() -> Path:
    from service.area_geometry import browser_boundary_rules, parse_areas
    from service.fetch import daip
    from service.fetch.FNS_NOTAM_SEARCH import parse_current_notams
    from service.fetch.MSI_NAV_SEARCH import extract_areas_with_time
    from service.server import app, classify_data, extract_altitude, should_deduplicate

    client = app.test_client()
    frozen_cases = []
    for case in SAMPLE_CASES:
        r_areas = client.post("/parse_areas", json={"text": case["raw"]})
        r_manual = client.post("/api/parse_manual", json={"raw": case["raw"]})
        frozen_cases.append({
            "id": case["id"],
            "kind": case["kind"],
            "raw": case["raw"],
            "parse_areas_route": {
                "status": r_areas.status_code,
                "body": r_areas.get_json(),
            },
            "parse_manual_route": {
                "status": r_manual.status_code,
                "body": r_manual.get_json(),
            },
        })

    # DAIP payload fixture
    daip_payload = {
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
    daip_mapped = daip._map_notices(daip_payload, ["ZJSA", "RPHI"])
    daip_parsed = parse_current_notams({"DAIP": daip_mapped}, "DAIP")

    # MSI area-time fixture
    msi_legacy = json.loads((REPO_ROOT / "tests" / "fixtures" / "msi-area-times-legacy.json").read_text())
    msi_raw = msi_legacy["data"]["RAWMESSAGE"][0]
    msi_extracted = [
        {"area_number": n, "coordinates": "-".join(pts), "time": t}
        for n, pts, t in extract_areas_with_time(msi_raw, 2026)
    ]

    # Aggregation fixtures
    t_win = "20 DEC 11:00 2025 UNTIL 20 DEC 13:00 2025"
    classify_input = {
        "CODE": ["A1", "A2", "B1"],
        "TIME": [
            t_win,
            "20 DEC 11:10 2025 UNTIL 20 DEC 13:05 2025",
            "25 DEC 02:00 2025 UNTIL 25 DEC 04:00 2025",
        ],
    }
    c_outer = "N390000E0960000-N393000E0960000-N393000E0963000-N390000E0963000-N390000E0960000"
    c_inner = "N390200E0960200-N392800E0960200-N392800E0962800-N390200E0962800-N390200E0960200"
    c_far = "N200000E1100000-N203000E1100000-N203000E1103000-N200000E1103000-N200000E1100000"

    golden = {
        "schema_version": 1,
        "reference_utc": "2026-12-01T08:00:00Z",
        "git_baseline_sha": "194875deab44ea86dcb0bb6d6fde18d1731036d5",
        "browser_boundary_rules": browser_boundary_rules(),
        "manual_and_area_cases": frozen_cases,
        "daip_fixture": {
            "requested": ["ZJSA", "RPHI"],
            "payload": daip_payload,
            "mapped_notices": daip_mapped,
            "parsed_columns": daip_parsed,
        },
        "msi_fixture": {
            "base_year": 2026,
            "raw": msi_raw,
            "extracted": msi_extracted,
        },
        "aggregation_fixtures": {
            "classify_input": classify_input,
            "classify_output": classify_data(classify_input),
            "dedup_overlap_true": should_deduplicate(
                (c_outer, t_win, "FNS_NOTAM", "A1001/25"),
                (c_inner, t_win, "MSA_NAV", "MSA001"),
            ),
            "dedup_far_false": should_deduplicate(
                (c_outer, t_win, "FNS_NOTAM", "A1001/25"),
                (c_far, t_win, "MSA_NAV", "MSA002"),
            ),
            "altitudes": extract_altitude([
                "Q) RPHI/QWMLW/IV/BO /W /000/999/1921N11902E",
                "Q) RPHI/QWMLW/IV/BO /W /000/666/1921N11902E",
                "VERTICAL LIMITS: SFC - UNL",
                "NO ALTITUDE",
            ]),
        },
    }

    FIXTURE_PATH.parent.mkdir(parents=True, exist_ok=True)
    FIXTURE_PATH.write_text(json.dumps(golden, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote golden fixtures to {FIXTURE_PATH} ({len(frozen_cases)} cases)")
    return FIXTURE_PATH


def get_rss_kb(pid: int) -> int | None:
    try:
        out = subprocess.check_output(["ps", "-o", "rss=", "-p", str(pid)], text=True).strip()
        return int(out) if out else None
    except Exception:
        return None


def get_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def bench_process(cmd: List[str], label: str, cold_runs: int = 10, api_iters: int = 120) -> Dict[str, Any]:
    opener = build_opener(ProxyHandler({}))
    cold_start_status_ms: List[float] = []
    cold_start_index_ms: List[float] = []
    idle_rss_kb_list: List[int] = []
    after_api_rss_kb: int | None = None
    parse_areas_latencies: List[float] = []
    parse_manual_latencies: List[float] = []
    valid_cases = [c for c in SAMPLE_CASES if c["kind"] == "valid"]
    api_errors = 0

    for run_idx in range(cold_runs):
        port = get_free_port()
        base = f"http://127.0.0.1:{port}"
        with tempfile.TemporaryDirectory() as tmp:
            env = dict(
                os.environ,
                NOTAMS_HOST="127.0.0.1",
                NOTAMS_PORT=str(port),
                NOTAMS_WEBVIEW_HOST="127.0.0.1",
                NOTAMS_DATA_DIR=tmp,
                NOTAMS_BROWSER_MODE="true",
                NOTAMS_NO_OPEN_BROWSER="1",
            )
            t0 = time.perf_counter()
            proc = subprocess.Popen(
                cmd,
                cwd=str(REPO_ROOT),
                env=env,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            try:
                ready = False
                while time.perf_counter() - t0 < 15.0:
                    if proc.poll() is not None:
                        raise RuntimeError(f"{label} exited early with code {proc.returncode}")
                    try:
                        with opener.open(base + "/api/runtime_status", timeout=0.5) as resp:
                            if resp.status == 200:
                                _ = resp.read()
                                ready = True
                                break
                    except URLError:
                        time.sleep(0.01)
                if not ready:
                    raise TimeoutError(f"{label} did not become ready within 15s")
                t_status = (time.perf_counter() - t0) * 1000.0
                cold_start_status_ms.append(t_status)

                with opener.open(base + "/", timeout=2.0) as resp:
                    _ = resp.read()
                t_index = (time.perf_counter() - t0) * 1000.0
                cold_start_index_ms.append(t_index)

                time.sleep(0.2)
                rss = get_rss_kb(proc.pid)
                if rss is not None:
                    idle_rss_kb_list.append(rss)

                # Run API latency benchmark on the last run
                if run_idx == cold_runs - 1:
                    # Warmup
                    for case in valid_cases:
                        req = Request(
                            base + "/api/parse_manual",
                            data=json.dumps({"raw": case["raw"]}).encode(),
                            headers={"Content-Type": "application/json"},
                        )
                        with opener.open(req, timeout=5.0) as r:
                            _ = r.read()

                    for i in range(api_iters):
                        case = valid_cases[i % len(valid_cases)]
                        payload_areas = json.dumps({"text": case["raw"]}).encode()
                        req_a = Request(
                            base + "/parse_areas",
                            data=payload_areas,
                            headers={"Content-Type": "application/json"},
                        )
                        ts = time.perf_counter()
                        try:
                            with opener.open(req_a, timeout=5.0) as r:
                                _ = r.read()
                        except HTTPError:
                            api_errors += 1
                        parse_areas_latencies.append((time.perf_counter() - ts) * 1000.0)

                        payload_manual = json.dumps({"raw": case["raw"]}).encode()
                        req_m = Request(
                            base + "/api/parse_manual",
                            data=payload_manual,
                            headers={"Content-Type": "application/json"},
                        )
                        ts = time.perf_counter()
                        try:
                            with opener.open(req_m, timeout=5.0) as r:
                                _ = r.read()
                        except HTTPError:
                            api_errors += 1
                        parse_manual_latencies.append((time.perf_counter() - ts) * 1000.0)

                    after_api_rss_kb = get_rss_kb(proc.pid)
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()

    cpu_model = ""
    try:
        cpu_model = subprocess.check_output(["sysctl", "-n", "machdep.cpu.brand_string"], text=True).strip()
    except Exception:
        cpu_model = platform.processor()

    git_sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=str(REPO_ROOT), text=True).strip()

    return {
        "label": label,
        "command": cmd,
        "measured_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "git_sha": git_sha,
        "environment": {
            "os": platform.platform(),
            "arch": platform.machine(),
            "cpu": cpu_model,
            "python_version": sys.version.split()[0],
        },
        "cold_start_runtime_status_ms": summarize_ms(cold_start_status_ms),
        "cold_start_index_ms": summarize_ms(cold_start_index_ms),
        "idle_rss_mb": {
            "n": len(idle_rss_kb_list),
            "median_mb": round(statistics.median(idle_rss_kb_list) / 1024.0, 2) if idle_rss_kb_list else None,
            "max_mb": round(max(idle_rss_kb_list) / 1024.0, 2) if idle_rss_kb_list else None,
            "samples_kb": idle_rss_kb_list,
        },
        "post_api_rss_mb": round(after_api_rss_kb / 1024.0, 2) if after_api_rss_kb is not None else None,
        "http_parse_areas_ms": summarize_ms(parse_areas_latencies),
        "http_parse_manual_ms": summarize_ms(parse_manual_latencies),
        "api_errors": api_errors,
    }


def bench_python_inproc(iters: int = 200) -> Dict[str, Any]:
    from service.area_geometry import parse_areas
    from service.server import parse_manual_notam

    valid_cases = [c for c in SAMPLE_CASES if c["kind"] == "valid"]
    areas_ms: List[float] = []
    manual_ms: List[float] = []
    for i in range(iters):
        raw = valid_cases[i % len(valid_cases)]["raw"]
        t0 = time.perf_counter()
        parse_areas(raw, strict=True)
        areas_ms.append((time.perf_counter() - t0) * 1000.0)
        t0 = time.perf_counter()
        parse_manual_notam(raw)
        manual_ms.append((time.perf_counter() - t0) * 1000.0)
    return {
        "inproc_parse_areas_ms": summarize_ms(areas_ms),
        "inproc_parse_manual_ms": summarize_ms(manual_ms),
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--freeze", action="store_true", help="Freeze golden fixtures JSON")
    parser.add_argument("--bench-python", action="store_true", help="Run Python baseline benchmark")
    parser.add_argument("--bench-binary", type=str, help="Benchmark a standalone executable")
    parser.add_argument("--label", type=str, default="python", help="Label for benchmark output")
    parser.add_argument("--cold-runs", type=int, default=10)
    parser.add_argument("--api-iters", type=int, default=180)
    parser.add_argument("--out", type=Path, help="Output JSON path")
    args = parser.parse_args()

    if args.freeze:
        freeze_golden()

    result = None
    if args.bench_python:
        result = bench_process(
            [sys.executable, str(REPO_ROOT / "main.py")],
            label="python-source",
            cold_runs=args.cold_runs,
            api_iters=args.api_iters,
        )
        result["inproc_python"] = bench_python_inproc(iters=args.api_iters)
    elif args.bench_binary:
        result = bench_process(
            [str(Path(args.bench_binary).resolve())],
            label=args.label,
            cold_runs=args.cold_runs,
            api_iters=args.api_iters,
        )

    if result is not None:
        text = json.dumps(result, ensure_ascii=False, indent=2)
        if args.out:
            args.out.parent.mkdir(parents=True, exist_ok=True)
            args.out.write_text(text + "\n", encoding="utf-8")
            print(f"Wrote benchmark report to {args.out}")
        print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
