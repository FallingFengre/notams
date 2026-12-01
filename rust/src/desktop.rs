//! Native system WebView window (`tao` + `wry`) using macOS WKWebView / Windows WebView2,
//! with macOS native Edit/Window/App menus (Cmd+C/V/X/A/Z/Q), window icon, clipboard support,
//! external link delegation to the system browser, and configurable browser mode.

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
fn load_window_icon() -> Option<tao::window::Icon> {
    let icon_path = crate::paths::get_icon_path();
    let bytes = std::fs::read(&icon_path).ok()?;
    let img = image::load_from_memory(&bytes).ok()?.into_rgba8();
    let (w, h) = img.dimensions();
    tao::window::Icon::from_rgba(img.into_raw(), w, h).ok()
}

#[cfg(all(feature = "desktop", target_os = "macos"))]
fn init_macos_native_menu() -> Option<muda::Menu> {
    use muda::{Menu, PredefinedMenuItem, Submenu};

    let menu = Menu::new();
    let app_menu = Submenu::new("NOTAMS", true);
    let _ = app_menu.append_items(&[
        &PredefinedMenuItem::about(Some("关于 NOTAMS 航图态势台"), None),
        &PredefinedMenuItem::separator(),
        &PredefinedMenuItem::hide(Some("隐藏 NOTAMS")),
        &PredefinedMenuItem::hide_others(Some("隐藏其他")),
        &PredefinedMenuItem::show_all(Some("全部显示")),
        &PredefinedMenuItem::separator(),
        &PredefinedMenuItem::quit(Some("退出 NOTAMS")),
    ]);

    let edit_menu = Submenu::new("编辑", true);
    let _ = edit_menu.append_items(&[
        &PredefinedMenuItem::undo(Some("撤销")),
        &PredefinedMenuItem::redo(Some("重做")),
        &PredefinedMenuItem::separator(),
        &PredefinedMenuItem::cut(Some("剪切")),
        &PredefinedMenuItem::copy(Some("拷贝")),
        &PredefinedMenuItem::paste(Some("粘贴")),
        &PredefinedMenuItem::select_all(Some("全选")),
    ]);

    let window_menu = Submenu::new("窗口", true);
    let _ = window_menu.append_items(&[
        &PredefinedMenuItem::minimize(Some("最小化")),
        &PredefinedMenuItem::maximize(Some("缩放")),
        &PredefinedMenuItem::separator(),
        &PredefinedMenuItem::close_window(Some("关闭窗口")),
    ]);

    let _ = menu.append_items(&[&app_menu, &edit_menu, &window_menu]);
    menu.init_for_nsapp();
    Some(menu)
}

#[cfg(feature = "desktop")]
fn is_local_app_url(url: &str, allowed_origin: &str) -> bool {
    url.starts_with(allowed_origin)
        || url.starts_with("http://127.0.0.1:")
        || url.starts_with("http://localhost:")
        || url.starts_with("about:")
        || url.starts_with("blob:")
        || url.starts_with("data:")
}

#[cfg(feature = "desktop")]
pub fn run_native_window(webview_host: &str, webview_port: u16) -> Result<(), String> {
    use std::path::PathBuf;
    use tao::dpi::LogicalSize;
    use tao::event::{Event, WindowEvent};
    use tao::event_loop::{ControlFlow, EventLoop};
    use tao::window::WindowBuilder;
    use wry::WebViewBuilder;

    let origin = format!("http://{webview_host}:{webview_port}");
    let url = format!("{origin}/placeholder");
    let event_loop = EventLoop::new();

    #[cfg(target_os = "macos")]
    let _menu_bar = init_macos_native_menu();

    let mut builder = WindowBuilder::new()
        .with_title("NOTAMS 航图态势台")
        .with_inner_size(LogicalSize::new(1440.0, 900.0))
        .with_min_inner_size(LogicalSize::new(960.0, 640.0));
    if let Some(icon) = load_window_icon() {
        builder = builder.with_window_icon(Some(icon));
    }

    let window = builder
        .build(&event_loop)
        .map_err(|e| format!("创建桌面窗口失败: {e}"))?;

    let allowed_origin = origin.clone();
    let _webview = WebViewBuilder::new()
        .with_url(&url)
        .with_initialization_script("window.__NOTAMS_NATIVE_WINDOW__ = true;")
        .with_clipboard(true)
        .with_new_window_req_handler(|req_url| {
            if req_url.starts_with("http://") || req_url.starts_with("https://") {
                let _ = open::that(&req_url);
            }
            false
        })
        .with_navigation_handler(move |nav_url| {
            if is_local_app_url(&nav_url, &allowed_origin) {
                true
            } else {
                if nav_url.starts_with("http://") || nav_url.starts_with("https://") {
                    let _ = open::that(&nav_url);
                }
                false
            }
        })
        .with_download_started_handler(|_dl_url, dest_path| {
            if let Some(home) = env::var_os("HOME").or_else(|| env::var_os("USERPROFILE")) {
                let downloads = PathBuf::from(home).join("Downloads");
                if downloads.is_dir() {
                    let file_name = dest_path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .filter(|s| !s.is_empty())
                        .unwrap_or("notams_export.png")
                        .to_string();
                    *dest_path = downloads.join(file_name);
                }
            }
            true
        })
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
