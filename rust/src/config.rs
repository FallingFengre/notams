//! Configuration loader matching `config.py` / `config.ini` semantics.

use crate::paths::{get_bundle_dir, get_config_path};
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::path::Path;

pub const FETCH_EXPIRE_TIME_SECS: u64 = 600;
pub const MSI_FETCH_EXPIRE_TIME_SECS: u64 = 600;

pub const ICAO_CODES_DEFAULT: &str =
    "AGGG AYPM DGAC EGGX FAJO FIMM KZAK LPPO MDCS MKJK MMFO MMFR MTEG \
     MUFH NFFF NTTT NZZC NZZO RCAA RCSP RJJJ RKRR RPHI SCIZ SCTZ SMPM \
     SOOO TNCF TTZP VCCF VECF VHHK VOMF VVGL VVHM VVHN VVTS VYYF WAAF \
     WIIF WMFC WSJC YBBB YMMM ZBPE ZGZU ZHWH ZJSA ZLHW ZPKM ZSHA ZWUQ \
     ZYSH";

const LEGACY_ICAO_DEFAULT: &str =
    "ZBPE ZGZU ZHWH ZJSA ZLHW ZPKM ZSHA ZWUQ ZYSH VVTS WSJC WIIF YMMM WMFC \
     RPHI AYPM AGGG ANAU NFFF KZAK VYYF VCCF VOMF WAAF RJJJ RCAA YBBB VVGL \
     VVHN VVHM RCSP WIIF";

#[derive(Debug, Clone, Copy)]
pub struct ExcludeRect {
    pub lat_min: f64,
    pub lat_max: f64,
    pub lon_min: f64,
    pub lon_max: f64,
}

pub const DEFAULT_EXCLUDE_RECTS: &[ExcludeRect] = &[
    ExcludeRect {
        lat_min: 36.263957,
        lat_max: 45.841384,
        lon_min: 73.570446,
        lon_max: 90.944820,
    },
    ExcludeRect {
        lat_min: 34.90,
        lat_max: 43.76,
        lon_min: 79.93,
        lon_max: 90.70,
    },
    ExcludeRect {
        lat_min: 40.12,
        lat_max: 42.09,
        lon_min: 89.95,
        lon_max: 96.50,
    },
    ExcludeRect {
        lat_min: 41.81,
        lat_max: 54.43,
        lon_min: 111.16,
        lon_max: 134.76,
    },
    ExcludeRect {
        lat_min: 39.84,
        lat_max: 40.04,
        lon_min: 119.48,
        lon_max: 119.79,
    },
    ExcludeRect {
        lat_min: 41.33,
        lat_max: 45.44,
        lon_min: 107.65,
        lon_max: 113.50,
    },
];

#[derive(Debug, Clone)]
pub struct AppConfig {
    pub fetch_dins: bool,
    pub fetch_daip: bool,
    pub fetch_fns: bool,
    pub fetch_msa: bool,
    pub fetch_msi: bool,
    pub fetch_expire_time: u64,
    pub msi_fetch_expire_time: u64,
    pub msi_nav_areas: Vec<String>,
    pub msi_dnc_regions: Vec<String>,
    pub exclude_rects: Vec<ExcludeRect>,
    pub icao_codes: String,
    pub host: String,
    pub port: u16,
    pub browser_mode: bool,
    pub webview_host: String,
    pub webview_port: u16,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            fetch_dins: false,
            fetch_daip: true,
            fetch_fns: false,
            fetch_msa: true,
            fetch_msi: false,
            fetch_expire_time: FETCH_EXPIRE_TIME_SECS,
            msi_fetch_expire_time: MSI_FETCH_EXPIRE_TIME_SECS,
            msi_nav_areas: vec![
                "4".into(),
                "12".into(),
                "A".into(),
                "P".into(),
                "C".into(),
            ],
            msi_dnc_regions: Vec::new(),
            exclude_rects: DEFAULT_EXCLUDE_RECTS.to_vec(),
            icao_codes: ICAO_CODES_DEFAULT.to_string(),
            host: "127.0.0.1".to_string(),
            port: 5000,
            browser_mode: false,
            webview_host: "127.0.0.1".to_string(),
            webview_port: 5000,
        }
    }
}

/// Smoothly upgrades untouched legacy 32-FIR default lists while preserving custom user lists.
pub fn resolve_icao_codes(raw_codes: Option<&str>) -> String {
    let Some(raw) = raw_codes else {
        return ICAO_CODES_DEFAULT.to_string();
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return ICAO_CODES_DEFAULT.to_string();
    }
    let normalized = trimmed.to_ascii_uppercase().replace(',', " ");
    let tokens: Vec<&str> = normalized.split_whitespace().collect();
    if tokens.is_empty() {
        return ICAO_CODES_DEFAULT.to_string();
    }
    let token_set: HashSet<&str> = tokens.iter().copied().collect();
    let legacy_set: HashSet<&str> = LEGACY_ICAO_DEFAULT.split_whitespace().collect();
    if token_set == legacy_set {
        return ICAO_CODES_DEFAULT.to_string();
    }
    tokens.join(" ")
}

fn parse_bool(val: &str, default: bool) -> bool {
    match val.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => true,
        "0" | "false" | "no" | "off" => false,
        _ => default,
    }
}

fn env_bool(name: &str, default: bool) -> bool {
    match env::var(name) {
        Ok(v) if !v.trim().is_empty() => parse_bool(&v, default),
        _ => default,
    }
}

