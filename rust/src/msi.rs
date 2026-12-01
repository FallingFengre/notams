//! Exact port of `service/fetch/MSI_NAV_SEARCH.py` (NGA MSI maritime warnings,
//! per-area time binding, and unversioned/v2/v3/v4 disk cache re-parsing).

use crate::area_geometry::{boundary_sections, parse_areas, published_coordinate_regex};
use crate::aviation_parser::ColumnarResult;
use chrono::{Datelike, Duration, NaiveDate, NaiveDateTime, Timelike};
use fancy_regex::Regex;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

pub const CACHE_GEOMETRY_VERSION: i64 = 4;

const MONTHS: [(&str, u32); 12] = [
    ("JAN", 1),
    ("FEB", 2),
    ("MAR", 3),
    ("APR", 4),
    ("MAY", 5),
    ("JUN", 6),
    ("JUL", 7),
    ("AUG", 8),
    ("SEP", 9),
    ("OCT", 10),
    ("NOV", 11),
    ("DEC", 12),
];

const BLACKLIST_AREAS: &[&[&str]] = &[&[
    "S085300E0922800",
    "S074600E0892700",
    "S301200E0610900",
    "S404500W0022100",
    "S425600W0022400",
    "S321600E0631000",
]];

fn month_num(s: &str) -> Option<u32> {
    let up = s.to_ascii_uppercase();
    MONTHS.iter().find(|(m, _)| *m == up).map(|(_, n)| *n)
}

fn month_name(m: u32) -> &'static str {
    MONTHS
        .get((m.saturating_sub(1)) as usize)
        .map(|(name, _)| *name)
        .unwrap_or("JAN")
}

struct MsiPatterns {
    spaces: Regex,
    ddm_coord: Regex,
    daily_prefix: Regex,
    daily_reversed: Regex,
    daily_full: Regex,
    main_window: Regex,
    alternate: Regex,
    daily_alt: Regex,
    alt_pairs: Regex,
    area_prep_end: Regex,
    clause_sched: Regex,
    sched_start: Regex,
    hours_only: Regex,
    prefix_daily_hdr: Regex,
    area_with_time: Regex,
    old_format: Regex,
    simple_area: Regex,
    area_suffix: Regex,
    stored_year: Regex,
}

