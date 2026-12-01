//! Legacy FNS disk cache (`notam_results.json`) reader and re-parser.
//!
//! When `FETCH_FNS` is enabled without a headless browser kernel, this reads any
//! existing `notam_results.json` cache and re-parses from raw messages via
//! `parse_current_notams`, honestly setting `FROM_CACHE` and `KERNEL_MISSING`.

use crate::aviation_parser::{parse_current_notams, ColumnarResult, RawNotice};
use crate::logs::LogCapture;
use crate::paths::get_cache_path;
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn load_fns_cache(ttl_secs: u64, force_refresh: bool, logs: &LogCapture) -> ColumnarResult {
    let cache_path = get_cache_path("notam_results.json");
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);

    let mut results: HashMap<String, Vec<RawNotice>> = HashMap::new();
    let mut from_cache = false;
    let mut kernel_missing = false;

    if let Ok(text) = fs::read_to_string(&cache_path) {
        if let Ok(parsed) = serde_json::from_str::<Value>(&text) {
            if let Some(res_val) = parsed.get("results") {
                if let Ok(map) =
                    serde_json::from_value::<HashMap<String, Vec<RawNotice>>>(res_val.clone())
                {
                    let ts = parsed
                        .get("timestamp")
                        .and_then(|v| v.as_f64())
                        .unwrap_or(0.0);
                    let fail_cnt = parsed
                        .get("stats")
                        .and_then(|s| s.get("fail"))
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0);
                    if !force_refresh && (now - ts) < (ttl_secs as f64) && fail_cnt == 0 {
                        results = map;
                        from_cache = true;
                        logs.info(format!(
                            "[进度] {:.0} 分钟内已有新鲜航警缓存，直接加载。",
                            ttl_secs as f64 / 60.0
                        ));
                    } else {
                        kernel_missing = true;
                        results = map;
                        from_cache = true;
                        logs.info("[进度] 未安装浏览器内核，已回退使用本地历史缓存数据。");
                    }
                }
            }
        }
    } else {
        kernel_missing = true;
    }

    let mut out = parse_current_notams(&results, "FNS_NOTAM");
    out.from_cache = Some(from_cache);
    out.kernel_missing = Some(kernel_missing);
    out
}
