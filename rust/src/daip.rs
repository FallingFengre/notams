//! Exact port of `service/fetch/daip.py` (pure HTTPS + bundled DoD Root CA 6).

use crate::aviation_parser::{is_relevant, parse_current_notams, ColumnarResult, RawNotice};
use crate::logs::LogCapture;
use crate::paths::get_resource_path;
use chrono::NaiveDateTime;
use fancy_regex::Regex;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const BASE_URL: &str = "https://www.daip.jcs.mil/daip/mobile/";
pub const REQUEST_SIZE: usize = 30;
const EMBEDDED_DOD_ROOT_CA_6: &[u8] = include_bytes!("../../service/fetch/dod-root-ca-6.pem");

struct DaipPatterns {
    b_start: Regex,
    c_end: Regex,
    dash_span: Regex,
    display_span: Regex,
    notam_num: Regex,
}

fn patterns() -> &'static DaipPatterns {
    static P: OnceLock<DaipPatterns> = OnceLock::new();
    P.get_or_init(|| DaipPatterns {
        b_start: Regex::new(r"\bB\)\s*(\d{10})").unwrap(),
        c_end: Regex::new(r"\bC\)\s*(\d{10}|PERM)").unwrap(),
        dash_span: Regex::new(r"\b(\d{10})\s*-\s*(\d{10}|PERM)\b").unwrap(),
        display_span: Regex::new(
            r"(\d{2} [A-Z]{3} \d{2}:\d{2} \d{4})\s+UNTIL\s+(\d{2} [A-Z]{3} \d{2}:\d{2} \d{4}|PERM)",
        )
        .unwrap(),
        notam_num: Regex::new(r"\b([A-Z]\d{4}/\d{2})\s+NOTAM").unwrap(),
    })
}

fn format_date_pair(a: &str, b: &str, fmt: &str) -> Option<(String, String)> {
    let conv = |v: &str| -> Option<String> {
        if v == "PERM" {
            Some("PERM".to_string())
        } else {
            NaiveDateTime::parse_from_str(v, fmt)
                .ok()
                .map(|dt| dt.format("%m/%d/%Y %H%M").to_string())
        }
    };
    Some((conv(a)?, conv(b)?))
}

pub fn extract_dates(raw: &str, display: &str) -> (Option<String>, Option<String>) {
    let p = patterns();
    let tokens: Option<(&str, &str)> = match (
        p.b_start.captures(raw).ok().flatten(),
        p.c_end.captures(raw).ok().flatten(),
    ) {
        (Some(s), Some(e)) => Some((
            s.get(1).map(|m| m.as_str()).unwrap_or(""),
            e.get(1).map(|m| m.as_str()).unwrap_or(""),
        )),
        _ => p.dash_span.captures(raw).ok().flatten().map(|c| {
            (
                c.get(1).map(|m| m.as_str()).unwrap_or(""),
                c.get(2).map(|m| m.as_str()).unwrap_or(""),
            )
        }),
    };

    if let Some((t1, t2)) = tokens {
        if let Some((s, e)) = format_date_pair(t1, t2, "%y%m%d%H%M") {
            return (Some(s), Some(e));
        }
    }

    if let Ok(Some(c)) = p.display_span.captures(display) {
        let t1 = c.get(1).map(|m| m.as_str()).unwrap_or("");
        let t2 = c.get(2).map(|m| m.as_str()).unwrap_or("");
        if let Some((s, e)) = format_date_pair(t1, t2, "%d %b %H:%M %Y") {
            return (Some(s), Some(e));
        }
    }
    (None, None)
}

