//! Exact port of `service/fetch/MSA_NAV_SEARCH.py` (China MSA public maritime warnings).

use crate::area_geometry::parse_areas;
use crate::aviation_parser::ColumnarResult;
use crate::logs::LogCapture;
use chrono::{Datelike, Duration, Local, NaiveDate, NaiveDateTime, Timelike};
use regex::Regex;
use scraper::{Html, Selector};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration as StdDuration, Instant};

const BASE_URL: &str = "https://www.msa.gov.cn";
const INDEX_URL: &str =
    "https://www.msa.gov.cn/page/channelArticles.do?channelids=9C219298-B27F-460E-995A-99401B3FF6AF";
const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MONTHS: [&str; 12] = [
    "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC",
];

struct MsaPatterns {
    braces: Regex,
    percents: Regex,
    newlines: Regex,
    spaces: Regex,
    p1: Regex,
    p2: Regex,
    p3: Regex,
    p4: Regex,
    p5: Regex,
    p6: Regex,
    pub_date: Regex,
    article_id: Regex,
    collect_close: Regex,
    msa_code: Regex,
}

fn patterns() -> &'static MsaPatterns {
    static P: OnceLock<MsaPatterns> = OnceLock::new();
    P.get_or_init(|| MsaPatterns {
        braces: Regex::new(r"\{[^}]+\}").unwrap(),
        percents: Regex::new(r"%[^%]+%").unwrap(),
        newlines: Regex::new(r"[\r\n]+").unwrap(),
        spaces: Regex::new(r"\s+").unwrap(),
        p1: Regex::new(r"(\d{4})年(\d{1,2})月(\d{1,2})日(\d{2})(\d{2})时至(\d{2})(\d{2})时").unwrap(),
        p2: Regex::new(r"(\d{4})年(\d{1,2})月(\d{1,2})日至(\d{4})年(\d{1,2})月(\d{1,2})日").unwrap(),
        p3: Regex::new(r"(\d{4})年(\d{1,2})月(\d{1,2})日至(\d{1,2})月(\d{1,2})日").unwrap(),
        p4: Regex::new(r"(\d{1,2})月(\d{1,2})日(\d{2})(\d{2})时至(\d{1,2})日(\d{2})(\d{2})时").unwrap(),
        p5: Regex::new(r"(\d{1,2})月(\d{1,2})日(\d{2})(\d{2})时至(\d{2})(\d{2})时").unwrap(),
        p6: Regex::new(r"自(\d{4})年(\d{1,2})月(\d{1,2})日(\d{2})(\d{2})时至(\d{2})(\d{2})时").unwrap(),
        pub_date: Regex::new(r"\[(\d{4}-\d{2}-\d{2})\]").unwrap(),
        article_id: Regex::new(r"articleId=([a-f0-9\-]+)").unwrap(),
        collect_close: Regex::new(r"收藏.*?关闭窗口").unwrap(),
        msa_code: Regex::new(r"([沪浙苏鲁粤闽琼桂辽冀津京深港澳台渤黄东南]{1,2}航警\d+/\d+)").unwrap(),
    })
}

pub fn preprocess_text(text: &str) -> String {
    let p = patterns();
    let s = p.braces.replace_all(text, "");
    let s = p.percents.replace_all(&s, "");
    let s = p.newlines.replace_all(&s, " ");
    let s = p.spaces.replace_all(&s, " ");
    s.trim().to_string()
}

fn format_time_utc(start_dt: NaiveDateTime, end_dt: NaiveDateTime) -> String {
    let start_utc = start_dt - Duration::hours(8);
    let end_utc = end_dt - Duration::hours(8);
    let fmt = |dt: NaiveDateTime| {
        format!(
            "{:02} {} {:02}:{:02} {}",
            dt.day(),
            MONTHS[(dt.month() - 1) as usize],
            dt.hour(),
            dt.minute(),
            dt.year()
        )
    };
    format!("{} UNTIL {}", fmt(start_utc), fmt(end_utc))
}

