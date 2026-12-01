//! Exact port of `service/area_geometry.py`.
//!
//! Parses published boundaries and manually pasted coordinates into map geometry:
//! polygons, explicit circles, explicit sectors, and explicit arcPaths.
//! Rejects incomplete polygons, invalid/truncated coordinates, and unsupported curves
//! without merging separate AREA/ZONE sections or guessing vertices.

use fancy_regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::OnceLock;
use unicode_normalization::UnicodeNormalization;

pub const INVALID_COORDINATE_ERR: &str = "区域边界中有无效坐标，请核对每个顶点的经纬度。";
pub const INCOMPLETE_POLYGON_ERR: &str = "区域几何不完整，每个多边形至少需要 3 个不同顶点。";
pub const UNSUPPORTED_CURVE_ERR: &str =
    "无法完整解析报文中的圆、扇形或圆弧边界，请核对原文中的圆心、半径和范围。";
pub const EARTH_RADIUS_METERS: f64 = 6_371_008.8;

const CENTRE_PAT: &str = r"CENT(?:ER|RE)(?:ED|D)?\s*(?:(?:AT|ON)\s*)?(?:POSITION\s*)?";
const RADIUS_PAT: &str = r"(?P<radius>\d+(?:\.\d+)?)\s*(?P<unit>NM|KM|M|海里|公里|千米|米)(?![A-Z])";
const DIRECTION_PAT: &str =
    r"(?P<direction>COUNTER[ -]?CLOCKWISE|ANTI[ -]?CLOCKWISE|CLOCKWISE)";

fn coordinate_pair_pattern(manual: bool) -> String {
    let component = |width: usize| -> String {
        let degrees = format!(r"\d{{{width}}}");
        let ddm = format!(r"\d{{1,{width}}}[-°]\s*\d{{1,2}}\.\d+");
        let dms = format!(r"{degrees}\s*\d{{2}}(?:\s*\d{{2}}(?:\.\d+)?)?");
        let mut forms = vec![ddm, dms];
        if manual {
            forms.push(format!(
                r#"\d{{1,{width}}}\s*[°度]\s*\d{{1,2}}\s*[′'分]\s*(?:\d{{1,2}}(?:\.\d+)?)?\s*(?:′′|[″"秒])?"#
            ));
            forms.push(format!(r"{degrees}\d{{2,}}(?:\.\d+)?"));
            forms.push(degrees);
        }
        format!("(?:{})", forms.join("|"))
    };
    let lat = component(2);
    let lon = component(3);
    let separator = if manual { r"[\s,/;、-]*" } else { r"[\s,/]*" };
    let prefix = format!(r"([NS])\s*({lat}){separator}([EW])\s*({lon})");
    let suffix = format!(r"({lat})\s*([NS]){separator}({lon})\s*([EW])");
    if manual {
        format!(r"{prefix}(?!\d|\.\d)|(?<!\d){suffix}")
    } else {
        format!(r"(?<!\d)(?:{prefix}|{suffix})(?!\d|\.\d)")
    }
}

struct CompiledPatterns {
    manual_coord_str: String,
    notice_or_route_id_str: &'static str,
    coord_run_str: &'static str,
    vertex_remainder_str: &'static str,
    orphan_number_str: &'static str,
    area_label_str: &'static str,
    curved_boundary_str: &'static str,
    circle_boundary_str: &'static str,
    sector_str: String,
    arc_str: String,
    circle_strs: Vec<String>,

    published_coord: Regex,
    manual_coord: Regex,
    notice_or_route_id: Regex,
    coord_run: Regex,
    vertex_remainder: Regex,
    orphan_number: Regex,
    point_marker: Regex,
    area_label: Regex,
    curved_boundary: Regex,
    circle_boundary: Regex,
    sector: Regex,
    arc: Regex,
    circles: Vec<Regex>,
    braces_or_percent: Regex,
    item_e_body: Regex,
    item_q_marker: Regex,
    arc_word: Regex,
    sym_minute: Regex,
    num_tokens: Regex,
}

