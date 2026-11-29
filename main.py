import os
import signal
import socket
import sys
import threading
import time
import urllib.request
import webbrowser

import config
from service.server import start_flask


def _should_skip_browser_open(host: str) -> bool:
    no_open = os.environ.get("NOTAMS_NO_OPEN_BROWSER", "").strip().lower()
    if no_open in ("1", "true", "yes", "on"):
        return True
    return host == "0.0.0.0" and os.path.exists("/.dockerenv")


def _is_port_occupied_or_unusable(bind_host: str, port: int) -> bool:
    probe_host = "127.0.0.1" if bind_host in ("0.0.0.0", "") else bind_host
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.settimeout(0.15)
            if probe.connect_ex((probe_host, port)) == 0:
                return True
    except OSError:
        pass

    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as srv:
            srv.bind((bind_host, port))
        return False
    except OSError:
        return True


def _ensure_available_port() -> None:
    """Avoid port collisions (e.g. macOS AirPlay Receiver occupying *:5000) unless NOTAMS_PORT is forced."""
    if os.environ.get("NOTAMS_PORT", "").strip():
        return
    if not _is_port_occupied_or_unusable(config.HOST, config.PORT):
        return

    old_port = config.PORT
    for candidate in range(5050, 5150):
        if not _is_port_occupied_or_unusable(config.HOST, candidate):
            config.PORT = candidate
            if config.WEBVIEW_PORT == old_port:
                config.WEBVIEW_PORT = candidate
            print(f"[启动] 端口 {old_port} 已被系统或其他进程占用，已自动切换至空闲端口 {candidate}")
            return

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind((config.HOST, 0))
        ephemeral = s.getsockname()[1]
    config.PORT = ephemeral
    if config.WEBVIEW_PORT == old_port:
        config.WEBVIEW_PORT = ephemeral
    print(f"[启动] 端口 {old_port} 已占用，自动分配空闲端口 {ephemeral}")


def run_browser_mode(host: str, port: int) -> None:
    display_host = "127.0.0.1" if host == "0.0.0.0" else host
    url = f"http://{display_host}:{port}"
    stop_event = threading.Event()

    def _handle_sig(_signum, _frame):
        stop_event.set()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            signal.signal(sig, _handle_sig)
        except (ValueError, OSError):
            pass

    try:
        if not _should_skip_browser_open(config.HOST):
            webbrowser.open(url)
        print(f"服务已启动，请在浏览器中访问 {url} （监听 {config.HOST}:{config.PORT}）")
        print("按 Ctrl-C 可退出程序")
        while not stop_event.is_set():
            stop_event.wait(0.5)
    except KeyboardInterrupt:
        pass
    finally:
        print("收到退出信号，程序已停止")
        sys.exit(0)


def wait_for_server(host: str, port: int, timeout: float = 8.0) -> bool:
    probe_host = "127.0.0.1" if host == "0.0.0.0" else host
    health_url = f"http://{probe_host}:{port}/api/runtime_status"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    start_time = time.time()
    while time.time() - start_time < timeout:
        try:
            with opener.open(health_url, timeout=0.4) as resp:
                if resp.status == 200:
                    return True
        except Exception:
            time.sleep(0.08)
    return False


def main() -> None:
    _ensure_available_port()

    flask_thread = threading.Thread(target=start_flask, daemon=True)
    flask_thread.start()

    host, port = config.HOST, config.PORT
    webview_host, webview_port = config.WEBVIEW_HOST, config.WEBVIEW_PORT

    print(f"正在启动航图态势服务 ({host}:{port})...")
    if wait_for_server(host, port):
        print("服务器已就绪，启动界面...")
    else:
        print("服务器启动等待超时，继续尝试打开界面...")
        time.sleep(0.3)

    if config.BROWSER_MODE:
        run_browser_mode(webview_host, webview_port)
    else:
        try:
            import webview

            # The export fallback uses an HTML download link with a native save dialog.
            webview.settings['ALLOW_DOWNLOADS'] = True
            webview.create_window(
                "NOTAMS 航图态势台",
                f"http://{webview_host}:{webview_port}/placeholder",
                width=1440,
                height=900,
                min_size=(960, 640),
            )
            webview.start()
        except ImportError as exc:
            print(f"未检测到 pywebview ({exc})，自动切换为系统浏览器模式...")
            run_browser_mode(webview_host, webview_port)
        except KeyboardInterrupt:
            pass
        finally:
            print("窗口已关闭，程序退出")
            sys.exit(0)


if __name__ == "__main__":
    main()
