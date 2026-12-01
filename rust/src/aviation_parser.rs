//! Exact port of `service/fetch/aviation_parser.py` and `FNS_NOTAM_SEARCH.py::parse_current_notams`.

use crate::area_geometry::{parse_areas, AreaGeometry};
use fancy_regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RawNotice {
    #[serde(rename = "Number")]
    pub number: Option<String>,
    #[serde(rename = "Message")]
    pub message: Option<String>,
    #[serde(rename = "startDate")]
    pub start_date: Option<String>,
    #[serde(rename = "endDate")]
    pub end_date: Option<String>,
    #[serde(rename = "transactionID")]
    pub transaction_id: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AviationRecord {
    pub code: String,
    pub coordinates: String,
    pub geometry: AreaGeometry,
    pub time: String,
    pub transid: String,
    pub rawmessage: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ColumnarResult {
    #[serde(rename = "CODE")]
    pub code: Vec<String>,
    #[serde(rename = "COORDINATES")]
    pub coordinates: Vec<String>,
    #[serde(rename = "GEOMETRY")]
    pub geometry: Vec<Option<AreaGeometry>>,
    #[serde(rename = "TIME")]
    pub time: Vec<String>,
    #[serde(rename = "TRANSID")]
    pub transid: Vec<String>,
    #[serde(rename = "RAWMESSAGE")]
    pub rawmessage: Vec<String>,
    #[serde(rename = "SOURCE")]
    pub source: Vec<String>,
    #[serde(rename = "FROM_CACHE", skip_serializing_if = "Option::is_none")]
    pub from_cache: Option<bool>,
    #[serde(rename = "KERNEL_MISSING", skip_serializing_if = "Option::is_none")]
    pub kernel_missing: Option<bool>,
    #[serde(rename = "ERRORS", skip_serializing_if = "Option::is_none")]
    pub errors: Option<HashMap<String, String>>,
}

struct AvnPatterns {
    q_line: Regex,
    q_upper_digits: Regex,
    g_line: Regex,
    g_unl: Regex,
}

fn patterns() -> &'static AvnPatterns {
    static P: OnceLock<AvnPatterns> = OnceLock::new();
    P.get_or_init(|| AvnPatterns {
        q_line: Regex::new(r"(?i)\bQ\)\s*[^\r\n]+").unwrap(),
        q_upper_digits: Regex::new(r"^\d{3}$").unwrap(),
        g_line: Regex::new(r"(?i)(?<![A-Z0-9])G\)\s*([^\r\n]+)").unwrap(),
        g_unl: Regex::new(r"(?i)^(?:SFC\s*[-–]\s*)?(?:UNL|UNLIMITED)\b").unwrap(),
    })
}

pub fn is_relevant(message: &str) -> bool {
    let text = message.to_uppercase();
    (text.contains("A TEMPORARY") && text.contains('-'))
        || text.contains("AEROSPACE")
        || text.contains("AER0SPACE")
        || (text.contains("CHINA") && text.contains("AERIAL") && text.contains("DNG ZONE"))
        || (text.contains("CHINA") && text.contains("ROCKET") && text.contains("LAUNCH"))
}

pub fn has_unlimited_ceiling(message: &str) -> bool {
    let p = patterns();
    let q_upper = if let Ok(Some(m)) = p.q_line.find(message) {
        let fields: Vec<&str> = m.as_str().split('/').collect();
        if fields.len() >= 7 {
            fields[6].trim()
        } else {
            ""
        }
    } else {
        ""
    };
    if p.q_upper_digits.is_match(q_upper).unwrap_or(false) && q_upper != "999" {
        return false;
    }
    if let Ok(Some(cap)) = p.g_line.captures(message) {
        let g_val = cap.get(1).map(|m| m.as_str().trim()).unwrap_or("");
        return p.g_unl.is_match(g_val).unwrap_or(false);
    }
    q_upper == "999"
}

fn format_time(start_date: Option<&str>, end_date: Option<&str>) -> String {
    let (Some(start), Some(mut end)) = (start_date, end_date) else {
        return "00 JAN 00:00 0000 UNTIL 00 JAN 00:00 0000".to_string();
    };
    if start.is_empty() || end.is_empty() {
        return "00 JAN 00:00 0000 UNTIL 00 JAN 00:00 0000".to_string();
    }
    if end == "PERM" {
        end = "12/31/2099 2359";
    }
    const MONTHS: [&str; 12] = [
        "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC",
    ];
    let convert = |date: &str| -> String {
        if date.len() < 14 {
            return "00 JAN 00:00 0000".to_string();
        }
        let parts: Vec<&str> = date.split('/').collect();
        if parts.len() != 3 {
            return "00 JAN 00:00 0000".to_string();
        }
        let month_idx = match parts[0].parse::<usize>() {
            Ok(m) if (1..=12).contains(&m) => m - 1,
            _ => return "00 JAN 00:00 0000".to_string(),
        };
        let day = parts[1];
        let mut yt = parts[2].split(' ');
        let Some(year) = yt.next() else {
            return "00 JAN 00:00 0000".to_string();
        };
        let Some(clock) = yt.next() else {
            return "00 JAN 00:00 0000".to_string();
        };
        if clock.len() < 4 {
            return "00 JAN 00:00 0000".to_string();
        }
        format!(
            "{day} {} {}:{} {year}",
            MONTHS[month_idx],
            &clock[..2],
            &clock[2..]
        )
    };
    format!("{} UNTIL {}", convert(start), convert(end))
}

fn transid_to_string(v: Option<&serde_json::Value>) -> String {
    match v {
        None | Some(serde_json::Value::Null) => "UNKNOWN".to_string(),
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(serde_json::Value::Number(n)) => n.to_string(),
        Some(other) => other.to_string(),
    }
}

pub fn transid_sort_key(trans_id: &str) -> (u8, i128, String) {
    let s = trans_id.trim();
    let check = s.strip_prefix('-').unwrap_or(s);
    if !check.is_empty() && check.bytes().all(|b| b.is_ascii_digit()) {
        if let Ok(n) = s.parse::<i128>() {
            return (0, n, s.to_string());
        }
    }
    (1, 0, s.to_string())
}

pub fn parse_aviation_records(results: &HashMap<String, Vec<RawNotice>>) -> Vec<AviationRecord> {
    let mut out = Vec::new();
    for notices in results.values() {
        for notice in notices {
            let message = notice.message.as_deref().unwrap_or("");
            if !is_relevant(message) || !has_unlimited_ceiling(message) {
                continue;
            }
            let Ok(areas) = parse_areas(message, false) else {
                continue;
            };
            if areas.is_empty() {
                continue;
            }
            let time_val = format_time(notice.start_date.as_deref(), notice.end_date.as_deref());
            let code = notice
                .number
                .clone()
                .unwrap_or_else(|| "UNKNOWN".to_string());
            let trans = transid_to_string(notice.transaction_id.as_ref());
            let multi = areas.len() > 1;
            for (idx, area) in areas.into_iter().enumerate() {
                let area_code = if multi {
                    format!("{code}_AREA{}", idx + 1)
                } else {
                    code.clone()
                };
                let coords = area.coordinates().to_string();
                out.push(AviationRecord {
                    code: area_code,
                    coordinates: coords,
                    geometry: area,
                    time: time_val.clone(),
                    transid: trans.clone(),
                    rawmessage: message.to_string(),
                });
            }
        }
    }
    out
}

pub fn parse_current_notams(
    results: &HashMap<String, Vec<RawNotice>>,
    source: &str,
) -> ColumnarResult {
    let mut records = parse_aviation_records(results);
    records.sort_by_key(|r| transid_sort_key(&r.transid));

    let mut seen_codes = HashSet::new();
    let mut out = ColumnarResult::default();
    for rec in records {
        if seen_codes.insert(rec.code.clone()) {
            out.code.push(rec.code);
            out.coordinates.push(rec.coordinates);
            out.geometry.push(Some(rec.geometry));
            out.time.push(rec.time);
            out.transid.push(rec.transid);
            out.rawmessage.push(rec.rawmessage);
            out.source.push(source.to_string());
        }
    }
    out
}