fn patterns() -> &'static CompiledPatterns {
    static PATS: OnceLock<CompiledPatterns> = OnceLock::new();
    PATS.get_or_init(|| {
        let published_coord_str = coordinate_pair_pattern(false);
        let manual_coord_str = coordinate_pair_pattern(true);
        let notice_or_route_id_str = concat!(
            r"\b(?:[A-Z]\d{4}|(?:HYDROLANT|HYDROPAC|HYDROARC|NAVAREA\s+[IVX]+)\s+\d+)/\d{2}\b",
            r"|\b(?:RTE|ROUTE|AIRWAY)S?\s+[A-Z]{1,3}\d{1,3}[A-Z]?\b"
        );
        let coord_run_str = concat!(
            r#"(?:@\d+@|(?<![A-Z])(?:[NSEW]|X+)(?![A-Z])|\b(?:TO|AND)\b|[\d\s,;:/、°'′"″度分秒?_*–—-]"#,
            r"|(?<=[\d?_X])\.(?=[\d?_X]))+"
        );
        let vertex_remainder_str = r"[?_*X]|^(?=[\s\S]*\d)[\s\S]*(?<![A-Z])[NSEW](?![A-Z])";
        let orphan_number_str =
            r"@\d+@\s*(?:[–—、/-]|TO\b)\s*\d|\d{4,}\s*(?:[–—、/-]|\bTO)\s*@\d+@";
        let area_label_str = concat!(
            r"\b(?:AREA|ZONE)\s+(?!IS\b)[A-Z0-9]+(?:\s*[:.)]|(?=\s+(?:IS\s+)?(?:BOUND(?:ED)?\s+BY|DEFINED\s+BY|WITHIN|WI)\b))",
            r"|(?:区域|落区)\s*[一二三四五六七八九十\d]+\s*[:、.]"
        );
        let curved_boundary_str = r"\b(?:ARC|SECTOR)\b|PARTS? OF A CIRCLE";
        let circle_boundary_str = r"\b(?:CIRCLE|RADIUS)\b|半径";

        let sector_str = format!(
            r"(?:SECTOR|PARTS? OF A CIRCLE)[^@]*?{CENTRE_PAT}@(?P<center>\d+)@[^@]*?RADIUS\s*(?:OF\s*)?{RADIUS_PAT}\s+(?:FROM|FM)\s+(?P<start>\d+(?:\.\d+)?)\s*(?:DEG(?:REES?)?|°)?\s+TO\s+(?P<end>\d+(?:\.\d+)?)\s*(?:DEG(?:REES?)?|°)\s*{DIRECTION_PAT}"
        );
        let arc_str = format!(
            r"{DIRECTION_PAT}\s+(?:(?:VIA|ON)\s+)?(?:A\s+)?{RADIUS_PAT}\s+ARC\s+{CENTRE_PAT}@(?P<center>\d+)@\s*[,;]?\s*TO\s+@(?P<end>\d+)@"
        );
        let circle_strs = vec![
            format!(r"{CENTRE_PAT}@(?P<point>\d+)@[\s,]*(?:WITH\s+)?(?:A\s+)?RADIUS\s*(?:OF\s*)?{RADIUS_PAT}"),
            format!(r"{RADIUS_PAT}\s+RADIUS\s+(?:OF\s+)?(?:{CENTRE_PAT})?@(?P<point>\d+)@"),
            format!(r"@(?P<point>\d+)@\s*(?:为|作)中心[\s,]*{RADIUS_PAT}\s*(?:为|作)半径\s*(?:的)?圆"),
        ];

        let circles = circle_strs
            .iter()
            .map(|s| Regex::new(s).expect("valid circle regex"))
            .collect();

        CompiledPatterns {
            published_coord: Regex::new(&published_coord_str).unwrap(),
            manual_coord: Regex::new(&manual_coord_str).unwrap(),
            notice_or_route_id: Regex::new(notice_or_route_id_str).unwrap(),
            coord_run: Regex::new(coord_run_str).unwrap(),
            vertex_remainder: Regex::new(vertex_remainder_str).unwrap(),
            orphan_number: Regex::new(orphan_number_str).unwrap(),
            point_marker: Regex::new(r"@(\d+)@").unwrap(),
            area_label: Regex::new(area_label_str).unwrap(),
            curved_boundary: Regex::new(curved_boundary_str).unwrap(),
            circle_boundary: Regex::new(circle_boundary_str).unwrap(),
            sector: Regex::new(&sector_str).unwrap(),
            arc: Regex::new(&arc_str).unwrap(),
            circles,
            braces_or_percent: Regex::new(r"\{[^}]*\}|%[^%]*%|@").unwrap(),
            item_e_body: Regex::new(r"(?s)(?<![A-Z0-9])E\)\s*(.*?)(?=\s+[FG]\)|\s+CREATED:|\z)")
                .unwrap(),
            item_q_marker: Regex::new(r"\bQ\)").unwrap(),
            arc_word: Regex::new(r"\bARC\b").unwrap(),
            sym_minute: Regex::new(r"[′'分]").unwrap(),
            num_tokens: Regex::new(r"\d+(?:\.\d+)?").unwrap(),
            manual_coord_str,
            notice_or_route_id_str,
            coord_run_str,
            vertex_remainder_str,
            orphan_number_str,
            area_label_str,
            curved_boundary_str,
            circle_boundary_str,
            sector_str,
            arc_str,
            circle_strs,
        }
    })
}

