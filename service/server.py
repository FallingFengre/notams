import base64
import json
import logging
import math
import os
import re
import sys
import threading
import time
import traceback
from datetime import datetime, timezone
from io import BytesIO
from typing import Any, Dict, List, Sequence, Tuple

from PIL import Image
from flask import Flask, jsonify, render_template, request, send_from_directory
from shapely.geometry import Polygon

# Windows 原生对话框与剪贴板可选导入，macOS/Linux 下自动回退至浏览器下载
if sys.platform == 'win32':
    try:
        from tkinter import filedialog
    except ImportError:
        filedialog = None
    try:
        import win32clipboard
    except ImportError:
        win32clipboard = None
else:
    filedialog = win32clipboard = None

import config
from service.area_geometry import boundary_sections, browser_boundary_rules, parse_areas
from service.fetch.FNS_NOTAM_ARCHIVE_SEARCH import FNS_NOTAM_ARCHIVE_SEARCH
from service.fetch.FNS_NOTAM_SEARCH import FNS_NOTAM_SEARCH
from service.fetch.MSA_NAV_SEARCH import MSA_NAV_SEARCH, parse_msa_time
from service.fetch.MSI_NAV_SEARCH import MSI_NAV_SEARCH, parse_time_segment
from service.fetch.daip import current_notams as daip_current_notams
from service.fetch.dinsQueryWeb import dinsQueryWeb
from service.fetch.faa_browser import (
    CamoufoxKernelMissingError,
    check_camoufox_status,
    start_camoufox_setup_async,
)
from service.notam import (
    NotamParser,
    regex_area,
    regex_notam_id,
    regex_single_coord,
    str_to_point,
)
from service.paths import (
    get_bundle_dir,
    get_cache_path,
    get_config_path,
    get_data_dir,
    get_icon_path,
    get_resource_path,
    get_web_dir,
    is_frozen,
)

MONTHS_LIST = [
    "JAN", "FEB", "MAR", "APR", "MAY", "JUN",
    "JUL", "AUG", "SEP", "OCT", "NOV", "DEC",
]
MONTHS_MAP = {m: idx + 1 for idx, m in enumerate(MONTHS_LIST)}
EARTH_RADIUS_KM = 6371.0088

_msa_cache_lock = threading.Lock()
_msa_cache_entry: Tuple[float, Dict[str, Any]] | None = None


def _get_msa_data_cached(force_refresh: bool = False) -> Tuple[Dict[str, Any], bool]:
    """Thread-safe TTL cache around MSA_NAV_SEARCH so non-forced reloads are instant."""
    global _msa_cache_entry
    with _msa_cache_lock:
        if (
            not force_refresh
            and _msa_cache_entry is not None
            and (time.monotonic() - _msa_cache_entry[0]) < config.FETCH_EXPIRE_TIME
        ):
            return _msa_cache_entry[1], True
    fresh = MSA_NAV_SEARCH()
    if not fresh.get('ERRORS'):
        with _msa_cache_lock:
            _msa_cache_entry = (time.monotonic(), fresh)
    return fresh, False


def parse_point(pt: str):
    m = re.match(r'^([NS])(\d{4,6})([WE])(\d{5,7})$', pt.strip())
    if not m:
        m_rev = re.match(r'^(\d{4,6})([NS])(\d{5,7})([WE])$', pt.strip())
        if not m_rev:
            return None
        lat_s, ns, lon_s, ew = m_rev.group(1), m_rev.group(2), m_rev.group(3), m_rev.group(4)
    else:
        ns, lat_s, ew, lon_s = m.group(1), m.group(2), m.group(3), m.group(4)

    if len(lat_s) == 6:
        deg, minute, sec = int(lat_s[:2]), int(lat_s[2:4]), int(lat_s[4:6])
    else:
        deg, minute, sec = int(lat_s[:2]), int(lat_s[2:4]), 0
    lat = deg + minute / 60.0 + sec / 3600.0
    if ns == 'S':
        lat = -lat
    if len(lon_s) == 7:
        deg, minute, sec = int(lon_s[:3]), int(lon_s[3:5]), int(lon_s[5:7])
    else:
        deg, minute, sec = int(lon_s[:3]), int(lon_s[3:5]), 0
    lon = deg + minute / 60.0 + sec / 3600.0
    if ew == 'W':
        lon = -lon
    return lat, lon


def format_point_ns_ew(lon: float, lat: float) -> str:
    """Format (lon, lat) into standard [NS]DDMMSS[EW]DDDMMSS string."""
    norm_lon = ((lon + 180.0) % 360.0) - 180.0
    if norm_lon == -180.0 and lon > 0:
        norm_lon = 180.0

    def _dms(val: float) -> Tuple[int, int, int]:
        total_sec = int(round(abs(val) * 3600))
        deg, rem = divmod(total_sec, 3600)
        minute, sec = divmod(rem, 60)
        return deg, minute, sec

    lat_d, lat_m, lat_s = _dms(lat)
    lon_d, lon_m, lon_s = _dms(norm_lon)
    ns = "N" if lat >= 0 else "S"
    ew = "E" if norm_lon >= 0 else "W"
    return f"{ns}{lat_d:02d}{lat_m:02d}{lat_s:02d}{ew}{lon_d:03d}{lon_m:02d}{lon_s:02d}"


def spherical_polygon_area_km2(latlngs: Sequence[Sequence[float]]) -> float:
    """Estimate spherical polygon area in km^2 using spherical excess approximation."""
    if len(latlngs) < 3:
        return 0.0
    pts = list(latlngs)
    if pts[0] != pts[-1]:
        pts.append(pts[0])
    total = 0.0
    for i in range(len(pts) - 1):
        lat1 = math.radians(pts[i][0])
        lon1 = math.radians(pts[i][1])
        lat2 = math.radians(pts[i + 1][0])
        lon2 = math.radians(pts[i + 1][1])
        dlon = lon2 - lon1
        if dlon > math.pi:
            dlon -= 2.0 * math.pi
        elif dlon < -math.pi:
            dlon += 2.0 * math.pi
        total += dlon * (2.0 + math.sin(lat1) + math.sin(lat2))
    return round(abs(total) * (EARTH_RADIUS_KM ** 2) / 2.0, 2)


def point_in_rect(pt, rect):
    lat, lon = pt
    return rect['lat_min'] <= lat <= rect['lat_max'] and rect['lon_min'] <= lon <= rect['lon_max']


def point_in_poly(x, y, poly):
    inside = False
    n = len(poly)
    j = n - 1
    for i in range(n):
        xi, yi = poly[i][0], poly[i][1]
        xj, yj = poly[j][0], poly[j][1]
        intersect = ((yi > y) != (yj > y)) and (x < (xj - xi) * (y - yi) / (yj - yi + 1e-16) + xi)
        if intersect:
            inside = not inside
        j = i
    return inside


def seg_intersect(a, b, c, d):
    def orient(p, q, r):
        return (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])

    def on_seg(p, q, r):
        return min(p[0], r[0]) <= q[0] <= max(p[0], r[0]) and min(p[1], r[1]) <= q[1] <= max(p[1], r[1])

    o1, o2, o3, o4 = orient(a, b, c), orient(a, b, d), orient(c, d, a), orient(c, d, b)
    if o1 * o2 < 0 and o3 * o4 < 0:
        return True
    if o1 == 0 and on_seg(a, c, b):
        return True
    if o2 == 0 and on_seg(a, d, b):
        return True
    if o3 == 0 and on_seg(c, a, d):
        return True
    if o4 == 0 and on_seg(c, b, d):
        return True
    return False


