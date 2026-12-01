//! Exact port of `service/notam.py` (`NotamParser`, `str_to_point`, `point_to_str`).

use chrono::NaiveDateTime;
use regex::Regex;
use std::sync::OnceLock;

struct NotamPatterns {
    notam_id: Regex,
    linebreaks: Regex,
    created_source: Regex,
    useless_log: Regex,
    item_q: Regex,
    item_q_coord: Regex,
    single_coord: Regex,
    area: Regex,
    area_coords_1: Regex,
    area_coords_2: Regex,
    lat: Regex,
    lon: Regex,
    aerospace_subject_allow: Regex,
    aerospace_a_disallow: Regex,
    aerospace_w_disallow: Regex,
    aerospace_exclude_words: Regex,
}

fn patterns() -> &'static NotamPatterns {
    static PATS: OnceLock<NotamPatterns> = OnceLock::new();
    PATS.get_or_init(|| {
        let p_num = [
            r"\d+\s\d+\s\d+\.\d{0,3}",
            r"\d+\s\d+\s\d+",
            r"\d+\s\d+",
            r"\d+\.\d{0,3}",
            r"\d+",
        ]
        .join("|");
        let p_sep = r"\s*?[\-,]?\s*?";
        let p_single_coord = [
            format!(r"\b(?:{p_num})\s?[NS](?:{p_sep})?(?:{p_num})\s?[EW]\b"),
            format!(r"\b[NS]\s?(?:{p_num})(?:{p_sep})?[EW]\s?(?:{p_num})\b"),
        ]
        .join("|");
        let p_area_sep = r"(?:\s*?(?:[\-;,]|TO|[IVX]+\.?)?\s*?)";
        let p_area = format!(r"(?s)(?:{p_single_coord})(?:{p_area_sep}(?:{p_single_coord}))*");

        let exclude_words = [
            r"MIL",
            r"MOA",
            r"FORCES",
            r"DEFENCE",
            r"AIR FORCE",
            r"NAVAL",
            r"FRNG",
            r"COMBAT",
            r"BALLOONS?",
            r"ADS\-B",
            r"RADAR",
            r"VOLCANO",
            r"FIREWORK",
            r"MISSILES?",
        ]
        .join("|");

        NotamPatterns {
            notam_id: Regex::new(r"[A-Z]\d{4}/\d{2}").unwrap(),
            linebreaks: Regex::new(r"\r\n|\n|\\r\\n|\\n").unwrap(),
            created_source: Regex::new(r"(?sm)^CREATED:.+?SOURCE:.+?$").unwrap(),
            useless_log: Regex::new(r"(?s)[0-9A-Z]+\sSEQUENCE\sCHECK.+?$").unwrap(),
            item_q: Regex::new(
                r"^Q\) ([A-Z]*?)/([A-Z]*?)/([IVK\s]*?)/([NBOMK\s]*?)/([AEWK\s]*?)/(\d{3})/(\d{3})/?(.*?)$",
            )
            .unwrap(),
            item_q_coord: Regex::new(r"^(\d{4})([NS])(\d{5})([EW])(\d*)$").unwrap(),
            single_coord: Regex::new(&format!("(?s){p_single_coord}")).unwrap(),
            area: Regex::new(&p_area).unwrap(),
            area_coords_1: Regex::new(&format!(r"^([\d.]+)([NS])(?:{p_sep})([\d.]+)([WE])$"))
                .unwrap(),
            area_coords_2: Regex::new(&format!(r"^([NS])([\d.]+)(?:{p_sep})([WE])([\d.]+)$"))
                .unwrap(),
            lat: Regex::new(r"^(\d\d)\s?(\d\d)?\s?(\d+(?:\.\d+)?)?$").unwrap(),
            lon: Regex::new(r"^(\d{3})\s?(\d\d)?\s?(\d+(?:\.\d+)?)?$").unwrap(),
            aerospace_subject_allow: Regex::new(r"^A|^R|^W|^X").unwrap(),
            aerospace_a_disallow: Regex::new(r"^A[^DFUT]").unwrap(),
            aerospace_w_disallow: Regex::new(r"^W[^MRS]").unwrap(),
            aerospace_exclude_words: Regex::new(&format!(r"\b(?:{exclude_words})\b")).unwrap(),
        }
    })
}