pub fn published_coordinate_regex() -> &'static Regex {
    &patterns().published_coord
}

fn unit_to_meters(unit: &str) -> Option<f64> {
    match unit {
        "NM" | "海里" => Some(1852.0),
        "KM" | "公里" | "千米" => Some(1000.0),
        "M" | "米" => Some(1.0),
        _ => None,
    }
}

/// Exact JSON rules object injected into `index.html` for offline manual drawing.
pub fn browser_boundary_rules() -> Value {
    let p = patterns();
    let js = |s: &str| s.replace("(?P<", "(?<");
    json!({
        "areaLabel": js(p.area_label_str),
        "coordinate": js(&p.manual_coord_str),
        "curved": js(p.curved_boundary_str),
        "coordinateRun": js(p.coord_run_str),
        "vertexRemainder": js(p.vertex_remainder_str),
        "orphanNumber": js(p.orphan_number_str),
        "coordinateError": INVALID_COORDINATE_ERR,
        "noticeOrRouteId": js(p.notice_or_route_id_str),
        "polygonError": INCOMPLETE_POLYGON_ERR,
        "sector": js(&p.sector_str),
        "arc": js(&p.arc_str),
        "circle": js(p.circle_boundary_str),
        "circles": p.circle_strs.iter().map(|s| js(s)).collect::<Vec<_>>(),
        "units": {
            "NM": 1852,
            "KM": 1000,
            "M": 1,
            "海里": 1852,
            "公里": 1000,
            "千米": 1000,
            "米": 1,
        },
        "curveError": UNSUPPORTED_CURVE_ERR,
    })
}

/// Geometry representation matching the JSON objects produced by `service/area_geometry.py`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum AreaGeometry {
    #[serde(rename = "polygon")]
    Polygon {
        points: Vec<[f64; 2]>,
        coordinates: String,
    },
    #[serde(rename = "circle")]
    Circle {
        center: [f64; 2],
        #[serde(rename = "radiusMeters")]
        radius_meters: f64,
        coordinates: String,
    },
    #[serde(rename = "sector")]
    Sector {
        center: [f64; 2],
        #[serde(rename = "radiusMeters")]
        radius_meters: f64,
        #[serde(rename = "startBearing")]
        start_bearing: f64,
        #[serde(rename = "endBearing")]
        end_bearing: f64,
        direction: String,
        points: Vec<[f64; 2]>,
        vertices: Vec<[f64; 2]>,
        coordinates: String,
    },
    #[serde(rename = "arcPath")]
    ArcPath {
        center: [f64; 2],
        #[serde(rename = "radiusMeters")]
        radius_meters: f64,
        direction: String,
        points: Vec<[f64; 2]>,
        vertices: Vec<[f64; 2]>,
        coordinates: String,
    },
}

