//! Axum HTTP server implementing all NOTAMS REST endpoints and static web asset routes.

use crate::aggregate::{aggregate_fetch_results, parse_manual_notam};
use crate::area_geometry::{browser_boundary_rules, parse_areas};
use crate::config::{load_icao_codes_from_disk, AppConfig};
use crate::daip::DaipCache;
use crate::fns_cache::load_fns_cache;
use crate::logs::LogCapture;
use crate::msa::MsaCache;
use crate::paths::{
    get_bundle_dir, get_cache_path, get_config_path, get_data_dir, get_icon_path,
    get_resource_path, get_web_dir, is_frozen, platform_name,
};
use axum::body::Body;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<AppConfig>,
    pub logs: LogCapture,
    pub daip_cache: Arc<DaipCache>,
    pub msa_cache: Arc<MsaCache>,
    pub web_dir: PathBuf,
}

impl AppState {
    pub fn new(config: AppConfig) -> Self {
        Self {
            config: Arc::new(config),
            logs: LogCapture::new(),
            daip_cache: Arc::new(DaipCache::new()),
            msa_cache: Arc::new(MsaCache::new()),
            web_dir: get_web_dir(),
        }
    }
}

pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/", get(index_handler))
        .route("/placeholder", get(placeholder_handler))
        .route("/favicon.ico", get(favicon_handler))
        .route("/statics/{*filename}", get(statics_handler))
        .route("/scripts/{*filename}", get(scripts_handler))
        .route("/config", get(config_handler))
        .route("/api/runtime_status", get(runtime_status_handler))
        .route("/api/setup_browser", post(setup_browser_handler))
        .route("/parse_areas", post(parse_areas_handler))
        .route("/api/parse_manual", post(parse_manual_handler))
        .route("/fetch", get(fetch_handler))
        .route("/fetch_archive", post(fetch_archive_handler))
        .route("/logs", get(get_logs_handler))
        .route("/logs/clear", post(clear_logs_handler))
        .route("/save_image", post(save_image_handler))
        .with_state(state)
}

/// Escape `<`, `>`, `&` inside `<script>` JSON injection matching Jinja2 `| tojson`.
fn tojson_script_safe(val: &Value) -> String {
    serde_json::to_string(val)
        .unwrap_or_else(|_| "{}".to_string())
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('&', "\\u0026")
}

async fn index_handler(State(state): State<AppState>) -> Response {
    let tpl_path = state.web_dir.join("templates").join("index.html");
    match fs::read_to_string(&tpl_path) {
        Ok(tpl) => {
            let rules_json = tojson_script_safe(&browser_boundary_rules());
            let rendered = tpl.replace("{{ boundary_rules | tojson }}", &rules_json);
            Html(rendered).into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Failed to read index.html: {e}"),
        )
            .into_response(),
    }
}

async fn placeholder_handler(State(state): State<AppState>) -> Response {
    let tpl_path = state.web_dir.join("templates").join("placeholder.html");
    match fs::read_to_string(&tpl_path) {
        Ok(tpl) => Html(tpl).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Failed to read placeholder.html: {e}"),
        )
            .into_response(),
    }
}

async fn favicon_handler() -> Response {
    let icon = get_icon_path();
    if let Ok(bytes) = fs::read(&icon) {
        return Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "image/vnd.microsoft.icon")
            .body(Body::from(bytes))
            .unwrap();
    }
    StatusCode::NO_CONTENT.into_response()
}