fn patterns() -> &'static MsiPatterns {
    static P: OnceLock<MsiPatterns> = OnceLock::new();
    P.get_or_init(|| {
        let prep = r"\b(?:IN|WITHIN)\b";
        let sched = r"\b(?:DAILY|\d{4}(?:\d{2})?Z)\b";
        MsiPatterns {
            spaces: Regex::new(r"\s+").unwrap(),
            ddm_coord: Regex::new(
                r"(\d{1,2})-(\d{2})\.(\d{2})([NS])\s+(\d{2,3})-(\d{2})\.(\d{2})([EW])",
            )
            .unwrap(),
            daily_prefix: Regex::new(
                r"(?i)DAILY\s+(\d{1,2})\s+([A-Z]{3})\s+THRU\s+(\d{1,2})\s+([A-Z]{3})(?:\s+(\d{2}))?:?\s*(\d{4})Z\s+TO\s+(\d{4})Z",
            )
            .unwrap(),
            daily_reversed: Regex::new(
                r"(?i)(\d{4})Z\s+TO\s+(\d{4})Z\s+DAILY\s+(\d{1,2})\s+THRU\s+(\d{1,2})\s+([A-Z]{3})(?:\s+(\d{2}))?",
            )
            .unwrap(),
            daily_full: Regex::new(
                r"(?i)(\d{4})Z\s+TO\s+(\d{4})Z\s+DAILY\s+(\d{1,2})\s+([A-Z]{3})\s+THRU\s+(\d{1,2})\s+([A-Z]{3})(?:\s+(\d{2}))?",
            )
            .unwrap(),
            main_window: Regex::new(r"(?i)(\d{6})Z\s+TO\s+(\d{6})Z\s+([A-Z]{3})(?:\s+(\d{2}))?")
                .unwrap(),
            alternate: Regex::new(r"(?is)ALTERNATE\s+(.+?)(?:\d+\.\s|CANCEL|$)").unwrap(),
            daily_alt: Regex::new(
                r"(?i)(\d{4})Z\s+TO\s+(\d{4})Z\s+DAILY\s+(\d{1,2})\s+THRU\s+(\d{1,2})\s+([A-Z]{3})(?:\s+(\d{2}))?",
            )
            .unwrap(),
            alt_pairs: Regex::new(
                r"(?i)(\d{6})Z\s+TO\s+(\d{6})Z(?:[,\s]+(?:AND\s+)?)?([A-Z]{3})?(?:\s+(\d{2}))?",
            )
            .unwrap(),
            area_prep_end: Regex::new(&format!(r"{prep}\s*$")).unwrap(),
            clause_sched: Regex::new(&format!(r"[.;]\s*(?={sched})")).unwrap(),
            sched_start: Regex::new(sched).unwrap(),
            hours_only: Regex::new(r"\b\d{4}Z\s+TO\s+\d{4}Z\b").unwrap(),
            prefix_daily_hdr: Regex::new(
                r"(?i)(DAILY\s+\d{1,2}\s+[A-Z]{3}\s+THRU\s+\d{1,2}\s+[A-Z]{3}(?:\s+\d{2})?):",
            )
            .unwrap(),
            area_with_time: Regex::new(&format!(
                r"(?is)[A-Z]\.\s+(\d{{4}}Z\s+TO\s+\d{{4}}Z)\s+{prep}\s+AREAS?\s+BOUND\s+BY\s+((?:\d{{1,2}}-\d{{2}}\.\d{{2}}[NS]\s+\d{{2,3}}-\d{{2}}\.\d{{2}}[EW][,.\s]*)+)"
            ))
            .unwrap(),
            old_format: Regex::new(&format!(
                r"(?is)[A-Z]\.\s+(.+?{prep}\s+AREAS?\s+BOUND\s+BY\s+)((?:\d{{1,2}}-\d{{2}}\.\d{{2}}[NS]\s+\d{{2,3}}-\d{{2}}\.\d{{2}}[EW][,.\s]*)+)"
            ))
            .unwrap(),
            simple_area: Regex::new(
                r"(?i)[A-Z]\.\s+((?:\d{1,2}-\d{2}\.\d{2}[NS]\s+\d{2,3}-\d{2}\.\d{2}[EW][,.\s]*)+)",
            )
            .unwrap(),
            area_suffix: Regex::new(r" AREA \d+$").unwrap(),
            stored_year: Regex::new(r"\b(\d{4}) UNTIL\b").unwrap(),
        }
    })
}

fn preprocess_text(text: &str) -> String {
    patterns().spaces.replace_all(text, " ").trim().to_string()
}

fn format_window(start_dt: NaiveDateTime, end_dt: NaiveDateTime) -> String {
    let fmt = |dt: NaiveDateTime| {
        format!(
            "{:02} {} {:02}:{:02} {}",
            dt.day(),
            month_name(dt.month()),
            dt.hour(),
            dt.minute(),
            dt.year()
        )
    };
    format!("{} UNTIL {}", fmt(start_dt), fmt(end_dt))
}

fn make_dt(y: i32, m: u32, d: u32, h: u32, min: u32) -> Option<NaiveDateTime> {
    NaiveDate::from_ymd_opt(y, m, d)?.and_hms_opt(h, min, 0)
}

pub fn parse_coordinates_msi(text: &str) -> Vec<String> {
    let p = patterns();
    let mut coords = Vec::new();
    for cap in p.ddm_coord.captures_iter(text).flatten() {
        let lat_deg: i32 = cap[1].parse().unwrap_or(0);
        let lat_min: i32 = cap[2].parse().unwrap_or(0);
        let lat_dec: i32 = cap[3].parse().unwrap_or(0);
        let lat_dir = &cap[4];
        let lon_deg: i32 = cap[5].parse().unwrap_or(0);
        let lon_min: i32 = cap[6].parse().unwrap_or(0);
        let lon_dec: i32 = cap[7].parse().unwrap_or(0);
        let lon_dir = &cap[8];

        let lat_sec = ((lat_dec as f64) * 60.0 / 100.0).round_ties_even() as i32;
        let lon_sec = ((lon_dec as f64) * 60.0 / 100.0).round_ties_even() as i32;
        coords.push(format!(
            "{lat_dir}{lat_deg:02}{lat_min:02}{lat_sec:02}{lon_dir}{lon_deg:03}{lon_min:02}{lon_sec:02}"
        ));
    }
    coords
}

pub fn check_against_blacklist(coords: &[String]) -> bool {
    if coords.len() < 3 {
        return false;
    }
    for bl in BLACKLIST_AREAS {
        if bl.len() < 3 {
            continue;
        }
        let matches = coords
            .iter()
            .filter(|c| bl.contains(&c.as_str()))
            .count();
        if (matches as f64 / coords.len() as f64) > 0.5 {
            return true;
        }
    }
    false
}