impl AreaGeometry {
    pub fn coordinates(&self) -> &str {
        match self {
            AreaGeometry::Polygon { coordinates, .. }
            | AreaGeometry::Circle { coordinates, .. }
            | AreaGeometry::Sector { coordinates, .. }
            | AreaGeometry::ArcPath { coordinates, .. } => coordinates,
        }
    }

    pub fn geometry_type(&self) -> &'static str {
        match self {
            AreaGeometry::Polygon { .. } => "polygon",
            AreaGeometry::Circle { .. } => "circle",
            AreaGeometry::Sector { .. } => "sector",
            AreaGeometry::ArcPath { .. } => "arcPath",
        }
    }
}

fn degrees(raw_token: &str, width: usize) -> Result<f64, &'static str> {
    let token: String = raw_token.split_whitespace().collect();
    let p = patterns();
    let (deg_val, min_val, sec_val): (i64, f64, f64) =
        if p.sym_minute.is_match(&token).unwrap_or(false) {
            let nums: Vec<f64> = p
                .num_tokens
                .find_iter(&token)
                .filter_map(|m| m.ok())
                .filter_map(|m| m.as_str().parse::<f64>().ok())
                .collect();
            if nums.len() < 2 {
                return Err("Invalid coordinate");
            }
            let d = nums[0] as i64;
            let m = nums[1];
            let s = nums.get(2).copied().unwrap_or(0.0);
            (d, m, s)
        } else if token.contains('-') || token.contains('°') {
            let mut parts = token.split(['-', '°']);
            let d_str = parts.next().ok_or("Invalid coordinate")?;
            let m_str = parts.next().ok_or("Invalid coordinate")?;
            let d = d_str.parse::<i64>().map_err(|_| "Invalid coordinate")?;
            let m = m_str.parse::<f64>().map_err(|_| "Invalid coordinate")?;
            (d, m, 0.0)
        } else {
            if token.len() < width {
                return Err("Invalid coordinate");
            }
            let deg_str = &token[..width];
            let rest = &token[width..];
            let d = deg_str.parse::<i64>().map_err(|_| "Invalid coordinate")?;
            let int_part = rest.split('.').next().unwrap_or("");
            if int_part.len() > 2 {
                let m = rest[..2].parse::<f64>().map_err(|_| "Invalid coordinate")?;
                let s = rest[2..].parse::<f64>().map_err(|_| "Invalid coordinate")?;
                (d, m, s)
            } else if rest.is_empty() {
                (d, 0.0, 0.0)
            } else {
                let m = rest.parse::<f64>().map_err(|_| "Invalid coordinate")?;
                (d, m, 0.0)
            }
        };

    let limit = if width == 2 { 90 } else { 180 };
    if min_val >= 60.0
        || sec_val >= 60.0
        || deg_val > limit
        || (deg_val == limit && (min_val != 0.0 || sec_val != 0.0))
    {
        return Err("Invalid coordinate");
    }
    Ok(deg_val as f64 + min_val / 60.0 + sec_val / 3600.0)
}

/// Python-compatible round-half-to-even for integer rounding of arc-seconds.
fn py_round_i64(val: f64) -> i64 {
    val.round_ties_even() as i64
}

