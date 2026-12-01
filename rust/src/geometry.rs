//! Pure-Rust geometry primitives replacing Shapely for polygon validity,
//! self-intersection repair, antimeridian unwrapping, spherical area, and overlap detection.

use std::collections::HashSet;
use std::f64::consts::PI;

pub const EARTH_RADIUS_KM: f64 = 6371.0088;

/// Parse `[NS]DDMM(SS)[EW]DDDMM(SS)` or `DDMM(SS)[NS]DDDMM(SS)[EW]` into `(lat, lon)`.
pub fn parse_point(pt: &str) -> Option<(f64, f64)> {
    let s = pt.trim();
    let bytes = s.as_bytes();
    if bytes.len() < 11 {
        return None;
    }

    let (ns, lat_s, ew, lon_s) = if matches!(bytes[0], b'N' | b'S') {
        let ns = bytes[0] as char;
        let rest = &s[1..];
        let ew_pos = rest.find(['W', 'E'])?;
        let lat_s = &rest[..ew_pos];
        let ew = rest.as_bytes()[ew_pos] as char;
        let lon_s = &rest[ew_pos + 1..];
        (ns, lat_s, ew, lon_s)
    } else {
        let ns_pos = s.find(['N', 'S'])?;
        let lat_s = &s[..ns_pos];
        let ns = s.as_bytes()[ns_pos] as char;
        let rest = &s[ns_pos + 1..];
        if rest.is_empty() {
            return None;
        }
        let ew = *rest.as_bytes().last()? as char;
        if !matches!(ew, 'W' | 'E') {
            return None;
        }
        let lon_s = &rest[..rest.len() - 1];
        (ns, lat_s, ew, lon_s)
    };

    if !(4..=6).contains(&lat_s.len()) || !lat_s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if !(5..=7).contains(&lon_s.len()) || !lon_s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }

    let (lat_d, lat_m, lat_sec) = if lat_s.len() == 6 {
        (
            lat_s[0..2].parse::<f64>().ok()?,
            lat_s[2..4].parse::<f64>().ok()?,
            lat_s[4..6].parse::<f64>().ok()?,
        )
    } else {
        (
            lat_s[0..2].parse::<f64>().ok()?,
            lat_s[2..4].parse::<f64>().ok()?,
            0.0,
        )
    };
    let mut lat = lat_d + lat_m / 60.0 + lat_sec / 3600.0;
    if ns == 'S' {
        lat = -lat;
    }

    let (lon_d, lon_m, lon_sec) = if lon_s.len() == 7 {
        (
            lon_s[0..3].parse::<f64>().ok()?,
            lon_s[3..5].parse::<f64>().ok()?,
            lon_s[5..7].parse::<f64>().ok()?,
        )
    } else {
        (
            lon_s[0..3].parse::<f64>().ok()?,
            lon_s[3..5].parse::<f64>().ok()?,
            0.0,
        )
    };
    let mut lon = lon_d + lon_m / 60.0 + lon_sec / 3600.0;
    if ew == 'W' {
        lon = -lon;
    }
    Some((lat, lon))
}

fn norm_lon_preserving_pos180(lon: f64) -> f64 {
    let mut norm = ((lon + 180.0).rem_euclid(360.0)) - 180.0;
    if norm == -180.0 && lon > 0.0 {
        norm = 180.0;
    }
    norm
}

pub fn round_n(v: f64, decimals: i32) -> f64 {
    let factor = 10_f64.powi(decimals);
    (v * factor).round_ties_even() / factor
}

/// Format `(lon, lat)` into `[NS]DDMMSS[EW]DDDMMSS`.
pub fn format_point_ns_ew(lon: f64, lat: f64) -> String {
    let norm_lon = norm_lon_preserving_pos180(lon);
    let dms = |val: f64| -> (i64, i64, i64) {
        let total = (val.abs() * 3600.0).round_ties_even() as i64;
        let deg = total / 3600;
        let rem = total % 3600;
        (deg, rem / 60, rem % 60)
    };
    let (lat_d, lat_m, lat_s) = dms(lat);
    let (lon_d, lon_m, lon_s) = dms(norm_lon);
    let ns = if lat >= 0.0 { 'N' } else { 'S' };
    let ew = if norm_lon >= 0.0 { 'E' } else { 'W' };
    format!("{ns}{lat_d:02}{lat_m:02}{lat_s:02}{ew}{lon_d:03}{lon_m:02}{lon_s:02}")
}

