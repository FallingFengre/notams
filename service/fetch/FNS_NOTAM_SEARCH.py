import json
import os
import re
import time
from typing import Any, Dict, Iterable, List, Sequence, Tuple

import config
from service.fetch.aviation_parser import parse_aviation_records, records_to_columns
from service.fetch.faa_browser import CamoufoxKernelMissingError, get_session
from service.paths import get_cache_path

ICAO_CODES = [
    "ZBPE", "ZGZU", "ZHWH", "ZJSA", "ZLHW", "ZPKM", "ZSHA", "ZWUQ", "ZYSH",
    "VHHK", "FUCK", "双曲线你为什么要特立独行", "FUCK2", "FUCKFAA"
]


def _build_payload(icao: str) -> Dict[str, str]:
    if icao == "FUCK":
        return {"searchType": "4", "freeFormText": "AEROSPACE", "notamsOnly": "false"}
    if icao == "双曲线你为什么要特立独行":
        return {"searchType": "4", "freeFormText": "DNG ZONE", "notamsOnly": "false"}
    if icao == "FUCK2":
        return {"searchType": "4", "freeFormText": "ROCKET LAUNCH", "notamsOnly": "false"}
    if icao == "FUCKFAA":
        return {"searchType": "4", "freeFormText": "AER0SPACE", "notamsOnly": "false"}
    return {"searchType": "0", "designatorsForLocation": icao, "notamsOnly": "false"}


def _transid_sort_key(trans_id: Any) -> Tuple[int, int, str]:
    """Sort numeric transaction IDs in ascending numeric/string order; non-numeric last."""
    s = "" if trans_id is None else str(trans_id).strip()
    if s.lstrip("-").isdigit():
        return (0, int(s), s)
    return (1, 0, s)


def finalize_notam_records(
    rows: Iterable[Sequence[Any]],
    source: str = "FNS_NOTAM",
    *,
    sort_by_transid: bool = True,
    dedup_by: str = "CODE",
) -> Dict[str, List[Any]]:
    """Pure-stdlib replacement for numpy/pandas vstack + sort_values(TRANSID) + drop_duplicates."""
    normalized: List[Tuple[str, str, str, str, str]] = []
    for row in rows:
        code = str(row[0]) if len(row) > 0 and row[0] is not None else "UNKNOWN"
        coords = str(row[1]) if len(row) > 1 and row[1] is not None else ""
        time_s = str(row[2]) if len(row) > 2 and row[2] is not None else ""
        trans_s = str(row[3]) if len(row) > 3 and row[3] is not None else "UNKNOWN"
        raw_s = str(row[4]) if len(row) > 4 and row[4] is not None else ""
        normalized.append((code, coords, time_s, trans_s, raw_s))

    if sort_by_transid:
        normalized.sort(key=lambda r: _transid_sort_key(r[3]))

    seen = set()
    unique_rows: List[Tuple[str, str, str, str, str]] = []
    for r in normalized:
        if dedup_by == "COORDINATES":
            key = r[1]
        elif dedup_by == "BOTH":
            key = (r[0], r[1])
        else:
            key = r[0]
        if key not in seen:
            seen.add(key)
            unique_rows.append(r)

    return {
        "CODE": [r[0] for r in unique_rows],
        "COORDINATES": [r[1] for r in unique_rows],
        "TIME": [r[2] for r in unique_rows],
        "TRANSID": [r[3] for r in unique_rows],
        "RAWMESSAGE": [r[4] for r in unique_rows],
        "SOURCE": [source] * len(unique_rows),
    }


def parse_current_notams(results: Dict[str, List[Dict[str, Any]]], source: str) -> Dict[str, List[Any]]:
    """Parse current aviation NOTAMs with full GEOMETRY support and deterministic TRANSID dedup."""
    seen_codes = set()
    records = []
    for record in sorted(parse_aviation_records(results), key=lambda item: _transid_sort_key(item['TRANSID'])):
        if record['CODE'] not in seen_codes:
            records.append(record)
            seen_codes.add(record['CODE'])
    return records_to_columns(records, source)


