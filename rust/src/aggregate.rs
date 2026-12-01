//! Aggregation, deduplication, window clustering, altitude extraction, and manual NOTAM parser.
//! Exact port of `service/server.py` domain logic.

use crate::area_geometry::{boundary_sections, parse_areas, AreaGeometry};
use crate::aviation_parser::ColumnarResult;
use crate::config::{ExcludeRect, ICAO_CODES_DEFAULT};
use crate::geometry::{
    coords_to_polygon, normalize_and_repair_lonlat_ring, parse_point, point_in_poly,
    point_in_rect, polygons_overlap_ratio, round_n, seg_intersect, spherical_polygon_area_km2,
    unwrap_latlon_sequence,
};
use crate::logs::LogCapture;
use crate::msa::parse_msa_time;
use crate::msi::parse_time_segment;
use crate::notam::{regex_area, regex_notam_id, regex_single_coord, str_to_point, NotamParser};
use chrono::{Datelike, Local, NaiveDate, NaiveDateTime, Timelike};
use fancy_regex::Regex;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::f64::consts::PI;
use std::sync::OnceLock;

const MONTHS_LIST: [&str; 12] = [
    "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC",
];

fn month_index(m: &str) -> Option<u32> {
    let up = m.to_ascii_uppercase();
    MONTHS_LIST
        .iter()
        .position(|&x| x == up)
        .map(|i| (i + 1) as u32)
}

struct AggPatterns {
    utc_stamp: Regex,
    altitude: Regex,
    sfc_unl: Regex,
    ddm_fallback: Regex,
    dms_sym_fallback: Regex,
    compact_coord: Regex,
    msa_hint: Regex,
    msi_hint: Regex,
    msa_code: Regex,
    msi_code: Regex,
    q_fir: Regex,
    known_firs: Regex,
    until_span: Regex,
    hanzi_or_msa: Regex,
}

fn patterns() -> &'static AggPatterns {
    static P: OnceLock<AggPatterns> = OnceLock::new();
    P.get_or_init(|| {
        let fir_alt = ICAO_CODES_DEFAULT.split_whitespace().collect::<Vec<_>>().join("|");
        AggPatterns {
            utc_stamp: Regex::new(r"^(\d{1,2})\s+([A-Za-z]{3})\s+(\d{2}):(\d{2})\s+(\d{4})$")
                .unwrap(),
            altitude: Regex::new(
                r"Q\) [A-Z]+?/[A-Z]+?/[IVK\s]*?/[NBOMK\s]*?/[AEWK\s]*?/(\d{3}/\d{3})/",
            )
            .unwrap(),
            sfc_unl: Regex::new(r"(?i)SFC\s*[-~–]\s*(?:UNL|UNLIMITED)").unwrap(),
            ddm_fallback: Regex::new(
                r"(?i)(\d{1,2})-(\d{1,2})\.(\d{1,3})\s*([NS])[\s/,;、\-]*(\d{1,3})-(\d{1,2})\.(\d{1,3})\s*([EW])",
            )
            .unwrap(),
            dms_sym_fallback: Regex::new(
                r#"(?i)(\d{1,2})\s*[°度]\s*(\d{1,2})\s*[′'分]\s*(\d{1,2}(?:\.\d+)?)?\s*(?:′′|[″"秒])?\s*([NS])[\s/,;、\-]*(\d{1,3})\s*[°度]\s*(\d{1,2})\s*[′'分]\s*(\d{1,2}(?:\.\d+)?)?\s*(?:′′|[″"秒])?\s*([EW])"#,
            )
            .unwrap(),
            compact_coord: Regex::new(r"(?:[NS]\d{4,6}[EW]\d{5,7}|\d{4,6}[NS]\d{5,7}[EW])").unwrap(),
            msa_hint: Regex::new(r"[\u4e00-\u9fff]*航警").unwrap(),
            msi_hint: Regex::new(r"(?i)\b(?:HYDROLANT|HYDROPAC|HYDROARC|NAVAREA)\b").unwrap(),
            msa_code: Regex::new(r"([沪浙苏鲁粤闽琼桂辽冀津京深港澳台渤黄东南]{1,2}航警\d+(?:/\d+)?)")
                .unwrap(),
            msi_code: Regex::new(
                r"(?i)((?:HYDROLANT|HYDROPAC|HYDROARC|NAVAREA\s+[IVX]+)\s+\d+/\d+)",
            )
            .unwrap(),
            q_fir: Regex::new(r"\bQ\)\s*([A-Z]{4})/").unwrap(),
            known_firs: Regex::new(&format!(r"\b({fir_alt})\b")).unwrap(),
            until_span: Regex::new(
                r"(\d{1,2}\s+[A-Z]{3}\s+\d{2}:\d{2}\s+\d{4}\s+UNTIL\s+\d{1,2}\s+[A-Z]{3}\s+\d{2}:\d{2}\s+\d{4})",
            )
            .unwrap(),
            hanzi_or_msa: Regex::new(r"[\u4e00-\u9fff]|航警").unwrap(),
        }
    })
}

