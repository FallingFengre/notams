"""中国海事局（MSA）航行警告抓取与解析（基于官方 .jhtml 栏目导航 + 增量缓存）。"""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import json
import math
import os
from pathlib import Path
import re
import time
import unicodedata
from urllib.parse import urljoin, urlparse

from bs4 import BeautifulSoup
import requests

from service.area_geometry import parse_areas
from service.paths import get_cache_path

# 调试模式：True 时不过滤已结束超过 24 小时的过期航警
DEBUG = False

INDEX_URL = "https://www.msa.gov.cn/94df14ce1110415da44e67593e76619f/index.jhtml"
DEFAULT_LOOKBACK_DAYS = 21
DEFAULT_MAX_PAGES = 30
DEFAULT_TIMEOUT = 15
DEFAULT_RETRIES = 2
DEFAULT_MAX_WORKERS = 3
DEFAULT_DELAY = 0.15

CODE_RE = re.compile(
    r"([京冀晋蒙辽吉黑沪苏浙皖闽赣鲁豫鄂湘粤桂琼川贵云藏陕甘青宁新港澳台深连舟甬温渤黄东南]{1,3}航警)\s*(\d{1,5})\s*/\s*(\d{2,4})"
)

AEROSPACE_RE = re.compile(
    r"火箭|运载火箭|航天器?|飞船|空间站|卫星发射|残骸|再入|返回舱|"
    r"(?:ROCKET|SPACE\s+DEBRIS|AEROSPACE|SPACECRAFT|LAUNCH\s+VEHICLE|FALLING\s+DEBRIS)",
    re.I,
)

CANCEL_RE = re.compile(r"取消|撤销|解除|CANCEL(?:LED)?", re.I)

_MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]


def make_headers():
    return {
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        "Referer": "https://www.msa.gov.cn/",
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
        ),
    }


def normalize_text(text):
    return unicodedata.normalize("NFKC", str(text or "")).replace("\xa0", " ")


def preprocess_text(text):
    """预处理文本，去除多余空格、换行等"""
    text = normalize_text(text)
    text = re.sub(r"\{[^}]+\}", "", text)
    text = re.sub(r"%[^%]+%", "", text)
    text = re.sub(r"[\r\n]+", " ", text)
    text = re.sub(r"\s+", " ", text)
    return text.strip()


def official_url(value, base=INDEX_URL):
    url = urljoin(base, value)
    parsed = urlparse(url)
    if parsed.hostname != "www.msa.gov.cn" or parsed.scheme not in {"http", "https"}:
        raise ValueError(f"非中国海事局官方地址: {url}")
    return url


def warning_code(text):
    match = CODE_RE.search(normalize_text(text))
    if not match:
        return ""
    prefix, number, year = match.groups()
    return f"{prefix}{int(number)}/{year}"


def is_aerospace_relevant(text):
    return bool(AEROSPACE_RE.search(normalize_text(text)))


def candidate_title(title):
    """明确航天活动、撤销公告和无活动描述的纯编号标题需读取正文。"""
    text = normalize_text(title)
    if is_aerospace_relevant(text) or CANCEL_RE.search(text):
        return True
    description = re.sub(r"[\u4e00-\u9fff]{1,8}航警\s*\d+/\d+|\b[A-Z]{1,8}\s*\d+/\d+", "", text, flags=re.I)
    return not re.sub(r"[\s—\-:：()（）]|航行警告|航警|NAVIGATIONAL WARNING", "", description, flags=re.I)


def infer_year(month, pub_date):
    if pub_date.month <= month:
        return pub_date.year
    # 允许发布日期在次年 1 月回看前一年 12 月
    if pub_date.month == 1 and month == 12:
        return pub_date.year - 1
    return pub_date.year + 1