pub fn parse_time_segment(time_text: &str, base_year: i32) -> Vec<String> {
    let p = patterns();
    let cleaned = preprocess_text(time_text);
    let mut windows = Vec::new();

    if let Ok(Some(c)) = p.daily_prefix.captures(&cleaned) {
        let sd: u32 = c[1].parse().unwrap_or(1);
        let sm = month_num(&c[2]).unwrap_or(1);
        let ed: u32 = c[3].parse().unwrap_or(1);
        let em = month_num(&c[4]).unwrap_or(sm);
        let ys = c.get(5).map(|m| m.as_str());
        let st = &c[6];
        let et = &c[7];
        let (sh, smin): (u32, u32) = (st[..2].parse().unwrap_or(0), st[2..].parse().unwrap_or(0));
        let (eh, emin): (u32, u32) = (et[..2].parse().unwrap_or(0), et[2..].parse().unwrap_or(0));

        let (sy, ey) = if let Some(y_str) = ys {
            let ey = 2000 + y_str.parse::<i32>().unwrap_or(0);
            let sy = if em < sm { ey - 1 } else { ey };
            (sy, ey)
        } else {
            let ey = if em < sm { base_year + 1 } else { base_year };
            (base_year, ey)
        };
        if let (Some(mut cur), Some(end_d)) =
            (NaiveDate::from_ymd_opt(sy, sm, sd), NaiveDate::from_ymd_opt(ey, em, ed))
        {
            while cur <= end_d {
                if let (Some(sdt), Some(mut edt)) =
                    (cur.and_hms_opt(sh, smin, 0), cur.and_hms_opt(eh, emin, 0))
                {
                    if edt <= sdt {
                        edt += Duration::days(1);
                    }
                    windows.push(format_window(sdt, edt));
                }
                cur += Duration::days(1);
            }
        }
        if !windows.is_empty() {
            return windows;
        }
    }

    if let Ok(Some(c)) = p.daily_reversed.captures(&cleaned) {
        let st = &c[1];
        let et = &c[2];
        let sd: u32 = c[3].parse().unwrap_or(1);
        let ed: u32 = c[4].parse().unwrap_or(1);
        let m = month_num(&c[5]).unwrap_or(12);
        let year = c
            .get(6)
            .and_then(|y| y.as_str().parse::<i32>().ok())
            .map(|y| 2000 + y)
            .unwrap_or(base_year);
        let (sh, smin): (u32, u32) = (st[..2].parse().unwrap_or(0), st[2..].parse().unwrap_or(0));
        let (eh, emin): (u32, u32) = (et[..2].parse().unwrap_or(0), et[2..].parse().unwrap_or(0));
        for day in sd..=ed {
            if let (Some(sdt), Some(mut edt)) =
                (make_dt(year, m, day, sh, smin), make_dt(year, m, day, eh, emin))
            {
                if edt <= sdt {
                    edt += Duration::days(1);
                }
                windows.push(format_window(sdt, edt));
            }
        }
        if !windows.is_empty() {
            return windows;
        }
    }

    if let Ok(Some(c)) = p.daily_full.captures(&cleaned) {
        let st = &c[1];
        let et = &c[2];
        let sd: u32 = c[3].parse().unwrap_or(1);
        let sm = month_num(&c[4]).unwrap_or(1);
        let ed: u32 = c[5].parse().unwrap_or(1);
        let em = month_num(&c[6]).unwrap_or(sm);
        let ys = c.get(7).map(|m| m.as_str());
        let (sh, smin): (u32, u32) = (st[..2].parse().unwrap_or(0), st[2..].parse().unwrap_or(0));
        let (eh, emin): (u32, u32) = (et[..2].parse().unwrap_or(0), et[2..].parse().unwrap_or(0));

        let (sy, ey) = if let Some(y_str) = ys {
            let ey = 2000 + y_str.parse::<i32>().unwrap_or(0);
            let sy = if em < sm { ey - 1 } else { ey };
            (sy, ey)
        } else {
            let ey = if em < sm { base_year + 1 } else { base_year };
            (base_year, ey)
        };
        if let (Some(mut cur), Some(end_d)) =
            (NaiveDate::from_ymd_opt(sy, sm, sd), NaiveDate::from_ymd_opt(ey, em, ed))
        {
            while cur <= end_d {
                if let (Some(sdt), Some(mut edt)) =
                    (cur.and_hms_opt(sh, smin, 0), cur.and_hms_opt(eh, emin, 0))
                {
                    if edt <= sdt {
                        edt += Duration::days(1);
                    }
                    windows.push(format_window(sdt, edt));
                }
                cur += Duration::days(1);
            }
        }
        if !windows.is_empty() {
            return windows;
        }
    }

    let mut current_month: Option<u32> = None;
    let mut current_year = base_year;
    if let Ok(Some(c)) = p.main_window.captures(&cleaned) {
        let sc = &c[1];
        let ec = &c[2];
        let m = month_num(&c[3]).unwrap_or(12);
        current_month = Some(m);
        if let Some(y_str) = c.get(4) {
            if let Ok(y) = y_str.as_str().parse::<i32>() {
                current_year = 2000 + y;
            }
        }
        let sd: u32 = sc[0..2].parse().unwrap_or(1);
        let sh: u32 = sc[2..4].parse().unwrap_or(0);
        let smin: u32 = sc[4..6].parse().unwrap_or(0);
        let ed: u32 = ec[0..2].parse().unwrap_or(1);
        let eh: u32 = ec[2..4].parse().unwrap_or(0);
        let emin: u32 = ec[4..6].parse().unwrap_or(0);
        if let (Some(sdt), Some(mut edt)) = (
            make_dt(current_year, m, sd, sh, smin),
            make_dt(current_year, m, ed, eh, emin),
        ) {
            if edt <= sdt {
                if ed < sd {
                    let nm = if m < 12 { m + 1 } else { 1 };
                    let ny = if m == 12 { current_year + 1 } else { current_year };
                    if let Some(next_edt) = make_dt(ny, nm, ed, eh, emin) {
                        edt = next_edt;
                    }
                } else {
                    edt += Duration::days(1);
                }
            }
            windows.push(format_window(sdt, edt));
        }
    }

    if let Ok(Some(ac)) = p.alternate.captures(&cleaned) {
        let alt_text = &ac[1];
        if let Ok(Some(dc)) = p.daily_alt.captures(alt_text) {
            let st = &dc[1];
            let et = &dc[2];
            let sd: u32 = dc[3].parse().unwrap_or(1);
            let ed: u32 = dc[4].parse().unwrap_or(1);
            let m = month_num(&dc[5]).unwrap_or(current_month.unwrap_or(12));
            let year = dc
                .get(6)
                .and_then(|y| y.as_str().parse::<i32>().ok())
                .map(|y| 2000 + y)
                .unwrap_or(current_year);
            let (sh, smin): (u32, u32) = (st[..2].parse().unwrap_or(0), st[2..].parse().unwrap_or(0));
            let (eh, emin): (u32, u32) = (et[..2].parse().unwrap_or(0), et[2..].parse().unwrap_or(0));
            for day in sd..=ed {
                if let (Some(sdt), Some(mut edt)) =
                    (make_dt(year, m, day, sh, smin), make_dt(year, m, day, eh, emin))
                {
                    if edt <= sdt {
                        edt += Duration::days(1);
                    }
                    windows.push(format_window(sdt, edt));
                }
            }
        } else {
            let pairs: Vec<(String, String, Option<String>, Option<String>)> = p
                .alt_pairs
                .captures_iter(alt_text)
                .flatten()
                .map(|c| {
                    (
                        c[1].to_string(),
                        c[2].to_string(),
                        c.get(3).map(|m| m.as_str().to_string()),
                        c.get(4).map(|m| m.as_str().to_string()),
                    )
                })
                .collect();
            let mut month_info: HashMap<usize, (u32, i32)> = HashMap::new();
            let mut last_m = current_month.unwrap_or(12);
            let mut last_y = current_year;
            for (i, (_, _, mon, yr)) in pairs.iter().enumerate() {
                if let Some(m_str) = mon {
                    let m = month_num(m_str).unwrap_or(last_m);
                    let y = yr
                        .as_deref()
                        .and_then(|s| s.parse::<i32>().ok())
                        .map(|n| 2000 + n)
                        .unwrap_or(current_year);
                    month_info.insert(i, (m, y));
                }
            }
            for i in (0..pairs.len()).rev() {
                if let Some(&(m, y)) = month_info.get(&i) {
                    last_m = m;
                    last_y = y;
                } else {
                    month_info.insert(i, (last_m, last_y));
                }
            }
            for (i, (sc, ec, _, _)) in pairs.iter().enumerate() {
                let (m, y) = month_info
                    .get(&i)
                    .copied()
                    .unwrap_or((current_month.unwrap_or(12), current_year));
                let sd: u32 = sc[0..2].parse().unwrap_or(1);
                let sh: u32 = sc[2..4].parse().unwrap_or(0);
                let smin: u32 = sc[4..6].parse().unwrap_or(0);
                let ed: u32 = ec[0..2].parse().unwrap_or(1);
                let eh: u32 = ec[2..4].parse().unwrap_or(0);
                let emin: u32 = ec[4..6].parse().unwrap_or(0);
                if let (Some(sdt), Some(mut edt)) =
                    (make_dt(y, m, sd, sh, smin), make_dt(y, m, ed, eh, emin))
                {
                    if edt <= sdt {
                        if ed < sd {
                            let nm = if m < 12 { m + 1 } else { 1 };
                            let ny = if m == 12 { y + 1 } else { y };
                            if let Some(next_edt) = make_dt(ny, nm, ed, eh, emin) {
                                edt = next_edt;
                            }
                        } else {
                            edt += Duration::days(1);
                        }
                    }
                    windows.push(format_window(sdt, edt));
                }
            }
        }
    }

    windows
}