pub fn compact_point(point: [f64; 2], minutes_only: bool) -> String {
    let mut out = String::with_capacity(16);
    let specs = [
        (point[0], 2usize, 'N', 'S'),
        (point[1], 3usize, 'E', 'W'),
    ];
    for (value, width, pos, neg) in specs {
        let total = py_round_i64(value.abs() * 3600.0);
        let degree = total / 3600;
        let rem = total % 3600;
        let minute = rem / 60;
        let second = rem % 60;
        let ch = if value >= 0.0 { pos } else { neg };
        if width == 2 {
            out.push_str(&format!("{ch}{degree:02}{minute:02}"));
        } else {
            out.push_str(&format!("{ch}{degree:03}{minute:02}"));
        }
        if !minutes_only {
            out.push_str(&format!("{second:02}"));
        }
    }
    out
}

fn py_mod(a: f64, b: f64) -> f64 {
    ((a % b) + b) % b
}

pub fn destination(center: [f64; 2], distance: f64, bearing_deg: f64) -> [f64; 2] {
    let lat = center[0].to_radians();
    let lon = center[1].to_radians();
    let angle = distance / EARTH_RADIUS_METERS;
    let bearing = bearing_deg.to_radians();
    let new_lat = (lat.sin() * angle.cos() + lat.cos() * angle.sin() * bearing.cos()).asin();
    let new_lon = lon
        + (bearing.sin() * angle.sin() * lat.cos())
            .atan2(angle.cos() - lat.sin() * new_lat.sin());
    let lon_deg = py_mod(new_lon.to_degrees() + 180.0, 360.0) - 180.0;
    [new_lat.to_degrees(), lon_deg]
}

pub fn bearing(center: [f64; 2], point: [f64; 2]) -> f64 {
    let lat = center[0].to_radians();
    let lon = center[1].to_radians();
    let t_lat = point[0].to_radians();
    let t_lon = point[1].to_radians();
    let delta = t_lon - lon;
    let rad = (delta.sin() * t_lat.cos())
        .atan2(lat.cos() * t_lat.sin() - lat.sin() * t_lat.cos() * delta.cos());
    py_mod(rad.to_degrees(), 360.0)
}

fn arc_vertices(
    center: [f64; 2],
    radius: f64,
    start: f64,
    end: f64,
    direction: &str,
) -> Vec<[f64; 2]> {
    let sign = if direction == "CLOCKWISE" { 1.0 } else { -1.0 };
    let sweep = py_mod(sign * (end - start), 360.0);
    let steps = ((sweep / 5.0).ceil() as usize).max(1);
    (0..=steps)
        .map(|i| destination(center, radius, start + sign * sweep * (i as f64) / (steps as f64)))
        .collect()
}

fn unique_point_count(pts: &[[f64; 2]]) -> usize {
    let mut set = HashSet::new();
    for &[a, b] in pts {
        set.insert((a.to_bits(), b.to_bits()));
    }
    set.len()
}