fn make_dt(y: i32, m: u32, d: u32, h: u32, min: u32) -> Option<NaiveDateTime> {
    NaiveDate::from_ymd_opt(y, m, d)?.and_hms_opt(h, min, 0)
}

fn infer_year(month: u32, pub_date: NaiveDate) -> i32 {
    if pub_date.month() <= month {
        pub_date.year()
    } else {
        pub_date.year() + 1
    }
}

pub fn parse_msa_time(time_str: &str, publish_date: &str) -> Option<String> {
    let p = patterns();
    let cleaned = preprocess_text(time_str);
    let pub_date = NaiveDate::parse_from_str(publish_date, "%Y-%m-%d")
        .unwrap_or_else(|_| Local::now().date_naive());

    if let Some(c) = p.p1.captures(&cleaned) {
        let y: i32 = c[1].parse().ok()?;
        let m: u32 = c[2].parse().ok()?;
        let d: u32 = c[3].parse().ok()?;
        let sh: u32 = c[4].parse().ok()?;
        let sm: u32 = c[5].parse().ok()?;
        let eh: u32 = c[6].parse().ok()?;
        let em: u32 = c[7].parse().ok()?;
        let start = make_dt(y, m, d, sh, sm)?;
        let mut end = make_dt(y, m, d, eh, em)?;
        if end < start {
            end += Duration::days(1);
        }
        return Some(format_time_utc(start, end));
    }

    if let Some(c) = p.p2.captures(&cleaned) {
        let start = make_dt(
            c[1].parse().ok()?,
            c[2].parse().ok()?,
            c[3].parse().ok()?,
            0,
            0,
        )?;
        let end = make_dt(
            c[4].parse().ok()?,
            c[5].parse().ok()?,
            c[6].parse().ok()?,
            23,
            59,
        )?;
        return Some(format_time_utc(start, end));
    }

    if let Some(c) = p.p3.captures(&cleaned) {
        let y1: i32 = c[1].parse().ok()?;
        let m1: u32 = c[2].parse().ok()?;
        let d1: u32 = c[3].parse().ok()?;
        let m2: u32 = c[4].parse().ok()?;
        let d2: u32 = c[5].parse().ok()?;
        let start = make_dt(y1, m1, d1, 0, 0)?;
        let y2 = if m2 >= m1 { y1 } else { y1 + 1 };
        let end = make_dt(y2, m2, d2, 23, 59)?;
        return Some(format_time_utc(start, end));
    }

    if let Some(c) = p.p4.captures(&cleaned) {
        let m1: u32 = c[1].parse().ok()?;
        let d1: u32 = c[2].parse().ok()?;
        let h1: u32 = c[3].parse().ok()?;
        let min1: u32 = c[4].parse().ok()?;
        let d2: u32 = c[5].parse().ok()?;
        let h2: u32 = c[6].parse().ok()?;
        let min2: u32 = c[7].parse().ok()?;
        let mut year = infer_year(m1, pub_date);
        let start = make_dt(year, m1, d1, h1, min1)?;
        let mut end_month = if d2 >= d1 { m1 } else { m1 + 1 };
        if end_month > 12 {
            end_month = 1;
            year += 1;
        }
        let end = make_dt(year, end_month, d2, h2, min2)?;
        return Some(format_time_utc(start, end));
    }

    if let Some(c) = p.p5.captures(&cleaned) {
        let m1: u32 = c[1].parse().ok()?;
        let d1: u32 = c[2].parse().ok()?;
        let h1: u32 = c[3].parse().ok()?;
        let min1: u32 = c[4].parse().ok()?;
        let h2: u32 = c[5].parse().ok()?;
        let min2: u32 = c[6].parse().ok()?;
        let year = infer_year(m1, pub_date);
        let start = make_dt(year, m1, d1, h1, min1)?;
        let mut end = make_dt(year, m1, d1, h2, min2)?;
        if end < start {
            end += Duration::days(1);
        }
        return Some(format_time_utc(start, end));
    }

    if let Some(c) = p.p6.captures(&cleaned) {
        let y: i32 = c[1].parse().ok()?;
        let m: u32 = c[2].parse().ok()?;
        let d: u32 = c[3].parse().ok()?;
        let h1: u32 = c[4].parse().ok()?;
        let min1: u32 = c[5].parse().ok()?;
        let h2: u32 = c[6].parse().ok()?;
        let min2: u32 = c[7].parse().ok()?;
        let start = make_dt(y, m, d, h1, min1)?;
        let mut end = make_dt(y, m, d, h2, min2)?;
        if end < start {
            end += Duration::days(1);
        }
        return Some(format_time_utc(start, end));
    }

    None
}

