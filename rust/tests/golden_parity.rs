//! Comprehensive Python-vs-Rust parity tests using Stage 0 frozen golden fixtures
//! and all legacy MSI cache fixtures.

use axum::body::Body;
use axum::http::{Request, StatusCode};
use notams_core::aggregate::{classify_data, extract_altitude, should_deduplicate};
use notams_core::area_geometry::{browser_boundary_rules, parse_areas};
use notams_core::aviation_parser::{has_unlimited_ceiling, is_relevant, parse_current_notams};
use notams_core::config::AppConfig;
use notams_core::daip::map_notices;
use notams_core::geometry::is_area_overlap;
use notams_core::logs::LogCapture;
use notams_core::msa::{parse_msa_detail_html, parse_msa_index_html};
use notams_core::msi::{extract_areas_with_time, read_cached_msi_areas};
use notams_core::notam::{str_to_point, NotamParser};
use notams_core::server::{build_router, AppState};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use tower::ServiceExt;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_path_buf()
}

fn load_golden() -> Value {
    let p = repo_root().join("tests/fixtures/rust_rewrite_golden.json");
    let text = fs::read_to_string(&p).expect("read rust_rewrite_golden.json");
    serde_json::from_str(&text).expect("parse golden json")
}

fn assert_json_approx_eq(path: &str, actual: &Value, expected: &Value) {
    match (actual, expected) {
        (Value::Number(a), Value::Number(b)) => {
            let af = a.as_f64().unwrap();
            let bf = b.as_f64().unwrap();
            assert!(
                (af - bf).abs() <= 1e-4,
                "Numeric mismatch at {path}: rust={af} vs python={bf}"
            );
        }
        (Value::Array(a), Value::Array(b)) => {
            assert_eq!(
                a.len(),
                b.len(),
                "Array len mismatch at {path}: rust={} vs python={}\nactual={a:?}\nexpected={b:?}",
                a.len(),
                b.len()
            );
            for (i, (ai, bi)) in a.iter().zip(b.iter()).enumerate() {
                assert_json_approx_eq(&format!("{path}[{i}]"), ai, bi);
            }
        }
        (Value::Object(a), Value::Object(b)) => {
            for (k, bv) in b {
                let av = a
                    .get(k)
                    .unwrap_or_else(|| panic!("Missing key {path}.{k} in Rust output"));
                assert_json_approx_eq(&format!("{path}.{k}"), av, bv);
            }
            for k in a.keys() {
                assert!(
                    b.contains_key(k),
                    "Unexpected extra key {path}.{k} in Rust output"
                );
            }
        }
        _ => assert_eq!(actual, expected, "Value mismatch at {path}"),
    }
}

async fn post_json(app: &axum::Router, uri: &str, payload: Value) -> (StatusCode, Value) {
    let req = Request::builder()
        .method("POST")
        .uri(uri)
        .header("content-type", "application/json")
        .body(Body::from(serde_json::to_vec(&payload).unwrap()))
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 10 * 1024 * 1024)
        .await
        .unwrap();
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    (status, body)
}

async fn get_bytes(app: &axum::Router, uri: &str) -> (StatusCode, Vec<u8>) {
    let req = Request::builder()
        .method("GET")
        .uri(uri)
        .body(Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 10 * 1024 * 1024)
        .await
        .unwrap();
    (status, bytes.to_vec())
}

fn test_router() -> axum::Router {
    let mut state = AppState::new(AppConfig::default());
    state.web_dir = repo_root().join("web");
    build_router(state)
}

#[test]
fn browser_boundary_rules_exact_parity() {
    let golden = load_golden();
    let actual = browser_boundary_rules();
    let expected = &golden["browser_boundary_rules"];
    assert_eq!(&actual, expected);
}