pub fn regex_notam_id() -> &'static Regex {
    &patterns().notam_id
}

pub fn regex_area() -> &'static Regex {
    &patterns().area
}

pub fn regex_single_coord() -> &'static Regex {
    &patterns().single_coord
}

pub fn point_to_str(point: (f64, f64)) -> String {
    let (lon, lat) = point;
    let lon_d = lon.abs().trunc() as i64;
    let lon_m = ((lon.abs() - lon_d as f64) * 60.0).trunc() as i64;
    let lon_s = ((lon.abs() - lon_d as f64 - lon_m as f64 / 60.0) * 3600.0).round_ties_even() as i64;
    let ew = if lon >= 0.0 { 'E' } else { 'W' };
    let lat_d = lat.abs().trunc() as i64;
    let lat_m = ((lat.abs() - lat_d as f64) * 60.0).trunc() as i64;
    let lat_s = ((lat.abs() - lat_d as f64 - lat_m as f64 / 60.0) * 3600.0).round_ties_even() as i64;
    let ns = if lat >= 0.0 { 'N' } else { 'S' };
    format!("{lat_d:02}{lat_m:02}{lat_s:02}{ns}{lon_d:03}{lon_m:02}{lon_s:02}{ew}")
}

/// Convert DMS string to `(lon, lat)` matching `service/notam.py::str_to_point`.
pub fn str_to_point(coord: &str) -> (f64, f64) {
    let p = patterns();
    let compact: String = coord.chars().filter(|c| !c.is_whitespace()).collect();
    let (lat_str, ns, lon_str, ew) = if let Some(c) = p.area_coords_1.captures(&compact) {
        (
            c.get(1).unwrap().as_str().trim(),
            c.get(2).unwrap().as_str().trim(),
            c.get(3).unwrap().as_str().trim(),
            c.get(4).unwrap().as_str().trim(),
        )
    } else if let Some(c) = p.area_coords_2.captures(&compact) {
        (
            c.get(2).unwrap().as_str().trim(),
            c.get(1).unwrap().as_str().trim(),
            c.get(4).unwrap().as_str().trim(),
            c.get(3).unwrap().as_str().trim(),
        )
    } else {
        return (f64::NAN, f64::NAN);
    };

    let Some(lat_cap) = p.lat.captures(lat_str) else {
        return (f64::NAN, f64::NAN);
    };
    let lat_d = lat_cap
        .get(1)
        .and_then(|m| m.as_str().parse::<f64>().ok())
        .unwrap_or(0.0);
    let lat_m = lat_cap
        .get(2)
        .and_then(|m| m.as_str().parse::<f64>().ok())
        .unwrap_or(0.0);
    let lat_s = lat_cap
        .get(3)
        .and_then(|m| m.as_str().parse::<f64>().ok())
        .unwrap_or(0.0);
    let lat = (lat_d + lat_m / 60.0 + lat_s / 3600.0) * if ns == "N" { 1.0 } else { -1.0 };

    let Some(lon_cap) = p.lon.captures(lon_str) else {
        return (f64::NAN, f64::NAN);
    };
    let lon_d = lon_cap
        .get(1)
        .and_then(|m| m.as_str().parse::<f64>().ok())
        .unwrap_or(0.0);
    let lon_m = lon_cap
        .get(2)
        .and_then(|m| m.as_str().parse::<f64>().ok())
        .unwrap_or(0.0);
    let lon_s = lon_cap
        .get(3)
        .and_then(|m| m.as_str().parse::<f64>().ok())
        .unwrap_or(0.0);
    let lon = (lon_d + lon_m / 60.0 + lon_s / 3600.0) * if ew == "E" { 1.0 } else { -1.0 };
    (lon, lat)
}

#[derive(Debug, Clone, Default)]
pub struct NotamParser {
    pub raw: String,
    pub header: Option<String>,
    pub item_q: Option<String>,
    pub item_a: Option<String>,
    pub item_b: Option<String>,
    pub item_c: Option<String>,
    pub item_d: Option<String>,
    pub item_e: Option<String>,
    pub item_f: Option<String>,
    pub item_g: Option<String>,

