import time
from typing import Any, Dict, List, Tuple

from service.fetch.FNS_NOTAM_SEARCH import (
    extract_rows_from_results,
    finalize_notam_records,
    process_notam_data,
)
from service.fetch.faa_browser import get_session

ICAO_CODES = [
    "ZBPE", "ZGZU", "ZHWH", "ZJSA", "ZLHW", "ZPKM", "ZSHA", "ZWUQ", "ZYSH",
    "VHHK",
]


def fetch_one(icao: str, date: str) -> Tuple[str, List[Dict[str, Any]]]:
    payload = {
        "searchType": "5",
        "archiveDate": date,
        "archiveDesignator": icao,
        "offset": "0",
        "notamsOnly": "false"
    }
    session = get_session()
    num = 30
    page = 0
    rslt: List[Dict[str, Any]] = []
    print(f"[进度] 开始检索 {icao} 区域的历史航警...")

    while num == 30 and page < 100:
        page_attempts = 0
        max_page_retries = 2
        page_success = False

        while page_attempts <= max_page_retries and not page_success:
            try:
                payload["offset"] = str(page * 30)
                data = session.search(payload)
                num = len(data.get('notamList', []))
                rslt.extend(process_notam_data(data))
                print(f"[进度] {icao} - 第{page + 1}页: 获取 {num} 条 NOTAM")
                page_success = True
            except Exception as e:
                page_attempts += 1
                if page_attempts <= max_page_retries:
                    print(f"[进度] {icao} - 第{page + 1}页: 第{page_attempts}次尝试失败 ({e})，等待2秒后重试...")
                    time.sleep(2)
                else:
                    print(f"[进度] {icao} - 第{page + 1}页: 请求错误，已重试{max_page_retries}次 - {e}")
                    raise

        page += 1

    print(f"[进度] {icao} 检索完成，共获取 {len(rslt)} 条 NOTAM")
    return icao, rslt


def fetch_one_with_retry(icao: str, date: str, max_retries: int = 2):
    """带有重试机制的 fetch_one 函数。"""
    for attempt in range(max_retries):
        try:
            icao_code, data = fetch_one(icao, date)
            return icao_code, data, True
        except Exception as e:
            print(f"[进度] {icao} 第 {attempt + 1} 次尝试失败: {e}")
            if "CAMOUFOX_KERNEL_MISSING" in str(e):
                raise
            time.sleep(2)
            if attempt == max_retries - 1:
                print(f"[进度] {icao} 在 {max_retries} 次尝试后最终失败")
                return icao, [], False
    return icao, [], False


def fetch(icao: str | None, date: str, mode: int = 0) -> Dict[str, List[Dict[str, Any]]]:
    start = time.time()
    results: Dict[str, List[Dict[str, Any]]] = {}
    if mode == 0:
        print(f"[进度] 开始批量检索 {len(ICAO_CODES)} 个区域的历史航警...")
        queries = {
            code: {
                "searchType": "5",
                "archiveDate": date,
                "archiveDesignator": code,
                "offset": "0",
                "notamsOnly": "false"
            }
            for code in ICAO_CODES
        }
        session = get_session()
        first_page = session.batch_search(queries)
        s_num = 0
        f_num = 0
        completed = 0
        total = len(ICAO_CODES)
        for code in ICAO_CODES:
            completed += 1
            data = first_page.get(code)
            if data is None:
                f_num += 1
                results[code] = []
                print(f"[进度] ({completed}/{total}) {code} 检索失败")
                continue
            notams = process_notam_data(data)
            results[code] = notams
            num = len(data.get('notamList', []))
            if num == 30:
                page = 1
                while num == 30 and page < 100:
                    try:
                        payload = dict(queries[code])
                        payload['offset'] = str(page * 30)
                        data_page = session.search(payload)
                        num = len(data_page.get('notamList', []))
                        results[code].extend(process_notam_data(data_page))
                        page += 1
                    except Exception as e:
                        print(f"[进度] {code} - 第{page + 1}页翻页错误: {e}")
                        break
            s_num += 1
            print(f"[进度] ({completed}/{total}) {code} 检索完成，获取 {len(results[code])} 条 NOTAM")
        print(f"[进度] 所有区域检索完成！成功: {s_num}, 失败: {f_num}")
    elif mode == 1 and icao:
        icao_code, data, was_successful = fetch_one_with_retry(icao, date)
        results[icao_code] = data
        if was_successful:
            print(f"[进度] {icao} 检索完成，获取 {len(data)} 条 NOTAM")
        else:
            print(f"[进度] {icao} 检索失败")
    print(f"[进度] 总耗时：{time.time() - start:.1f} 秒")
    return results


def FNS_NOTAM_ARCHIVE_SEARCH(icao: str | None, date: str, mode: int = 0) -> Dict[str, List[Any]]:
    print("[进度] ========== 开始历史航警检索 ==========")
    print(
        f"[进度] 日期: {date}, 区域: {icao if mode == 1 else '内陆及近海'}, 模式: {'single' if mode == 1 else 'multi'}"
    )
    results = fetch(icao, date, mode)
    print("[进度] 开始解析航警数据...")

    rows = extract_rows_from_results(results)
    # Sort by TRANSID ascending, deduplicate by CODE and COORDINATES while preserving order
    sorted_by_code = finalize_notam_records(
        rows,
        source="FNS_NOTAM",
        sort_by_transid=True,
        dedup_by="CODE",
    )
    dedup_rows = list(zip(
        sorted_by_code["CODE"],
        sorted_by_code["COORDINATES"],
        sorted_by_code["TIME"],
        sorted_by_code["TRANSID"],
        sorted_by_code["RAWMESSAGE"],
    ))
    result = finalize_notam_records(
        dedup_rows,
        source="FNS_NOTAM",
        sort_by_transid=False,
        dedup_by="COORDINATES",
    )

    print(f"[进度] 解析完成，共获取 {len(result['CODE'])} 条有效航警")
    print("[进度] ========== 检索完成 ==========\n")
    return result