/// Exact port of `service/fetch/daip.py::_map_notices`.
pub fn map_notices(payload: &Value, requested: &[String]) -> Result<Vec<RawNotice>, String> {
    let p = patterns();
    let obj = payload
        .as_object()
        .ok_or_else(|| "DAIP 返回了错误或缺少航警分组".to_string())?;
    let is_err = obj
        .get("error")
        .map(|v| match v {
            Value::Bool(b) => *b,
            Value::Null => false,
            Value::String(s) => !s.is_empty(),
            _ => true,
        })
        .unwrap_or(false);
    let groups = obj
        .get("group")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "DAIP 返回了错误或缺少航警分组".to_string())?;
    if is_err {
        return Err("DAIP 返回了错误或缺少航警分组".to_string());
    }

    let present: HashSet<&str> = groups
        .iter()
        .filter_map(|g| g.get("name").and_then(|v| v.as_str()))
        .collect();
    let mut missing: Vec<&str> = requested
        .iter()
        .map(|s| s.as_str())
        .filter(|r| !present.contains(r))
        .collect();
    if !missing.is_empty() {
        missing.sort();
        return Err(format!("DAIP 响应缺少位置 {}", missing.join(", ")));
    }

    let mut notices = Vec::new();
    for group in groups {
        let g_name = group.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let Some(sections) = group.get("notams").and_then(|v| v.as_array()) else {
            continue;
        };
        for section in sections {
            let Some(list) = section.get("list").and_then(|v| v.as_array()) else {
                continue;
            };
            for item in list {
                let display_raw = item.get("text").and_then(|v| v.as_str()).unwrap_or("");
                let display = html_escape::decode_html_entities(display_raw).into_owned();
                let raw_field = item.get("rawtext").and_then(|v| v.as_str()).unwrap_or("");
                let raw_unescaped = html_escape::decode_html_entities(raw_field)
                    .trim()
                    .to_string();
                let raw = if raw_unescaped.is_empty() {
                    display.clone()
                } else {
                    raw_unescaped
                };
                if !is_relevant(&raw) {
                    continue;
                }
                let number = p
                    .notam_num
                    .captures(&raw)
                    .ok()
                    .flatten()
                    .and_then(|c| c.get(1).map(|m| m.as_str().to_string()))
                    .or_else(|| {
                        item.get("idshow")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                            .map(|s| s.to_string())
                    })
                    .or_else(|| {
                        item.get("id")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                            .map(|s| s.to_string())
                    })
                    .ok_or_else(|| "DAIP 航警缺少编号".to_string())?;

                let (start, end) = extract_dates(&raw, &display);
                let tx_id = item
                    .get("key")
                    .and_then(|v| match v {
                        Value::String(s) if !s.is_empty() => Some(s.clone()),
                        Value::Number(n) => Some(n.to_string()),
                        _ => None,
                    })
                    .or_else(|| {
                        item.get("xid").and_then(|v| match v {
                            Value::String(s) if !s.is_empty() => Some(s.clone()),
                            Value::Number(n) => Some(n.to_string()),
                            _ => None,
                        })
                    })
                    .unwrap_or_else(|| format!("{g_name}:{number}"));

                notices.push(RawNotice {
                    number: Some(number),
                    message: Some(raw),
                    start_date: start,
                    end_date: end,
                    transaction_id: Some(Value::String(tx_id)),
                });
            }
        }
    }
    Ok(notices)
}

fn load_dod_ca_pem() -> Vec<u8> {
    let ca_path = get_resource_path("service/fetch/dod-root-ca-6.pem");
    fs::read(&ca_path).unwrap_or_else(|_| EMBEDDED_DOD_ROOT_CA_6.to_vec())
}

#[derive(Default)]
pub struct DaipCache {
    entry: Mutex<Option<(Vec<String>, Instant, ColumnarResult)>>,
}

impl DaipCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn current_notams(
        &self,
        codes: &str,
        force_refresh: bool,
        ttl_secs: u64,
        logs: &LogCapture,
    ) -> Result<ColumnarResult, String> {
        let loc_set: BTreeSet<String> = codes
            .to_ascii_uppercase()
            .replace(',', " ")
            .split_whitespace()
            .map(|s| s.to_string())
            .collect();
        let locations: Vec<String> = loc_set.into_iter().collect();
        if locations.is_empty() {
            return Err("DAIP 查询位置为空".to_string());
        }

        if !force_refresh {
            if let Ok(guard) = self.entry.lock() {
                if let Some((ref cached_locs, ts, ref cached_res)) = *guard {
                    if *cached_locs == locations && ts.elapsed() < Duration::from_secs(ttl_secs) {
                        let mut out = cached_res.clone();
                        out.from_cache = Some(true);
                        return Ok(out);
                    }
                }
            }
        }

        let t0 = Instant::now();
        logs.info(format!(
            "[进度] [DAIP] 正在直连查询全球 {} 个飞行情报区...",
            locations.len()
        ));
        let mut res = fetch_daip(&locations, logs).await?;
        res.from_cache = Some(false);
        let elapsed = t0.elapsed().as_secs_f64();
        logs.info(format!(
            "[进度] [DAIP] 解析得到 {} 条区域记录 (耗时 {:.2}s)",
            res.code.len(),
            elapsed
        ));
        if let Ok(mut guard) = self.entry.lock() {
            *guard = Some((locations, Instant::now(), res.clone()));
        }
        Ok(res)
    }
}