#[tokio::test]
async fn golden_manual_and_parse_areas_routes_exact_parity() {
    let golden = load_golden();
    let app = test_router();

    for case in golden["manual_and_area_cases"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let raw = case["raw"].as_str().unwrap();

        let (st_a, body_a) = post_json(&app, "/parse_areas", json!({"text": raw})).await;
        let exp_st_a = case["parse_areas_route"]["status"].as_u64().unwrap() as u16;
        assert_eq!(
            st_a.as_u16(),
            exp_st_a,
            "Status mismatch on /parse_areas for {id}: rust={body_a}"
        );
        assert_json_approx_eq(
            &format!("{id}.parse_areas"),
            &body_a,
            &case["parse_areas_route"]["body"],
        );

        let (st_m, body_m) = post_json(&app, "/api/parse_manual", json!({"raw": raw})).await;
        let exp_st_m = case["parse_manual_route"]["status"].as_u64().unwrap() as u16;
        assert_eq!(
            st_m.as_u16(),
            exp_st_m,
            "Status mismatch on /api/parse_manual for {id}: rust={body_m}"
        );
        assert_json_approx_eq(
            &format!("{id}.parse_manual"),
            &body_m,
            &case["parse_manual_route"]["body"],
        );
    }
}

#[test]
fn golden_daip_mapping_and_aviation_parser_parity() {
    let golden = load_golden();
    let fx = &golden["daip_fixture"];
    let requested: Vec<String> = fx["requested"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    let mapped = map_notices(&fx["payload"], &requested).expect("map_notices");
    let mapped_json = serde_json::to_value(&mapped).unwrap();
    assert_json_approx_eq("daip.mapped", &mapped_json, &fx["mapped_notices"]);

    let mut map = HashMap::new();
    map.insert("DAIP".to_string(), mapped);
    let parsed = parse_current_notams(&map, "DAIP");
    let parsed_json = serde_json::to_value(&parsed).unwrap();
    assert_json_approx_eq("daip.parsed", &parsed_json, &fx["parsed_columns"]);

    // Missing location must error
    let missing_req = vec!["ZJSA".into(), "RPHI".into(), "KZAK".into()];
    assert!(map_notices(&fx["payload"], &missing_req).is_err());

    // Unlimited altitude filter checks
    assert!(has_unlimited_ceiling("G) SFC-UNL"));
    assert!(has_unlimited_ceiling(
        "Q) ZGZU/QWMLW/IV/BO/W/000/999/2108N11240E011"
    ));
    assert!(!has_unlimited_ceiling(
        "Q) ZGZU/QWMLW/IV/BO/W/000/200/2108N11240E011"
    ));
    assert!(is_relevant("AEROSPACE FLIGHT ACTIVITY"));
}

#[test]
fn golden_msi_times_and_legacy_caches_parity() {
    let golden = load_golden();
    let fx = &golden["msi_fixture"];
    let raw = fx["raw"].as_str().unwrap();
    let base_year = fx["base_year"].as_i64().unwrap() as i32;
    let extracted = extract_areas_with_time(raw, base_year);
    let actual: Value = json!(extracted
        .iter()
        .map(|(n, pts, t)| json!({
            "area_number": n,
            "coordinates": pts.join("-"),
            "time": t,
        }))
        .collect::<Vec<_>>());
    assert_eq!(actual, fx["extracted"]);

    let expected_times = vec![
        "01 JAN 01:00 2026 UNTIL 01 JAN 05:00 2026",
        "02 JAN 02:00 2026 UNTIL 02 JAN 06:00 2026",
    ];
    let expected_rings = vec![
        "N010000E0010000-N010000E0020000-N020000E0020000",
        "N040000E0040000-N040000E0050000-N050000E0050000",
    ];
    let fixtures_dir = repo_root().join("tests/fixtures");
    for fname in [
        "msi-area-times-legacy.json",
        "msi-area-times-v2.json",
        "msi-area-times-within-v3.json",
    ] {
        let v: Value =
            serde_json::from_str(&fs::read_to_string(fixtures_dir.join(fname)).unwrap()).unwrap();
        let restored = read_cached_msi_areas(&v, 2026).expect("restore msi cache");
        assert_eq!(
            restored.code,
            vec!["HYDROLANT 123/26 AREA 1", "HYDROLANT 123/26 AREA 2"],
            "CODE mismatch for {fname}"
        );
        assert_eq!(restored.time, expected_times, "TIME mismatch for {fname}");
        assert_eq!(
            restored.coordinates, expected_rings,
            "COORDINATES mismatch for {fname}"
        );
    }
}

#[test]
fn golden_aggregation_and_notam_parser_parity() {
    let golden = load_golden();
    let agg = &golden["aggregation_fixtures"];
    let codes: Vec<String> = agg["classify_input"]["CODE"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    let times: Vec<String> = agg["classify_input"]["TIME"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    let classified = Value::Object(classify_data(&codes, &times));
    assert_eq!(classified, agg["classify_output"]);

    let t_win = "20 DEC 11:00 2025 UNTIL 20 DEC 13:00 2025";
    let c_outer =
        "N390000E0960000-N393000E0960000-N393000E0963000-N390000E0963000-N390000E0960000";
    let c_inner =
        "N390200E0960200-N392800E0960200-N392800E0962800-N390200E0962800-N390200E0960200";
    let c_far =
        "N200000E1100000-N203000E1100000-N203000E1103000-N200000E1103000-N200000E1100000";
    assert!(should_deduplicate(
        c_outer, t_win, "A1001/25", c_inner, t_win, "MSA001", 0.8, 0.6
    ));
    assert!(!should_deduplicate(
        c_outer, t_win, "A1001/25", c_far, t_win, "MSA002", 0.8, 0.6
    ));

    let alts = extract_altitude(&[
        "Q) RPHI/QWMLW/IV/BO /W /000/999/1921N11902E".into(),
        "Q) RPHI/QWMLW/IV/BO /W /000/666/1921N11902E".into(),
        "VERTICAL LIMITS: SFC - UNL".into(),
        "NO ALTITUDE".into(),
    ]);
    assert_eq!(json!(alts), agg["altitudes"]);

    // NotamParser & antimeridian overlap
    let mut fdc = NotamParser::new("!FDC 4/1234 ZBW PART 1 OF 2");
    fdc.parse();
    assert!(fdc.notam_id.is_none());
    assert!(fdc.areas.is_empty());

    let (lon, lat) = str_to_point("S1230W04515");
    assert!((lat - (-12.5)).abs() < 1e-6);
    assert!((lon - (-45.25)).abs() < 1e-6);

    let poly_east = vec![(179.0, 10.0), (179.8, 10.0), (179.8, 12.0), (179.0, 12.0)];
    let poly_wrapped = vec![(-180.5, 10.5), (-180.2, 10.5), (-180.2, 11.5), (-180.5, 11.5)];
    let poly_disjoint = vec![(100.0, 20.0), (101.0, 20.0), (101.0, 21.0), (100.0, 21.0)];
    assert!(is_area_overlap(&poly_east, &poly_wrapped));
    assert!(!is_area_overlap(&poly_east, &poly_disjoint));

    // MSA HTML parsing
    let raw = "琼航警0001/26 自2099年01月01日0100时至0200时。 AREA A BOUNDED BY 01-00.00N/001-00.00E, 01-00.00N/002-00.00E, 02-00.00N/002-00.00E. AREA B BOUNDED BY 04-00.00N/004-00.00E, 04-00.00N/005-00.00E, 05-00.00N/005-00.00E.";
    let links = parse_msa_index_html(r#"<li><a href="/test?articleId=abc-123"><span>火箭测试</span></a></li>"#);
    assert_eq!(links.len(), 1);
    let mut msa_out = notams_core::aviation_parser::ColumnarResult::default();
    parse_msa_detail_html(
        &format!(r#"<div class="text" id="ch_p">{raw}</div>"#),
        &links[0],
        &mut msa_out,
        &LogCapture::new(),
    );
    assert_eq!(msa_out.code, vec!["琼航警0001/26_AREA1", "琼航警0001/26_AREA2"]);
    assert_eq!(msa_out.rawmessage, vec![raw, raw]);
    assert_eq!(msa_out.transid, vec!["abc-123", "abc-123"]);

    // Verify no Q-line-only geometry
    assert!(parse_areas("Q) AAAA/QWMLW/IV/BO/W/000/999/1200N01000E010", false)
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn http_templates_assets_and_status_routes() {
    let app = test_router();

    let (st, html_bytes) = get_bytes(&app, "/").await;
    assert_eq!(st, StatusCode::OK);
    let html = String::from_utf8(html_bytes).unwrap();
    assert!(html.contains("telemetryPill"));
    assert!(html.contains("manualBoundaryRules"));
    assert!(!html.contains("{{ boundary_rules | tojson }}"));

    let (st, ph_bytes) = get_bytes(&app, "/placeholder").await;
    assert_eq!(st, StatusCode::OK);
    assert!(String::from_utf8(ph_bytes)
        .unwrap()
        .contains("AERO TELEMETRY HUD"));

    for asset in [
        "/statics/styles.css",
        "/statics/leaflet/leaflet-image.js",
        "/statics/geographiclib/geographiclib-geodesic.min.js",
        "/statics/globe/world-topo.json",
        "/statics/globe/earth-satellite.jpg",
        "/scripts/scripts.js",
        "/scripts/globeView.js",
        "/scripts/notamsDrawer.js",
        "/scripts/exportImage.js",
    ] {
        let (s, b) = get_bytes(&app, asset).await;
        assert_eq!(s, StatusCode::OK, "asset {asset} failed");
        assert!(!b.is_empty());
    }

    let (st, rt_bytes) = get_bytes(&app, "/api/runtime_status").await;
    assert_eq!(st, StatusCode::OK);
    let rt: Value = serde_json::from_slice(&rt_bytes).unwrap();
    assert_eq!(rt["runtime"], "rust");
    assert_eq!(rt["lightweight_bundle"], true);
    assert_eq!(rt["archive_available"], false);
    assert_eq!(rt["realtime_sources"], json!(["DAIP", "MSA"]));

    let (st, arch_bad) = post_json(&app, "/fetch_archive", json!({})).await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert!(arch_bad.get("error").is_some());

    let (st, arch_lw) =
        post_json(&app, "/fetch_archive", json!({"date": "2026-01-01", "region": "ZGZU"})).await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(arch_lw["archive_unavailable_lightweight"], true);
}

#[test]
fn msi_in_within_variants_and_decimal_seconds_parity() {
    let expected_times = [
        "01 JAN 01:00 2026 UNTIL 01 JAN 05:00 2026",
        "02 JAN 02:00 2026 UNTIL 02 JAN 06:00 2026",
    ];
    let expected_rings = [
        "N010000E0010000-N010000E0020000-N020000E0020000",
        "N040000E0040000-N040000E0050000-N050000E0050000",
    ];
    let raw = "HYDROLANT 123/26. 010100Z TO 010500Z JAN 26 IN AREA 1 BOUNDED BY 01-00.00N 001-00.00E, 01-00.00N 002-00.00E, 02-00.00N 002-00.00E. 020200Z TO 020600Z JAN 26 IN AREA 2 BOUNDED BY 04-00.00N 004-00.00E, 04-00.00N 005-00.00E, 05-00.00N 005-00.00E.";
    for (first, second) in [
        ("IN", "IN"),
        ("WITHIN", "WITHIN"),
        ("IN", "WITHIN"),
        ("WITHIN", "IN"),
    ] {
        let text = raw
            .replace(" IN AREA 1 ", &format!(" {first} AREA 1 "))
            .replace(" IN AREA 2 ", &format!(" {second} AREA 2 "));
        let areas = extract_areas_with_time(&text, 2026);
        assert_eq!(areas.len(), 2);
        assert_eq!(areas[0].1.join("-"), expected_rings[0]);
        assert_eq!(areas[1].1.join("-"), expected_rings[1]);
        assert_eq!(areas[0].2.as_deref(), Some(expected_times[0]));
        assert_eq!(areas[1].2.as_deref(), Some(expected_times[1]));
    }

    for sample in [
        "120000.50N0100000.30E - 121000.25N0100000.30E - 121000.25N0101000.30E",
        "19-14.25N/112-28.12E、19-15.43N/112-56.63E、18-21.26N/112-59.02E",
        "N1200E01000-N1210E01000-N1210E01010",
    ] {
        let areas = parse_areas(sample, false).unwrap();
        assert_eq!(areas.len(), 1);
        match &areas[0] {
            notams_core::area_geometry::AreaGeometry::Polygon { points, .. } => {
                assert_eq!(points.len(), 3);
            }
            other => panic!("expected polygon, got {other:?}"),
        }
    }
}