fn curved_area(section: &str, points: &[[f64; 2]]) -> Option<AreaGeometry> {
    let p = patterns();
    if let Ok(Some(cap)) = p.sector.captures(section) {
        let pt_count = p.point_marker.find_iter(section).count();
        if pt_count == 1 {
            let center_idx: usize = cap.name("center")?.as_str().parse().ok()?;
            let center = *points.get(center_idx)?;
            let rad_val: f64 = cap.name("radius")?.as_str().parse().ok()?;
            let unit = cap.name("unit")?.as_str();
            let radius = rad_val * unit_to_meters(unit)?;
            let start: f64 = cap.name("start")?.as_str().parse().ok()?;
            let end: f64 = cap.name("end")?.as_str().parse().ok()?;
            let direction = cap.name("direction")?.as_str().to_string();

            if !(radius > 0.0
                && radius < std::f64::consts::PI * EARTH_RADIUS_METERS
                && (0.0..=360.0).contains(&start)
                && (0.0..=360.0).contains(&end)
                && py_mod(start, 360.0) != py_mod(end, 360.0))
            {
                return None;
            }
            let arc = arc_vertices(center, radius, start, end, &direction);
            let mut vertices = Vec::with_capacity(arc.len() + 1);
            vertices.push(center);
            vertices.extend_from_slice(&arc);
            let coords = vertices
                .iter()
                .map(|&pt| compact_point(pt, false))
                .collect::<Vec<_>>()
                .join("-");
            let key_vertices = vec![center, vertices[1], *vertices.last().unwrap()];
            return Some(AreaGeometry::Sector {
                center,
                radius_meters: radius,
                start_bearing: start,
                end_bearing: end,
                direction,
                points: vertices,
                vertices: key_vertices,
                coordinates: coords,
            });
        }
    }

    if let Ok(Some(cap)) = p.arc.captures(section) {
        let arc_word_count = p.arc_word.find_iter(section).count();
        if arc_word_count == 1 {
            let full = cap.get(0)?;
            let before_str = &section[..full.start()];
            let after_str = &section[full.end()..];
            let before: Vec<[f64; 2]> = p
                .point_marker
                .captures_iter(before_str)
                .filter_map(|c| c.ok())
                .filter_map(|c| c.get(1)?.as_str().parse::<usize>().ok())
                .filter_map(|i| points.get(i).copied())
                .collect();
            let after: Vec<[f64; 2]> = p
                .point_marker
                .captures_iter(after_str)
                .filter_map(|c| c.ok())
                .filter_map(|c| c.get(1)?.as_str().parse::<usize>().ok())
                .filter_map(|i| points.get(i).copied())
                .collect();
            let center_idx: usize = cap.name("center")?.as_str().parse().ok()?;
            let end_idx: usize = cap.name("end")?.as_str().parse().ok()?;
            let center = *points.get(center_idx)?;
            let end = *points.get(end_idx)?;
            let rad_val: f64 = cap.name("radius")?.as_str().parse().ok()?;
            let unit = cap.name("unit")?.as_str();
            let radius = rad_val * unit_to_meters(unit)?;
            let direction = cap.name("direction")?.as_str().to_string();

            if before.is_empty()
                || !(radius > 0.0 && radius < std::f64::consts::PI * EARTH_RADIUS_METERS)
                || *before.last().unwrap() == end
            {
                return None;
            }
            let curve = arc_vertices(
                center,
                radius,
                bearing(center, *before.last().unwrap()),
                bearing(center, end),
                &direction,
            );
            let mut vertices = Vec::new();
            vertices.extend_from_slice(&before);
            if curve.len() > 2 {
                vertices.extend_from_slice(&curve[1..curve.len() - 1]);
            }
            vertices.push(end);
            vertices.extend_from_slice(&after);
            if unique_point_count(&vertices) >= 3 {
                let mut key_vertices = Vec::new();
                key_vertices.extend_from_slice(&before);
                key_vertices.push(end);
                key_vertices.extend_from_slice(&after);
                let coords = vertices
                    .iter()
                    .map(|&pt| compact_point(pt, false))
                    .collect::<Vec<_>>()
                    .join("-");
                return Some(AreaGeometry::ArcPath {
                    center,
                    radius_meters: radius,
                    direction,
                    points: vertices,
                    vertices: key_vertices,
                    coordinates: coords,
                });
            }
        }
    }
    None
}

fn polygon_areas(
    text: &str,
    points: &[[f64; 2]],
    labels: &[String],
    strict: bool,
) -> Result<Vec<AreaGeometry>, String> {
    let p = patterns();
    let mut groups: Vec<Vec<usize>> = vec![Vec::new()];
    let mut end = 0usize;
    for cap in p.point_marker.captures_iter(text).flatten() {
        let m = cap.get(0).unwrap();
        let gap: String = text[end..m.start()]
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect();
        if gap.chars().count() > 20 && !groups.last().unwrap().is_empty() {
            groups.push(Vec::new());
        }
        if let Ok(idx) = cap.get(1).unwrap().as_str().parse::<usize>() {
            groups.last_mut().unwrap().push(idx);
        }
        end = m.end();
    }
    let mut out = Vec::new();
    for group in groups {
        let vertices: Vec<[f64; 2]> = group.iter().map(|&i| points[i]).collect();
        if strict && !vertices.is_empty() && unique_point_count(&vertices) < 3 {
            return Err(INCOMPLETE_POLYGON_ERR.to_string());
        }
        if unique_point_count(&vertices) >= 3 {
            let coords = group
                .iter()
                .map(|&i| labels[i].as_str())
                .collect::<Vec<_>>()
                .join("-");
            out.push(AreaGeometry::Polygon {
                points: vertices,
                coordinates: coords,
            });
        }
    }
    Ok(out)
}