#[derive(Debug, Clone)]
pub struct MsaIndexLink {
    pub href: String,
    pub title: String,
    pub pub_date: String,
}

pub fn parse_msa_index_html(html: &str) -> Vec<MsaIndexLink> {
    let p = patterns();
    let doc = Html::parse_document(html);
    let li_sel = Selector::parse("li").unwrap();
    let a_sel = Selector::parse("a[href]").unwrap();
    let span_sel = Selector::parse("span").unwrap();
    let today = Local::now().format("%Y-%m-%d").to_string();

    let mut links = Vec::new();
    for li in doc.select(&li_sel) {
        if let Some(a) = li.select(&a_sel).next() {
            if let Some(span) = a.select(&span_sel).next() {
                let title: String = span.text().collect::<String>().trim().to_string();
                if title.contains("火箭") {
                    let href = a.value().attr("href").unwrap_or("").to_string();
                    let mut pub_date = None;
                    for s in li.select(&span_sel) {
                        let stext: String = s.text().collect();
                        if let Some(cap) = p.pub_date.captures(&stext) {
                            pub_date = Some(cap[1].to_string());
                            break;
                        }
                    }
                    links.push(MsaIndexLink {
                        href,
                        title,
                        pub_date: pub_date.unwrap_or_else(|| today.clone()),
                    });
                }
            }
        }
    }
    links
}

pub fn parse_msa_detail_html(
    html: &str,
    link: &MsaIndexLink,
    out: &mut ColumnarResult,
    logs: &LogCapture,
) {
    let p = patterns();
    let doc = Html::parse_document(html);
    let sel = Selector::parse("div.text#ch_p").unwrap();
    let Some(content_div) = doc.select(&sel).next() else {
        logs.warn(format!("[警告] 未找到正文内容: {}", link.href));
        return;
    };

    let joined = content_div
        .text()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let without_chrome = p.collect_close.replace_all(&joined, "");
    let raw_text = preprocess_text(&without_chrome);

    let code = p
        .msa_code
        .captures(&raw_text)
        .map(|c| c[1].to_string())
        .unwrap_or_else(|| link.title.clone());

    let Some(time_str) = parse_msa_time(&raw_text, &link.pub_date) else {
        logs.warn(format!(
            "[警告] 无法解析时间: {}",
            raw_text.chars().take(100).collect::<String>()
        ));
        return;
    };

    let article_id = p
        .article_id
        .captures(&link.href)
        .map(|c| c[1].to_string())
        .unwrap_or_default();

    let areas = parse_areas(&raw_text, false).unwrap_or_default();
    let multi = areas.len() > 1;
    let count = areas.len();
    for (idx, geom) in areas.into_iter().enumerate() {
        let area_code = if multi {
            format!("{code}_AREA{}", idx + 1)
        } else {
            code.clone()
        };
        out.code.push(area_code);
        out.coordinates.push(geom.coordinates().to_string());
        out.geometry.push(Some(geom));
        out.time.push(time_str.clone());
        out.transid.push(article_id.clone());
        out.rawmessage.push(raw_text.clone());
        out.source.push("MSA_NAV".to_string());
    }
    logs.info(format!("[进度] {code} 解析出 {count} 片区域"));
}