fn parse_utc_stamp(stamp: &str) -> Option<f64> {
    let cap = patterns().utc_stamp.captures(stamp.trim()).ok()??;
    let day: u32 = cap.get(1)?.as_str().parse().ok()?;
    let month = month_index(cap.get(2)?.as_str())?;
    let hh: u32 = cap.get(3)?.as_str().parse().ok()?;
    let mm: u32 = cap.get(4)?.as_str().parse().ok()?;
    let year: i32 = cap.get(5)?.as_str().parse().ok()?;
    let dt = NaiveDate::from_ymd_opt(year, month, day)?.and_hms_opt(hh, mm, 0)?;
    Some(dt.and_utc().timestamp() as f64)
}

pub fn parse_time_range(t: &str) -> Vec<(f64, f64)> {
    if t.is_empty() {
        return Vec::new();
    }
    let mut ranges = Vec::new();
    for seg in t.split(';') {
        let s = seg.trim();
        if s.is_empty() {
            continue;
        }
        let parts: Vec<&str> = s.split(" UNTIL ").collect();
        if parts.len() == 2 {
            if let (Some(a), Some(b)) = (parse_utc_stamp(parts[0]), parse_utc_stamp(parts[1])) {
                ranges.push((a, b));
            }
        }
    }
    ranges
}

pub fn time_overlap_ratio(time1: &str, time2: &str) -> (f64, f64) {
    let r1 = parse_time_range(time1);
    let r2 = parse_time_range(time2);
    if r1.is_empty() || r2.is_empty() {
        return (0.0, 0.0);
    }
    let d1: f64 = r1.iter().map(|(s, e)| e - s).sum();
    let d2: f64 = r2.iter().map(|(s, e)| e - s).sum();
    if d1 <= 0.0 || d2 <= 0.0 {
        return (0.0, 0.0);
    }
    let mut total_overlap = 0.0;
    for &(s1, e1) in &r1 {
        for &(s2, e2) in &r2 {
            let ov = (e1.min(e2) - s1.max(s2)).max(0.0);
            total_overlap += ov;
        }
    }
    ((total_overlap / d1).min(1.0), (total_overlap / d2).min(1.0))
}

pub fn should_deduplicate(
    exist_coords: &str,
    exist_time: &str,
    exist_code: &str,
    new_coords: &str,
    new_time: &str,
    new_code: &str,
    coord_threshold: f64,
    time_threshold: f64,
) -> bool {
    if exist_code == new_code {
        return true;
    }
    let poly1 = coords_to_polygon(exist_coords);
    let poly2 = coords_to_polygon(new_coords);
    if poly1.is_empty() || poly2.is_empty() {
        return false;
    }
    let (cr1, cr2) = polygons_overlap_ratio(&poly1, &poly2);
    if cr1 < coord_threshold && cr2 < coord_threshold {
        return false;
    }
    let (tr1, tr2) = time_overlap_ratio(exist_time, new_time);
    tr1 >= time_threshold || tr2 >= time_threshold
}