/// Split by regex matches (matching Python `re.split` without capturing groups).
fn split_by_regex(re: &Regex, text: &str) -> Vec<String> {
    let mut result = Vec::new();
    let mut last = 0usize;
    for m in re.find_iter(text).flatten() {
        result.push(text[last..m.start()].to_string());
        last = m.end();
    }
    result.push(text[last..].to_string());
    result
}

/// Keep only the published boundary text, separating explicitly named areas.
pub fn boundary_sections(raw_text: &str) -> Vec<String> {
    let p = patterns();
    let unescaped = html_escape::decode_html_entities(raw_text);
    let normalized: String = unescaped.nfkc().collect::<String>().to_uppercase();
    let cleaned = p.braces_or_percent.replace_all(&normalized, " ");

    let target = if let Ok(Some(cap)) = p.item_e_body.captures(&cleaned) {
        cap.get(1).map(|m| m.as_str()).unwrap_or("")
    } else if p.item_q_marker.is_match(&cleaned).unwrap_or(false) {
        return Vec::new();
    } else {
        cleaned.as_ref()
    };

    split_by_regex(&p.area_label, target)
}

/// Replace all coordinate matches with `@n@` (or ` INVALID_COORDINATE `), populating `points` and `labels`.
fn tokenize_coordinates(
    re: &Regex,
    input: &str,
    points: &mut Vec<[f64; 2]>,
    labels: &mut Vec<String>,
) -> String {
    let mut out = String::with_capacity(input.len());
    let mut last = 0usize;
    for cap in re.captures_iter(input).flatten() {
        let full = cap.get(0).unwrap();
        out.push_str(&input[last..full.start()]);
        let (ns, lat_s, ew, lon_s) = if let Some(m1) = cap.get(1) {
            (
                m1.as_str(),
                cap.get(2).map(|m| m.as_str()).unwrap_or(""),
                cap.get(3).map(|m| m.as_str()).unwrap_or(""),
                cap.get(4).map(|m| m.as_str()).unwrap_or(""),
            )
        } else {
            (
                cap.get(6).map(|m| m.as_str()).unwrap_or(""),
                cap.get(5).map(|m| m.as_str()).unwrap_or(""),
                cap.get(8).map(|m| m.as_str()).unwrap_or(""),
                cap.get(7).map(|m| m.as_str()).unwrap_or(""),
            )
        };
        match (degrees(lat_s, 2), degrees(lon_s, 3)) {
            (Ok(lat_mag), Ok(lon_mag)) => {
                let pt = [
                    lat_mag * if ns == "S" { -1.0 } else { 1.0 },
                    lon_mag * if ew == "W" { -1.0 } else { 1.0 },
                ];
                let lat_nospace: String = lat_s.split_whitespace().collect();
                let lon_nospace: String = lon_s.split_whitespace().collect();
                let minutes_only = lat_nospace.len() == 4 && lon_nospace.len() == 5;
                points.push(pt);
                labels.push(compact_point(pt, minutes_only));
                out.push_str(&format!("@{}@", points.len() - 1));
            }
            _ => {
                out.push_str(" INVALID_COORDINATE ");
            }
        }
        last = full.end();
    }
    out.push_str(&input[last..]);
    out
}