fn serve_safe_static(base: &PathBuf, rel: &str) -> Response {
    let clean = rel.trim_start_matches('/');
    if clean.contains("..") || clean.contains('\\') {
        return StatusCode::FORBIDDEN.into_response();
    }
    let full = base.join(clean);
    match fs::read(&full) {
        Ok(bytes) => {
            let mime = mime_guess::from_path(&full).first_or_octet_stream();
            Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, mime.as_ref())
                .body(Body::from(bytes))
                .unwrap()
        }
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn statics_handler(
    State(state): State<AppState>,
    AxumPath(filename): AxumPath<String>,
) -> Response {
    serve_safe_static(&state.web_dir.join("static"), &filename)
}

async fn scripts_handler(
    State(state): State<AppState>,
    AxumPath(filename): AxumPath<String>,
) -> Response {
    serve_safe_static(&state.web_dir.join("scripts"), &filename)
}

async fn config_handler(State(state): State<AppState>) -> Json<Value> {
    let icao = load_icao_codes_from_disk();
    Json(json!({
        "icao_codes": icao,
        "server": {
            "host": state.config.host,
            "port": state.config.port,
        }
    }))
}

async fn runtime_status_handler(State(state): State<AppState>) -> Json<Value> {
    let cache_file = get_cache_path("notam_results.json");
    let cache_exists = cache_file.exists();
    let cache_ts: Option<Value> = if cache_exists {
        fs::read_to_string(&cache_file)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.get("timestamp").cloned())
    } else {
        None
    };

    let ca_path = get_resource_path("service/fetch/dod-root-ca-6.pem");
    let mut realtime_sources: Vec<&str> = Vec::new();
    if state.config.fetch_daip {
        realtime_sources.push("DAIP");
    }
    if state.config.fetch_msa {
        realtime_sources.push("MSA");
    }
    if state.config.fetch_fns {
        realtime_sources.push("FNS");
    }
    if state.config.fetch_dins {
        realtime_sources.push("DINS");
    }
    if state.config.fetch_msi {
        realtime_sources.push("MSI");
    }

    Json(json!({
        "mode": if is_frozen() { "frozen" } else { "source" },
        "runtime": "rust",
        "platform": platform_name(),
        "browser_mode": state.config.browser_mode,
        "bundle_dir": get_bundle_dir().to_string_lossy(),
        "data_dir": get_data_dir().to_string_lossy(),
        "config_path": get_config_path().to_string_lossy(),
        "cache_path": cache_file.to_string_lossy(),
        "cache_exists": cache_exists,
        "cache_timestamp": cache_ts,
        "ca_bundle_path": ca_path.to_string_lossy(),
        "ca_bundle_exists": ca_path.exists(),
        "realtime_sources": realtime_sources,
        "archive_available": false,
        "lightweight_bundle": true,
        "camoufox": {
            "ready": false,
            "installing": false,
            "package_installed": false,
            "lightweight_mode": true,
            "error": Value::Null,
        }
    }))
}

async fn setup_browser_handler() -> (StatusCode, Json<Value>) {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(json!({
            "status": "unavailable",
            "message": "当前 Rust 纯 HTTP 轻量版未内置 Playwright/Camoufox 浏览器归档组件；实时航警已通过 DAIP + MSA 全量覆盖。",
            "lightweight_mode": true,
        })),
    )
}

async fn parse_areas_handler(body: Option<Json<Value>>) -> (StatusCode, Json<Value>) {
    let text = body
        .as_ref()
        .and_then(|Json(v)| v.get("text"))
        .and_then(|v| v.as_str());
    let Some(t) = text.filter(|s| !s.trim().is_empty()) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "请填写航警正文或坐标"})),
        );
    };
    match parse_areas(t, true) {
        Err(msg) => (StatusCode::UNPROCESSABLE_ENTITY, Json(json!({"error": msg}))),
        Ok(areas) if areas.is_empty() => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({"error": "未识别到可绘制的区域。请提供至少三个不同顶点，或明确的圆心和半径。"})),
        ),
        Ok(areas) => (
            StatusCode::OK,
            Json(json!({"areas": areas, "GEOMETRY": areas})),
        ),
    }
}

async fn parse_manual_handler(body: Option<Json<Value>>) -> (StatusCode, Json<Value>) {
    let raw = body
        .as_ref()
        .and_then(|Json(v)| {
            v.get("raw")
                .and_then(|x| x.as_str())
                .filter(|s| !s.is_empty())
                .or_else(|| v.get("text").and_then(|x| x.as_str()))
        })
        .unwrap_or("");
    match parse_manual_notam(raw) {
        Ok(parsed) => (StatusCode::OK, Json(json!(parsed))),
        Err(msg) => (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "success": false,
                "error": msg,
                "items": [],
                "GEOMETRY": [],
            })),
        ),
    }
}