def process_notam_data(data: Any) -> List[Dict[str, Any]]:
    results = []
    if isinstance(data, dict) and 'notamList' in data:
        for notam in data['notamList']:
            results.append({
                'Number': notam.get('notamNumber'),
                'Message': notam.get('icaoMessage'),
                'startDate': notam.get('startDate'),
                'endDate': notam.get('endDate'),
                'transactionID': notam.get('transactionID')
            })
    results.sort(key=lambda r: (r.get('Number') is None, str(r.get('Number') or '').upper()))
    return results


def fetch() -> Dict[str, List[Dict[str, Any]]]:
    """批量并行获取所有 ICAO NOTAM，在浏览器 JS 层 Promise.all() 并行。"""
    start = time.time()
    results: Dict[str, List[Dict[str, Any]]] = {}
    success_cnt = 0
    fail_cnt = 0

    session = get_session()

    queries = {icao: _build_payload(icao) for icao in ICAO_CODES}
    print(f"[进度] [FAA] 正在并行检索 {len(ICAO_CODES)} 个情报区与航天关键词...")
    page_results = session.batch_search(queries)

    for icao, data in page_results.items():
        if data is None:
            fail_cnt += 1
            results[icao] = []
            print(f"[{icao}] 最终失败。")
            continue
        notams = process_notam_data(data)
        results[icao] = notams
        num = len(data.get('notamList', []))
        if num == 30:
            page = 1
            while num == 30 and page < 100:
                try:
                    payload = dict(queries[icao])
                    payload['offset'] = str(page * 30)
                    data_page = session.search(payload)
                    num = len(data_page.get('notamList', []))
                    results[icao].extend(process_notam_data(data_page))
                    page += 1
                except Exception as e:
                    print(f"[{icao}]-{page} 分页错误: {e}")
                    break
        success_cnt += 1
        print(f"[进度] [{icao}] 完成，获取 {len(results[icao])} 条 NOTAM")

    output_data = {
        "timestamp": start,
        "results": dict(sorted(results.items())),
        "stats": {"total": len(ICAO_CODES), "success": success_cnt, "fail": fail_cnt}
    }
    json_path = get_cache_path("notam_results.json")
    try:
        json_path.parent.mkdir(parents=True, exist_ok=True)
        with open(json_path, "w", encoding="utf-8") as f:
            json.dump(output_data, f, indent=2, ensure_ascii=False)
    except OSError as exc:
        print(f"[警告] 保存缓存 {json_path} 失败: {exc}")

    print("全部 ICAO 和 自由文字检索完成")
    print(f"成功: {success_cnt} / 失败: {fail_cnt}")
    print(f"总耗时：{time.time() - start:.1f} 秒")
    return results


def _standardize_coordinate(coord: str) -> str | None:
    coord = coord.replace(' ', '')
    match1 = re.match(r'^([NS])(\d{4,6})([WE])(\d{5,7})$', coord)
    if match1:
        return coord
    match2 = re.match(r'^(\d{4,6})([NS])(\d{5,7})([WE])$', coord)
    if match2:
        return f"{match2.group(2)}{match2.group(1)}{match2.group(4)}{match2.group(3)}"
    match3 = re.match(r'^(\d{4})([NS])(\d{5})([WE])$', coord)
    if match3:
        return f"{match3.group(2)}{match3.group(1)}{match3.group(4)}{match3.group(3)}"
    return None


def _extract_coordinate_groups(text: str) -> List[List[str]]:
    patterns = [
        r'[NS]\d{6}[WE]\d{7}',
        r'[NS]\d{4}[WE]\d{5}',
        r'\d{6}[NS]\d{7}[WE]',
        r'\d{4}[NS]\d{5}[WE]',
    ]
    combined_pattern = '|'.join(f'({p})' for p in patterns)
    coordinates_with_positions = []

    for match in re.finditer(combined_pattern, text):
        coord = re.sub(r'\s+', '', match.group())
        std_coord = _standardize_coordinate(coord)
        if std_coord:
            coordinates_with_positions.append({
                'coord': std_coord,
                'start': match.start(),
                'end': match.end()
            })

    groups: List[List[str]] = []
    current_group: List[str] = []
    max_gap = 20

    for i, coord_info in enumerate(coordinates_with_positions):
        if not current_group:
            current_group.append(coord_info['coord'])
        else:
            prev_end = coordinates_with_positions[i - 1]['end']
            curr_start = coord_info['start']
            if curr_start - prev_end <= max_gap:
                current_group.append(coord_info['coord'])
            else:
                if len(current_group) >= 3:
                    groups.append(current_group)
                current_group = [coord_info['coord']]

    if len(current_group) >= 3:
        groups.append(current_group)

    return groups