def coords_to_polygon(coords_str):
    """将坐标字符串转换为多边形点列表"""
    pts = []
    for part in coords_str.split('-'):
        p = parse_point(part.strip())
        if p:
            pts.append(p)
    return pts


def polygon_area(poly):
    """计算多边形面积（使用Shoelace公式）"""
    if len(poly) < 3:
        return 0
    n = len(poly)
    area = 0
    for i in range(n):
        j = (i + 1) % n
        area += poly[i][0] * poly[j][1]
        area -= poly[j][0] * poly[i][1]
    return abs(area) / 2


def polygons_overlap_ratio(poly1, poly2):
    """估算两个多边形的重叠比例。"""
    if len(poly1) < 3 or len(poly2) < 3:
        return 0, 0

    poly1_in_poly2 = sum(1 for p in poly1 if point_in_poly(p[0], p[1], poly2))
    poly2_in_poly1 = sum(1 for p in poly2 if point_in_poly(p[0], p[1], poly1))

    ratio1 = poly1_in_poly2 / len(poly1) if poly1 else 0
    ratio2 = poly2_in_poly1 / len(poly2) if poly2 else 0

    if ratio1 == 0 and ratio2 == 0:
        has_intersection = False
        for i in range(len(poly1)):
            a = poly1[i]
            b = poly1[(i + 1) % len(poly1)]
            for j in range(len(poly2)):
                c = poly2[j]
                d = poly2[(j + 1) % len(poly2)]
                if seg_intersect(a, b, c, d):
                    has_intersection = True
                    break
            if has_intersection:
                break

        if has_intersection:
            return 0.3, 0.3

    return ratio1, ratio2


def _parse_utc_stamp(stamp_str: str) -> float | None:
    """Locale-independent parser for 'DD MON HH:MM YYYY' -> UTC timestamp."""
    m = re.match(r'^(\d{1,2})\s+([A-Za-z]{3})\s+(\d{2}):(\d{2})\s+(\d{4})$', stamp_str.strip())
    if not m:
        return None
    day_s, mon_s, hh_s, mm_s, year_s = m.groups()
    month = MONTHS_MAP.get(mon_s.upper())
    if not month:
        return None
    try:
        dt = datetime(int(year_s), month, int(day_s), int(hh_s), int(mm_s), tzinfo=timezone.utc)
        return dt.timestamp()
    except ValueError:
        return None


def parse_time_range(t):
    """解析时间字符串，返回所有时间段的起止时间戳列表"""
    if not t:
        return []
    try:
        time_segments = t.split(';')
        ranges = []

        for segment in time_segments:
            segment = segment.strip()
            if not segment:
                continue
            parts = segment.split(" UNTIL ")
            if len(parts) == 2:
                start = _parse_utc_stamp(parts[0])
                end = _parse_utc_stamp(parts[1])
                if start is not None and end is not None:
                    ranges.append((start, end))

        return ranges
    except Exception:
        return []


def time_overlap_ratio(time1, time2):
    ranges1 = parse_time_range(time1)
    ranges2 = parse_time_range(time2)

    if not ranges1 or not ranges2:
        return 0, 0

    duration1 = sum(e - s for s, e in ranges1)
    duration2 = sum(e - s for s, e in ranges2)

    if duration1 <= 0 or duration2 <= 0:
        return 0, 0

    total_overlap = 0
    for s1, e1 in ranges1:
        for s2, e2 in ranges2:
            overlap = max(0, min(e1, e2) - max(s1, s2))
            total_overlap += overlap

    ratio1 = min(1.0, total_overlap / duration1)
    ratio2 = min(1.0, total_overlap / duration2)

    return ratio1, ratio2


def should_deduplicate(existing_entry, new_entry, coord_threshold=0.8, time_threshold=0.6):
    exist_coords, exist_time, exist_source, exist_code = existing_entry
    new_coords, new_time, new_source, new_code = new_entry

    if exist_code == new_code:
        return True

    poly1 = coords_to_polygon(exist_coords)
    poly2 = coords_to_polygon(new_coords)

    if not poly1 or not poly2:
        return False

    coord_ratio1, coord_ratio2 = polygons_overlap_ratio(poly1, poly2)

    if coord_ratio1 < coord_threshold and coord_ratio2 < coord_threshold:
        return False

    time_ratio1, time_ratio2 = time_overlap_ratio(exist_time, new_time)

    if time_ratio1 >= time_threshold or time_ratio2 >= time_threshold:
        return True

    return False


def classify_data(data):
    codes = data.get("CODE", [])
    times = data.get("TIME", [])

    def parse_time(t):
        ranges = parse_time_range(t)
        if ranges:
            return min(s for s, _ in ranges), max(e for _, e in ranges)
        return None, None

    items = []  # (idx, start_ts, end_ts)
    for i, t in enumerate(times):
        s, e = parse_time(t)
        if s is not None and e is not None:
            items.append((i, s, e))

    if not items:
        return {f"c{idx + 1}": [code] for idx, code in enumerate(codes)}

    parent = {}

    def find(x):
        parent.setdefault(x, x)
        if parent[x] != x:
            parent[x] = find(parent[x])
        return parent[x]

    def union(a, b):
        pa, pb = find(a), find(b)
        if pa != pb:
            parent[pb] = pa

    for i in range(len(items)):
        idx1, s1, e1 = items[i]
        d1 = e1 - s1
        if d1 <= 0:
            continue

        for j in range(i + 1, len(items)):
            idx2, s2, e2 = items[j]
            d2 = e2 - s2
            if d2 <= 0:
                continue

            overlap = max(0, min(e1, e2) - max(s1, s2))
            if overlap <= 0:
                continue

            r1 = overlap / d1
            r2 = overlap / d2

            max_duration = max(d1, d2)
            if max_duration <= 10800:
                if abs(s2 - s1) > 15 * 60:
                    continue
                min_threshold = 0.4
                max_threshold = 1.6
            else:
                min_threshold = 0.8
                max_threshold = 1.2

            if min_threshold <= r1 <= max_threshold and min_threshold <= r2 <= max_threshold:
                union(idx1, idx2)

    groups = {}
    parsed_indices = set()
    for idx, _, _ in items:
        parsed_indices.add(idx)
        root = find(idx)
        groups.setdefault(root, []).append(idx)

    classify = {}
    cluster_no = 1
    for _, members in groups.items():
        classify[f"c{cluster_no}"] = [codes[m] for m in members]
        cluster_no += 1

    for idx, code in enumerate(codes):
        if idx not in parsed_indices:
            classify[f"c{cluster_no}"] = [code]
            cluster_no += 1

    return classify


altitude_regex = re.compile(r'Q\) [A-Z]+?/[A-Z]+?/[IVK\s]*?/[NBOMK\s]*?/[AEWK\s]*?/(\d{3}/\d{3})/')