/// Exact port of `service/server.py::classify_data` preserving cluster insertion order.
pub fn classify_data(codes: &[String], times: &[String]) -> Map<String, Value> {
    let mut items: Vec<(usize, f64, f64)> = Vec::new();
    for (i, t) in times.iter().enumerate() {
        let ranges = parse_time_range(t);
        if !ranges.is_empty() {
            let s = ranges.iter().map(|r| r.0).fold(f64::INFINITY, f64::min);
            let e = ranges.iter().map(|r| r.1).fold(f64::NEG_INFINITY, f64::max);
            items.push((i, s, e));
        }
    }

    let mut classify = Map::new();
    if items.is_empty() {
        for (idx, code) in codes.iter().enumerate() {
            classify.insert(format!("c{}", idx + 1), json!([code]));
        }
        return classify;
    }

    let mut parent: HashMap<usize, usize> = HashMap::new();
    fn find(parent: &mut HashMap<usize, usize>, x: usize) -> usize {
        let p = *parent.entry(x).or_insert(x);
        if p != x {
            let root = find(parent, p);
            parent.insert(x, root);
            return root;
        }
        x
    }
    fn union(parent: &mut HashMap<usize, usize>, a: usize, b: usize) {
        let pa = find(parent, a);
        let pb = find(parent, b);
        if pa != pb {
            parent.insert(pb, pa);
        }
    }

    for i in 0..items.len() {
        let (idx1, s1, e1) = items[i];
        let d1 = e1 - s1;
        if d1 <= 0.0 {
            continue;
        }
        for j in (i + 1)..items.len() {
            let (idx2, s2, e2) = items[j];
            let d2 = e2 - s2;
            if d2 <= 0.0 {
                continue;
            }
            let overlap = (e1.min(e2) - s1.max(s2)).max(0.0);
            if overlap <= 0.0 {
                continue;
            }
            let r1 = overlap / d1;
            let r2 = overlap / d2;
            let max_dur = d1.max(d2);
            let (min_th, max_th) = if max_dur <= 10800.0 {
                if (s2 - s1).abs() > 15.0 * 60.0 {
                    continue;
                }
                (0.4, 1.6)
            } else {
                (0.8, 1.2)
            };
            if (min_th..=max_th).contains(&r1) && (min_th..=max_th).contains(&r2) {
                union(&mut parent, idx1, idx2);
            }
        }
    }

    let mut group_order: Vec<usize> = Vec::new();
    let mut groups: HashMap<usize, Vec<usize>> = HashMap::new();
    let mut parsed_indices: HashSet<usize> = HashSet::new();

    for &(idx, _, _) in &items {
        parsed_indices.insert(idx);
        let root = find(&mut parent, idx);
        if !groups.contains_key(&root) {
            group_order.push(root);
        }
        groups.entry(root).or_default().push(idx);
    }

    let mut cluster_no = 1usize;
    for root in group_order {
        if let Some(members) = groups.get(&root) {
            let list: Vec<Value> = members.iter().map(|&m| json!(codes[m])).collect();
            classify.insert(format!("c{cluster_no}"), Value::Array(list));
            cluster_no += 1;
        }
    }

    for (idx, code) in codes.iter().enumerate() {
        if !parsed_indices.contains(&idx) {
            classify.insert(format!("c{cluster_no}"), json!([code]));
            cluster_no += 1;
        }
    }

    classify
}

pub fn extract_altitude(raw_messages: &[String]) -> Vec<String> {
    let p = patterns();
    raw_messages
        .iter()
        .map(|msg| {
            if let Ok(Some(cap)) = p.altitude.captures(msg) {
                if let Some(m) = cap.get(1) {
                    let parts: Vec<&str> = m.as_str().split('/').collect();
                    if parts.len() == 2 {
                        if let (Ok(lower), Ok(upper)) =
                            (parts[0].parse::<i64>(), parts[1].parse::<i64>())
                        {
                            let lo_m = (lower as f64 * 0.3048).round_ties_even() as i64 * 100;
                            let hi_str = if upper == 999 {
                                "INF".to_string()
                            } else {
                                ((upper as f64 * 0.3048).round_ties_even() as i64 * 100).to_string()
                            };
                            return format!("{lo_m} ~ {hi_str} 米");
                        }
                    }
                }
            }
            if p.sfc_unl.is_match(msg).unwrap_or(false) {
                "0 ~ INF 米".to_string()
            } else {
                "0".to_string()
            }
        })
        .collect()
}

pub fn is_excluded_by_rects(coords_str: &str, rects: &[ExcludeRect]) -> bool {
    let pts: Vec<(f64, f64)> = coords_str
        .split('-')
        .filter_map(|p| parse_point(p.trim()))
        .collect();
    for rect in rects {
        if pts.iter().any(|&p| point_in_rect(p, rect)) {
            return true;
        }
        let corners = [
            (rect.lat_min, rect.lon_min),
            (rect.lat_min, rect.lon_max),
            (rect.lat_max, rect.lon_min),
            (rect.lat_max, rect.lon_max),
        ];
        if !pts.is_empty() && corners.iter().any(|&c| point_in_poly(c.0, c.1, &pts)) {
            return true;
        }
        let rect_edges = [
            ((rect.lat_min, rect.lon_min), (rect.lat_min, rect.lon_max)),
            ((rect.lat_min, rect.lon_max), (rect.lat_max, rect.lon_max)),
            ((rect.lat_max, rect.lon_max), (rect.lat_max, rect.lon_min)),
            ((rect.lat_max, rect.lon_min), (rect.lat_min, rect.lon_min)),
        ];
        let mut found_intersect = false;
        for i in 0..pts.len() {
            let a = pts[i];
            let b = pts[(i + 1) % pts.len()];
            for edge in &rect_edges {
                if seg_intersect(a, b, edge.0, edge.1) {
                    found_intersect = true;
                    break;
                }
            }
            if found_intersect {
                break;
            }
        }
        // Matches Python server.py lines 1313-1320 (explicitly kept excluded=False on edge intersect)
    }
    false
}

fn format_dt_utc(dt: NaiveDateTime, is_perm: bool) -> String {
    if is_perm || dt.year() >= 2099 {
        return "31 DEC 23:59 2099".to_string();
    }
    format!(
        "{:02} {} {:02}:{:02} {}",
        dt.day(),
        MONTHS_LIST[(dt.month() - 1) as usize],
        dt.hour(),
        dt.minute(),
        dt.year()
    )
}