/// Estimate spherical polygon area in km^2 using spherical excess approximation.
pub fn spherical_polygon_area_km2(latlngs: &[[f64; 2]]) -> f64 {
    if latlngs.len() < 3 {
        return 0.0;
    }
    let mut pts = latlngs.to_vec();
    if pts.first() != pts.last() {
        pts.push(pts[0]);
    }
    let mut total = 0.0;
    for i in 0..(pts.len() - 1) {
        let lat1 = pts[i][0].to_radians();
        let lon1 = pts[i][1].to_radians();
        let lat2 = pts[i + 1][0].to_radians();
        let lon2 = pts[i + 1][1].to_radians();
        let mut dlon = lon2 - lon1;
        if dlon > PI {
            dlon -= 2.0 * PI;
        } else if dlon < -PI {
            dlon += 2.0 * PI;
        }
        total += dlon * (2.0 + lat1.sin() + lat2.sin());
    }
    round_n(total.abs() * (EARTH_RADIUS_KM * EARTH_RADIUS_KM) / 2.0, 2)
}

pub fn point_in_rect(pt: (f64, f64), rect: &crate::config::ExcludeRect) -> bool {
    let (lat, lon) = pt;
    rect.lat_min <= lat && lat <= rect.lat_max && rect.lon_min <= lon && lon <= rect.lon_max
}

pub fn point_in_poly(x: f64, y: f64, poly: &[(f64, f64)]) -> bool {
    let mut inside = false;
    let n = poly.len();
    if n == 0 {
        return false;
    }
    let mut j = n - 1;
    for i in 0..n {
        let (xi, yi) = poly[i];
        let (xj, yj) = poly[j];
        let intersect =
            ((yi > y) != (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi + 1e-16) + xi);
        if intersect {
            inside = !inside;
        }
        j = i;
    }
    inside
}

fn orient(p: (f64, f64), q: (f64, f64), r: (f64, f64)) -> f64 {
    (q.0 - p.0) * (r.1 - p.1) - (q.1 - p.1) * (r.0 - p.0)
}

fn on_seg(p: (f64, f64), q: (f64, f64), r: (f64, f64)) -> bool {
    p.0.min(r.0) <= q.0
        && q.0 <= p.0.max(r.0)
        && p.1.min(r.1) <= q.1
        && q.1 <= p.1.max(r.1)
}

pub fn seg_intersect(a: (f64, f64), b: (f64, f64), c: (f64, f64), d: (f64, f64)) -> bool {
    let o1 = orient(a, b, c);
    let o2 = orient(a, b, d);
    let o3 = orient(c, d, a);
    let o4 = orient(c, d, b);
    if o1 * o2 < 0.0 && o3 * o4 < 0.0 {
        return true;
    }
    if o1 == 0.0 && on_seg(a, c, b) {
        return true;
    }
    if o2 == 0.0 && on_seg(a, d, b) {
        return true;
    }
    if o3 == 0.0 && on_seg(c, a, d) {
        return true;
    }
    if o4 == 0.0 && on_seg(c, b, d) {
        return true;
    }
    false
}

pub fn coords_to_polygon(coords_str: &str) -> Vec<(f64, f64)> {
    coords_str
        .split('-')
        .filter_map(|part| parse_point(part.trim()))
        .collect()
}

pub fn polygon_area_shoelace(poly: &[(f64, f64)]) -> f64 {
    if poly.len() < 3 {
        return 0.0;
    }
    let n = poly.len();
    let mut area = 0.0;
    for i in 0..n {
        let j = (i + 1) % n;
        area += poly[i].0 * poly[j].1;
        area -= poly[j].0 * poly[i].1;
    }
    area.abs() / 2.0
}