def extract_altitude(raw_message_lst):
    ans = []
    for message in raw_message_lst:
        msg = message or ''
        match = altitude_regex.search(msg)
        if match:
            altitudes = match.group(1).split('/')
            lower, upper = int(altitudes[0]), int(altitudes[1])  # 100 feet
            lower_str, upper_str = round(lower * 0.3048) * 100, round(upper * 0.3048) * 100
            if upper == 999:
                upper_str = 'INF'
            ans.append(f"{lower_str} ~ {upper_str} 米")
        elif re.search(r'SFC\s*[-~–]\s*(?:UNL|UNLIMITED)', msg, re.IGNORECASE):
            ans.append("0 ~ INF 米")
        else:
            ans.append('0')
    return ans


def _format_dt_utc(dt: datetime) -> str:
    if dt.year >= 2099:
        return "31 DEC 23:59 2099"
    return f"{dt.day:02d} {MONTHS_LIST[dt.month - 1]} {dt.hour:02d}:{dt.minute:02d} {dt.year}"


def _unwrap_latlon_sequence(points_latlon: Sequence[Sequence[float]]) -> Tuple[List[List[float]], bool]:
    """Unwrap consecutive (lat, lon) vertices across +/-180 antimeridian without reordering."""
    if not points_latlon:
        return [], False
    cleaned: List[Tuple[float, float]] = []
    for pt in points_latlon:
        if len(pt) < 2:
            continue
        lat, lon = float(pt[0]), float(pt[1])
        if math.isnan(lat) or math.isnan(lon):
            continue
        norm_lon = ((lon + 180.0) % 360.0) - 180.0
        if norm_lon == -180.0 and lon > 0:
            norm_lon = 180.0
        cleaned.append((lat, norm_lon))

    if not cleaned:
        return [], False

    lons = [p[1] for p in cleaned]
    span_std = max(lons) - min(lons)
    shifted_lons = [lon + 360.0 if lon < 0 else lon for lon in lons]
    span_shifted = max(shifted_lons) - min(shifted_lons)

    if span_std > 180.0 and span_shifted < span_std:
        return [[round(lat, 6), round(lon + 360.0 if lon < 0 else lon, 6)] for lat, lon in cleaned], True
    return [[round(lat, 6), round(lon, 6)] for lat, lon in cleaned], False


def _normalize_and_repair_lonlat_ring(
    raw_points: Sequence[Tuple[float, float]],
) -> Dict[str, Any] | None:
    """Unwrap antimeridian-crossing longitudes, deduplicate vertices, and repair self-intersection."""
    cleaned: List[Tuple[float, float]] = []
    for lon, lat in raw_points:
        if math.isnan(lon) or math.isnan(lat):
            continue
        if not (-90.0 <= lat <= 90.0 and -360.0 <= lon <= 360.0):
            continue
        norm_lon = ((lon + 180.0) % 360.0) - 180.0
        if norm_lon == -180.0 and lon > 0:
            norm_lon = 180.0
        cleaned.append((norm_lon, lat))

    if len(cleaned) >= 2 and cleaned[0] == cleaned[-1]:
        cleaned = cleaned[:-1]

    deduped: List[Tuple[float, float]] = []
    for pt in cleaned:
        if not deduped or (abs(deduped[-1][0] - pt[0]) > 1e-7 or abs(deduped[-1][1] - pt[1]) > 1e-7):
            deduped.append(pt)
    if (
        len(deduped) >= 2
        and abs(deduped[0][0] - deduped[-1][0]) <= 1e-7
        and abs(deduped[0][1] - deduped[-1][1]) <= 1e-7
    ):
        deduped.pop()

    unique_set = {(round(lon, 6), round(lat, 6)) for lon, lat in deduped}
    if len(unique_set) < 3:
        return None

    lons = [p[0] for p in deduped]
    span_std = max(lons) - min(lons)
    shifted_lons = [lon + 360.0 if lon < 0 else lon for lon in lons]
    span_shifted = max(shifted_lons) - min(shifted_lons)

    antimeridian_wrapped = False
    if span_std > 180.0 and span_shifted < span_std:
        antimeridian_wrapped = True
        working = [(lon + 360.0 if lon < 0 else lon, lat) for lon, lat in deduped]
    else:
        working = list(deduped)

    repaired = False
    closed = working + [working[0]]
    try:
        poly = Polygon(closed)
        if not poly.is_valid or poly.area == 0:
            repaired = True
            unique_pts = list(dict.fromkeys(working))
            cx = sum(p[0] for p in unique_pts) / len(unique_pts)
            cy = sum(p[1] for p in unique_pts) / len(unique_pts)
            working = sorted(unique_pts, key=lambda p: math.atan2(p[1] - cy, p[0] - cx))
    except Exception:
        pass

    if len(working) < 3:
        return None

    latlngs = [[round(lat, 6), round(lon, 6)] for lon, lat in working]
    coord_tokens = [format_point_ns_ew(lon, lat) for lon, lat in working]
    area_km2 = spherical_polygon_area_km2(latlngs)

    return {
        "latlngs": latlngs,
        "coordinates": "-".join(coord_tokens),
        "vertex_count": len(working),
        "area_km2": area_km2,
        "antimeridian_wrapped": antimeridian_wrapped,
        "repaired": repaired,
    }


def _extract_fallback_coord_groups(cleaned: str) -> Tuple[List[List[Tuple[float, float]]], str]:
    """Extract multi-area coordinate groups from MSA, MSI, DMS symbol, or summary NOTAM formats."""

    # 1. MSA / MSI degree-decimal-minute formats: DD-MM.mmN[/ ]DDD-MM.mmE
    ddm_pattern = re.compile(
        r'(\d{1,2})-(\d{1,2})\.(\d{1,3})\s*([NS])[\s/,;、\-]*(\d{1,3})-(\d{1,2})\.(\d{1,3})\s*([EW])',
        re.IGNORECASE,
    )
    ddm_matches = list(ddm_pattern.finditer(cleaned))
    if len(ddm_matches) >= 3:
        groups: List[List[Tuple[float, float]]] = []
        current: List[Tuple[float, float]] = []
        prev_end = None
        for m in ddm_matches:
            if prev_end is not None and (m.start() - prev_end) > 45:
                if len(current) >= 3:
                    groups.append(current)
                current = []
            prev_end = m.end()
            lat_d, lat_m, lat_dec, ns, lon_d, lon_m, lon_dec, ew = m.groups()
            lat_min_val = int(lat_m) + float(f"0.{lat_dec}")
            lon_min_val = int(lon_m) + float(f"0.{lon_dec}")
            lat = (int(lat_d) + lat_min_val / 60.0) * (1 if ns.upper() == 'N' else -1)
            lon = (int(lon_d) + lon_min_val / 60.0) * (1 if ew.upper() == 'E' else -1)
            current.append((lon, lat))
        if len(current) >= 3:
            groups.append(current)
        if groups:
            src_type = "MSA_NAV" if re.search(r'[\u4e00-\u9fff]|航警', cleaned) else "MSI_NAV"
            return groups, src_type

    # 2. DMS symbol format: 19°14′25″N 112°28′12″E
    dms_sym_pattern = re.compile(
        r'(\d{1,2})\s*[°度]\s*(\d{1,2})\s*[′\'分]\s*(\d{1,2}(?:\.\d+)?)?\s*(?:′′|[″"秒])?\s*([NS])'
        r'[\s/,;、\-]*'
        r'(\d{1,3})\s*[°度]\s*(\d{1,2})\s*[′\'分]\s*(\d{1,2}(?:\.\d+)?)?\s*(?:′′|[″"秒])?\s*([EW])',
        re.IGNORECASE,
    )
    dms_matches = list(dms_sym_pattern.finditer(cleaned))
    if len(dms_matches) >= 3:
        pts: List[Tuple[float, float]] = []
        for m in dms_matches:
            lat_d, lat_m, lat_s, ns, lon_d, lon_m, lon_s, ew = m.groups()
            lat = (int(lat_d) + int(lat_m) / 60.0 + float(lat_s or 0) / 3600.0) * (1 if ns.upper() == 'N' else -1)
            lon = (int(lon_d) + int(lon_m) / 60.0 + float(lon_s or 0) / 3600.0) * (1 if ew.upper() == 'E' else -1)
            pts.append((lon, lat))
        return [pts], "MSA_NAV"

    # 3. ICAO / summary NOTAM coordinate sequences via service.notam regexes
    icao_groups: List[List[Tuple[float, float]]] = []
    for area_match in regex_area.finditer(cleaned.upper()):
        area_str = area_match.group(0)
        coords: List[Tuple[float, float]] = []
        for coord_match in regex_single_coord.finditer(area_str):
            coord_str = coord_match.group(0).replace("\n", "")
            lon, lat = str_to_point(coord_str)
            if not math.isnan(lon) and not math.isnan(lat):
                coords.append((lon, lat))
        if len(coords) >= 3:
            icao_groups.append(coords)
    if icao_groups:
        has_notam_clue = bool(
            regex_notam_id.search(cleaned.upper())
            or "TEMPORARY" in cleaned.upper()
            or "UNTIL" in cleaned.upper()
        )
        return icao_groups, ("ICAO_NOTAM" if has_notam_clue else "CUSTOM_COORDS")

    # 4. Compact continuous coordinate fallback
    compact = re.sub(r'\s+', '', cleaned.upper())
    compact_tokens = re.findall(
        r'(?:[NS]\d{4,6}[EW]\d{5,7}|\d{4,6}[NS]\d{5,7}[EW])',
        compact,
    )
    if len(compact_tokens) >= 3:
        pts = []
        for tok in compact_tokens:
            parsed = parse_point(tok)
            if parsed:
                pts.append((parsed[1], parsed[0]))
        if len(pts) >= 3:
            return [pts], "CUSTOM_COORDS"

    return [], "CUSTOM_COORDS"


