#![cfg_attr(all(not(debug_assertions), feature = "desktop"), windows_subsystem = "windows")]

//! NOTAMS Rust core service & native desktop launcher.
//!
//! Matches `main.py` behavior:
//! - Automatic free-port fallback (5050..5150, then ephemeral) unless `NOTAMS_PORT` is forced.
//! - Starts Axum HTTP server on a background Tokio runtime, verifies listener bind immediately.
//! - Default: opens lightweight native OS WebView window (WKWebView on macOS, WebView2 on Windows).
//! - Configurable `browser_mode` (`config.ini` or `NOTAMS_BROWSER_MODE=true`) opens system browser
//!   and waits cleanly for SIGINT/SIGTERM.

use notams_core::config::{load_config, AppConfig};
use notams_core::desktop::{run_browser_mode, run_native_window};
use notams_core::server::{build_router, AppState};
use std::env;
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::time::Duration;

fn is_port_occupied_or_unusable(bind_host: &str, port: u16) -> bool {
    let probe_host = if bind_host.is_empty() || bind_host == "0.0.0.0" {
        "127.0.0.1"
    } else {
        bind_host
    };
    if let Ok(addr) = format!("{probe_host}:{port}").parse::<SocketAddr>() {
        if TcpStream::connect_timeout(&addr, Duration::from_millis(150)).is_ok() {
            return true;
        }
    }
    TcpListener::bind((bind_host, port)).is_err()
}

fn ensure_available_port(cfg: &mut AppConfig) {
    if env::var("NOTAMS_PORT")
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
    {
        return;
    }
    if !is_port_occupied_or_unusable(&cfg.host, cfg.port) {
        return;
    }
    let old_port = cfg.port;
    for candidate in 5050..5150u16 {
        if !is_port_occupied_or_unusable(&cfg.host, candidate) {
            cfg.port = candidate;
            if cfg.webview_port == old_port {
                cfg.webview_port = candidate;
            }
            println!(
                "[启动] 端口 {old_port} 已被系统或其他进程占用，已自动切换至空闲端口 {candidate}"
            );
            return;
        }
    }
    if let Ok(listener) = TcpListener::bind((cfg.host.as_str(), 0)) {
        if let Ok(local) = listener.local_addr() {
            let ephemeral = local.port();
            cfg.port = ephemeral;
            if cfg.webview_port == old_port {
                cfg.webview_port = ephemeral;
            }
            println!("[启动] 端口 {old_port} 已占用，自动分配空闲端口 {ephemeral}");
        }
    }
}

fn main() {
    let mut cfg = load_config();
    ensure_available_port(&mut cfg);

    let bind_addr = format!("{}:{}", cfg.host, cfg.port);
    let std_listener = TcpListener::bind(&bind_addr).unwrap_or_else(|e| {
        eprintln!("[错误] 无法监听 {bind_addr}: {e}");
        std::process::exit(1);
    });
    std_listener.set_nonblocking(true).ok();

    let host = cfg.host.clone();
    let port = cfg.port;
    let webview_host = cfg.webview_host.clone();
    let webview_port = cfg.webview_port;
    let browser_mode = cfg.browser_mode;

    let state = AppState::new(cfg);
    let router = build_router(state);

    println!("正在启动航图态势服务 ({host}:{port})...");

    if browser_mode {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("build tokio runtime");
        rt.block_on(async move {
            let listener = tokio::net::TcpListener::from_std(std_listener)
                .expect("convert tcp listener");
            println!("服务器已就绪，启动界面...");
            run_browser_mode(&host, port, &webview_host, webview_port);

            let server = axum::serve(listener, router).with_graceful_shutdown(async {
                #[cfg(unix)]
                {
                    use tokio::signal::unix::{signal, SignalKind};
                    let mut sigterm =
                        signal(SignalKind::terminate()).expect("install SIGTERM handler");
                    tokio::select! {
                        _ = tokio::signal::ctrl_c() => {}
                        _ = sigterm.recv() => {}
                    }
                }
                #[cfg(not(unix))]
                {
                    let _ = tokio::signal::ctrl_c().await;
                }
            });
            if let Err(e) = server.await {
                eprintln!("[错误] HTTP 服务异常: {e}");
            }
            println!("收到退出信号，程序已停止");
        });
    } else {
        // Spawn HTTP server on a dedicated background thread so the main thread owns the native GUI loop
        std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .expect("build tokio runtime");
            rt.block_on(async move {
                let listener = tokio::net::TcpListener::from_std(std_listener)
                    .expect("convert tcp listener");
                let _ = axum::serve(listener, router).await;
            });
        });

        println!("服务器已就绪，启动界面...");
        if let Err(err) = run_native_window(&webview_host, webview_port) {
            eprintln!("[警告] 原生窗口启动失败 ({err})，自动切换为系统浏览器模式...");
            run_browser_mode(&host, port, &webview_host, webview_port);
            // Block until Ctrl-C
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("build signal runtime");
            rt.block_on(async {
                let _ = tokio::signal::ctrl_c().await;
            });
        }
        println!("窗口已关闭，程序退出");
        std::process::exit(0);
    }
}