fn published_areas_with_time(
    mut sections: Vec<String>,
    base_year: i32,
    daily_prefix: Option<&str>,
) -> Vec<(usize, Vec<String>, Option<String>)> {
    let p = patterns();
    let coord_re = published_coordinate_regex();

    for i in 1..sections.len() {
        let previous = sections[i - 1].clone();
        if !p.area_prep_end.is_match(&previous).unwrap_or(false) {
            continue;
        }
        let last_vertex = coord_re
            .find_iter(&previous)
            .flatten()
            .map(|m| m.end())
            .max()
            .unwrap_or(0);
        let trailing = &previous[last_vertex..];
        let clause = p
            .clause_sched
            .find_iter(trailing)
            .flatten()
            .map(|m| m.end())
            .max()
            .unwrap_or(0);
        if let Ok(Some(start)) = p.sched_start.find(&trailing[clause..]) {
            let cut = last_vertex + clause + start.start();
            sections[i - 1] = previous[..cut].to_string();
            sections[i] = format!("{} {}", &previous[cut..], sections[i]);
        }
    }

    let mut schedules: Vec<Vec<String>> = Vec::with_capacity(sections.len());
    for section in &sections {
        let mut windows = parse_time_segment(section, base_year);
        if windows.is_empty() {
            if let Some(prefix) = daily_prefix {
                if let Ok(Some(hours)) = p.hours_only.find(section) {
                    windows = parse_time_segment(&format!("{prefix}: {}", hours.as_str()), base_year);
                }
            }
        }
        schedules.push(windows);
    }

    let distinct: HashSet<Vec<String>> = schedules
        .iter()
        .filter(|s| !s.is_empty())
        .cloned()
        .collect();
    let mut common: Vec<String> = if sections.len() > 1 {
        schedules[0].clone()
    } else {
        Vec::new()
    };
    if common.is_empty() && distinct.len() == 1 {
        common = distinct.into_iter().next().unwrap();
    }

    let mut areas = Vec::new();
    for (section, schedule) in sections.iter().zip(schedules.iter()) {
        if let Ok(geoms) = parse_areas(section, false) {
            for geom in geoms {
                let coords: Vec<String> = geom
                    .coordinates()
                    .split('-')
                    .map(|s| s.to_string())
                    .collect();
                if !check_against_blacklist(&coords) {
                    let eff = if !schedule.is_empty() {
                        schedule
                    } else {
                        &common
                    };
                    let time_str = if eff.is_empty() {
                        None
                    } else {
                        Some(eff.join(";"))
                    };
                    areas.push((areas.len() + 1, coords, time_str));
                }
            }
        }
    }
    areas
}