def parse_manual_notam(raw_text: str) -> Dict[str, Any]:
    """Parse manual ICAO NOTAM, circle/sector/arc boundary, MSA/MSI warning, or raw coordinates."""
    text = (raw_text or "").strip()
    if not text:
        raise ValueError("请输入航警或坐标内容")

    parser_used = "AreaGeometry+NotamParser"
    source_type = "ICAO_NOTAM"
    base_code = ""
    fir = ""
    time_str = ""
    schedule = ""
    altitude = ""

    if re.search(r'[\u4e00-\u9fff]*航警', text):
        source_type = "MSA_NAV"
    elif re.search(r'\b(?:HYDROLANT|HYDROPAC|HYDROARC|NAVAREA)\b', text, re.IGNORECASE):
        source_type = "MSI_NAV"

    # 1. Extract structured ICAO header / Q-line / time / altitude metadata via NotamParser
    icao_parser = NotamParser(text)
    icao_parser.parse()

    if icao_parser.notam_id and (
        regex_notam_id.fullmatch(icao_parser.notam_id.strip())
        or (icao_parser.notam_type in ("N", "R", "C") and len(icao_parser.notam_id.strip()) <= 24)
    ):
        base_code = icao_parser.notam_id.strip()
    if icao_parser.fir:
        fir = icao_parser.fir
    elif icao_parser.location:
        fir = icao_parser.location[0]

    if icao_parser.start_time and icao_parser.end_time:
        time_str = f"{_format_dt_utc(icao_parser.start_time)} UNTIL {_format_dt_utc(icao_parser.end_time)}"
    if icao_parser.schedule:
        schedule = icao_parser.schedule

    if icao_parser.lower_limit_meter is not None and icao_parser.upper_limit_meter is not None:
        lo_s = str(int(round(icao_parser.lower_limit_meter)))
        hi_s = "INF" if math.isinf(icao_parser.upper_limit_meter) else str(int(round(icao_parser.upper_limit_meter)))
        altitude = f"{lo_s} ~ {hi_s} 米"
    elif icao_parser.lower_limit_str or icao_parser.upper_limit_str:
        altitude = f"{icao_parser.lower_limit_str or 'SFC'} ~ {icao_parser.upper_limit_str or 'UNL'}"

    # 2. Primary geometry extraction via service.area_geometry.parse_areas (supports polygon, circle, sector, arcPath)
    normalized_areas: List[Dict[str, Any]] = []
    geom_areas = parse_areas(text, strict=True)

    for geom in geom_areas:
        gtype = geom.get("type")
        if gtype == "circle":
            center = [round(float(geom["center"][0]), 6), round(float(geom["center"][1]), 6)]
            radius_m = float(geom["radiusMeters"])
            boundary_pts = coords_to_polygon(geom["coordinates"])
            latlngs, wrapped = _unwrap_latlon_sequence(boundary_pts)
            area_km2 = round(math.pi * ((radius_m / 1000.0) ** 2), 2)
            normalized_areas.append({
                "geometry": geom,
                "geometry_type": "circle",
                "center": center,
                "radius_meters": radius_m,
                "latlngs": latlngs,
                "coordinates": geom["coordinates"],
                "vertex_count": 1,
                "area_km2": area_km2,
                "antimeridian_wrapped": wrapped,
                "repaired": False,
            })
        elif gtype in ("sector", "arcPath"):
            latlngs, wrapped = _unwrap_latlon_sequence(geom.get("points") or [])
            if len(latlngs) < 3:
                continue
            v_count = len(geom.get("vertices") or latlngs)
            normalized_areas.append({
                "geometry": geom,
                "geometry_type": gtype,
                "center": [round(float(geom["center"][0]), 6), round(float(geom["center"][1]), 6)],
                "radius_meters": float(geom["radiusMeters"]),
                "latlngs": latlngs,
                "coordinates": geom["coordinates"],
                "vertex_count": v_count,
                "area_km2": spherical_polygon_area_km2(latlngs),
                "antimeridian_wrapped": wrapped,
                "repaired": False,
            })
        elif gtype == "polygon":
            raw_lonlat = [(float(pt[1]), float(pt[0])) for pt in (geom.get("points") or [])]
            norm = _normalize_and_repair_lonlat_ring(raw_lonlat)
            if not norm:
                continue
            out_geom = (
                {"type": "polygon", "points": [tuple(p) for p in norm["latlngs"]], "coordinates": norm["coordinates"]}
                if norm["repaired"]
                else geom
            )
            normalized_areas.append({
                "geometry": out_geom,
                "geometry_type": "polygon",
                "latlngs": norm["latlngs"],
                "coordinates": out_geom["coordinates"],
                "vertex_count": norm["vertex_count"],
                "area_km2": norm["area_km2"],
                "antimeridian_wrapped": norm["antimeridian_wrapped"],
                "repaired": norm["repaired"],
            })

    # 3. Apply legacy coordinate formats to each published section independently.
    if not normalized_areas:
        parser_used = "FallbackMultiFormat"
        for section in boundary_sections(text):
            groups, detected_source = _extract_fallback_coord_groups(section)
            if groups and not base_code and source_type == "ICAO_NOTAM":
                source_type = detected_source
            for group in groups:
                norm = _normalize_and_repair_lonlat_ring(group)
                if norm:
                    normalized_areas.append({
                        "geometry": {
                            "type": "polygon",
                            "points": [tuple(p) for p in norm["latlngs"]],
                            "coordinates": norm["coordinates"],
                        },
                        "geometry_type": "polygon",
                        **norm,
                    })

    if not normalized_areas:
        raise ValueError("未能从输入内容中提取出有效的区域几何（请提供至少 3 个不共点顶点，或明确的圆心与半径）")

    # Fill missing metadata from raw text patterns
    if not base_code:
        id_match = regex_notam_id.search(text.upper())
        msa_match = re.search(r'([沪浙苏鲁粤闽琼桂辽冀津京深港澳台渤黄东南]{1,2}航警\d+(?:/\d+)?)', text)
        msi_match = re.search(r'((?:HYDROLANT|HYDROPAC|HYDROARC|NAVAREA\s+[IVX]+)\s+\d+/\d+)', text, re.IGNORECASE)
        if id_match:
            base_code = id_match.group(0)
        elif msa_match:
            base_code = msa_match.group(1)
            source_type = "MSA_NAV"
        elif msi_match:
            base_code = msi_match.group(1).upper()
            source_type = "MSI_NAV"
        else:
            base_code = "CUSTOM"

    if not fir:
        q_fir = re.search(r'\bQ\)\s*([A-Z]{4})/', text.upper())
        if q_fir:
            fir = q_fir[1]
        else:
            known_firs = "|".join(config.ICAO_CODES_DEFAULT.split())
            fir_m = re.search(rf'\b({known_firs})\b', text.upper())
            if fir_m:
                fir = fir_m.group(1)

    if not time_str:
        until_m = re.search(
            r'(\d{1,2}\s+[A-Z]{3}\s+\d{2}:\d{2}\s+\d{4}\s+UNTIL\s+\d{1,2}\s+[A-Z]{3}\s+\d{2}:\d{2}\s+\d{4})',
            text.upper(),
        )
        if until_m:
            time_str = until_m.group(1)
        else:
            msa_t = parse_msa_time(text, datetime.now().strftime("%Y-%m-%d"))
            if msa_t:
                time_str = msa_t
            else:
                msi_windows = parse_time_segment(text, datetime.now().year)
                if msi_windows:
                    time_str = ";".join(msi_windows)

    if not altitude:
        extracted_alt = extract_altitude([text])[0]
        if extracted_alt and extracted_alt != '0':
            altitude = extracted_alt
        elif source_type in ("MSA_NAV", "MSI_NAV"):
            altitude = "海面 SFC"
        else:
            altitude = "0 ~ INF 米"

    items: List[Dict[str, Any]] = []
    multi = len(normalized_areas) > 1
    for idx, area_info in enumerate(normalized_areas, start=1):
        area_code = f"{base_code}_AREA{idx}" if multi else base_code
        item_dict: Dict[str, Any] = {
            "code": area_code,
            "base_code": base_code,
            "fir": fir,
            "time": time_str,
            "schedule": schedule,
            "altitude": altitude,
            "geometry": area_info["geometry"],
            "geometry_type": area_info["geometry_type"],
            "coordinates": area_info["coordinates"],
            "latlngs": area_info["latlngs"],
            "vertex_count": area_info["vertex_count"],
            "area_km2": area_info["area_km2"],
            "antimeridian_wrapped": area_info["antimeridian_wrapped"],
            "repaired": area_info["repaired"],
            "source_type": source_type,
        }
        if "center" in area_info:
            item_dict["center"] = area_info["center"]
        if "radius_meters" in area_info:
            item_dict["radius_meters"] = area_info["radius_meters"]
        items.append(item_dict)

    geometries = [it["geometry"] for it in items]
    return {
        "success": True,
        "parser": parser_used,
        "base_code": base_code,
        "fir": fir,
        "time": time_str,
        "schedule": schedule,
        "altitude": altitude,
        "source_type": source_type,
        "count": len(items),
        "GEOMETRY": geometries,
        "COORDINATES": [it["coordinates"] for it in items],
        "areas": geometries,
        "items": items,
    }