/// Return areas in the order described, preserving the published vertex order.
pub fn parse_areas(text: &str, strict: bool) -> Result<Vec<AreaGeometry>, String> {
    let p = patterns();
    let mut points: Vec<[f64; 2]> = Vec::new();
    let mut labels: Vec<String> = Vec::new();
    let coord_re = if strict {
        &p.manual_coord
    } else {
        &p.published_coord
    };

    let mut areas: Vec<AreaGeometry> = Vec::new();
    for (index, mut boundary) in boundary_sections(text).into_iter().enumerate() {
        let area_count = areas.len();
        if strict {
            boundary = p.notice_or_route_id.replace_all(&boundary, "|").into_owned();
        }
        let section = tokenize_coordinates(coord_re, &boundary, &mut points, &mut labels);
        if section.contains("INVALID_COORDINATE") {
            if strict {
                return Err(INVALID_COORDINATE_ERR.to_string());
            }
            continue;
        }
        if strict {
            for run in p.coord_run.find_iter(&section).flatten() {
                let run_str = run.as_str();
                if p.point_marker.is_match(run_str).unwrap_or(false) {
                    let has_orphan = p.orphan_number.is_match(run_str).unwrap_or(false);
                    let stripped = p.point_marker.replace_all(run_str, "");
                    let has_rem = p.vertex_remainder.is_match(&stripped).unwrap_or(false);
                    if has_orphan || has_rem {
                        return Err(INVALID_COORDINATE_ERR.to_string());
                    }
                }
            }
        }
        if p.curved_boundary.is_match(&section).unwrap_or(false) {
            if let Some(ca) = curved_area(&section, &points) {
                areas.push(ca);
            } else if strict {
                return Err(UNSUPPORTED_CURVE_ERR.to_string());
            }
            continue;
        }

        // Collect all circle matches across all 3 patterns, sorted by start byte
        struct CircleHit {
            start: usize,
            end: usize,
            point_idx: usize,
            radius: f64,
        }
        let mut circle_hits: Vec<CircleHit> = Vec::new();
        for pat in &p.circles {
            for cap in pat.captures_iter(&section).flatten() {
                let full = cap.get(0).unwrap();
                if let (Some(pt_m), Some(rad_m), Some(unit_m)) =
                    (cap.name("point"), cap.name("radius"), cap.name("unit"))
                {
                    if let (Ok(pt_idx), Ok(r_val), Some(u_scale)) = (
                        pt_m.as_str().parse::<usize>(),
                        rad_m.as_str().parse::<f64>(),
                        unit_to_meters(unit_m.as_str()),
                    ) {
                        circle_hits.push(CircleHit {
                            start: full.start(),
                            end: full.end(),
                            point_idx: pt_idx,
                            radius: r_val * u_scale,
                        });
                    }
                }
            }
        }
        circle_hits.sort_by_key(|h| h.start);

        if circle_hits.is_empty() && p.circle_boundary.is_match(&section).unwrap_or(false) {
            if strict {
                return Err(UNSUPPORTED_CURVE_ERR.to_string());
            }
            continue;
        }

        let mut end = 0usize;
        for hit in circle_hits {
            if hit.start < end {
                continue;
            }
            areas.extend(polygon_areas(&section[end..hit.start], &points, &labels, strict)?);
            let center = points[hit.point_idx];
            if hit.radius > 0.0 && hit.radius < std::f64::consts::PI * EARTH_RADIUS_METERS {
                let coords = (0..360)
                    .step_by(5)
                    .map(|angle| compact_point(destination(center, hit.radius, angle as f64), false))
                    .collect::<Vec<_>>()
                    .join("-");
                areas.push(AreaGeometry::Circle {
                    center,
                    radius_meters: hit.radius,
                    coordinates: coords,
                });
            } else if strict {
                return Err(UNSUPPORTED_CURVE_ERR.to_string());
            }
            end = hit.end;
        }
        areas.extend(polygon_areas(&section[end..], &points, &labels, strict)?);
        if strict && index > 0 && areas.len() == area_count {
            return Err(format!("{INCOMPLETE_POLYGON_ERR} 请核对是否含有无效坐标。"));
        }
    }
    Ok(areas)
}