def _resolve_code_year(year_token, pub_date):
    if len(year_token) == 4:
        return int(year_token)
    ref = pub_date.year
    candidates = [ref // 100 * 100 + int(year_token) + off for off in (-100, 0, 100)]
    return min(candidates, key=lambda y: abs(y - ref))


def _parse_clock(value):
    cleaned = value.replace(":", "").zfill(4)
    hour, minute = int(cleaned[:-2]), int(cleaned[-2:])
    if minute >= 60 or hour > 24 or (hour == 24 and minute > 0):
        raise ValueError(f"无效时刻: {value}")
    return timedelta(hours=hour, minutes=minute)


def format_time_utc(start_dt, end_dt, *, already_utc=False):
    if already_utc:
        start_utc, end_utc = start_dt, end_dt
    else:
        start_utc = start_dt - timedelta(hours=8)
        end_utc = end_dt - timedelta(hours=8)
    start_str = f"{start_utc.day:02d} {_MONTHS[start_utc.month - 1]} {start_utc.hour:02d}:{start_utc.minute:02d} {start_utc.year}"
    end_str = f"{end_utc.day:02d} {_MONTHS[end_utc.month - 1]} {end_utc.hour:02d}:{end_utc.minute:02d} {end_utc.year}"
    return f"{start_str} UNTIL {end_str}"


def parse_msa_windows(time_str, publish_date=None, default_year=None):
    """解析中国海事局中文时间描述，返回 [(start_utc, end_utc), ...] 列表。"""
    text = preprocess_text(time_str)
    pub_date = None
    if publish_date:
        m_pub = re.match(r"(\d{4}-\d{2}-\d{2})", str(publish_date).strip())
        if m_pub:
            try:
                pub_date = datetime.strptime(m_pub.group(1), "%Y-%m-%d")
            except ValueError:
                pub_date = None
    if pub_date is None:
        pub_date = datetime.now()
    base_year = default_year or pub_date.year

    windows = []

    # 1. 每日分时段窗口: (自/从)?(YYYY年)?M月D日至(YYYY年)?(M月)?D日，每日/每天 HHMM时至HHMM时
    daily_re = re.compile(
        r"(?:自|从)?(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日\s*(?:至|到|[-—~])\s*"
        r"(?:(\d{4})年)?(?:(\d{1,2})月)?(\d{1,2})日[，,\s]*(?:每日|每天)\s*"
        r"(\d{3,4}|\d{1,2}:\d{2})\s*时?\s*(?:至|到|[-—~])\s*(\d{3,4}|\d{1,2}:\d{2})\s*时"
    )
    for m in daily_re.finditer(text):
        sy, sm, sd, ey, em, ed, t_start, t_end = m.groups()
        sm_i = int(sm)
        em_i = int(em or sm)
        sy_i = int(sy) if sy else (default_year or infer_year(sm_i, pub_date))
        ey_i = int(ey) if ey else (sy_i + (1 if em_i < sm_i else 0))
        day = datetime(sy_i, sm_i, int(sd))
        last = datetime(ey_i, em_i, int(ed))
        if last < day or (last - day).days > 366:
            continue
        start_td, end_td = _parse_clock(t_start), _parse_clock(t_end)
        while day <= last:
            begin, finish = day + start_td, day + end_td
            if finish <= begin:
                finish += timedelta(days=1)
            windows.append((begin - timedelta(hours=8), finish - timedelta(hours=8)))
            day += timedelta(days=1)
    if windows:
        return windows

    # 2. 连续跨天/跨月/跨年窗口: (自/从)?(YYYY年)?M月D日HHMM时至(YYYY年)?(M月)?D日HHMM时
    continuous_re = re.compile(
        r"(?:自|从)?(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日\s*"
        r"(\d{3,4}|\d{1,2}:\d{2})\s*时\s*(?:至|到|[-—~])\s*"
        r"(?:(\d{4})年)?(?:(\d{1,2})月)?(\d{1,2})日\s*(\d{3,4}|\d{1,2}:\d{2})\s*时"
    )
    for m in continuous_re.finditer(text):
        sy, sm, sd, t_start, ey, em, ed, t_end = m.groups()
        sm_i, sd_i = int(sm), int(sd)
        ed_i = int(ed)
        sy_i = int(sy) if sy else (default_year or infer_year(sm_i, pub_date))
        if em:
            em_i = int(em)
        else:
            em_i = sm_i if ed_i >= sd_i else (sm_i % 12) + 1
        ey_i = int(ey) if ey else (sy_i + (1 if (em_i < sm_i or (not em and ed_i < sd_i and sm_i == 12)) else 0))
        begin = datetime(sy_i, sm_i, sd_i) + _parse_clock(t_start)
        finish = datetime(ey_i, em_i, ed_i) + _parse_clock(t_end)
        if finish > begin:
            windows.append((begin - timedelta(hours=8), finish - timedelta(hours=8)))
    if windows:
        return windows

    # 3. 同一天窗口: (自/从)?(YYYY年)?M月D日HHMM时至HHMM时
    single_re = re.compile(
        r"(?:自|从)?(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日[，,\s]*"
        r"(\d{3,4}|\d{1,2}:\d{2})\s*时\s*(?:至|到|[-—~])\s*(\d{3,4}|\d{1,2}:\d{2})\s*时"
    )
    for m in single_re.finditer(text):
        y, mon, d, t_start, t_end = m.groups()
        mon_i = int(mon)
        y_i = int(y) if y else (default_year or infer_year(mon_i, pub_date))
        day = datetime(y_i, mon_i, int(d))
        begin = day + _parse_clock(t_start)
        finish = day + _parse_clock(t_end)
        if finish <= begin:
            finish += timedelta(days=1)
        windows.append((begin - timedelta(hours=8), finish - timedelta(hours=8)))
    if windows:
        return windows

    # 4. 仅日期范围: (YYYY年)?M月D日至(YYYY年)?(M月)?D日
    date_range_re = re.compile(
        r"(?:自|从)?(\d{4})年(\d{1,2})月(\d{1,2})日\s*(?:至|到|[-—~])\s*(?:(\d{4})年)?(?:(\d{1,2})月)?(\d{1,2})日"
    )
    m_dr = date_range_re.search(text)
    if m_dr:
        y1, m1, d1, y2, m2, d2 = m_dr.groups()
        y1_i, m1_i, d1_i = int(y1), int(m1), int(d1)
        m2_i = int(m2 or m1)
        y2_i = int(y2) if y2 else (y1_i + (1 if m2_i < m1_i else 0))
        start_dt = datetime(y1_i, m1_i, d1_i, 0, 0)
        end_dt = datetime(y2_i, m2_i, int(d2), 23, 59)
        if end_dt >= start_dt:
            windows.append((start_dt - timedelta(hours=8), end_dt - timedelta(hours=8)))

    return windows


def parse_msa_time(time_str, publish_date=None):
    """兼容旧接口：解析海警中文时间为 'DD MMM HH:MM YYYY UNTIL ...'（多段以分号拼接）。"""
    try:
        windows = parse_msa_windows(time_str, publish_date=publish_date)
    except ValueError:
        return None
    if not windows:
        return None
    return ";".join(format_time_utc(s, e, already_utc=True) for s, e in windows)


def cancelled_codes(text):
    """提取撤销/取消公告的明确目标编号，不误伤替代公告自身编号。"""
    text = normalize_text(text)
    result = set()
    for action in CANCEL_RE.finditer(text):
        before = text[: action.start()]
        if re.search(r"(?:不|未|无需|不予|不得|尚未)\s*$", before):
            continue
        tail = re.sub(
            r"^(?:(?:原|此前|已发布的|航行警告|航警|编号为|编号|第|的|通知|通告)|[：:\s—-])+",
            "",
            text[action.end() :],
        )
        found = False
        while True:
            match = CODE_RE.match(tail)
            if not match:
                break
            result.add(warning_code(match.group()))
            found = True
            tail = re.sub(r"^[号\s,，、及和与/&]+", "", tail[match.end() :])
        if not found:
            match = re.search(CODE_RE.pattern + r"(?:号|航行警告|航警|现予|予以|现|已|\s)*$", before)
            if match:
                result.add(warning_code(match.group()))
    return result


def discover_columns(html_text, base=INDEX_URL):
    soup = BeautifulSoup(html_text, "html.parser")
    for group in soup.select("li.left_nav_list"):
        title = group.select_one(".nav_lv1_text")
        if title and "航行警告" in title.get_text():
            columns = []
            for link in group.select(".nav_lv2_list a[href]"):
                label = link.get_text(" ", strip=True)
                if "海事局" in label and re.search(r"/index\.(?:jhtml|html)$", link["href"]):
                    columns.append({"bureau": label, "url": official_url(link["href"], base)})
            if columns:
                return columns
    raise ValueError("中国海事局航行警告栏目导航未识别")


def parse_list(html_text, column):
    soup = BeautifulSoup(html_text, "html.parser")
    items = []
    for link in soup.select("a[href]"):
        name, date = link.select_one("span.name"), link.select_one("span.time")
        if name and date:
            published = date.get_text(strip=True)
            if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", published):
                raise ValueError("中国航警列表发布日期格式变化")
            items.append(
                dict(
                    column,
                    url=official_url(link["href"], column["url"]),
                    title=name.get_text(" ", strip=True),
                    published=published,
                )
            )
    count = re.search(r"pageParam\.count\s*=\s*(\d+)", html_text)
    limit = re.search(r"pageParam\.limit\s*=\s*(\d+)", html_text)
    if count and limit and int(limit[1]) > 0:
        pages = max(1, math.ceil(int(count[1]) / int(limit[1])))
    elif column["url"].endswith(".html") and items:
        pages = 1
    else:
        raise ValueError(f"中国航警分页结构变化: {column['url']}")
    if not items and (not count or int(count[1]) > 0):
        raise ValueError(f"中国航警列表为空或模板变化: {column['url']}")
    return items, pages


def parse_detail(html_text, item):
    soup = BeautifulSoup(html_text, "html.parser")

    def meta(name, fallback=""):
        tag = soup.find("meta", attrs={"name": name})
        return normalize_text(tag.get("content", fallback)).strip() if tag else fallback

    body = soup.select_one("#ch_p")
    if body is None:
        raise ValueError(f"中国航警正文结构变化: {item['url']}")
    for tag in body.select(".foot_but, script, style"):
        tag.decompose()
    raw = "\n".join(p.get_text(" ", strip=True) for p in body.select("p") if p.get_text(strip=True))
    if not raw:
        raw = body.get_text("\n", strip=True)
    raw = re.sub(r"收藏.*?关闭窗口", "", raw, flags=re.S).strip()
    if not raw or (body.select("img") and not CODE_RE.search(normalize_text(raw))):
        raise ValueError(f"中国航警正文为空或仅含图片: {item['url']}")
    return dict(
        item,
        title=meta("ArticleTitle", item.get("title", "")),
        published=meta("PubDate", item.get("published", "")),
        modified=meta("ModifyDate"),
        authority=meta("ContentSource", item.get("bureau", "")),
        raw=raw,
    )


def _load_msa_cache():
    try:
        path = Path(get_cache_path("msa_cache.json"))
        if not path.exists():
            return {"version": 1, "latest": {}, "details": []}
        data = json.loads(path.read_text(encoding="utf-8"))
        if data.get("version") == 1 and isinstance(data.get("latest"), dict) and isinstance(data.get("details"), list):
            return data
    except Exception as exc:
        print(f"[警告] 读取 MSA 增量缓存失败，将重新抓取: {exc}")
    return {"version": 1, "latest": {}, "details": []}


def _save_msa_cache(latest, details):
    try:
        path = Path(get_cache_path("msa_cache.json"))
        path.parent.mkdir(parents=True, exist_ok=True)
        # 仅保留近 45 天内发布的正文，避免缓存无限膨胀
        cutoff_str = (datetime.now() - timedelta(days=45)).strftime("%Y-%m-%d")
        pruned = [d for d in details if str(d.get("published", ""))[:10] >= cutoff_str or not d.get("published")]
        tmp = path.with_name(path.name + ".tmp")
        tmp.write_text(
            json.dumps({"version": 1, "latest": latest, "details": pruned}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        os.replace(tmp, path)
    except Exception as exc:
        print(f"[警告] 写入 MSA 增量缓存失败: {exc}")


class MSAClient:
    def __init__(
        self,
        *,
        timeout=None,
        retries=None,
        max_workers=None,
        delay=None,
        lookback_days=None,
        max_pages=None,
        index_url=INDEX_URL,
    ):
        self.timeout = DEFAULT_TIMEOUT if timeout is None else timeout
        self.retries = max(0, DEFAULT_RETRIES if retries is None else retries)
        self.max_workers = max(1, DEFAULT_MAX_WORKERS if max_workers is None else max_workers)
        self.delay = max(0.0, DEFAULT_DELAY if delay is None else delay)
        self.lookback_days = max(1, DEFAULT_LOOKBACK_DAYS if lookback_days is None else lookback_days)
        self.max_pages = max(1, DEFAULT_MAX_PAGES if max_pages is None else max_pages)
        self.index_url = official_url(index_url)

    def get_text(self, url):
        url = official_url(url)
        for attempt in range(self.retries + 1):
            try:
                if self.delay:
                    time.sleep(self.delay)
                response = requests.get(url, headers=make_headers(), timeout=self.timeout)
                if response.status_code != 200:
                    raise requests.HTTPError(
                        f"中国海事局请求失败 (HTTP {response.status_code}): {url}",
                        response=response,
                    )
                response.encoding = "utf-8"
                text = response.text
                if "<html" not in text.lower() and "left_nav_list" not in text and "ch_p" not in text:
                    raise ValueError(f"中国航警返回非 HTML: {url}")
                return text
            except requests.RequestException as exc:
                status = getattr(getattr(exc, "response", None), "status_code", None)
                if attempt >= self.retries or status in {400, 401, 403, 404}:
                    raise
                time.sleep(min(2, attempt + 1))

    def fetch_details(self, *, now=None, latest=None):
        latest = latest or {}
        newest = {}
        cutoff = (now or datetime.now(timezone.utc).replace(tzinfo=None)) - timedelta(days=self.lookback_days)
        cutoff_day = cutoff.replace(hour=0, minute=0, second=0, microsecond=0)

        index_html = self.get_text(self.index_url)
        columns = discover_columns(index_html, self.index_url)
        print(f"[进度] [MSA] 发现 {len(columns)} 个海事局栏目，回看 {self.lookback_days} 天")

        errors = []

        def scan(column):
            found = []
            page, pages = 1, 1
            while page <= pages:
                page_url = (
                    column["url"]
                    if page == 1
                    else column["url"].replace("/index.jhtml", f"/index_{page}.jhtml")
                )
                html_text = index_html if page_url == self.index_url else self.get_text(page_url)
                items, pages = parse_list(html_text, column)
                if page == 1 and items:
                    newest[column["url"]] = items[0]["url"]

                marker = latest.get(column["url"])
                reached_marker = False
                if marker:
                    for offset, item in enumerate(items):
                        if item["url"] == marker:
                            items = items[:offset]
                            reached_marker = True
                            break

                recent = [
                    item
                    for item in items
                    if datetime.strptime(item["published"], "%Y-%m-%d") >= cutoff_day
                ]
                found.extend(item for item in recent if candidate_title(item["title"]))

                if reached_marker or not items or not recent or page >= pages or page >= self.max_pages:
                    break
                page += 1
            return found

        candidate_map = {}
        with ThreadPoolExecutor(max_workers=self.max_workers) as executor:
            futures = [(col, executor.submit(scan, col)) for col in columns]
            for col, fut in futures:
                try:
                    for item in fut.result():
                        candidate_map[item["url"]] = item
                except Exception as exc:
                    print(f"[警告] [MSA] {col['bureau']} 抓取失败: {exc}")
                    errors.append(f"{col['bureau']}: {exc}")

        print(f"[进度] [MSA] 候选公告 {len(candidate_map)} 篇，开始获取详情...")
        details = []
        with ThreadPoolExecutor(max_workers=self.max_workers) as executor:
            futures = [(item, executor.submit(self.get_text, item["url"])) for item in candidate_map.values()]
            for item, fut in futures:
                try:
                    details.append(parse_detail(fut.result(), item))
                except Exception as exc:
                    print(f"[警告] [MSA] 详情获取失败 ({item['url']}): {exc}")
                    errors.append(f"{item['url']}: {exc}")

        return details, errors, newest


def parse_msa_details(details, *, now=None):
    """将详情列表解析为服务层统一的航警字典格式。"""
    result = {
        "CODE": [],
        "COORDINATES": [],
        "GEOMETRY": [],
        "TIME": [],
        "TRANSID": [],
        "RAWMESSAGE": [],
        "SOURCE": [],
    }
    now_utc = now or datetime.now(timezone.utc).replace(tzinfo=None)
    if now_utc.tzinfo:
        now_utc = now_utc.astimezone(timezone.utc).replace(tzinfo=None)

    cancelled = set()
    for item in details:
        cancelled.update(cancelled_codes(item.get("title", "")))
        cancelled.update(cancelled_codes(item.get("raw", "")))

    seen = set()
    for item in details:
        raw = str(item.get("raw", "")).strip()
        title = str(item.get("title", "")).strip()
        code = warning_code(title) or warning_code(raw)
        if not code or code in cancelled or code in seen:
            continue
        if not is_aerospace_relevant(title + " " + raw):
            continue
        seen.add(code)

        pub_date = datetime.now()
        m_pub = re.match(r"(\d{4}-\d{2}-\d{2})", str(item.get("published", "")).strip())
        if m_pub:
            try:
                pub_date = datetime.strptime(m_pub.group(1), "%Y-%m-%d")
            except ValueError:
                pass
        code_year = _resolve_code_year(code.rsplit("/", 1)[1], pub_date)

        try:
            windows = parse_msa_windows(raw, publish_date=item.get("published"), default_year=code_year)
        except ValueError as exc:
            print(f"[警告] [MSA] {code} 时间解析异常: {exc}")
            windows = []

        if not windows:
            print(f"[警告] [MSA] {code} 无法解析时间: {raw[:80]}")
            continue

        if not DEBUG and max(end for _, end in windows) < now_utc - timedelta(hours=24):
            continue

        time_str = ";".join(format_time_utc(s, e, already_utc=True) for s, e in windows)
        areas = parse_areas(raw)
        if not areas:
            print(f"[警告] [MSA] {code} 未识别明确区域边界: {raw[:80]}")
            continue

        metadata = "\n".join(
            line
            for line in (
                title,
                f"发布单位: {item.get('authority', '')}" if item.get("authority") else "",
                f"发布时间: {item.get('published', '')}" if item.get("published") else "",
                f"修改时间: {item.get('modified', '')}" if item.get("modified") else "",
                f"官方原文: {item.get('url', '')}" if item.get("url") else "",
            )
            if line
        )
        full_raw = f"{metadata}\n\n{raw}" if metadata else raw
        article_id = Path(urlparse(item.get("url", "")).path).stem if item.get("url") else ""

        for idx, geom in enumerate(areas, 1):
            area_code = f"{code}_AREA{idx}" if len(areas) > 1 else code
            result["CODE"].append(area_code)
            result["COORDINATES"].append(geom["coordinates"])
            result["GEOMETRY"].append(geom)
            result["TIME"].append(time_str)
            result["TRANSID"].append(article_id)
            result["RAWMESSAGE"].append(full_raw)
            result["SOURCE"].append("MSA_NAV")
        print(f"[进度] [MSA] {code} 解析出 {len(areas)} 片区域")

    return result


def MSA_NAV_SEARCH():
    print("[进度] 开始获取中国海事局海警...")
    cached = _load_msa_cache()
    client = MSAClient()
    try:
        fresh_details, errors, newest = client.fetch_details(latest=cached.get("latest"))
        merged = {item["url"]: item for item in fresh_details if item.get("url")}
        for item in cached.get("details", []):
            if item.get("url"):
                merged.setdefault(item["url"], item)
        all_details = list(merged.values())

        result = parse_msa_details(all_details)

        if errors:
            result["ERRORS"] = {"MSA": "; ".join(errors[:3])}
        else:
            updated_latest = dict(cached.get("latest", {}))
            updated_latest.update(newest)
            _save_msa_cache(updated_latest, all_details)

        print(f"[进度] 中国海事局海警爬取完成，获取 {len(result['CODE'])} 条有效海警区域")
        return result
    except Exception as exc:
        print(f"[错误] 爬取中国海事局海警失败: {exc}")
        return {
            "CODE": [],
            "COORDINATES": [],
            "GEOMETRY": [],
            "TIME": [],
            "TRANSID": [],
            "RAWMESSAGE": [],
            "SOURCE": [],
            "ERRORS": {"MSA": str(exc)},
        }


if __name__ == "__main__":
    data = MSA_NAV_SEARCH()
    print(f"Total areas: {len(data['CODE'])}, Codes: {data['CODE']}, Errors: {data.get('ERRORS')}")