app = Flask(__name__)
web_path = str(get_web_dir())
app.template_folder = os.path.join(web_path, 'templates')
app.static_folder = os.path.join(web_path, 'static')


class LogCapture:
    def __init__(self):
        self.logs = []
        self.max_logs = 1000

    def add_log(self, message, level='INFO'):
        msg_str = str(message)
        if '[错误]' in msg_str or 'ERROR' in msg_str.upper() or 'Traceback' in msg_str:
            level = 'ERROR'
        elif '[警告]' in msg_str or 'WARN' in msg_str.upper():
            level = 'WARNING'
        timestamp = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
        self.logs.append({
            'timestamp': timestamp,
            'level': level,
            'message': msg_str
        })
        if len(self.logs) > self.max_logs:
            self.logs.pop(0)

    def get_logs(self):
        return self.logs


log_capture = LogCapture()

_NOISY_ENDPOINTS = ('GET /logs', 'POST /logs/clear', 'GET /api/runtime_status', 'GET /api/ui_settings', 'POST /api/ui_settings')


class PrintCapture:
    encoding = 'utf-8'
    errors = 'replace'

    def __init__(self, original_stream):
        self.original_stream = original_stream

    def write(self, message):
        raw_len = len(message) if message else 0
        if isinstance(message, (bytes, bytearray)):
            text = message.decode('utf-8', errors='replace')
        else:
            text = str(message) if message is not None else ''
        if text and text.strip():
            if not any(ep in text for ep in _NOISY_ENDPOINTS):
                log_capture.add_log(text.strip())
        if self.original_stream:
            try:
                self.original_stream.write(text)
            except TypeError:
                try:
                    self.original_stream.write(message)
                except Exception:
                    pass
            except Exception:
                pass
        return raw_len

    def flush(self):
        if self.original_stream:
            try:
                self.original_stream.flush()
            except Exception:
                pass

    def isatty(self):
        return False


original_stdout = sys.stdout
original_stderr = sys.stderr
sys.stdout = PrintCapture(original_stdout)
sys.stderr = PrintCapture(original_stderr)

log = logging.getLogger('werkzeug')
log.setLevel(logging.INFO)


class FlaskLogHandler(logging.Handler):
    def emit(self, record):
        message = self.format(record)
        if not any(ep in message for ep in _NOISY_ENDPOINTS):
            log_capture.add_log(message)


UI_SETTINGS_FILENAME = 'ui_settings.json'
VALID_THEME_PREFS = ('system', 'light', 'dark')


def load_ui_settings() -> dict:
    """Load persisted UI settings from writable user data directory."""
    defaults = {'theme': 'system'}
    path = get_cache_path(UI_SETTINGS_FILENAME)
    if not path.exists():
        return defaults
    try:
        raw = json.loads(path.read_text(encoding='utf-8'))
        if isinstance(raw, dict):
            theme = str(raw.get('theme', 'system')).strip().lower()
            if theme in VALID_THEME_PREFS:
                defaults['theme'] = theme
    except Exception:
        pass
    return defaults