/// Pure-Rust simple-ring validity check matching Shapely `Polygon(ring).is_valid && poly.area > 0`.
pub fn is_valid_simple_ring(ring: &[(f64, f64)]) -> bool {
    let n = ring.len();
    if n < 3 {
        return false;
    }
    if polygon_area_shoelace(ring) <= 1e-12 {
        return false;
    }
    // Check non-adjacent edge intersections (and adjacent colinear fold-back)
    for i in 0..n {
        let a = ring[i];
        let b = ring[(i + 1) % n];
        for j in (i + 1)..n {
            let c = ring[j];
            let d = ring[(j + 1) % n];
            // Adjacent edges share a vertex
            let is_adjacent = (i + 1) % n == j || (j + 1) % n == i;
            if is_adjacent {
                // Check for 180-degree foldback (overlap along same line)
                if orient(a, b, c).abs() < 1e-12 && orient(a, b, d).abs() < 1e-12 {
                    // Check if the two edges overlap beyond their shared vertex
                    let (shared, other1, other2) = if (i + 1) % n == j {
                        (b, a, d)
                    } else {
                        (a, b, c)
                    };
                    let dx1 = other1.0 - shared.0;
                    let dy1 = other1.1 - shared.1;
                    let dx2 = other2.0 - shared.0;
                    let dy2 = other2.1 - shared.1;
                    if dx1 * dx2 + dy1 * dy2 > 1e-12 {
                        return false;
                    }
                }
                continue;
            }
            if seg_intersect(a, b, c, d) {
                return false;
            }
        }
    }
    true
}

/// Check if two polygons intersect (including touch, overlap, or containment).
fn polygons_intersect_2d(a: &[(f64, f64)], b: &[(f64, f64)]) -> bool {
    if a.len() < 3 || b.len() < 3 {
        return false;
    }
    // Bounding box fast reject
    let (mut ax0, mut ax1, mut ay0, mut ay1) = (f64::INFINITY, f64::NEG_INFINITY, f64::INFINITY, f64::NEG_INFINITY);
    for &(x, y) in a {
        ax0 = ax0.min(x);
        ax1 = ax1.max(x);
        ay0 = ay0.min(y);
        ay1 = ay1.max(y);
    }
    let (mut bx0, mut bx1, mut by0, mut by1) = (f64::INFINITY, f64::NEG_INFINITY, f64::INFINITY, f64::NEG_INFINITY);
    for &(x, y) in b {
        bx0 = bx0.min(x);
        bx1 = bx1.max(x);
        by0 = by0.min(y);
        by1 = by1.max(y);
    }
    if ax1 < bx0 || bx1 < ax0 || ay1 < by0 || by1 < ay0 {
        return false;
    }
    for i in 0..a.len() {
        let p1 = a[i];
        let p2 = a[(i + 1) % a.len()];
        for j in 0..b.len() {
            let q1 = b[j];
            let q2 = b[(j + 1) % b.len()];
            if seg_intersect(p1, p2, q1, q2) {
                return true;
            }
        }
    }
    if a.iter().any(|&(x, y)| point_in_poly(x, y, b)) {
        return true;
    }
    if b.iter().any(|&(x, y)| point_in_poly(x, y, a)) {
        return true;
    }
    false
}

/// Exact port of `service/notam.py::is_area_overlap` (points are `(lon, lat)`).
pub fn is_area_overlap(area_a: &[(f64, f64)], area_b: &[(f64, f64)]) -> bool {
    let unique_cnt = |pts: &[(f64, f64)]| -> usize {
        let mut s = HashSet::new();
        for &(x, y) in pts {
            s.insert((x.to_bits(), y.to_bits()));
        }
        s.len()
    };
    if area_a.is_empty() || area_b.is_empty() || unique_cnt(area_a) < 3 || unique_cnt(area_b) < 3 {
        return false;
    }
    let norm = |lon: f64| ((lon + 180.0).rem_euclid(360.0)) - 180.0;
    let norm_a: Vec<(f64, f64)> = area_a.iter().map(|&(lon, lat)| (norm(lon), lat)).collect();
    let norm_b: Vec<(f64, f64)> = area_b.iter().map(|&(lon, lat)| (norm(lon), lat)).collect();

    if polygons_intersect_2d(&norm_a, &norm_b) {
        return true;
    }
    let alt1: Vec<(f64, f64)> = norm_a.iter().map(|&(lon, lat)| (lon + 360.0, lat)).collect();
    if polygons_intersect_2d(&alt1, &norm_b) {
        return true;
    }
    let alt2: Vec<(f64, f64)> = norm_a.iter().map(|&(lon, lat)| (lon - 360.0, lat)).collect();
    polygons_intersect_2d(&alt2, &norm_b)
}