fn extract_fallback_coord_groups(cleaned: &str) -> (Vec<Vec<(f64, f64)>>, &'static str) {
    let p = patterns();

    // 1. MSA / MSI DDM format
    let ddm_hits: Vec<_> = p.ddm_fallback.captures_iter(cleaned).flatten().collect();
    if ddm_hits.len() >= 3 {
        let mut groups: Vec<Vec<(f64, f64)>> = Vec::new();
        let mut current: Vec<(f64, f64)> = Vec::new();
        let mut prev_end: Option<usize> = None;
        for m in ddm_hits {
            let full = m.get(0).unwrap();
            if let Some(pe) = prev_end {
                if cleaned[pe..full.start()].chars().count() > 45 {
                    if current.len() >= 3 {
                        groups.push(current);
                    }
                    current = Vec::new();
                }
            }
            prev_end = Some(full.end());
            let lat_d: f64 = m[1].parse().unwrap_or(0.0);
            let lat_m: f64 = m[2].parse().unwrap_or(0.0);
            let lat_dec: f64 = format!("0.{}", &m[3]).parse().unwrap_or(0.0);
            let ns = &m[4];
            let lon_d: f64 = m[5].parse().unwrap_or(0.0);
            let lon_m: f64 = m[6].parse().unwrap_or(0.0);
            let lon_dec: f64 = format!("0.{}", &m[7]).parse().unwrap_or(0.0);
            let ew = &m[8];
            let lat = (lat_d + (lat_m + lat_dec) / 60.0)
                * if ns.eq_ignore_ascii_case("N") {
                    1.0
                } else {
                    -1.0
                };
            let lon = (lon_d + (lon_m + lon_dec) / 60.0)
                * if ew.eq_ignore_ascii_case("E") {
                    1.0
                } else {
                    -1.0
                };
            current.push((lon, lat));
        }
        if current.len() >= 3 {
            groups.push(current);
        }
        if !groups.is_empty() {
            let src = if p.hanzi_or_msa.is_match(cleaned).unwrap_or(false) {
                "MSA_NAV"
            } else {
                "MSI_NAV"
            };
            return (groups, src);
        }
    }

    // 2. DMS symbol format
    let dms_hits: Vec<_> = p
        .dms_sym_fallback
        .captures_iter(cleaned)
        .flatten()
        .collect();
    if dms_hits.len() >= 3 {
        let mut pts = Vec::new();
        for m in dms_hits {
            let lat_d: f64 = m[1].parse().unwrap_or(0.0);
            let lat_m: f64 = m[2].parse().unwrap_or(0.0);
            let lat_s: f64 = m
                .get(3)
                .and_then(|x| x.as_str().parse().ok())
                .unwrap_or(0.0);
            let ns = &m[4];
            let lon_d: f64 = m[5].parse().unwrap_or(0.0);
            let lon_m: f64 = m[6].parse().unwrap_or(0.0);
            let lon_s: f64 = m
                .get(7)
                .and_then(|x| x.as_str().parse().ok())
                .unwrap_or(0.0);
            let ew = &m[8];
            let lat = (lat_d + lat_m / 60.0 + lat_s / 3600.0)
                * if ns.eq_ignore_ascii_case("N") {
                    1.0
                } else {
                    -1.0
                };
            let lon = (lon_d + lon_m / 60.0 + lon_s / 3600.0)
                * if ew.eq_ignore_ascii_case("E") {
                    1.0
                } else {
                    -1.0
                };
            pts.push((lon, lat));
        }
        return (vec![pts], "MSA_NAV");
    }

    // 3. ICAO / summary NOTAM sequences
    let upper = cleaned.to_uppercase();
    let mut icao_groups = Vec::new();
    for area_m in regex_area().find_iter(&upper).flatten() {
        let mut coords = Vec::new();
        for cm in regex_single_coord().find_iter(area_m.as_str()).flatten() {
            let s = cm.as_str().replace('\n', "");
            let (lon, lat) = str_to_point(&s);
            if !lon.is_nan() && !lat.is_nan() {
                coords.push((lon, lat));
            }
        }
        if coords.len() >= 3 {
            icao_groups.push(coords);
        }
    }
    if !icao_groups.is_empty() {
        let has_notam = regex_notam_id().is_match(&upper).unwrap_or(false)
            || upper.contains("TEMPORARY")
            || upper.contains("UNTIL");
        return (
            icao_groups,
            if has_notam {
                "ICAO_NOTAM"
            } else {
                "CUSTOM_COORDS"
            },
        );
    }

    // 4. Compact continuous coordinate fallback
    let compact: String = upper.chars().filter(|c| !c.is_whitespace()).collect();
    let compact_tokens: Vec<&str> = p
        .compact_coord
        .find_iter(&compact)
        .flatten()
        .map(|m| m.as_str())
        .collect();
    if compact_tokens.len() >= 3 {
        let pts: Vec<(f64, f64)> = compact_tokens
            .iter()
            .filter_map(|t| parse_point(t).map(|(lat, lon)| (lon, lat)))
            .collect();
        if pts.len() >= 3 {
            return (vec![pts], "CUSTOM_COORDS");
        }
    }

    (Vec::new(), "CUSTOM_COORDS")
}