def save_ui_settings(patch: dict) -> dict:
    """Persist validated UI settings to writable user data directory."""
    current = load_ui_settings()
    if isinstance(patch, dict) and 'theme' in patch:
        theme = str(patch.get('theme', '')).strip().lower()
        if theme not in VALID_THEME_PREFS:
            raise ValueError('无效的主题设置')
        current['theme'] = theme
    path = get_cache_path(UI_SETTINGS_FILENAME)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_suffix('.json.tmp')
    tmp_path.write_text(json.dumps(current, ensure_ascii=False, indent=2), encoding='utf-8')
    os.replace(tmp_path, path)
    return current


@app.route('/')
def index():
    return render_template(
        'index.html',
        boundary_rules=browser_boundary_rules(),
        ui_settings=load_ui_settings(),
    )


@app.route('/api/ui_settings', methods=['GET', 'POST'])
def api_ui_settings():
    if request.method == 'GET':
        return jsonify(load_ui_settings())
    payload = request.get_json(silent=True) or {}
    try:
        updated = save_ui_settings(payload)
        return jsonify(updated)
    except ValueError as exc:
        return jsonify({'error': str(exc)}), 400
    except OSError as exc:
        return jsonify({'error': f'保存设置失败: {exc}'}), 500


@app.route('/placeholder')
def placeholder():
    """占位页面，用于webview窗口加载"""
    return render_template('placeholder.html', ui_settings=load_ui_settings())


@app.route('/logs')
def get_logs():
    """获取日志的API端点"""
    return jsonify(log_capture.get_logs())


@app.route('/logs/clear', methods=['POST'])
def clear_logs():
    """清空日志的API端点"""
    log_capture.logs = []
    return jsonify({'status': 'ok'})


@app.route('/favicon.ico')
def favicon():
    icon = get_icon_path()
    if icon.exists():
        return send_from_directory(str(icon.parent), icon.name, mimetype='image/vnd.microsoft.icon')
    return ('', 204)


@app.route('/statics/<path:filename>')
def load_stat(filename):
    return send_from_directory(app.static_folder, filename)


@app.route('/scripts/<path:filename>')
def load_scripts(filename):
    return send_from_directory(os.path.join(web_path, 'scripts'), filename)


@app.route('/config')
def get_config():
    """获取当前配置信息的API端点"""
    return jsonify({
        'icao_codes': config.ICAO_CODES,
        'server': {
            'host': config.HOST,
            'port': config.PORT
        }
    })


@app.route('/api/runtime_status')
def api_runtime_status():
    """返回运行环境模式、纯 HTTP 实时源状态、证书路径及可选历史归档组件状态。"""
    cache_file = get_cache_path('notam_results.json')
    cache_exists = cache_file.exists()
    cache_ts = None
    if cache_exists:
        try:
            with open(cache_file, 'r', encoding='utf-8') as f:
                cache_ts = json.load(f).get('timestamp')
        except Exception:
            cache_ts = None

    cf_status = check_camoufox_status()
    ca_path = get_resource_path('service/fetch/dod-root-ca-6.pem')
    realtime_sources = [
        name
        for name, enabled in (
            ('DAIP', getattr(config, 'FETCH_DAIP', True)),
            ('MSA', getattr(config, 'FETCH_MSA', True)),
            ('FNS', getattr(config, 'FETCH_FNS', False)),
            ('DINS', getattr(config, 'FETCH_DINS', False)),
            ('MSI', getattr(config, 'FETCH_MSI', False)),
        )
        if enabled
    ]

    return jsonify({
        'mode': 'frozen' if is_frozen() else 'source',
        'platform': sys.platform,
        'browser_mode': bool(config.BROWSER_MODE),
        'bundle_dir': str(get_bundle_dir()),
        'data_dir': str(get_data_dir()),
        'config_path': str(get_config_path()),
        'cache_path': str(cache_file),
        'cache_exists': cache_exists,
        'cache_timestamp': cache_ts,
        'ca_bundle_path': str(ca_path),
        'ca_bundle_exists': ca_path.exists(),
        'realtime_sources': realtime_sources,
        'archive_available': bool(cf_status.get('package_installed')),
        'lightweight_bundle': not bool(cf_status.get('package_installed')),
        'camoufox': cf_status,
    })


@app.route('/api/setup_browser', methods=['POST'])
def api_setup_browser():
    """在源码安装了可选归档依赖时，后台下载初始化 Camoufox 浏览器内核。"""
    payload = request.get_json(silent=True) or {}
    force = bool(payload.get('force', False))
    res = start_camoufox_setup_async(force=force)
    status_tag = res.get('status')
    http_code = 200 if status_tag == 'ready' else (503 if status_tag == 'unavailable' else 202)
    return jsonify(res), http_code


@app.route('/parse_areas', methods=['POST'])
def parse_manual_areas():
    """兼容 dev 分支的纯几何解析端点（支持多边形、圆形、扇形、弧形）。"""
    payload = request.get_json(silent=True)
    text = payload.get('text') if isinstance(payload, dict) else None
    if not isinstance(text, str) or not text.strip():
        return jsonify(error='请填写航警正文或坐标'), 400
    try:
        areas = parse_areas(text, strict=True)
    except ValueError as exc:
        return jsonify(error=str(exc)), 422
    if not areas:
        return jsonify(error='未识别到可绘制的区域。请提供至少三个不同顶点，或明确的圆心和半径。'), 422
    return jsonify(areas=areas, GEOMETRY=areas)


@app.route('/api/parse_manual', methods=['POST'])
def api_parse_manual():
    """解析手动粘贴的 ICAO NOTAM / 圆形扇形弧形边界 / 海事航行警告 / 多格式坐标文本。"""
    payload = request.get_json(silent=True) or {}
    raw_text = payload.get('raw') or payload.get('text') or ''
    try:
        parsed = parse_manual_notam(raw_text)
        return jsonify(parsed)
    except ValueError as exc:
        return jsonify({'success': False, 'error': str(exc), 'items': [], 'GEOMETRY': []}), 400
    except Exception as exc:
        traceback.print_exc()
        return jsonify({'success': False, 'error': f'解析异常: {exc}', 'items': [], 'GEOMETRY': []}), 500