    pub notam_id: Option<String>,
    pub notam_type: Option<String>,
    pub notam_id_discard: Option<String>,

    pub fir: Option<String>,
    pub code: Option<String>,
    pub code_subject: Option<String>,
    pub code_status: Option<String>,
    pub lower_limit: Option<i32>,
    pub upper_limit: Option<i32>,
    pub lower_limit_meter: Option<f64>,
    pub upper_limit_meter: Option<f64>,
    pub center_coord: Option<(f64, f64)>,
    pub radius: Option<i32>,

    pub location: Vec<String>,
    pub start_time: Option<NaiveDateTime>,
    pub end_time: Option<NaiveDateTime>,
    pub end_is_perm: bool,
    pub schedule: Option<String>,
    pub lower_limit_str: Option<String>,
    pub upper_limit_str: Option<String>,

    pub is_useless_notam: bool,
    pub is_probably_aerospace_notam: bool,
    pub coord_count: usize,
    pub areas: Vec<Vec<(f64, f64)>>,
    pub sized_areas: Vec<Vec<(f64, f64)>>,
}

impl NotamParser {
    pub fn new(raw: &str) -> Self {
        Self {
            raw: raw.trim().to_string(),
            ..Default::default()
        }
    }

    pub fn parse(&mut self) {
        if self.raw.trim().starts_with('!') {
            return;
        }
        self.cleanup();
        self.split();
        self.parse_header();
        self.parse_item_q();
        self.parse_item_a();
        self.parse_item_b_and_c();
        self.parse_item_d();
        self.parse_item_f_and_g();
        self.check_useless();
        self.check_aerospace();
        self.count_coords();
        self.match_areas();
    }

    fn cleanup(&mut self) {
        let p = patterns();
        let mut s = self.raw.trim().to_string();
        if s.starts_with('(') && s.ends_with(')') && s.len() >= 2 {
            s = s[1..s.len() - 1].trim().to_string();
        }
        s = html_escape::decode_html_entities(&s).into_owned();
        s = p.linebreaks.replace_all(&s, "\n").into_owned();
        s = p.created_source.replace_all(&s, "").into_owned();
        s = p.useless_log.replace_all(&s, "").into_owned();
        self.raw = s;
    }