pub fn extract_areas_with_time(
    msg_text: &str,
    base_year: i32,
) -> Vec<(usize, Vec<String>, Option<String>)> {
    let p = patterns();
    let prefix_daily = p
        .prefix_daily_hdr
        .captures(msg_text)
        .ok()
        .flatten()
        .and_then(|c| c.get(1).map(|m| m.as_str().to_string()));

    let sections = boundary_sections(msg_text);
    if sections.len() > 1 {
        return published_areas_with_time(sections, base_year, prefix_daily.as_deref());
    }

    let mut areas = Vec::new();
    let mut counter = 1usize;

    let area_time_hits: Vec<(String, String)> = p
        .area_with_time
        .captures_iter(msg_text)
        .flatten()
        .map(|c| (c[1].to_string(), c[2].to_string()))
        .collect();
    if !area_time_hits.is_empty() {
        for (time_sec, coord_txt) in area_time_hits {
            let coords = parse_coordinates_msi(&coord_txt);
            if coords.len() >= 3 && !check_against_blacklist(&coords) {
                let full_t = match prefix_daily {
                    Some(ref pref) => format!("{pref}: {time_sec}"),
                    None => time_sec,
                };
                let tw = parse_time_segment(&full_t, base_year);
                let ts = if tw.is_empty() {
                    None
                } else {
                    Some(tw.join(";"))
                };
                areas.push((counter, coords, ts));
                counter += 1;
            }
        }
        if !areas.is_empty() {
            return areas;
        }
    }

    let old_hits: Vec<(String, String)> = p
        .old_format
        .captures_iter(msg_text)
        .flatten()
        .map(|c| (c[1].to_string(), c[2].to_string()))
        .collect();
    if !old_hits.is_empty() {
        for (time_sec, coord_txt) in old_hits {
            let coords = parse_coordinates_msi(&coord_txt);
            if coords.len() >= 3 && !check_against_blacklist(&coords) {
                let tw = parse_time_segment(&time_sec, base_year);
                let ts = if tw.is_empty() {
                    None
                } else {
                    Some(tw.join(";"))
                };
                areas.push((counter, coords, ts));
                counter += 1;
            }
        }
        if !areas.is_empty() {
            return areas;
        }
    }

    let simple_hits: Vec<String> = p
        .simple_area
        .captures_iter(msg_text)
        .flatten()
        .map(|c| c[1].to_string())
        .collect();
    if !simple_hits.is_empty() {
        let overall = parse_time_segment(msg_text, base_year);
        let overall_s = if overall.is_empty() {
            None
        } else {
            Some(overall.join(";"))
        };
        for coord_txt in simple_hits {
            let coords = parse_coordinates_msi(&coord_txt);
            if coords.len() >= 3 && !check_against_blacklist(&coords) {
                areas.push((counter, coords, overall_s.clone()));
                counter += 1;
            }
        }
        if !areas.is_empty() {
            return areas;
        }
    }

    published_areas_with_time(sections, base_year, prefix_daily.as_deref())
}