@app.route('/fetch_archive', methods=['POST'])
def fetch_archive():
    try:
        data = request.get_json(silent=True) or {}
        date = data.get('date')
        region = data.get('region')

        if not date or not region:
            return jsonify({"error": "缺少日期或区域参数"}), 400

        if region == "internal":
            mode = 0
            icao = None
        else:
            mode = 1
            icao = region

        print(f"[进度] 开始检索历史航警: 日期={date}, 区域={region}, mode={mode}")

        archive_data = FNS_NOTAM_ARCHIVE_SEARCH(icao, date, mode)
        raw_messages = archive_data.get("RAWMESSAGE", [])
        code_count = len(archive_data.get("CODE", []))
        geometries = archive_data.get("GEOMETRY")
        if not isinstance(geometries, list) or len(geometries) != code_count:
            geometries = [None] * code_count

        data_dict = {
            "CODE": archive_data.get("CODE", []),
            "COORDINATES": archive_data.get("COORDINATES", []),
            "GEOMETRY": geometries,
            "TIME": archive_data.get("TIME", []),
            "PLATID": archive_data.get("TRANSID", []),
            "ALTITUDE": extract_altitude(raw_messages),
            "RAWMESSAGE": raw_messages,
            "SOURCE": archive_data.get("SOURCE", ["FNS_NOTAM"] * code_count),
            "CLASSIFY": {},
            "NUM": code_count,
        }

        data_dict["CLASSIFY"] = classify_data(data_dict)
        print(f"[进度] 历史航警检索完成: 获取 {data_dict['NUM']} 条航警")
        return jsonify(data_dict)

    except CamoufoxKernelMissingError as exc:
        print(str(exc))
        if getattr(exc, "package_missing", False):
            return jsonify({
                "error": (
                    '当前轻量版采用纯 HTTP DAIP + MSA 实时引擎，未内置 300MB 无头浏览器归档扩展。'
                    '如需检索已过期的历史归档，可在源码环境执行 pip install ".[archive]" && python -m camoufox fetch。'
                ),
                "kernel_missing": True,
                "archive_unavailable_lightweight": True,
            }), 503
        return jsonify({
            "error": "尚未下载 Camoufox 归档浏览器内核，请点击「初始化归档内核」或执行 python -m camoufox fetch。",
            "kernel_missing": True,
            "archive_unavailable_lightweight": False,
        }), 503
    except Exception as e:
        print(f"[错误] 历史航警检索错误: {e}")
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500


@app.route('/fetch')
def fetch():
    force_refresh = request.args.get('force', '0') in ('1', 'true', 'yes')
    try:
        current_config = config.load_config()
        current_icao_codes = config.resolve_icao_codes(
            current_config.get('ICAO', 'codes', fallback=config.ICAO_CODES)
        )
    except Exception:
        current_icao_codes = config.ICAO_CODES

    data_dict: Dict[str, Any] = {
        "CODE": [],
        "COORDINATES": [],
        "GEOMETRY": [],
        "TIME": [],
        "PLATID": [],
        "ALTITUDE": [],
        "RAWMESSAGE": [],
        "SOURCE": [],
        "CLASSIFY": {},
        "NUM": 0,
        "FROM_CACHE": False,
        "KERNEL_MISSING": False,
    }
    source_num = 0
    added_entries = []
    cache_flags: List[bool] = []

    if config.FETCH_DINS:
        dins_data = dinsQueryWeb(current_icao_codes)
        if dins_data.get("CODE"):
            source_num += 1
            dins_geoms = dins_data.get("GEOMETRY") or [None] * len(dins_data["CODE"])
            for i, code in enumerate(dins_data["CODE"]):
                coords = dins_data["COORDINATES"][i]
                time_str = dins_data["TIME"][i]
                source = dins_data.get("SOURCE", ["DINS"] * len(dins_data["CODE"]))[i] if "SOURCE" in dins_data else "DINS"
                new_entry = (coords, time_str, source, code)

                is_duplicate = False
                for existing in added_entries:
                    if should_deduplicate(existing, new_entry):
                        is_duplicate = True
                        print(f"[去重] {code} 被 {existing[3]} 覆盖")
                        break

                if not is_duplicate:
                    data_dict["CODE"].append(code)
                    data_dict["COORDINATES"].append(coords)
                    data_dict["GEOMETRY"].append(dins_geoms[i] if i < len(dins_geoms) else None)
                    data_dict["TIME"].append(time_str)
                    data_dict["PLATID"].append(dins_data.get("TRANSID", [""] * len(dins_data["CODE"]))[i])
                    data_dict["RAWMESSAGE"].append(dins_data.get("RAWMESSAGE", [""] * len(dins_data["CODE"]))[i])
                    data_dict["SOURCE"].append(source)
                    added_entries.append(new_entry)
            print(f"[进度] 来源 {source_num}: dinsQueryWeb, 获取 {len(dins_data['CODE'])} 条航警")

    aviation_sources = []
    if getattr(config, 'FETCH_DAIP', True):
        aviation_sources.append((
            "DAIP",
            (lambda: daip_current_notams(current_icao_codes, force_refresh=True))
            if force_refresh
            else (lambda: daip_current_notams(current_icao_codes)),
        ))
    if config.FETCH_FNS:
        aviation_sources.append((
            "FNS_NOTAM",
            (lambda: FNS_NOTAM_SEARCH(force_refresh=True))
            if force_refresh
            else FNS_NOTAM_SEARCH,
        ))

    for provider, fetch_aviation in aviation_sources:
        try:
            avn_data = fetch_aviation()
            cache_flags.append(bool(avn_data.get("FROM_CACHE", False)))
            if avn_data.get("KERNEL_MISSING"):
                data_dict["KERNEL_MISSING"] = True
        except CamoufoxKernelMissingError as exc:
            print(str(exc))
            if not getattr(config, 'FETCH_DAIP', True):
                data_dict["KERNEL_MISSING"] = True
            continue
        except (OSError, ValueError, RuntimeError) as exc:
            print(f"[错误] {provider} 查询失败: {exc}")
            data_dict.setdefault("ERRORS", {})[provider] = str(exc)
            continue
        except Exception as exc:
            print(f"[错误] {provider} 航警获取异常: {exc}")
            traceback.print_exc()
            data_dict.setdefault("ERRORS", {})[provider] = str(exc)
            continue

        if avn_data.get("CODE"):
            source_num += 1
            avn_geoms = avn_data.get("GEOMETRY") or [None] * len(avn_data["CODE"])
            fns_code = []
            fns_geometry = []
            fns_coord = []
            fns_time = []
            fns_id = []
            fns_raw = []
            fns_source = []

            for idx, (code, coords_str, t, tid, raw) in enumerate(zip(
                avn_data['CODE'],
                avn_data['COORDINATES'],
                avn_data['TIME'],
                avn_data['TRANSID'],
                avn_data['RAWMESSAGE'],
            )):
                pts = []
                for part in coords_str.split('-'):
                    p = parse_point(part.strip())
                    if p:
                        pts.append(p)
                excluded = False
                for rect in config.EXCLUDE_RECTS:
                    if any(point_in_rect(p, rect) for p in pts):
                        excluded = True
                        break
                    corners = [
                        (rect['lat_min'], rect['lon_min']),
                        (rect['lat_min'], rect['lon_max']),
                        (rect['lat_max'], rect['lon_min']),
                        (rect['lat_max'], rect['lon_max']),
                    ]
                    if pts and any(point_in_poly(c[0], c[1], pts) for c in corners):
                        excluded = True
                        break
                    rect_edges = [
                        ((rect['lat_min'], rect['lon_min']), (rect['lat_min'], rect['lon_max'])),
                        ((rect['lat_min'], rect['lon_max']), (rect['lat_max'], rect['lon_max'])),
                        ((rect['lat_max'], rect['lon_max']), (rect['lat_max'], rect['lon_min'])),
                        ((rect['lat_max'], rect['lon_min']), (rect['lat_min'], rect['lon_min'])),
                    ]
                    found_intersect = False
                    for i in range(len(pts)):
                        a = pts[i]
                        b = pts[(i + 1) % len(pts)]
                        for edge in rect_edges:
                            if seg_intersect(a, b, edge[0], edge[1]):
                                excluded = False
                                found_intersect = True
                                break
                        if found_intersect:
                            break
                    if excluded:
                        break

                if not excluded:
                    fns_code.append(code)
                    fns_geometry.append(avn_geoms[idx] if idx < len(avn_geoms) else None)
                    fns_coord.append(coords_str)
                    fns_time.append(t)
                    fns_id.append(tid)
                    fns_raw.append(raw)
                    src = avn_data.get("SOURCE", [provider] * len(avn_data["CODE"]))[idx] if "SOURCE" in avn_data else provider
                    fns_source.append(src)

            for i, code in enumerate(fns_code):
                coords = fns_coord[i]
                time_str = fns_time[i]
                source = fns_source[i]
                new_entry = (coords, time_str, source, code)

                is_duplicate = False
                for existing in added_entries:
                    if should_deduplicate(existing, new_entry):
                        is_duplicate = True
                        print(f"[去重] {code} 被 {existing[3]} 覆盖")
                        break

                if not is_duplicate:
                    data_dict["CODE"].append(code)
                    data_dict["COORDINATES"].append(coords)
                    data_dict["GEOMETRY"].append(fns_geometry[i])
                    data_dict["TIME"].append(time_str)
                    data_dict["PLATID"].append(fns_id[i])
                    data_dict["RAWMESSAGE"].append(fns_raw[i])
                    data_dict["SOURCE"].append(source)
                    added_entries.append(new_entry)
            print(f"[进度] 来源 {source_num}: {provider}, 有效落区 {len(fns_code)} 条")

    # 中国海事局海警
    if config.FETCH_MSA:
        try:
            msa_data, msa_cached = _get_msa_data_cached(force_refresh=force_refresh)
            if msa_data.get('ERRORS'):
                data_dict.setdefault('ERRORS', {}).update(msa_data['ERRORS'])
            cache_flags.append(msa_cached)
            if msa_data.get("CODE"):
                source_num += 1
                msa_geoms = msa_data.get("GEOMETRY") or [None] * len(msa_data["CODE"])
                for i, code in enumerate(msa_data["CODE"]):
                    coords = msa_data["COORDINATES"][i]
                    time_str = msa_data["TIME"][i]
                    source = msa_data.get("SOURCE", ["MSA_NAV"] * len(msa_data["CODE"]))[i] if "SOURCE" in msa_data else "MSA_NAV"
                    new_entry = (coords, time_str, source, code)

                    is_duplicate = False
                    for existing in added_entries:
                        if should_deduplicate(existing, new_entry):
                            is_duplicate = True
                            print(f"[去重] {code} 被 {existing[3]} 覆盖")
                            break

                    if not is_duplicate:
                        data_dict["CODE"].append(code)
                        data_dict["COORDINATES"].append(coords)
                        data_dict["GEOMETRY"].append(msa_geoms[i] if i < len(msa_geoms) else None)
                        data_dict["TIME"].append(time_str)
                        data_dict["PLATID"].append(msa_data["TRANSID"][i])
                        data_dict["RAWMESSAGE"].append(msa_data["RAWMESSAGE"][i])
                        data_dict["SOURCE"].append(source)
                        added_entries.append(new_entry)
                print(f"[进度] 来源 {source_num}: MSA_NAV_SEARCH, 获取 {len(msa_data['CODE'])} 条海警")
        except Exception as e:
            print(f"[错误] MSA海警爬取失败: {e}")
            data_dict.setdefault('ERRORS', {})['MSA'] = str(e)
            traceback.print_exc()

    # U.S. Maritime Administration海警
    if config.FETCH_MSI:
        try:
            msi_data = MSI_NAV_SEARCH()
            if msi_data.get("CODE"):
                source_num += 1
                for i, code in enumerate(msi_data["CODE"]):
                    coords = msi_data["COORDINATES"][i]
                    time_str = msi_data["TIME"][i]
                    source = msi_data.get("SOURCE", ["MSI_NAV"] * len(msi_data["CODE"]))[i] if "SOURCE" in msi_data else "MSI_NAV"
                    new_entry = (coords, time_str, source, code)

                    is_duplicate = False
                    for existing in added_entries:
                        if should_deduplicate(existing, new_entry):
                            is_duplicate = True
                            print(f"[去重] {code} 被 {existing[3]} 覆盖")
                            break

                    if not is_duplicate:
                        data_dict["CODE"].append(code)
                        data_dict["COORDINATES"].append(coords)
                        data_dict["GEOMETRY"].append(None)
                        data_dict["TIME"].append(time_str)
                        data_dict["PLATID"].append(msi_data["TRANSID"][i])
                        data_dict["RAWMESSAGE"].append(msi_data["RAWMESSAGE"][i])
                        data_dict["SOURCE"].append(source)
                        added_entries.append(new_entry)
                print(f"[进度] 来源 {source_num}: MSI_NAV_SEARCH, 获取 {len(msi_data['CODE'])} 条海警")
        except Exception as e:
            print(f"[错误] MSI海警爬取失败: {e}")
            traceback.print_exc()

    data_dict["FROM_CACHE"] = bool(cache_flags and all(cache_flags))
    data_dict["NUM"] = len(data_dict["CODE"])
    data_dict["CLASSIFY"] = classify_data(data_dict)
    data_dict["ALTITUDE"] = extract_altitude(data_dict["RAWMESSAGE"])
    print(f"[进度] 航警加载完成：共 {len(data_dict['CLASSIFY'])} 个航警组，{data_dict['NUM']} 条航警")
    return jsonify(data_dict)