    fn split(&mut self) {
        let mut parts: Vec<Option<String>> = Vec::new();
        let mut tail = self.raw.as_str();
        for ch in [b'Q', b'A', b'B', b'C', b'D', b'E', b'F', b'G'] {
            let needle = [ch, b')'];
            let bytes = tail.as_bytes();
            let mut split_at = None;
            for i in 1..bytes.len().saturating_sub(1) {
                if bytes[i] == needle[0] && bytes[i + 1] == needle[1] {
                    // Check preceding char is Unicode whitespace
                    if let Some(prev_ch) = tail[..i].chars().next_back() {
                        if prev_ch.is_whitespace() {
                            split_at = Some(i);
                            break;
                        }
                    }
                }
            }
            if let Some(pos) = split_at {
                parts.push(Some(tail[..pos].to_string()));
                tail = &tail[pos..];
            } else {
                parts.push(None);
            }
        }
        parts.push(Some(tail.to_string()));
        let clean: Vec<String> = parts
            .into_iter()
            .flatten()
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty())
            .collect();
        if clean.is_empty() {
            return;
        }
        self.header = Some(clean[0].clone());
        for part in clean.into_iter().skip(1) {
            match part.chars().next() {
                Some('Q') => self.item_q = Some(part),
                Some('A') => self.item_a = Some(part),
                Some('B') => self.item_b = Some(part),
                Some('C') => self.item_c = Some(part),
                Some('D') => self.item_d = Some(part),
                Some('E') => self.item_e = Some(part),
                Some('F') => self.item_f = Some(part),
                Some('G') => self.item_g = Some(part),
                _ => {}
            }
        }
    }

    fn parse_header(&mut self) {
        let Some(ref h) = self.header else { return };
        self.notam_id = h.split("NOTAM").next().map(|s| s.trim().to_string());
        if h.contains("NOTAMN") {
            self.notam_type = Some("N".to_string());
        } else if let Some((_, rest)) = h.split_once("NOTAMR") {
            self.notam_type = Some("R".to_string());
            self.notam_id_discard = Some(rest.trim().to_string());
        } else if let Some((_, rest)) = h.split_once("NOTAMC") {
            self.notam_type = Some("C".to_string());
            self.notam_id_discard = Some(rest.trim().to_string());
        }
    }

    fn parse_item_q(&mut self) {
        let Some(ref q) = self.item_q else { return };
        let p = patterns();
        let Some(cap) = p.item_q.captures(q) else {
            return;
        };
        let g1 = cap.get(1).map(|m| m.as_str()).unwrap_or("");
        let g2 = cap.get(2).map(|m| m.as_str()).unwrap_or("");
        self.fir = if g1.is_empty() {
            None
        } else {
            Some(g1.to_string())
        };
        if !g2.is_empty() {
            self.code = Some(g2.to_string());
            if g2.len() >= 3 {
                self.code_subject = Some(g2[1..3].to_string());
            }
            if g2.len() >= 5 {
                self.code_status = Some(g2[3..5].to_string());
            }
        }
        if let Ok(lo) = cap.get(6).map(|m| m.as_str()).unwrap_or("").parse::<i32>() {
            self.lower_limit = Some(lo);
            self.lower_limit_meter = Some((lo as f64 * 0.3048).floor() * 100.0);
        }
        if let Ok(hi) = cap.get(7).map(|m| m.as_str()).unwrap_or("").parse::<i32>() {
            self.upper_limit = Some(hi);
            self.upper_limit_meter = if hi == 999 {
                Some(f64::INFINITY)
            } else {
                Some((hi as f64 * 0.3048).ceil() * 100.0)
            };
        }
        if let Some(coord_m) = cap.get(8) {
            let coord = coord_m.as_str().trim();
            if let Some(cc) = p.item_q_coord.captures(coord) {
                let lat_s = cc.get(1).unwrap().as_str();
                let ns = cc.get(2).unwrap().as_str();
                let lon_s = cc.get(3).unwrap().as_str();
                let ew = cc.get(4).unwrap().as_str();
                let rad = cc.get(5).map(|m| m.as_str()).unwrap_or("");
                if let Ok(r) = rad.parse::<i32>() {
                    self.radius = Some(r);
                }
                if let (Ok(ld), Ok(lm), Ok(od), Ok(om)) = (
                    lat_s[..2].parse::<f64>(),
                    lat_s[2..].parse::<f64>(),
                    lon_s[..3].parse::<f64>(),
                    lon_s[3..].parse::<f64>(),
                ) {
                    let mut lat = ld + lm / 60.0;
                    let mut lon = od + om / 60.0;
                    if ns == "S" {
                        lat = -lat;
                    }
                    if ew == "W" {
                        lon = -lon;
                    }
                    self.center_coord = Some((lon, lat));
                }
            }
        }
    }

    fn parse_item_a(&mut self) {
        let Some(ref a) = self.item_a else { return };
        let s = a.trim_start_matches(['A', ')']);
        let head = s.split("PART").next().unwrap_or("");
        self.location = head
            .split(' ')
            .filter(|t| !t.is_empty())
            .map(|t| t.to_string())
            .collect();
    }

    fn parse_item_b_and_c(&mut self) {
        if let Some(ref b) = self.item_b {
            let start = b
                .trim_start_matches(['B', ')'])
                .trim_end_matches(['E', 'S', 'T'])
                .trim();
            if start.len() == 10 && start.bytes().all(|c| c.is_ascii_digit()) {
                self.start_time = NaiveDateTime::parse_from_str(start, "%y%m%d%H%M").ok();
            }
        }
        if let Some(ref c) = self.item_c {
            if c.contains("PERM") {
                self.end_is_perm = true;
                self.end_time =
                    NaiveDateTime::parse_from_str("209912312359", "%Y%m%d%H%M").ok();
            } else {
                let end = c
                    .trim_start_matches(['C', ')'])
                    .trim_end_matches(['E', 'S', 'T'])
                    .trim();
                if end.len() == 10 && end.bytes().all(|ch| ch.is_ascii_digit()) {
                    self.end_time = NaiveDateTime::parse_from_str(end, "%y%m%d%H%M").ok();
                }
            }
        }
    }

    fn parse_item_d(&mut self) {
        if let Some(ref d) = self.item_d {
            self.schedule = Some(d.trim_start_matches(['D', ')']).trim().to_string());
        }
    }

    fn parse_item_f_and_g(&mut self) {
        if let Some(ref f) = self.item_f {
            self.lower_limit_str = Some(f.trim_start_matches(['F', ')']).trim().to_string());
        }
        if let Some(ref g) = self.item_g {
            let s = g.trim_start_matches(['G', ')']).trim();
            let first_line = s.split('\n').next().unwrap_or("").trim();
            self.upper_limit_str = Some(first_line.to_string());
        }
    }

    fn check_useless(&mut self) {
        if let Some(ref e) = self.item_e {
            if e.contains("TRIGGER NOTAM") || e.contains("CHECKLIST") {
                self.is_useless_notam = true;
            }
        }
        if self.code.as_deref() == Some("QKKKK") {
            self.is_useless_notam = true;
        }
        if self.notam_type.as_deref() == Some("C") {
            self.is_useless_notam = true;
        }
    }

    fn check_aerospace(&mut self) {
        let p = patterns();
        if self.is_useless_notam {
            return;
        }
        let (Some(ref subj), Some(ref stat), Some(ref e)) =
            (&self.code_subject, &self.code_status, &self.item_e)
        else {
            return;
        };
        if stat == "AM" {
            return;
        }
        if self.end_is_perm {
            self.is_useless_notam = true;
        }
        if !p.aerospace_subject_allow.is_match(subj) {
            return;
        }
        if subj == "RM" || subj == "RO" {
            return;
        }
        if p.aerospace_a_disallow.is_match(subj) {
            return;
        }
        if p.aerospace_w_disallow.is_match(subj) {
            return;
        }
        if p.aerospace_exclude_words.is_match(e) {
            return;
        }
        if !p.single_coord.is_match(e) {
            return;
        }
        self.is_probably_aerospace_notam = true;
    }

    fn count_coords(&mut self) {
        let p = patterns();
        if let Some(ref e) = self.item_e {
            self.coord_count = p.single_coord.find_iter(e).count();
        }
    }

    fn match_areas(&mut self) {
        let p = patterns();
        if self.coord_count < 2 {
            return;
        }
        let Some(ref e) = self.item_e else { return };
        for area_m in p.area.find_iter(e) {
            let mut coords: Vec<(f64, f64)> = Vec::new();
            for cm in p.single_coord.find_iter(area_m.as_str()) {
                let s = cm.as_str().replace('\n', "");
                let (lon, lat) = str_to_point(&s);
                if !lon.is_nan() && !lat.is_nan() {
                    coords.push((lon, lat));
                }
            }
            if !coords.is_empty() {
                self.areas.push(coords.clone());
            }
            let unique_cnt = {
                let mut set = std::collections::HashSet::new();
                for &(x, y) in &coords {
                    set.insert((x.to_bits(), y.to_bits()));
                }
                set.len()
            };
            if unique_cnt >= 3 {
                let mut ring = coords.clone();
                if ring.first() == ring.last() && ring.len() >= 2 {
                    ring.pop();
                }
                if !crate::geometry::is_valid_simple_ring(&ring) {
                    let mut seen = std::collections::HashSet::new();
                    let mut pts: Vec<(f64, f64)> = Vec::new();
                    for pt in ring {
                        if seen.insert((pt.0.to_bits(), pt.1.to_bits())) {
                            pts.push(pt);
                        }
                    }
                    let cx = pts.iter().map(|pt| pt.0).sum::<f64>() / pts.len() as f64;
                    let cy = pts.iter().map(|pt| pt.1).sum::<f64>() / pts.len() as f64;
                    pts.sort_by(|a, b| {
                        (a.1 - cy)
                            .atan2(a.0 - cx)
                            .partial_cmp(&(b.1 - cy).atan2(b.0 - cx))
                            .unwrap_or(std::cmp::Ordering::Equal)
                    });
                    if let Some(&first) = pts.first() {
                        pts.push(first);
                    }
                    self.sized_areas.push(pts);
                } else {
                    if let Some(&first) = ring.first() {
                        ring.push(first);
                    }
                    self.sized_areas.push(ring);
                }
            }
        }
    }
}