#[derive(Default)]
pub struct MsaCache {
    entry: Mutex<Option<(Instant, ColumnarResult)>>,
}

impl MsaCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn get_or_fetch(
        &self,
        force_refresh: bool,
        ttl_secs: u64,
        logs: &LogCapture,
    ) -> (ColumnarResult, bool) {
        if !force_refresh {
            if let Ok(guard) = self.entry.lock() {
                if let Some((ts, ref cached)) = *guard {
                    if ts.elapsed() < StdDuration::from_secs(ttl_secs) {
                        return (cached.clone(), true);
                    }
                }
            }
        }
        let fresh = fetch_msa_live(logs).await;
        if fresh.errors.as_ref().map(|e| e.is_empty()).unwrap_or(true) {
            if let Ok(mut guard) = self.entry.lock() {
                *guard = Some((Instant::now(), fresh.clone()));
            }
        }
        (fresh, false)
    }
}

pub async fn fetch_msa_live(logs: &LogCapture) -> ColumnarResult {
    logs.info("[进度] 开始获取中国海事局海警...");
    let mut result = ColumnarResult::default();
    let client = match reqwest::Client::builder()
        .timeout(StdDuration::from_secs(15))
        .user_agent(USER_AGENT)
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            let msg = format!("初始化 HTTP 客户端失败: {e}");
            logs.error(format!("[错误] 爬取中国海事局海警失败: {msg}"));
            result.errors = Some(HashMap::from([("MSA".to_string(), msg)]));
            return result;
        }
    };

    let resp = match client
        .get(INDEX_URL)
        .header(
            "Accept",
            "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
        )
        .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            let msg = e.to_string();
            logs.error(format!("[错误] 爬取中国海事局海警失败: {msg}"));
            result.errors = Some(HashMap::from([("MSA".to_string(), msg)]));
            return result;
        }
    };

    if resp.status().as_u16() != 200 {
        let msg = format!("中国海事局目录请求失败 (HTTP {})", resp.status().as_u16());
        logs.error(format!("[错误] 爬取中国海事局海警失败: {msg}"));
        result.errors = Some(HashMap::from([("MSA".to_string(), msg)]));
        return result;
    }

    let index_html = match resp.text().await {
        Ok(t) => t,
        Err(e) => {
            let msg = e.to_string();
            logs.error(format!("[错误] 爬取中国海事局海警失败: {msg}"));
            result.errors = Some(HashMap::from([("MSA".to_string(), msg)]));
            return result;
        }
    };

    let links = parse_msa_index_html(&index_html);
    logs.info(format!("[进度] 找到 {} 条含'火箭'关键词的海警", links.len()));

    for link in &links {
        let detail_url = if link.href.starts_with('/') {
            format!("{BASE_URL}{}", link.href)
        } else {
            link.href.clone()
        };
        match client
            .get(&detail_url)
            .header(
                "Accept",
                "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
            )
            .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
            .send()
            .await
        {
            Ok(detail_resp) => {
                if detail_resp.status().as_u16() != 200 {
                    let msg = format!(
                        "中国海事局详情请求失败 (HTTP {})",
                        detail_resp.status().as_u16()
                    );
                    logs.error(format!("[错误] 解析航警详情失败: {msg}"));
                    result
                        .errors
                        .get_or_insert_with(HashMap::new)
                        .insert("MSA".to_string(), msg);
                    continue;
                }
                if let Ok(detail_html) = detail_resp.text().await {
                    parse_msa_detail_html(&detail_html, link, &mut result, logs);
                }
            }
            Err(e) => {
                let msg = e.to_string();
                logs.error(format!("[错误] 解析航警详情失败: {msg}"));
                result
                    .errors
                    .get_or_insert_with(HashMap::new)
                    .insert("MSA".to_string(), msg);
            }
        }
    }

    logs.info(format!(
        "[进度] 中国海事局海警爬取完成，获取 {} 条有效海警",
        result.code.len()
    ));
    result
}