#[derive(Deserialize)]
struct FetchQuery {
    force: Option<String>,
}

async fn fetch_handler(
    State(state): State<AppState>,
    Query(query): Query<FetchQuery>,
) -> Json<Value> {
    let force_refresh = matches!(
        query.force.as_deref().unwrap_or("0"),
        "1" | "true" | "yes"
    );
    let current_icao_codes = load_icao_codes_from_disk();
    let mut aviation_sources = Vec::new();
    let mut maritime_sources = Vec::new();
    let mut errors: HashMap<String, String> = HashMap::new();
    let mut cache_flags: Vec<bool> = Vec::new();
    let mut kernel_missing = false;

    // Fetch DAIP and MSA concurrently when both enabled!
    let daip_fut = async {
        if state.config.fetch_daip {
            Some(
                state
                    .daip_cache
                    .current_notams(
                        &current_icao_codes,
                        force_refresh,
                        state.config.fetch_expire_time,
                        &state.logs,
                    )
                    .await,
            )
        } else {
            None
        }
    };
    let msa_fut = async {
        if state.config.fetch_msa {
            Some(
                state
                    .msa_cache
                    .get_or_fetch(force_refresh, state.config.fetch_expire_time, &state.logs)
                    .await,
            )
        } else {
            None
        }
    };

    let (daip_opt, msa_opt) = tokio::join!(daip_fut, msa_fut);

    if let Some(res) = daip_opt {
        match res {
            Ok(data) => {
                cache_flags.push(data.from_cache.unwrap_or(false));
                if data.kernel_missing.unwrap_or(false) {
                    kernel_missing = true;
                }
                aviation_sources.push(("DAIP", data));
            }
            Err(err) => {
                state.logs.error(format!("[错误] DAIP 查询失败: {err}"));
                errors.insert("DAIP".to_string(), err);
            }
        }
    }

    if state.config.fetch_fns {
        let fns_data = load_fns_cache(state.config.fetch_expire_time, force_refresh, &state.logs);
        cache_flags.push(fns_data.from_cache.unwrap_or(false));
        if fns_data.kernel_missing.unwrap_or(false) {
            kernel_missing = true;
        }
        aviation_sources.push(("FNS_NOTAM", fns_data));
    }

    if let Some((msa_data, msa_cached)) = msa_opt {
        if let Some(ref errs) = msa_data.errors {
            for (k, v) in errs {
                errors.insert(k.clone(), v.clone());
            }
        }
        cache_flags.push(msa_cached);
        maritime_sources.push(("MSA_NAV_SEARCH", msa_data));
    }

    if state.config.fetch_msi {
        let msi_data = crate::msi::fetch_msi_with_cache(
            &state.config.msi_nav_areas,
            &state.config.msi_dnc_regions,
            state.config.msi_fetch_expire_time,
            force_refresh,
            &state.logs,
        )
        .await;
        cache_flags.push(msi_data.from_cache.unwrap_or(false));
        maritime_sources.push(("MSI_NAV_SEARCH", msi_data));
    }

    Json(aggregate_fetch_results(
        aviation_sources,
        maritime_sources,
        &state.config.exclude_rects,
        errors,
        &cache_flags,
        kernel_missing,
        &state.logs,
    ))
}

async fn fetch_archive_handler(body: Option<Json<Value>>) -> (StatusCode, Json<Value>) {
    let date = body
        .as_ref()
        .and_then(|Json(v)| v.get("date"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty());
    let region = body
        .as_ref()
        .and_then(|Json(v)| v.get("region"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty());

    if date.is_none() || region.is_none() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "缺少日期或区域参数"})),
        );
    }

    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(json!({
            "error": "当前轻量版采用纯 HTTP DAIP + MSA 实时引擎，未内置 300MB 无头浏览器归档扩展。如需检索已过期的历史归档，可在源码环境执行 pip install \".[archive]\" && python -m camoufox fetch。",
            "kernel_missing": true,
            "archive_unavailable_lightweight": true,
        })),
    )
}