/// Re-parse legacy unversioned / v2 / v3 `msi_result.json` caches (or return v4 directly).
pub fn read_cached_msi_areas(cache_json: &Value, fallback_year: i32) -> Option<ColumnarResult> {
    let p = patterns();
    let data = cache_json.get("data")?;
    let get_str_vec = |k: &str| -> Vec<String> {
        data.get(k)
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .map(|item| item.as_str().unwrap_or("").to_string())
                    .collect()
            })
            .unwrap_or_default()
    };

    let codes = get_str_vec("CODE");
    let coords = get_str_vec("COORDINATES");
    let times = get_str_vec("TIME");
    let transids = get_str_vec("TRANSID");
    let raws = get_str_vec("RAWMESSAGE");
    let sources = get_str_vec("SOURCE");

    if cache_json.get("geometry_version").and_then(|v| v.as_i64()) == Some(CACHE_GEOMETRY_VERSION) {
        let n = codes.len();
        return Some(ColumnarResult {
            code: codes,
            coordinates: coords,
            geometry: vec![None; n],
            time: times,
            transid: transids,
            rawmessage: raws,
            source: sources,
            from_cache: Some(true),
            kernel_missing: None,
            errors: None,
        });
    }

    let mut result = ColumnarResult {
        from_cache: Some(true),
        ..Default::default()
    };
    let mut rebuilt: HashSet<(String, String, String)> = HashSet::new();

    for i in 0..codes.len() {
        let code = codes.get(i).cloned().unwrap_or_default();
        let coord = coords.get(i).cloned().unwrap_or_default();
        let time = times.get(i).cloned().unwrap_or_default();
        let transid = transids.get(i).cloned().unwrap_or_default();
        let raw = raws.get(i).cloned().unwrap_or_default();
        let src = sources
            .get(i)
            .cloned()
            .unwrap_or_else(|| "MSI_NAV".to_string());

        let base_code = p.area_suffix.replace(&code, "").into_owned();
        let notice_key = (transid.clone(), base_code.clone(), raw.clone());
        if rebuilt.contains(&notice_key) {
            continue;
        }

        if !raw.is_empty() && boundary_sections(&raw).len() > 1 {
            let base_year = p
                .stored_year
                .captures(&time)
                .ok()
                .flatten()
                .and_then(|c| c.get(1)?.as_str().parse::<i32>().ok())
                .unwrap_or(fallback_year);
            let parsed: Vec<_> = extract_areas_with_time(&raw, base_year)
                .into_iter()
                .filter(|(_, _, t)| t.is_some())
                .collect();
            if !parsed.is_empty() {
                let multi = parsed.len() > 1;
                for (num, pts, win) in parsed {
                    result.code.push(if multi {
                        format!("{base_code} AREA {num}")
                    } else {
                        base_code.clone()
                    });
                    result.coordinates.push(pts.join("-"));
                    result.geometry.push(None);
                    result.time.push(win.unwrap_or_default());
                    result.transid.push(transid.clone());
                    result.rawmessage.push(raw.clone());
                    result.source.push("MSI_NAV".to_string());
                }
                rebuilt.insert(notice_key);
                continue;
            }
        }

        result.code.push(code);
        result.coordinates.push(coord);
        result.geometry.push(None);
        result.time.push(time);
        result.transid.push(transid);
        result.rawmessage.push(raw);
        result.source.push(src);
    }
    Some(result)
}