@app.route('/save_image', methods=['POST'])
def save_image():
    try:
        data = request.get_json(silent=True) or {}
        default_name = data.get('default_name', 'notam_export.png')
        data_url = data.get('data_url')

        if not data_url:
            return jsonify({"error": "缺少 data_url 参数"}), 400

        print("正在保存导出的图片...")
        _header, encoded = data_url.split(",", 1)
        raw_bytes = base64.b64decode(encoded)

        if filedialog is None:
            return jsonify({
                "success": False,
                "fallback_download": True,
                "message": "当前平台不支持原生保存对话框，已自动切换为浏览器下载"
            }), 200

        file_path = filedialog.asksaveasfilename(
            title="保存导出的图片",
            initialfile=default_name,
            defaultextension=f".{default_name.split('.')[-1]}",
            filetypes=[
                ("PNG 图片", "*.png"),
                ("JPEG 图片", "*.jpg;*.jpeg"),
                ("所有文件", "*.*")
            ]
        )
        if file_path:
            with open(file_path, 'wb') as f:
                f.write(raw_bytes)
            try:
                img = Image.open(BytesIO(raw_bytes))
                if win32clipboard is not None:
                    output = BytesIO()
                    img.convert('RGB').save(output, 'BMP')
                    bmp_data = output.getvalue()[14:]

                    win32clipboard.OpenClipboard()
                    win32clipboard.EmptyClipboard()
                    win32clipboard.SetClipboardData(win32clipboard.CF_DIB, bmp_data)
                    win32clipboard.CloseClipboard()
                    print("图片已复制到剪贴板")
            except Exception as e:
                print(f"复制到剪贴板失败: {e}")
            return jsonify({"success": True, "filePath": os.path.abspath(file_path)})

        return jsonify({"success": False, "message": "用户取消保存"})
    except Exception as e:
        print(f"保存图片错误: {e}")
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500


def start_flask():
    flask_handler = FlaskLogHandler()
    flask_handler.setFormatter(logging.Formatter('%(message)s'))
    log.addHandler(flask_handler)

    app.run(host=config.HOST, port=config.PORT, debug=False, use_reloader=False, threaded=True)