async fn fetch_daip(locations: &[String], logs: &LogCapture) -> Result<ColumnarResult, String> {
    let pem_bytes = load_dod_ca_pem();
    let cert = reqwest::Certificate::from_pem(&pem_bytes)
        .map_err(|e| format!("加载 DoD Root CA 6 证书失败: {e}"))?;

    let client = reqwest::Client::builder()
        .cookie_store(true)
        .tls_built_in_root_certs(false)
        .add_root_certificate(cert)
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(45))
        .build()
        .map_err(|e| format!("初始化 DAIP HTTPS 客户端失败: {e}"))?;

    // Step 1: GET index (with 1 retry on 502/503/504)
    let index_url = format!("{BASE_URL}index");
    let mut last_err = String::new();
    let mut index_ok = false;
    for attempt in 0..2 {
        match client
            .get(&index_url)
            .header("Referer", &index_url)
            .header("X-Requested-With", "XMLHttpRequest")
            .header("Accept", "application/json, text/javascript, */*; q=0.01")
            .timeout(Duration::from_secs(20))
            .send()
            .await
        {
            Ok(resp) => {
                let code = resp.status().as_u16();
                if resp.status().is_success() {
                    index_ok = true;
                    break;
                }
                last_err = format!("DAIP index HTTP {code}");
                if !matches!(code, 502 | 503 | 504) || attempt == 1 {
                    return Err(last_err);
                }
            }
            Err(e) => {
                last_err = e.to_string();
                if attempt == 1 {
                    return Err(last_err);
                }
            }
        }
    }
    if !index_ok {
        return Err(last_err);
    }

    let query_url = format!("{BASE_URL}query");
    let total_batches = locations.len().div_ceil(REQUEST_SIZE);
    let mut all_notices = Vec::new();

    for (batch_idx, chunk) in locations.chunks(REQUEST_SIZE).enumerate() {
        let req_vec: Vec<String> = chunk.to_vec();
        let locs_str = req_vec.join(" ");
        logs.info(format!(
            "[进度] [DAIP] 正在查询第 {}/{total_batches} 批情报区 ({} FIR)...",
            batch_idx + 1,
            req_vec.len()
        ));

        let payload = json!({
            "poa": "", "pod": "", "alternates": "", "route": "",
            "runwayLength": "", "runwayWidth": "", "airportType": "",
            "notamId": "", "acode": "", "artcc": "", "tfrsOnly": "",
            "orgLoc": "", "lat1": "", "lat2": "", "lng1": "", "lng2": "",
            "latdir": "", "longdir": "", "includeRegulatoryNotices": "",
            "briefing": "", "scheduleDate": "", "sendTime": "", "active": "",
            "sunday": "", "monday": "", "tuesday": "", "wednesday": "",
            "thursday": "", "friday": "", "saturday": "",
            "type": "LOCATION",
            "radius": "10",
            "sort": "Criticality",
            "locs": locs_str,
        });

        let mut batch_json: Option<Value> = None;
        for attempt in 0..2 {
            match client
                .post(&query_url)
                .header("Referer", &index_url)
                .header("X-Requested-With", "XMLHttpRequest")
                .header("Accept", "application/json, text/javascript, */*; q=0.01")
                .json(&payload)
                .send()
                .await
            {
                Ok(resp) => {
                    let code = resp.status().as_u16();
                    if resp.status().is_success() {
                        batch_json = Some(
                            resp.json::<Value>()
                                .await
                                .map_err(|e| format!("解析 DAIP JSON 失败: {e}"))?,
                        );
                        break;
                    }
                    if !matches!(code, 502 | 503 | 504) || attempt == 1 {
                        return Err(format!("DAIP query HTTP {code}"));
                    }
                }
                Err(e) => {
                    if attempt == 1 {
                        return Err(format!("DAIP 请求失败: {e}"));
                    }
                }
            }
        }
        if let Some(val) = batch_json {
            let mapped = map_notices(&val, &req_vec)?;
            all_notices.extend(mapped);
        }
    }

    let mut map = HashMap::new();
    map.insert("DAIP".to_string(), all_notices);
    Ok(parse_current_notams(&map, "DAIP"))
}