#[derive(Debug, Clone, Serialize)]
pub struct ManualParseItem {
    pub code: String,
    pub base_code: String,
    pub fir: String,
    pub time: String,
    pub schedule: String,
    pub altitude: String,
    pub geometry: AreaGeometry,
    pub geometry_type: String,
    pub coordinates: String,
    pub latlngs: Vec<[f64; 2]>,
    pub vertex_count: usize,
    pub area_km2: f64,
    pub antimeridian_wrapped: bool,
    pub repaired: bool,
    pub source_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub center: Option<[f64; 2]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub radius_meters: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ManualParseResponse {
    pub success: bool,
    pub parser: String,
    pub base_code: String,
    pub fir: String,
    pub time: String,
    pub schedule: String,
    pub altitude: String,
    pub source_type: String,
    pub count: usize,
    #[serde(rename = "GEOMETRY")]
    pub geometry: Vec<AreaGeometry>,
    #[serde(rename = "COORDINATES")]
    pub coordinates: Vec<String>,
    pub areas: Vec<AreaGeometry>,
    pub items: Vec<ManualParseItem>,
}

/// Exact port of `service/server.py::parse_manual_notam`.
pub fn parse_manual_notam(raw_text: &str) -> Result<ManualParseResponse, String> {
    let p = patterns();
    let text = raw_text.trim();
    if text.is_empty() {
        return Err("请输入航警或坐标内容".to_string());
    }

    let mut parser_used = "AreaGeometry+NotamParser";
    let mut source_type = "ICAO_NOTAM";
    let mut base_code = String::new();
    let mut fir = String::new();
    let mut time_str = String::new();
    let mut schedule = String::new();
    let mut altitude = String::new();

    if p.msa_hint.is_match(text).unwrap_or(false) {
        source_type = "MSA_NAV";
    } else if p.msi_hint.is_match(text).unwrap_or(false) {
        source_type = "MSI_NAV";
    }

    // 1. Structured ICAO header / Q-line / time / altitude metadata via NotamParser
    let mut icao_parser = NotamParser::new(text);
    icao_parser.parse();

    if let Some(ref nid) = icao_parser.notam_id {
        let trimmed = nid.trim();
        let is_full_id = regex_notam_id()
            .find(trimmed)
            .ok()
            .flatten()
            .map(|m| m.start() == 0 && m.end() == trimmed.len())
            .unwrap_or(false);
        let is_nrc = matches!(
            icao_parser.notam_type.as_deref(),
            Some("N" | "R" | "C")
        ) && trimmed.len() <= 24;
        if is_full_id || is_nrc {
            base_code = trimmed.to_string();
        }
    }
    if let Some(ref f) = icao_parser.fir {
        fir = f.clone();
    } else if let Some(first_loc) = icao_parser.location.first() {
        fir = first_loc.clone();
    }

    if let (Some(st), Some(et)) = (icao_parser.start_time, icao_parser.end_time) {
        time_str = format!(
            "{} UNTIL {}",
            format_dt_utc(st, false),
            format_dt_utc(et, icao_parser.end_is_perm)
        );
    }
    if let Some(ref sched) = icao_parser.schedule {
        schedule = sched.clone();
    }

    if let (Some(lo), Some(hi)) = (
        icao_parser.lower_limit_meter,
        icao_parser.upper_limit_meter,
    ) {
        let lo_s = (lo.round_ties_even() as i64).to_string();
        let hi_s = if hi.is_infinite() {
            "INF".to_string()
        } else {
            (hi.round_ties_even() as i64).to_string()
        };
        altitude = format!("{lo_s} ~ {hi_s} 米");
    } else if icao_parser.lower_limit_str.is_some() || icao_parser.upper_limit_str.is_some() {
        let lo_s = icao_parser
            .lower_limit_str
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or("SFC");
        let hi_s = icao_parser
            .upper_limit_str
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or("UNL");
        altitude = format!("{lo_s} ~ {hi_s}");
    }

    // 2. Primary geometry extraction via area_geometry::parse_areas(strict=true)
    struct AreaInfo {
        geometry: AreaGeometry,
        geometry_type: String,
        center: Option<[f64; 2]>,
        radius_meters: Option<f64>,
        latlngs: Vec<[f64; 2]>,
        coordinates: String,
        vertex_count: usize,
        area_km2: f64,
        antimeridian_wrapped: bool,
        repaired: bool,
    }

    let mut normalized_areas: Vec<AreaInfo> = Vec::new();
    let geom_areas = parse_areas(text, true)?;

    for geom in geom_areas {
        match geom {
            AreaGeometry::Circle {
                center,
                radius_meters,
                ref coordinates,
            } => {
                let c_round = [round_n(center[0], 6), round_n(center[1], 6)];
                let boundary_pts: Vec<[f64; 2]> = coords_to_polygon(coordinates)
                    .into_iter()
                    .map(|(la, lo)| [la, lo])
                    .collect();
                let (latlngs, wrapped) = unwrap_latlon_sequence(&boundary_pts);
                let area_km2 = round_n(PI * (radius_meters / 1000.0).powi(2), 2);
                let coords_clone = coordinates.clone();
                normalized_areas.push(AreaInfo {
                    geometry: geom,
                    geometry_type: "circle".to_string(),
                    center: Some(c_round),
                    radius_meters: Some(radius_meters),
                    latlngs,
                    coordinates: coords_clone,
                    vertex_count: 1,
                    area_km2,
                    antimeridian_wrapped: wrapped,
                    repaired: false,
                });
            }
            AreaGeometry::Sector {
                center,
                radius_meters,
                ref points,
                ref vertices,
                ref coordinates,
                ..
            } => {
                let (latlngs, wrapped) = unwrap_latlon_sequence(points);
                if latlngs.len() < 3 {
                    continue;
                }
                let v_count = if vertices.is_empty() {
                    latlngs.len()
                } else {
                    vertices.len()
                };
                let area_km2 = spherical_polygon_area_km2(&latlngs);
                let coords_clone = coordinates.clone();
                normalized_areas.push(AreaInfo {
                    geometry: geom,
                    geometry_type: "sector".to_string(),
                    center: Some([round_n(center[0], 6), round_n(center[1], 6)]),
                    radius_meters: Some(radius_meters),
                    latlngs,
                    coordinates: coords_clone,
                    vertex_count: v_count,
                    area_km2,
                    antimeridian_wrapped: wrapped,
                    repaired: false,
                });
            }
            AreaGeometry::ArcPath {
                center,
                radius_meters,
                ref points,
                ref vertices,
                ref coordinates,
                ..
            } => {
                let (latlngs, wrapped) = unwrap_latlon_sequence(points);
                if latlngs.len() < 3 {
                    continue;
                }
                let v_count = if vertices.is_empty() {
                    latlngs.len()
                } else {
                    vertices.len()
                };
                let area_km2 = spherical_polygon_area_km2(&latlngs);
                let coords_clone = coordinates.clone();
                normalized_areas.push(AreaInfo {
                    geometry: geom,
                    geometry_type: "arcPath".to_string(),
                    center: Some([round_n(center[0], 6), round_n(center[1], 6)]),
                    radius_meters: Some(radius_meters),
                    latlngs,
                    coordinates: coords_clone,
                    vertex_count: v_count,
                    area_km2,
                    antimeridian_wrapped: wrapped,
                    repaired: false,
                });
            }
            AreaGeometry::Polygon { ref points, .. } => {
                let raw_lonlat: Vec<(f64, f64)> = points.iter().map(|p| (p[1], p[0])).collect();
                let Some(norm) = normalize_and_repair_lonlat_ring(&raw_lonlat) else {
                    continue;
                };
                let out_geom = if norm.repaired {
                    AreaGeometry::Polygon {
                        points: norm.latlngs.clone(),
                        coordinates: norm.coordinates.clone(),
                    }
                } else {
                    geom
                };
                let coords_str = out_geom.coordinates().to_string();
                normalized_areas.push(AreaInfo {
                    geometry: out_geom,
                    geometry_type: "polygon".to_string(),
                    center: None,
                    radius_meters: None,
                    latlngs: norm.latlngs,
                    coordinates: coords_str,
                    vertex_count: norm.vertex_count,
                    area_km2: norm.area_km2,
                    antimeridian_wrapped: norm.antimeridian_wrapped,
                    repaired: norm.repaired,
                });
            }
        }
    }

    // 3. Fallback coordinate formats on each published section independently
    if normalized_areas.is_empty() {
        parser_used = "FallbackMultiFormat";
        for section in boundary_sections(text) {
            let (groups, detected_source) = extract_fallback_coord_groups(&section);
            if !groups.is_empty() && base_code.is_empty() && source_type == "ICAO_NOTAM" {
                source_type = detected_source;
            }
            for group in groups {
                if let Some(norm) = normalize_and_repair_lonlat_ring(&group) {
                    let out_geom = AreaGeometry::Polygon {
                        points: norm.latlngs.clone(),
                        coordinates: norm.coordinates.clone(),
                    };
                    normalized_areas.push(AreaInfo {
                        geometry: out_geom,
                        geometry_type: "polygon".to_string(),
                        center: None,
                        radius_meters: None,
                        latlngs: norm.latlngs,
                        coordinates: norm.coordinates,
                        vertex_count: norm.vertex_count,
                        area_km2: norm.area_km2,
                        antimeridian_wrapped: norm.antimeridian_wrapped,
                        repaired: norm.repaired,
                    });
                }
            }
        }
    }

    if normalized_areas.is_empty() {
        return Err(
            "未能从输入内容中提取出有效的区域几何（请提供至少 3 个不共点顶点，或明确的圆心与半径）"
                .to_string(),
        );
    }

    // Fill missing metadata from raw text patterns
    let upper_text = text.to_uppercase();
    if base_code.is_empty() {
        if let Ok(Some(m)) = regex_notam_id().find(&upper_text) {
            base_code = m.as_str().to_string();
        } else if let Ok(Some(c)) = p.msa_code.captures(text) {
            base_code = c.get(1).unwrap().as_str().to_string();
            source_type = "MSA_NAV";
        } else if let Ok(Some(c)) = p.msi_code.captures(text) {
            base_code = c.get(1).unwrap().as_str().to_uppercase();
            source_type = "MSI_NAV";
        } else {
            base_code = "CUSTOM".to_string();
        }
    }

    if fir.is_empty() {
        if let Ok(Some(c)) = p.q_fir.captures(&upper_text) {
            fir = c.get(1).unwrap().as_str().to_string();
        } else if let Ok(Some(c)) = p.known_firs.captures(&upper_text) {
            fir = c.get(1).unwrap().as_str().to_string();
        }
    }

    if time_str.is_empty() {
        if let Ok(Some(c)) = p.until_span.captures(&upper_text) {
            time_str = c.get(1).unwrap().as_str().to_string();
        } else {
            let today = Local::now().format("%Y-%m-%d").to_string();
            if let Some(msa_t) = parse_msa_time(text, &today) {
                time_str = msa_t;
            } else {
                let msi_w = parse_time_segment(text, Local::now().year());
                if !msi_w.is_empty() {
                    time_str = msi_w.join(";");
                }
            }
        }
    }

    if altitude.is_empty() {
        let extracted = extract_altitude(&[text.to_string()]);
        if !extracted[0].is_empty() && extracted[0] != "0" {
            altitude = extracted[0].clone();
        } else if matches!(source_type, "MSA_NAV" | "MSI_NAV") {
            altitude = "海面 SFC".to_string();
        } else {
            altitude = "0 ~ INF 米".to_string();
        }
    }

    let multi = normalized_areas.len() > 1;
    let mut items = Vec::with_capacity(normalized_areas.len());
    for (idx, area_info) in normalized_areas.into_iter().enumerate() {
        let area_code = if multi {
            format!("{base_code}_AREA{}", idx + 1)
        } else {
            base_code.clone()
        };
        items.push(ManualParseItem {
            code: area_code,
            base_code: base_code.clone(),
            fir: fir.clone(),
            time: time_str.clone(),
            schedule: schedule.clone(),
            altitude: altitude.clone(),
            geometry: area_info.geometry,
            geometry_type: area_info.geometry_type,
            coordinates: area_info.coordinates,
            latlngs: area_info.latlngs,
            vertex_count: area_info.vertex_count,
            area_km2: area_info.area_km2,
            antimeridian_wrapped: area_info.antimeridian_wrapped,
            repaired: area_info.repaired,
            source_type: source_type.to_string(),
            center: area_info.center,
            radius_meters: area_info.radius_meters,
        });
    }

    let geometries: Vec<AreaGeometry> = items.iter().map(|it| it.geometry.clone()).collect();
    let coordinates: Vec<String> = items.iter().map(|it| it.coordinates.clone()).collect();

    Ok(ManualParseResponse {
        success: true,
        parser: parser_used.to_string(),
        base_code,
        fir,
        time: time_str,
        schedule,
        altitude,
        source_type: source_type.to_string(),
        count: items.len(),
        geometry: geometries.clone(),
        coordinates,
        areas: geometries,
        items,
    })
}

/// Merge multiple source datasets with EXCLUDE_RECTS filtering (for aviation sources),
/// cross-source spatial+temporal deduplication, window clustering, and altitude extraction.
pub fn aggregate_fetch_results(
    aviation_sources: Vec<(&str, ColumnarResult)>,
    maritime_sources: Vec<(&str, ColumnarResult)>,
    exclude_rects: &[ExcludeRect],
    errors: HashMap<String, String>,
    cache_flags: &[bool],
    kernel_missing: bool,
    logs: &LogCapture,
) -> Value {
    let mut codes: Vec<String> = Vec::new();
    let mut coordinates: Vec<String> = Vec::new();
    let mut geometries: Vec<Option<AreaGeometry>> = Vec::new();
    let mut times: Vec<String> = Vec::new();
    let mut platids: Vec<String> = Vec::new();
    let mut rawmessages: Vec<String> = Vec::new();
    let mut sources: Vec<String> = Vec::new();

    // Tuple: (coords, time, source, code)
    let mut added_entries: Vec<(String, String, String, String)> = Vec::new();
    let mut source_num = 0usize;

    for (provider, data) in aviation_sources {
        if data.code.is_empty() {
            continue;
        }
        source_num += 1;
        let mut kept = 0usize;
        for i in 0..data.code.len() {
            let code = &data.code[i];
            let coords = &data.coordinates[i];
            let time_s = &data.time[i];
            let tid = data.transid.get(i).cloned().unwrap_or_default();
            let raw = data.rawmessage.get(i).cloned().unwrap_or_default();
            let src = data
                .source
                .get(i)
                .cloned()
                .unwrap_or_else(|| provider.to_string());
            let geom = data.geometry.get(i).cloned().flatten();

            if is_excluded_by_rects(coords, exclude_rects) {
                continue;
            }
            kept += 1;
            let mut is_dup = false;
            for existing in &added_entries {
                if should_deduplicate(
                    &existing.0,
                    &existing.1,
                    &existing.3,
                    coords,
                    time_s,
                    code,
                    0.8,
                    0.6,
                ) {
                    is_dup = true;
                    logs.info(format!("[去重] {code} 被 {} 覆盖", existing.3));
                    break;
                }
            }
            if !is_dup {
                codes.push(code.clone());
                coordinates.push(coords.clone());
                geometries.push(geom);
                times.push(time_s.clone());
                platids.push(tid);
                rawmessages.push(raw);
                sources.push(src.clone());
                added_entries.push((coords.clone(), time_s.clone(), src, code.clone()));
            }
        }
        logs.info(format!("[进度] 来源 {source_num}: {provider}, 有效落区 {kept} 条"));
    }

    for (provider, data) in maritime_sources {
        if data.code.is_empty() {
            continue;
        }
        source_num += 1;
        let count = data.code.len();
        for i in 0..count {
            let code = &data.code[i];
            let coords = &data.coordinates[i];
            let time_s = &data.time[i];
            let tid = data.transid.get(i).cloned().unwrap_or_default();
            let raw = data.rawmessage.get(i).cloned().unwrap_or_default();
            let src = data
                .source
                .get(i)
                .cloned()
                .unwrap_or_else(|| provider.to_string());
            let geom = data.geometry.get(i).cloned().flatten();

            let mut is_dup = false;
            for existing in &added_entries {
                if should_deduplicate(
                    &existing.0,
                    &existing.1,
                    &existing.3,
                    coords,
                    time_s,
                    code,
                    0.8,
                    0.6,
                ) {
                    is_dup = true;
                    logs.info(format!("[去重] {code} 被 {} 覆盖", existing.3));
                    break;
                }
            }
            if !is_dup {
                codes.push(code.clone());
                coordinates.push(coords.clone());
                geometries.push(geom);
                times.push(time_s.clone());
                platids.push(tid);
                rawmessages.push(raw);
                sources.push(src.clone());
                added_entries.push((coords.clone(), time_s.clone(), src, code.clone()));
            }
        }
        logs.info(format!("[进度] 来源 {source_num}: {provider}, 获取 {count} 条海警"));
    }

    let from_cache = !cache_flags.is_empty() && cache_flags.iter().all(|&b| b);
    let num = codes.len();
    let classify = classify_data(&codes, &times);
    let altitude = extract_altitude(&rawmessages);

    logs.info(format!(
        "[进度] 态势聚合完成：{} 个发射窗口组 · {num} 片落区",
        classify.len()
    ));

    let mut out = Map::new();
    out.insert("CODE".into(), json!(codes));
    out.insert("COORDINATES".into(), json!(coordinates));
    out.insert("GEOMETRY".into(), json!(geometries));
    out.insert("TIME".into(), json!(times));
    out.insert("PLATID".into(), json!(platids));
    out.insert("ALTITUDE".into(), json!(altitude));
    out.insert("RAWMESSAGE".into(), json!(rawmessages));
    out.insert("SOURCE".into(), json!(sources));
    out.insert("CLASSIFY".into(), Value::Object(classify));
    out.insert("NUM".into(), json!(num));
    out.insert("FROM_CACHE".into(), json!(from_cache));
    out.insert("KERNEL_MISSING".into(), json!(kernel_missing));
    if !errors.is_empty() {
        out.insert("ERRORS".into(), json!(errors));
    }
    Value::Object(out)
}