pub fn parse_cancel_time(msg_text: &str) -> Option<NaiveDateTime> {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        regex::Regex::new(r"(?i)CANCEL\s+THIS\s+MSG\s+(\d{2})(\d{4})Z\s+([A-Z]+)\s+(\d{2})")
            .unwrap()
    });
    let cap = re.captures(msg_text)?;
    let day: u32 = cap[1].parse().ok()?;
    let hhmm = &cap[2];
    let hour: u32 = hhmm[0..2].parse().ok()?;
    let minute: u32 = hhmm[2..4].parse().ok()?;
    let month = month_num(&cap[3]).unwrap_or(1);
    let year = 2000 + cap[4].parse::<i32>().ok()?;
    make_dt(year, month, day, hour, minute)
}

pub fn parse_msg_code(msg_text: &str, msg_type: &str) -> String {
    let pat = format!(
        r"(?i)({}\s+\d+/\d+(?:\([A-Z0-9]+\))?)",
        regex::escape(msg_type)
    );
    if let Ok(re) = regex::Regex::new(&pat) {
        if let Some(cap) = re.captures(msg_text) {
            return cap[1].trim().to_string();
        }
    }
    static RE2: OnceLock<regex::Regex> = OnceLock::new();
    let re2 = RE2
        .get_or_init(|| regex::Regex::new(r"([A-Z]+\s+[IVX]*\s*\d+/\d+(?:\([A-Z0-9]+\))?)").unwrap());
    if let Some(cap) = re2.captures(msg_text) {
        return cap[1].trim().to_string();
    }
    msg_type.to_string()
}

pub fn get_base_year(created_on: &str) -> i32 {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r"(\d{4})$").unwrap());
    re.captures(created_on)
        .and_then(|c| c[1].parse::<i32>().ok())
        .unwrap_or(2025)
}