/// Minimal INI parser compatible with Python `configparser.ConfigParser` (case-insensitive keys).
pub fn parse_ini(text: &str) -> HashMap<String, HashMap<String, String>> {
    let mut sections: HashMap<String, HashMap<String, String>> = HashMap::new();
    let mut current_section = String::new();
    let mut last_key: Option<String> = None;

    for raw_line in text.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with(';') {
            continue;
        }
        // Continuation line (indented)
        if (raw_line.starts_with(' ') || raw_line.starts_with('\t')) && !current_section.is_empty()
        {
            if let Some(ref k) = last_key {
                if let Some(sec) = sections.get_mut(&current_section) {
                    if let Some(val) = sec.get_mut(k) {
                        val.push('\n');
                        val.push_str(trimmed);
                    }
                }
            }
            continue;
        }
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            current_section = trimmed[1..trimmed.len() - 1].trim().to_string();
            sections.entry(current_section.clone()).or_default();
            last_key = None;
            continue;
        }
        if let Some((k, v)) = trimmed
            .split_once('=')
            .or_else(|| trimmed.split_once(':'))
        {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_string();
            sections
                .entry(current_section.clone())
                .or_default()
                .insert(key.clone(), val);
            last_key = Some(key);
        }
    }
    sections
}

fn ini_get<'a>(
    ini: &'a HashMap<String, HashMap<String, String>>,
    section: &str,
    key: &str,
) -> Option<&'a str> {
    ini.get(section)
        .and_then(|s| s.get(&key.to_ascii_lowercase()))
        .map(|s| s.as_str())
}

fn ensure_config_file(config_file: &Path) {
    if config_file.exists() {
        return;
    }
    let bundled_cfg = get_bundle_dir().join("config.ini");
    if bundled_cfg.exists() {
        let same = bundled_cfg.canonicalize().ok() == config_file.canonicalize().ok();
        if !same {
            if let Some(parent) = config_file.parent() {
                let _ = fs::create_dir_all(parent);
            }
            if fs::copy(&bundled_cfg, config_file).is_ok() {
                return;
            }
        }
    }
    if let Some(parent) = config_file.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let default_ini = format!(
        "# FIR/ICAO配置，填写你需要获取的航警所在的飞行情报区（FIR）代码或机场ICAO代码\n\
         [ICAO]\n\
         codes = {ICAO_CODES_DEFAULT}\n\n\
         [SERVER]\n\
         host = 127.0.0.1\n\
         port = 5000\n\
         browser_mode = false\n\n\
         [WEBVIEW]\n\
         host = 127.0.0.1\n\
         port = 5000\n"
    );
    let _ = fs::write(config_file, default_ini);
}

pub fn load_icao_codes_from_disk() -> String {
    let config_file = get_config_path();
    ensure_config_file(&config_file);
    let text = fs::read_to_string(&config_file).unwrap_or_default();
    let ini = parse_ini(&text);
    resolve_icao_codes(ini_get(&ini, "ICAO", "codes"))
}

pub fn load_config() -> AppConfig {
    let config_file = get_config_path();
    ensure_config_file(&config_file);
    let text = fs::read_to_string(&config_file).unwrap_or_default();
    let ini = parse_ini(&text);

    let mut cfg = AppConfig::default();
    cfg.icao_codes = resolve_icao_codes(ini_get(&ini, "ICAO", "codes"));

    let ini_host = ini_get(&ini, "SERVER", "host").unwrap_or("127.0.0.1");
    let ini_port = ini_get(&ini, "SERVER", "port")
        .and_then(|s| s.trim().parse::<u16>().ok())
        .unwrap_or(5000);
    let ini_browser_mode = ini_get(&ini, "SERVER", "browser_mode")
        .map(|s| parse_bool(s, false))
        .unwrap_or(false);

    cfg.host = env::var("NOTAMS_HOST")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| ini_host.to_string());

    cfg.port = env::var("NOTAMS_PORT")
        .ok()
        .and_then(|s| s.trim().parse::<u16>().ok())
        .unwrap_or(ini_port);

    cfg.browser_mode = env_bool("NOTAMS_BROWSER_MODE", ini_browser_mode);

    let default_webview_host = if cfg.host == "0.0.0.0" {
        "127.0.0.1".to_string()
    } else {
        cfg.host.clone()
    };
    cfg.webview_host = env::var("NOTAMS_WEBVIEW_HOST")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| ini_get(&ini, "WEBVIEW", "host").map(|s| s.to_string()))
        .unwrap_or(default_webview_host);

    cfg.webview_port = env::var("NOTAMS_PORT")
        .ok()
        .and_then(|s| s.trim().parse::<u16>().ok())
        .or_else(|| {
            ini_get(&ini, "WEBVIEW", "port").and_then(|s| s.trim().parse::<u16>().ok())
        })
        .unwrap_or(cfg.port);

    // Optional source toggles via env for testing/custom runs
    cfg.fetch_daip = env_bool("NOTAMS_FETCH_DAIP", true);
    cfg.fetch_msa = env_bool("NOTAMS_FETCH_MSA", true);
    cfg.fetch_fns = env_bool("NOTAMS_FETCH_FNS", false);
    cfg.fetch_msi = env_bool("NOTAMS_FETCH_MSI", false);
    cfg.fetch_dins = env_bool("NOTAMS_FETCH_DINS", false);

    cfg
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_icao_upgrade_and_custom_preservation() {
        assert_eq!(
            resolve_icao_codes(Some(LEGACY_ICAO_DEFAULT)),
            ICAO_CODES_DEFAULT
        );
        assert_eq!(resolve_icao_codes(Some("")), ICAO_CODES_DEFAULT);
        assert_eq!(resolve_icao_codes(None), ICAO_CODES_DEFAULT);
        assert_eq!(resolve_icao_codes(Some("ZJSA, RPHI")), "ZJSA RPHI");
    }
}