pub fn polygons_overlap_ratio(poly1: &[(f64, f64)], poly2: &[(f64, f64)]) -> (f64, f64) {
    if poly1.len() < 3 || poly2.len() < 3 {
        return (0.0, 0.0);
    }
    let p1_in_p2 = poly1
        .iter()
        .filter(|&&(x, y)| point_in_poly(x, y, poly2))
        .count();
    let p2_in_p1 = poly2
        .iter()
        .filter(|&&(x, y)| point_in_poly(x, y, poly1))
        .count();
    let r1 = p1_in_p2 as f64 / poly1.len() as f64;
    let r2 = p2_in_p1 as f64 / poly2.len() as f64;

    if r1 == 0.0 && r2 == 0.0 {
        for i in 0..poly1.len() {
            let a = poly1[i];
            let b = poly1[(i + 1) % poly1.len()];
            for j in 0..poly2.len() {
                let c = poly2[j];
                let d = poly2[(j + 1) % poly2.len()];
                if seg_intersect(a, b, c, d) {
                    return (0.3, 0.3);
                }
            }
        }
    }
    (r1, r2)
}

/// Unwrap consecutive `(lat, lon)` vertices across +/-180 antimeridian without reordering.
pub fn unwrap_latlon_sequence(points_latlon: &[[f64; 2]]) -> (Vec<[f64; 2]>, bool) {
    if points_latlon.is_empty() {
        return (Vec::new(), false);
    }
    let mut cleaned: Vec<(f64, f64)> = Vec::with_capacity(points_latlon.len());
    for &[lat, lon] in points_latlon {
        if lat.is_nan() || lon.is_nan() {
            continue;
        }
        cleaned.push((lat, norm_lon_preserving_pos180(lon)));
    }
    if cleaned.is_empty() {
        return (Vec::new(), false);
    }
    let min_std = cleaned.iter().map(|p| p.1).fold(f64::INFINITY, f64::min);
    let max_std = cleaned.iter().map(|p| p.1).fold(f64::NEG_INFINITY, f64::max);
    let span_std = max_std - min_std;

    let min_shift = cleaned
        .iter()
        .map(|p| if p.1 < 0.0 { p.1 + 360.0 } else { p.1 })
        .fold(f64::INFINITY, f64::min);
    let max_shift = cleaned
        .iter()
        .map(|p| if p.1 < 0.0 { p.1 + 360.0 } else { p.1 })
        .fold(f64::NEG_INFINITY, f64::max);
    let span_shifted = max_shift - min_shift;

    if span_std > 180.0 && span_shifted < span_std {
        let out = cleaned
            .into_iter()
            .map(|(lat, lon)| {
                let s_lon = if lon < 0.0 { lon + 360.0 } else { lon };
                [round_n(lat, 6), round_n(s_lon, 6)]
            })
            .collect();
        (out, true)
    } else {
        let out = cleaned
            .into_iter()
            .map(|(lat, lon)| [round_n(lat, 6), round_n(lon, 6)])
            .collect();
        (out, false)
    }
}

#[derive(Debug, Clone)]
pub struct NormalizedRing {
    pub latlngs: Vec<[f64; 2]>,
    pub coordinates: String,
    pub vertex_count: usize,
    pub area_km2: f64,
    pub antimeridian_wrapped: bool,
    pub repaired: bool,
}

