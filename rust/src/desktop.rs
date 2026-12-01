//! Native system WebView window (`tao` + `wry`) using macOS WKWebView / Windows WebView2,
//! plus configurable system browser mode.

use std::env;
use std::path::Path;

pub fn should_skip_browser_open(host: &str) -> bool {
    if let Ok(val) = env::var("NOTAMS_NO_OPEN_BROWSER") {
        let low = val.trim().to_ascii_lowercase();
        if matches!(low.as_str(), "1" | "true" | "yes" | "on") {
            return true;
        }
    }
    host == "0.0.0.0" && Path::new("/.dockerenv").exists()
}

pub fn run_browser_mode(bind_host: &str, bind_port: u16, view_host: &str, view_port: u16) {
    let display_host = if view_host == "0.0.0.0" {
        "127.0.0.1"
    } else {
        view_host
    };
    let url = format!("http://{display_host}:{view_port}");
    if !should_skip_browser_open(bind_host) {
        let _ = open::that(&url);
    }
    println!("服务已启动，请在浏览器中访问 {url} （监听 {bind_host}:{bind_port}）");
    println!("按 Ctrl-C 可退出程序");
}

#[cfg(feature = "desktop")]
pub fn run_native_window(webview_host: &str, webview_port: u16) -> Result<(), String> {
    use tao::dpi::LogicalSize;
    use tao::event::{Event, WindowEvent};
    use tao::event_loop::{ControlFlow, EventLoop};
    use tao::window::WindowBuilder;
    use wry::WebViewBuilder;

    let url = format!("http://{webview_host}:{webview_port}/placeholder");
    let event_loop = EventLoop::new();
    let window = WindowBuilder::new()
        .with_title("NOTAMS 航图态势台")
        .with_inner_size(LogicalSize::new(1440.0, 900.0))
        .with_min_inner_size(LogicalSize::new(960.0, 640.0))
        .build(&event_loop)
        .map_err(|e| format!("创建桌面窗口失败: {e}"))?;

    let _webview = WebViewBuilder::new()
        .with_url(&url)
        .with_initialization_script("window.__NOTAMS_NATIVE_WINDOW__ = true;")
        .build(&window)
        .map_err(|e| format!("初始化系统 WebView 失败: {e}"))?;

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        if let Event::WindowEvent {
            event: WindowEvent::CloseRequested,
            ..
        } = event
        {
            *control_flow = ControlFlow::Exit;
        }
    });
}

#[cfg(not(feature = "desktop"))]
pub fn run_native_window(_webview_host: &str, _webview_port: u16) -> Result<(), String> {
    Err("当前构建未启用 desktop 窗口特性，请使用 browser_mode=true 运行".to_string())
}