/// Live + disk-cached MSI fetcher matching `MSI_NAV_SEARCH.py::MSI_NAV_SEARCH`.
pub async fn fetch_msi_with_cache(
    nav_areas: &[String],
    dnc_regions: &[String],
    ttl_secs: u64,
    force_refresh: bool,
    logs: &crate::logs::LogCapture,
) -> ColumnarResult {
    use chrono::{Local, Utc};
    use std::fs;
    use std::time::Duration as StdDuration;

    logs.info("[进度] 开始爬取U.S. Maritime Administration海警...");
    let cache_path = crate::paths::get_cache_path("msi_result.json");
    let now_local = Local::now().naive_local();

    if !force_refresh && cache_path.exists() {
        if let Ok(text) = fs::read_to_string(&cache_path) {
            if let Ok(cache_val) = serde_json::from_str::<Value>(&text) {
                let ts_str = cache_val
                    .get("timestamp")
                    .and_then(|v| v.as_str())
                    .unwrap_or("2000-01-01T00:00:00");
                let parsed_ts = NaiveDateTime::parse_from_str(ts_str, "%Y-%m-%dT%H:%M:%S%.f")
                    .or_else(|_| NaiveDateTime::parse_from_str(ts_str, "%Y-%m-%dT%H:%M:%S"));
                if let Ok(cache_dt) = parsed_ts {
                    let age = (now_local - cache_dt).num_seconds();
                    if age >= 0 && (age as u64) < ttl_secs {
                        logs.info(format!("[进度] 使用缓存数据（缓存时间: {ts_str}）"));
                        if let Some(restored) = read_cached_msi_areas(&cache_val, cache_dt.year()) {
                            logs.info(format!(
                                "[进度] U.S. Maritime Administration海警爬取完成，获取 {} 条有效海警",
                                restored.code.len()
                            ));
                            return restored;
                        }
                    }
                }
            }
        }
    }

    let mut urls = Vec::new();
    for area in nav_areas {
        urls.push(format!(
            "https://msi.nga.mil/api/publications/smaps?navArea={area}&status=active&category=14&output=html"
        ));
    }
    for reg in dnc_regions {
        urls.push(format!(
            "https://msi.nga.mil/queryResults?publications/smaps?dncRegion={reg}&status=active&category=14&output=html"
        ));
    }

    let client = match reqwest::Client::builder()
        .timeout(StdDuration::from_secs(20))
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            logs.error(format!("[错误] MSI HTTP 客户端初始化失败: {e}"));
            return ColumnarResult::default();
        }
    };

    let mut result = ColumnarResult {
        from_cache: Some(false),
        ..Default::default()
    };
    let now_utc = Utc::now().naive_utc();

    let mut tasks = Vec::new();
    for url in urls {
        let cli = client.clone();
        tasks.push(tokio::spawn(async move {
            for _attempt in 0..3 {
                if let Ok(resp) = cli
                    .get(&url)
                    .header("Accept", "application/json, text/plain, */*")
                    .header("Accept-Language", "en-US,en;q=0.9")
                    .send()
                    .await
                {
                    if resp.status().as_u16() == 200 {
                        if let Ok(val) = resp.json::<Value>().await {
                            return Some((url, val));
                        }
                    }
                }
            }
            None
        }));
    }

    for task in tasks {
        if let Ok(Some((_url, data))) = task.await {
            let Some(smaps) = data.get("smaps").and_then(|v| v.as_array()) else {
                continue;
            };
            for smap in smaps {
                let category = smap.get("category").and_then(|v| v.as_str()).unwrap_or("");
                if !matches!(category, "ROCKET LAUNCHING" | "SPACE DEBRIS") {
                    continue;
                }
                let msg_text = smap.get("msgText").and_then(|v| v.as_str()).unwrap_or("");
                if msg_text.is_empty() {
                    continue;
                }
                let msg_id = smap
                    .get("msgID")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let msg_type = smap.get("msgType").and_then(|v| v.as_str()).unwrap_or("");
                let created_on = smap.get("createdOn").and_then(|v| v.as_str()).unwrap_or("");

                if let Some(cancel_dt) = parse_cancel_time(msg_text) {
                    if cancel_dt < now_utc {
                        continue;
                    }
                }
                let code = parse_msg_code(msg_text, msg_type);
                let base_year = get_base_year(created_on);
                let areas: Vec<_> = extract_areas_with_time(msg_text, base_year)
                    .into_iter()
                    .filter(|(_, _, t)| t.is_some())
                    .collect();
                let multi = areas.len() > 1;
                for (num, pts, win) in areas {
                    let rec_code = if multi {
                        format!("{code} AREA {num}")
                    } else {
                        code.clone()
                    };
                    result.code.push(rec_code);
                    result.coordinates.push(pts.join("-"));
                    result.geometry.push(None);
                    result.time.push(win.unwrap_or_default());
                    result.transid.push(msg_id.clone());
                    result.rawmessage.push(msg_text.to_string());
                    result.source.push("MSI_NAV".to_string());
                }
            }
        }
    }

    logs.info(format!(
        "[进度] U.S. Maritime Administration海警爬取完成，获取 {} 条有效海警",
        result.code.len()
    ));

    let cache_payload = serde_json::json!({
        "timestamp": Local::now().naive_local().format("%Y-%m-%dT%H:%M:%S%.6f").to_string(),
        "geometry_version": CACHE_GEOMETRY_VERSION,
        "data": {
            "CODE": result.code,
            "COORDINATES": result.coordinates,
            "TIME": result.time,
            "TRANSID": result.transid,
            "RAWMESSAGE": result.rawmessage,
            "SOURCE": result.source,
        }
    });
    if let Ok(serialized) = serde_json::to_string_pretty(&cache_payload) {
        let _ = fs::write(&cache_path, serialized);
    }
    result
}