/// Exact port of `service/server.py::_normalize_and_repair_lonlat_ring`.
pub fn normalize_and_repair_lonlat_ring(raw_points: &[(f64, f64)]) -> Option<NormalizedRing> {
    let mut cleaned: Vec<(f64, f64)> = Vec::new();
    for &(lon, lat) in raw_points {
        if lon.is_nan() || lat.is_nan() {
            continue;
        }
        if !((-90.0..=90.0).contains(&lat) && (-360.0..=360.0).contains(&lon)) {
            continue;
        }
        cleaned.push((norm_lon_preserving_pos180(lon), lat));
    }

    if cleaned.len() >= 2 && cleaned.first() == cleaned.last() {
        cleaned.pop();
    }

    let mut deduped: Vec<(f64, f64)> = Vec::new();
    for pt in cleaned {
        if let Some(&last) = deduped.last() {
            if (last.0 - pt.0).abs() <= 1e-7 && (last.1 - pt.1).abs() <= 1e-7 {
                continue;
            }
        }
        deduped.push(pt);
    }
    if deduped.len() >= 2 {
        let first = deduped[0];
        let last = *deduped.last().unwrap();
        if (first.0 - last.0).abs() <= 1e-7 && (first.1 - last.1).abs() <= 1e-7 {
            deduped.pop();
        }
    }

    let mut unique_set = HashSet::new();
    for &(lon, lat) in &deduped {
        unique_set.insert((round_n(lon, 6).to_bits(), round_n(lat, 6).to_bits()));
    }
    if unique_set.len() < 3 {
        return None;
    }

    let min_std = deduped.iter().map(|p| p.0).fold(f64::INFINITY, f64::min);
    let max_std = deduped.iter().map(|p| p.0).fold(f64::NEG_INFINITY, f64::max);
    let span_std = max_std - min_std;

    let min_shift = deduped
        .iter()
        .map(|p| if p.0 < 0.0 { p.0 + 360.0 } else { p.0 })
        .fold(f64::INFINITY, f64::min);
    let max_shift = deduped
        .iter()
        .map(|p| if p.0 < 0.0 { p.0 + 360.0 } else { p.0 })
        .fold(f64::NEG_INFINITY, f64::max);
    let span_shifted = max_shift - min_shift;

    let (mut working, antimeridian_wrapped) = if span_std > 180.0 && span_shifted < span_std {
        (
            deduped
                .into_iter()
                .map(|(lon, lat)| (if lon < 0.0 { lon + 360.0 } else { lon }, lat))
                .collect::<Vec<_>>(),
            true,
        )
    } else {
        (deduped, false)
    };

    let mut repaired = false;
    if !is_valid_simple_ring(&working) {
        repaired = true;
        // Preserve insertion order deduplication (matching Python `list(dict.fromkeys(working))`)
        let mut seen = HashSet::new();
        let mut unique_pts: Vec<(f64, f64)> = Vec::new();
        for pt in working {
            let key = (pt.0.to_bits(), pt.1.to_bits());
            if seen.insert(key) {
                unique_pts.push(pt);
            }
        }
        let cx = unique_pts.iter().map(|p| p.0).sum::<f64>() / unique_pts.len() as f64;
        let cy = unique_pts.iter().map(|p| p.1).sum::<f64>() / unique_pts.len() as f64;
        unique_pts.sort_by(|a, b| {
            let ang_a = (a.1 - cy).atan2(a.0 - cx);
            let ang_b = (b.1 - cy).atan2(b.0 - cx);
            ang_a
                .partial_cmp(&ang_b)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        working = unique_pts;
    }

    if working.len() < 3 {
        return None;
    }

    let latlngs: Vec<[f64; 2]> = working
        .iter()
        .map(|&(lon, lat)| [round_n(lat, 6), round_n(lon, 6)])
        .collect();
    let coordinates = working
        .iter()
        .map(|&(lon, lat)| format_point_ns_ew(lon, lat))
        .collect::<Vec<_>>()
        .join("-");
    let area_km2 = spherical_polygon_area_km2(&latlngs);

    Some(NormalizedRing {
        vertex_count: working.len(),
        latlngs,
        coordinates,
        area_km2,
        antimeridian_wrapped,
        repaired,
    })
}