def _parse_faa_time(start_date: str | None, end_date: str | None) -> str:
    if not start_date or not end_date:
        return "00 JAN 00:00 0000 UNTIL 00 JAN 00:00 0000"

    if end_date == "PERM":
        end_date = "12/31/2099 2359"

    months = {
        "01": "JAN", "02": "FEB", "03": "MAR", "04": "APR",
        "05": "MAY", "06": "JUN", "07": "JUL", "08": "AUG",
        "09": "SEP", "10": "OCT", "11": "NOV", "12": "DEC"
    }

    def convert_date(date_str: str) -> str:
        if not date_str or len(date_str) < 14:
            return "00 JAN 00:00 0000"
        month, day, year_time = date_str.split("/")
        year, hhmm = year_time.split(" ")
        hour, minute = hhmm[:2], hhmm[2:]
        return f"{day} {months[month]} {hour}:{minute} {year}"

    return f"{convert_date(start_date)} UNTIL {convert_date(end_date)}"


def extract_rows_from_results(results: Dict[str, List[Dict[str, Any]]]) -> List[Tuple[str, str, str, Any, str]]:
    """Extract candidate rocket/aerospace NOTAM polygon rows from raw FAA FIR results."""
    rows: List[Tuple[str, str, str, Any, str]] = []
    for _icao, notams in results.items():
        for notam in notams:
            message = notam.get('Message', '') or ''
            if (
                ("A TEMPORARY" in message and "-" in message)
                or ("AEROSPACE" in message)
                or ("AER0SPACE" in message)
                or ("CHINA" in message and "AERIAL" in message and "DNG ZONE" in message)
                or ("CHINA" in message and "ROCKET" in message and "LAUNCH" in message)
            ):
                raw_message = message
                compact = message.replace(" ", "").replace("\n", "")
                coordinate_groups = _extract_coordinate_groups(compact)
                time_result = _parse_faa_time(notam.get('startDate'), notam.get('endDate'))
                code = notam.get('Number', 'UNKNOWN')
                trans_id = notam.get('transactionID', 'UNKNOWN')
                for i, group in enumerate(coordinate_groups):
                    coordinates_result = '-'.join(group)
                    area_code = f"{code}_AREA{i + 1}" if len(coordinate_groups) > 1 else code
                    rows.append((area_code, coordinates_result, time_result, trans_id, raw_message))
    return rows


def FNS_NOTAM_SEARCH(force_refresh: bool = False) -> Dict[str, Any]:
    json_path = get_cache_path("notam_results.json")
    now = time.time()
    results: Dict[str, List[Dict[str, Any]]] = {}
    from_cache = False
    kernel_missing = False
    stale_cache_data: Dict[str, List[Dict[str, Any]]] | None = None

    if os.path.exists(json_path):
        try:
            with open(json_path, "r", encoding="utf-8") as f:
                cached = json.load(f)
            if isinstance(cached, dict) and isinstance(cached.get("results"), dict):
                stale_cache_data = cached["results"]
                ts = cached.get("timestamp", 0)
                failed_cnt = cached.get("stats", {}).get("fail", 0)
                if not force_refresh and (now - ts < config.FETCH_EXPIRE_TIME) and failed_cnt == 0:
                    results = cached["results"]
                    from_cache = True
                    print(f"[进度] {config.FETCH_EXPIRE_TIME / 60:.0f} 分钟内已有新鲜航警缓存，直接加载。")
                else:
                    print("[进度] 本地航警缓存已过期或请求强制刷新，准备拉取在线航警...")
        except Exception as exc:
            print(f"[警告] 读取缓存失败，准备重新拉取: {exc}")

    if not from_cache:
        try:
            results = fetch()
        except CamoufoxKernelMissingError as exc:
            kernel_missing = True
            print(str(exc))
            if stale_cache_data is not None:
                print("[进度] 未安装浏览器内核，已回退使用本地历史缓存数据。")
                results = stale_cache_data
                from_cache = True
            else:
                results = {}

    out: Dict[str, Any] = parse_current_notams(results, "FNS_NOTAM")
    out["FROM_CACHE"] = from_cache
    out["KERNEL_MISSING"] = kernel_missing
    return out