async fn get_logs_handler(State(state): State<AppState>) -> Json<Value> {
    Json(json!(state.logs.get_logs()))
}

async fn clear_logs_handler(State(state): State<AppState>) -> Json<Value> {
    state.logs.clear();
    Json(json!({"status": "ok"}))
}

async fn save_image_handler(
    State(state): State<AppState>,
    body: Option<Json<Value>>,
) -> (StatusCode, Json<Value>) {
    let Some(Json(data)) = body else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "缺少 data_url 参数"})),
        );
    };
    #[allow(unused_variables)]
    let default_name = data
        .get("default_name")
        .and_then(|v| v.as_str())
        .unwrap_or("notam_export.png")
        .to_string();
    let Some(data_url) = data
        .get("data_url")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "缺少 data_url 参数"})),
        );
    };

    state.logs.info("正在保存导出的图片...");
    let Some((_header, encoded)) = data_url.split_once(',') else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "无效的 data_url 格式"})),
        );
    };
    #[allow(unused_variables)]
    let raw_bytes = match base64::engine::general_purpose::STANDARD.decode(encoded) {
        Ok(b) => b,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"error": format!("Base64 解码失败: {e}")})),
            );
        }
    };

    #[cfg(feature = "desktop")]
    {
        if !state.config.browser_mode {
            let ext = default_name.rsplit('.').next().unwrap_or("png").to_string();
            let dialog_res = tokio::task::spawn_blocking(move || {
                rfd::FileDialog::new()
                    .set_title("保存导出的图片")
                    .set_file_name(&default_name)
                    .add_filter("PNG 图片", &["png"])
                    .add_filter("JPEG 图片", &["jpg", "jpeg"])
                    .add_filter("当前格式", &[ext.as_str()])
                    .save_file()
            })
            .await;

            match dialog_res {
                Ok(Some(path)) => match fs::write(&path, &raw_bytes) {
                    Ok(_) => {
                        let abs = crate::paths::clean_canonicalize(path);
                        let bytes_for_cb = raw_bytes.clone();
                        let copied = tokio::task::spawn_blocking(move || {
                            copy_image_bytes_to_clipboard(&bytes_for_cb)
                        })
                        .await
                        .unwrap_or(false);
                        if copied {
                            state.logs.info("图片已复制到剪贴板");
                        }
                        return (
                            StatusCode::OK,
                            Json(json!({
                                "success": true,
                                "filePath": abs.to_string_lossy(),
                                "copied_to_clipboard": copied,
                            })),
                        );
                    }
                    Err(e) => {
                        return (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            Json(json!({"error": format!("写入图片文件失败: {e}")})),
                        );
                    }
                },
                Ok(None) => {
                    return (
                        StatusCode::OK,
                        Json(json!({"success": false, "message": "用户取消保存"})),
                    );
                }
                Err(_) => {}
            }
        }
    }

    (
        StatusCode::OK,
        Json(json!({
            "success": false,
            "fallback_download": true,
            "message": "当前平台或浏览器模式已自动切换为浏览器下载",
        })),
    )
}

#[cfg(feature = "desktop")]
fn copy_image_bytes_to_clipboard(raw_bytes: &[u8]) -> bool {
    let Ok(decoded) = image::load_from_memory(raw_bytes) else {
        return false;
    };
    let rgba = decoded.into_rgba8();
    let (width, height) = rgba.dimensions();
    let img_data = arboard::ImageData {
        width: width as usize,
        height: height as usize,
        bytes: std::borrow::Cow::Owned(rgba.into_raw()),
    };
    arboard::Clipboard::new()
        .and_then(|mut cb| cb.set_image(img_data))
        .is_ok()
}
